import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { AiArchitect } from './architect.mjs';
import { AiWorker, connect } from './grid.mjs';
import { MockAdapter, OllamaAdapter } from './index.mjs';
import { McpFetchAdapter } from '../web/mcp-fetch.mjs';
import { WebSearchAdapter } from '../web/web-search.mjs';
import { signAccessToken } from './public-auth.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const local = resolve(root, 'sdk/ai/.local');
await mkdir(local, { recursive: true });
let privateKey, publicKey;
try {
  privateKey = await readFile(resolve(local, 'private.pem'), 'utf8');
  publicKey = await readFile(resolve(local, 'public.pem'), 'utf8');
} catch {
  ({ privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }));
  await writeFile(resolve(local, 'private.pem'), privateKey, { mode: 0o600 });
  await writeFile(resolve(local, 'public.pem'), publicKey);
}
const port = Number(process.env.LOXI_AI_GRID_PORT || 3007);
// Address announced to workers so they can connect back to the grid and the
// Architect data plane. Keep the loopback default; set LOXI_AI_HOST to this
// machine's LAN/Tailscale address to accept a worker on another computer.
const advertiseHost = process.env.LOXI_AI_HOST || '127.0.0.1';
const loopback = advertiseHost === '127.0.0.1' || advertiseHost === 'localhost';
const bindAddress = process.env.LOXI_BIND_ADDRESS || (loopback ? '127.0.0.1' : '0.0.0.0');
const listenHost = process.env.LOXI_AI_LISTEN || (loopback ? '127.0.0.1' : '0.0.0.0');
const gridUrl = `ws://127.0.0.1:${port}`;
const publicBaseUrl = (process.env.LOXI_AI_PUBLIC_BASE_URL || '').replace(/\/$/, '');
const publicWsBase = publicBaseUrl.replace(/^http/, 'ws');
const publicGridUrl = process.env.LOXI_AI_PUBLIC_GRID_URL || (publicWsBase ? `${publicWsBase}/ai/grid` : gridUrl);
const publicDataUrl = process.env.LOXI_AI_PUBLIC_DATA_URL || (publicWsBase ? `${publicWsBase}/ai/data` : `ws://${advertiseHost}:${process.env.LOXI_AI_PORT || 8090}/ai/data`);
const authorityToken = signAccessToken(privateKey, { subject: 'ai', audience: 'loxi-grid', role: 'authority' });
const workerToken = id => signAccessToken(privateKey, { subject: id, audience: 'loxi-grid', role: 'worker', ttlSeconds: 86_400 });
const real = process.argv.includes('--ollama');
const mock = process.argv.includes('--mock');
const architectOnly = process.argv.includes('--architect-only');
if ([real, mock, architectOnly].filter(Boolean).length !== 1) throw new Error('Choose exactly one runtime mode: --architect-only, --ollama or --mock');
const children = [], workers = [];
let architect;
async function stop() {
  await architect?.stop();
  await Promise.all(workers.map(worker => worker.stop()));
  for (const child of children) child.kill('SIGTERM');
}
process.once('SIGINT', () => stop().then(() => process.exit(0)));
process.once('SIGTERM', () => stop().then(() => process.exit(0)));
try {
  const binary = resolve(root, 'protocol/target/debug/loxi-orchestrator');
  const grid = spawn(binary, [], {
    cwd: local, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, RSA_PRIVATE_KEY: privateKey, RSA_PUBLIC_KEY: publicKey,
      LOXI_PORT: String(port), LOXI_BIND_ADDRESS: bindAddress, LOXI_STORE_PATH: resolve(local, 'auctions.db') },
  });
  children.push(grid);
  let spawnError;
  grid.on('error', error => { spawnError = error; });
  let connected = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (spawnError) throw spawnError;
    if (grid.exitCode !== null) throw new Error('Orchestrator exited; check port availability');
    try { const probe = await connect(gridUrl); probe.close(); connected = true; break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!connected) throw new Error('Orchestrator did not start');
  architect = await new AiArchitect({ gridUrl, gridToken: authorityToken, privateKey, publicKey, publicGridUrl, publicDataUrl,
    port: Number(process.env.LOXI_AI_PORT || 8090), host: listenHost,
    advertiseHost, recordsPath: resolve(local, 'executions.ndjson') }).start();
  if (real) {
    const adapter = new OllamaAdapter({ timeoutMs: 90_000 });
    try { await adapter.models(); } catch {
      const ollama = spawn('ollama', ['serve'], { stdio: ['ignore', 'ignore', 'inherit'] });
      children.push(ollama); ollama.on('error', error => console.error(error.message));
      for (let i = 0; i < 100; i++) {
        try { await adapter.models(); break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
      }
    }
    const models = await adapter.models();
    if (!models.length) throw new Error('No local chat models installed. Install one in Ollama or use --mock.');
    workers.push(await new AiWorker({ id: 'ai-local', adapter, gridUrl, authToken: workerToken('ai-local') }).start());
    architect.modelNames = models.map(m => m.name);
    console.log('Local models:', models.map(m => m.name).join(', '));
  } else if (mock) {
    for (let i = 1; i <= 2; i++) {
      const id = `ai-mock-${i}`;
      workers.push(await new AiWorker({ id, adapter: new MockAdapter(), gridUrl, authToken: workerToken(id) }).start());
    }
    architect.modelNames = ['mock-local'];
    console.log('Two mock providers connected; model: mock-local');
  } else {
    console.log('Architect-only mode: waiting for authenticated public workers');
  }
  if (process.env.LOXI_WEB_FETCH !== '0') {
    const webAdapter = new McpFetchAdapter();
    try {
      workers.push(await new AiWorker({ id: 'web-local', adapter: webAdapter, gridUrl, authToken: workerToken('web-local'), requiredCapability: 'web.fetch' }).start());
      console.log('Web worker connected: web.fetch via MCP Fetch');
    } catch (error) {
      await webAdapter.close();
      console.warn(`Web worker unavailable: ${error.message}`);
    }
  }
  if (process.env.LOXI_WEB_SEARCH !== '0') {
    const searchAdapter = new WebSearchAdapter();
    try {
      workers.push(await new AiWorker({ id: 'search-local', adapter: searchAdapter, gridUrl, authToken: workerToken('search-local'), requiredCapability: 'web.search' }).start());
      console.log('Search worker connected: web.search via DuckDuckGo');
    } catch (error) {
      console.warn(`Search worker unavailable: ${error.message}`);
    }
  }
  console.log(`Chat ready: ${publicBaseUrl || `http://${advertiseHost}:${architect.port}`}`);
} catch (error) {
  console.error(error.message); await stop(); process.exitCode = 1;
}
