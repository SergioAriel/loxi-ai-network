import { createServer } from 'node:http';
import { appendFile, readFile } from 'node:fs/promises';
import { randomUUID, verify } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { chatRequirement } from './index.mjs';
import { connect, send } from './grid.mjs';
import { runMission } from '../orchestration/supervisor.mjs';
import { webFetchRequirement } from '../web/mcp-fetch.mjs';
import { webSearchRequirement } from '../web/web-search.mjs';
import { bearerToken, PublicRateLimiter, signAccessToken, verifyAccessToken } from './public-auth.mjs';

const WORKER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/;

export function verifyTicket(token, publicKey, auctionId) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid ticket');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  if (header.alg !== 'RS256' || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'))) throw new Error('Invalid signature');
  if (claims.iss !== 'loxi-orchestrator-v1' || claims.aud !== auctionId || typeof claims.sub !== 'string' || !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000) throw new Error('Invalid ticket claims');
  return claims;
}

export class AiArchitect {
  constructor({ gridUrl, gridToken, privateKey, publicKey, publicGridUrl, publicDataUrl, port = 8090, host = '127.0.0.1', advertiseHost, timeoutMs = 95_000, recordsPath, allowedOrigins, rateLimiter } = {}) {
    Object.assign(this, { gridUrl, gridToken, privateKey, publicKey, publicGridUrl, publicDataUrl, port, host, timeoutMs, recordsPath });
    // Address announced to workers in LeaseAssignment. Defaults to the listen
    // host; set it to this machine's LAN/Tailscale address so workers on
    // another computer can open the data-plane connection back to us.
    this.advertiseHost = advertiseHost || host;
    this.tasks = new Map();
    this.modelNames = [];
    this.missions = new Set();
    this.catalogWaiters = [];
    this.recordWrite = Promise.resolve();
    this.rateLimiter = rateLimiter || new PublicRateLimiter();
    this.allowedOrigins = new Set(allowedOrigins || (process.env.LOXI_AI_ALLOWED_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean));
  }
  async start() {
    this.grid = await connect(this.gridUrl, { authToken: this.gridToken });
    this.grid.on('message', raw => {
      try {
        const message = JSON.parse(raw);
        if (message.NodesFound) {
          for (const waiter of this.catalogWaiters.splice(0)) waiter(message.NodesFound);
        }
        if (message.SubmitSolution) {
          const task = this.tasks.get(message.SubmitSolution.auction_id);
          if (task) this.finish(task, JSON.parse(message.SubmitSolution.payload));
        }
      } catch (error) { console.error('Architect:', error.message); }
    });
    this.grid.on('close', () => {
      for (const task of this.tasks.values()) this.finish(task, { type: 'failed', error: 'Grid disconnected' });
    });
    this.http = createServer((req, res) => this.handleHttp(req, res).catch(error => {
      if (!res.headersSent) res.writeHead(error.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }));
    this.ws = new WebSocketServer({ server: this.http, path: '/ai/data', maxPayload: 1_048_576 });
    this.ws.on('connection', socket => {
      let claimed;
      const claimTimer = setTimeout(() => socket.close(), 10_000);
      socket.on('error', () => {});
      socket.on('message', raw => {
        try {
          const message = JSON.parse(raw);
          if (message.ClaimTask) {
            if (claimed) throw new Error('Already claimed');
            const { auction_id, ticket } = message.ClaimTask;
            const claims = verifyTicket(ticket, this.publicKey, auction_id);
            const task = this.tasks.get(auction_id);
            if (!task || task.done || task.socket) throw new Error('Task unavailable');
            claimed = task; task.socket = socket; task.workerId = claims.sub; task.sequence = 0; task.assignedAt = Date.now();
            clearTimeout(claimTimer);
            this.event(task, { type: 'assigned', worker_id: claims.sub });
            send(socket, { PostTask: { auction_id, requirement: task.requirement, payload: JSON.stringify(task.input) } });
          } else if (message.AiEvent) {
            const event = message.AiEvent;
            if (!claimed || event.auction_id !== claimed.id || claimed.done) throw new Error('Unclaimed task');
            if (event.type === 'delta' || event.type === 'completed') {
              if (event.sequence !== claimed.sequence++) throw new Error('Invalid stream sequence');
            }
            if (event.type === 'delta') this.event(claimed, { type: 'delta', text: event.text });
            else if (['completed', 'failed', 'cancelled'].includes(event.type)) this.finish(claimed, event);
          }
        } catch (error) {
          try { send(socket, { Error: error.message }); } catch {}
          socket.close();
        }
      });
      socket.on('close', () => {
        clearTimeout(claimTimer);
        if (claimed && !claimed.done) this.cancel(claimed, 'Provider disconnected');
      });
    });
    await new Promise(resolve => this.http.listen(this.port, this.host, resolve));
    this.port = this.http.address().port;
    const dataUrl = this.publicDataUrl || `ws://${this.advertiseHost}:${this.port}/ai/data`;
    send(this.grid, { RegisterAuthority: { domain_id: 'ai', authority_address: dataUrl } });
    return this;
  }
  event(task, event) {
    if (event.type === 'delta' && !task.firstTokenAt) task.firstTokenAt = Date.now();
    const tagged = { task_id: task.id, ...event };
    if (event.type === 'delta') task.text = (task.text || '') + event.text;
    if (event.type === 'completed' && !task.text && event.text) task.text = event.text;
    if (task.onEvent) task.onEvent(tagged);
    else if (!task.response.destroyed) task.response.write(`${JSON.stringify(tagged)}\n`);
  }
  async getNodes() {
    return new Promise((resolve, reject) => {
      const done = nodes => { clearTimeout(timer); resolve(nodes); };
      const timer = setTimeout(() => { this.catalogWaiters = this.catalogWaiters.filter(w => w !== done); reject(new Error('Catalog unavailable')); }, 3000);
      this.catalogWaiters.push(done);
      try { send(this.grid, 'DiscoverNodes'); } catch (error) { clearTimeout(timer); this.catalogWaiters = this.catalogWaiters.filter(w => w !== done); reject(error); }
    });
  }
  offersFromNodes(nodes) {
    return nodes.filter(node => node.capabilities?.includes('ai.chat')).flatMap(node => (node.capabilities || []).filter(c => c.startsWith('ai.model:')).map(c => ({
      model: c.slice('ai.model:'.length), worker_id: node.id, capabilities: node.capabilities,
      tools: node.capabilities.includes(`ai.tools:${c.slice('ai.model:'.length)}`),
      structured: node.capabilities.includes(`ai.json:${c.slice('ai.model:'.length)}`),
    })));
  }
  async getOffers() { return this.offersFromNodes(await this.getNodes()); }
  catalogFromNodes(nodes, excludedWorkerId = null) {
    const busy = new Set([...this.tasks.values()].map(task => task.workerId).filter(Boolean));
    const grouped = new Map();
    for (const offer of this.offersFromNodes(nodes).filter(offer => offer.worker_id !== excludedWorkerId)) {
      const entry = grouped.get(offer.model) || { id: offer.model, providers: new Set(), available: new Set(), tools: false, structured: false };
      entry.providers.add(offer.worker_id);
      if (!busy.has(offer.worker_id)) entry.available.add(offer.worker_id);
      entry.tools ||= offer.tools;
      entry.structured ||= offer.structured;
      grouped.set(offer.model, entry);
    }
    return [...grouped.values()].map(entry => ({
      id: entry.id, providers: entry.providers.size, available: entry.available.size,
      tools: entry.tools, structured: entry.structured,
    }));
  }
  receipt(task, event) {
    const completedAt = Date.now();
    return {
      execution_id: task.id,
      mission_id: task.missionId ?? null,
      step_id: task.stepId ?? null,
      model: task.input.model ?? null,
      worker_id: task.workerId ?? null,
      status: event.type,
      queued_at: new Date(task.queuedAt).toISOString(),
      assigned_at: task.assignedAt ? new Date(task.assignedAt).toISOString() : null,
      first_token_at: task.firstTokenAt ? new Date(task.firstTokenAt).toISOString() : null,
      completed_at: new Date(completedAt).toISOString(),
      queue_ms: task.assignedAt ? task.assignedAt - task.queuedAt : null,
      ttft_ms: task.firstTokenAt && task.assignedAt ? task.firstTokenAt - task.assignedAt : null,
      duration_ms: completedAt - task.queuedAt,
      usage: event.usage ?? { input_tokens: null, output_tokens: null },
      finish_reason: event.finish_reason ?? null,
      output_characters: task.text.length,
      error: event.error ?? null,
    };
  }
  recordExecution(receipt) {
    if (!this.recordsPath) return;
    this.recordWrite = this.recordWrite.then(() => appendFile(this.recordsPath, `${JSON.stringify(receipt)}\n`))
      .catch(error => console.error('Execution record:', error.message));
  }
  async recentExecutions(limit = 50) {
    if (!this.recordsPath) return [];
    await this.recordWrite;
    try {
      const lines = (await readFile(this.recordsPath, 'utf8')).trim().split('\n').filter(Boolean);
      return lines.slice(-limit).reverse().map(line => JSON.parse(line));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  executeTask(input, { signal, onEvent, missionId, stepId, requirementFactory } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.tasks.size >= 32) return Promise.reject(new Error('Queue full'));
    return new Promise((resolve, reject) => {
      const task = { id: randomUUID(), input, done: false, text: '', onEvent: onEvent || (() => {}),
        missionId, stepId, queuedAt: Date.now(),
        onTerminal: event => {
          signal?.removeEventListener('abort', abort);
          if (event.type === 'completed') resolve({ task_id: task.id, worker_id: task.workerId, text: task.text, usage: event.usage,
            tool_calls: event.tool_calls || [], finish_reason: event.finish_reason, receipt: event.receipt });
          else reject(new Error(event.error || event.type));
        },
      };
      const requirement = requirementFactory ? requirementFactory(task.id) : chatRequirement(task.id, input.model);
      if (!requirementFactory) {
        requirement.required_capabilities.push(...(input.required_capabilities || []));
        if (input.tools) requirement.required_capabilities.push(`ai.tools:${input.model}`);
        if (input.format) requirement.required_capabilities.push(`ai.json:${input.model}`);
      }
      if (missionId) requirement.metadata.push(['mission_id', missionId], ['step_id', stepId]);
      if (input.exclude_worker_id) requirement.metadata.push(['exclude_worker_id', input.exclude_worker_id]);
      task.requirement = requirement;
      const abort = () => this.cancel(task, 'Mission cancelled');
      this.tasks.set(task.id, task);
      signal?.addEventListener('abort', abort, { once: true });
      task.timer = setTimeout(() => this.cancel(task, 'Subtask timed out'), this.timeoutMs);
      this.event(task, { type: 'queued' });
      try { send(this.grid, { RequestLease: { domain_id: 'ai', requirement, count: 1 } }); }
      catch (error) { this.finish(task, { type: 'failed', error: error.message }); }
    });
  }
  executeWebFetch(input, options = {}) {
    return this.executeTask(input, { ...options, requirementFactory: webFetchRequirement });
  }
  executeWebSearch(input, options = {}) {
    return this.executeTask(input, { ...options, requirementFactory: webSearchRequirement });
  }
  finish(task, event) {
    if (task.done) return;
    task.done = true; clearTimeout(task.timer);
    const receipt = this.receipt(task, event);
    const terminal = { ...event, receipt };
    this.event(task, terminal); this.recordExecution(receipt); task.response?.end();
    this.tasks.delete(task.id);
    task.releaseRateLimit?.();
    task.onTerminal?.(terminal);
  }
  cancel(task, reason = 'Cancelled') {
    if (task.done) return;
    try { send(this.grid, { CancelTask: { auction_id: task.id } }); } catch {}
    this.finish(task, { type: 'cancelled', error: reason });
    task.socket?.close();
  }
  async handleHttp(req, res) {
    // Local browser access: no CORS and reject requests from another origin.
    const origin = req.headers.origin;
    const sameOrigin = `http://${req.headers.host}`;
    const extensionEnrollment = req.url === '/ai/workers/enroll'
      && typeof origin === 'string' && /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/i.test(origin);
    const originAllowed = this.allowedOrigins.has(origin) || extensionEnrollment;
    const corsHeaders = origin && origin !== sameOrigin && originAllowed
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Vary': 'Origin' }
      : {};
    if (origin && origin !== sameOrigin && !originAllowed) { res.writeHead(403); return res.end(); }
    if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders); return res.end(); }
    if (req.method === 'GET' && req.url === '/legacy') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders });
      return res.end(await readFile(new URL('./chat.html', import.meta.url)));
    }
    if (['GET', 'HEAD'].includes(req.method) && (req.url === '/' || req.url === '/loxi-ai-worker.zip' || req.url.startsWith('/_next/') || req.url.startsWith('/assets/'))) {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
      if (!/^(index\.html|loxi-ai-worker\.zip|_next\/static\/[a-zA-Z0-9._/-]+|assets\/[a-zA-Z0-9._/-]+)$/.test(relative)) { res.writeHead(404); return res.end(); }
      try {
        const body = await readFile(new URL(`../../ai-ui/dist/${relative}`, import.meta.url));
        const type = relative.endsWith('.js') ? 'text/javascript; charset=utf-8'
          : relative.endsWith('.css') ? 'text/css; charset=utf-8'
          : relative.endsWith('.woff2') ? 'font/woff2'
          : relative.endsWith('.svg') ? 'image/svg+xml'
          : relative.endsWith('.png') ? 'image/png'
          : relative.endsWith('.zip') ? 'application/zip'
          : 'text/html; charset=utf-8';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': relative === 'index.html' ? 'no-store' : 'public, max-age=31536000, immutable',
          ...(relative.endsWith('.zip') ? { 'Content-Disposition': 'attachment; filename="loxi-ai-worker.zip"' } : {}), ...corsHeaders });
        if (req.method === 'HEAD') return res.end();
        return res.end(body);
      } catch {
        if (req.url !== '/') { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders });
        return res.end(await readFile(new URL('./chat.html', import.meta.url)));
      }
    }
    if (req.method === 'GET' && new URL(req.url, 'http://localhost').pathname === '/ai/models') {
      const url = new URL(req.url, 'http://localhost');
      const excludedWorkerId = url.searchParams.get('exclude_worker_id');
      if (excludedWorkerId && !WORKER_ID_PATTERN.test(excludedWorkerId)) throw new Error('Invalid excluded worker id');
      const nodes = await this.getNodes();
      // The browser only needs the aggregate product catalogue. Node ids,
      // Capabilities and worker offers are private scheduler state.
      res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders });
      const catalog = this.catalogFromNodes(nodes, excludedWorkerId);
      return res.end(JSON.stringify({ models: catalog.map(model => model.id), catalog }));
    }
    if (req.method === 'GET' && req.url?.startsWith('/ai/executions')) {
      const url = new URL(req.url, 'http://localhost');
      const requested = Number(url.searchParams.get('limit') || 50);
      const limit = Number.isInteger(requested) ? Math.min(Math.max(requested, 1), 200) : 50;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders });
      return res.end(JSON.stringify({ executions: await this.recentExecutions(limit) }));
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders }); return res.end(JSON.stringify({ domain: 'ai', orchestrator: 'langgraph', active_tasks: this.tasks.size, active_missions: this.missions.size }));
    }
    if (req.method === 'POST' && ['/ai/sessions', '/ai/workers/enroll'].includes(req.url)) {
      if (!this.privateKey || !this.publicGridUrl) throw new Error('Public enrollment is not configured');
      const ip = this.clientIp(req);
      this.rateLimiter.issue(ip);
      if (req.url === '/ai/sessions') {
        const subject = `session:${randomUUID()}`;
        const token = signAccessToken(this.privateKey, { subject, audience: 'loxi-public-api', role: 'client' });
        res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders });
        return res.end(JSON.stringify({ access_token: token, token_type: 'Bearer', expires_in: 3600, pool: 'public', limits: { tasks_per_hour: 10, tasks_per_day_per_ip: 30, concurrent: 2 } }));
      }
      const enrollment = await this.readJson(req, 16_384);
      if (typeof enrollment.worker_id !== 'string' || !WORKER_ID_PATTERN.test(enrollment.worker_id)) throw new Error('Invalid worker id');
      const token = signAccessToken(this.privateKey, { subject: enrollment.worker_id, audience: 'loxi-grid', role: 'worker' });
      res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders });
      return res.end(JSON.stringify({ worker_token: token, worker_id: enrollment.worker_id, grid_url: this.publicGridUrl, expires_in: 3600, pool: 'public' }));
    }
    if (req.method !== 'POST' || !['/ai/chat', '/ai/missions'].includes(req.url)) { res.writeHead(404); return res.end(); }
    const claims = verifyAccessToken(bearerToken(req.headers.authorization), this.publicKey, { audience: 'loxi-public-api', role: 'client' });
    const input = await this.readJson(req, 65_536);
    if (typeof input.model !== 'string' || !input.model || !Array.isArray(input.messages) || !input.messages.length || input.messages.some(m => !['system','user','assistant'].includes(m.role) || typeof m.content !== 'string')) throw new Error('Invalid text conversation');
    if (input.exclude_worker_id != null && (typeof input.exclude_worker_id !== 'string' || !WORKER_ID_PATTERN.test(input.exclude_worker_id))) throw new Error('Invalid excluded worker id');
    if (input.format != null && (typeof input.format !== 'object' || Array.isArray(input.format))) throw new Error('Invalid structured output format');
    if (input.messages.reduce((total, message) => total + message.content.length, 0) > 16_000) throw new Error('Public conversation exceeds 16,000 characters');
    const limit = input.max_output_tokens ?? 1024;
    if (!Number.isInteger(limit) || limit < 1 || limit > 4096) throw new Error('Output limit must be 1–4096 tokens');
    if (req.url === '/ai/missions') {
      if (limit > 2048) throw new Error('Mission limit is 2048 tokens per model turn');
      if (!['auto', 'tools', 'json'].includes(input.delegation_mode || 'auto')) throw new Error('Invalid delegation mode');
      const nodes = await this.getNodes();
      const eligibleNodes = nodes.filter(node => node.id !== input.exclude_worker_id);
      const offers = this.offersFromNodes(eligibleNodes);
      const capabilities = [...new Set(eligibleNodes.flatMap(node => node.capabilities || []))];
      const availableModels = [...new Set(offers.map(offer => offer.model))];
      const allowedModels = input.allowed_models ?? availableModels;
      if (!Array.isArray(allowedModels) || !allowedModels.length || allowedModels.length > 32
          || allowedModels.some(model => typeof model !== 'string' || !availableModels.includes(model))) throw new Error('Invalid allowed model policy');
      if (input.share_context !== undefined && typeof input.share_context !== 'boolean') throw new Error('Invalid context sharing policy');
      if (this.missions.size >= 8 || this.tasks.size >= 32) throw new Error('Mission queue full');
      const releaseRateLimit = this.rateLimiter.consume(claims.sub, this.clientIp(req));
      const controller = new AbortController();
      this.missions.add(controller);
      const timer = setTimeout(() => controller.abort(new Error('Mission timed out')), 180_000);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', ...corsHeaders });
      const close = () => controller.abort(new Error('Client disconnected'));
      res.on('close', close);
      try {
        await runMission({ architect: this, input: { model: input.model, messages: input.messages, max_output_tokens: limit,
          delegation_mode: input.delegation_mode || 'auto', allowed_models: allowedModels, share_context: input.share_context !== false,
          exclude_worker_id: input.exclude_worker_id }, offers, capabilities,
          signal: controller.signal,
          emit: event => { if (!res.destroyed) res.write(`${JSON.stringify(event)}\n`); },
        });
      } catch { /* runMission emits a terminal status on failure. */ }
      finally { clearTimeout(timer); this.missions.delete(controller); res.off('close', close); releaseRateLimit(); res.end(); }
      return;
    }
    const releaseRateLimit = this.rateLimiter.consume(claims.sub, this.clientIp(req));
    if (this.tasks.size >= 32) { releaseRateLimit(); throw new Error('Queue full'); }
    const task = { id: randomUUID(), input: { model: input.model, messages: input.messages, max_output_tokens: limit,
      ...(input.format ? { format: input.format } : {}),
      exclude_worker_id: input.exclude_worker_id },
      response: res, done: false, text: '', queuedAt: Date.now(), releaseRateLimit };
    task.requirement = chatRequirement(task.id, input.model);
    if (input.format) task.requirement.required_capabilities.push(`ai.json:${input.model}`);
    if (input.exclude_worker_id) task.requirement.metadata.push(['exclude_worker_id', input.exclude_worker_id]);
    this.tasks.set(task.id, task);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', ...corsHeaders });
    this.event(task, { type: 'queued' });
    task.timer = setTimeout(() => this.cancel(task, 'Request timed out'), this.timeoutMs);
    res.on('close', () => { if (!task.done) this.cancel(task, 'Client disconnected'); });
    try { send(this.grid, { RequestLease: { domain_id: 'ai', requirement: task.requirement, count: 1 } }); }
    catch (error) { this.finish(task, { type: 'failed', error: error.message }); }
  }
  clientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    return (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : req.socket.remoteAddress) || 'unknown';
  }
  async readJson(req, maxBytes) {
    let bytes = 0; const chunks = [];
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error(`Request exceeds ${Math.floor(maxBytes / 1024)} KiB`);
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks)); }
    catch { throw new Error('Invalid JSON body'); }
  }
  async stop() {
    for (const controller of this.missions) controller.abort();
    for (const task of this.tasks.values()) this.cancel(task, 'Server stopping');
    for (const socket of this.ws.clients) socket.terminate();
    this.ws.close(); this.grid.close();
    await new Promise(resolve => { this.http.close(resolve); this.http.closeAllConnections(); });
  }
}
