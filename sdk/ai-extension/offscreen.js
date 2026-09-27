// Worker Loxi en documento oculto: sin pestañas, sin DOM visible.
// Port de sdk/ai/src/grid.mjs (AiWorker) + reconexión automática + reporte de estado.
// Habla el mismo protocolo JSON: RegisterNode / LeaseAssignment / ClaimTask /
// PostTask / AiEvent / SubmitSolution / CancelTask.
import { OllamaAdapter } from './ollama.js';
import { WebLLMAdapter } from './webllm.js';

async function storageGet(keys) {
  const response = await chrome.runtime.sendMessage({ target: 'background', command: 'storage-get', keys });
  if (!response?.ok) throw new Error(response?.error || 'Storage proxy unavailable');
  return response.value;
}
async function storageSet(values) {
  const response = await chrome.runtime.sendMessage({ target: 'background', command: 'storage-set', values });
  if (!response?.ok) throw new Error(response?.error || 'Storage proxy unavailable');
}

const RECONNECT_START_MS = 2000;
const RECONNECT_MAX_MS = 30000;
const API_BASE = globalThis.LOXI_CONFIG?.apiBase?.replace(/\/$/, '');
const DEFAULT_OLLAMA_URLS = ['http://127.0.0.1:11434', 'http://localhost:11434'];
const localControllers = new Map();
let localExecutionTail = Promise.resolve();

async function withLocalExecutionSlot(operation) {
  const previous = localExecutionTail;
  let release;
  localExecutionTail = new Promise(resolve => { release = resolve; });
  await previous;
  try { return await operation(); }
  finally { release(); }
}

const state = {
  socket: null,
  epoch: 0,
  ollamaAdapter: new OllamaAdapter({ timeoutMs: 90_000 }),
  webllmAdapter: new WebLLMAdapter(),
  gridUrl: null,
  workerToken: null,
  workerId: null,
  capabilities: [],
  models: [],
  webModels: [],
  sharedModels: [],
  registrationDirty: false,
  active: null,
  controller: null,
  wantConnection: false,
  autoConnect: false,
  reconnectDelay: RECONNECT_START_MS,
  status: 'idle', // idle | connecting | connected | working | error | stopped
  ollamaUrl: DEFAULT_OLLAMA_URLS[0],
  lastError: null,
  lastTask: null,
};

async function publish() {
  const snapshot = {
    status: state.status,
    ollamaUrl: state.ollamaUrl,
    gridUrl: state.gridUrl,
    workerId: state.workerId,
    lastError: state.lastError,
    lastTask: state.lastTask,
    models: state.models,
    webModels: state.webModels,
    sharedModels: state.sharedModels,
  };
  await storageSet({ loxiWorker: snapshot });
  try {
    await chrome.runtime.sendMessage({ target: 'popup', type: 'loxi-status', ...snapshot });
  } catch {
    // El popup está cerrado: el estado queda en storage para la próxima apertura.
  }
}

async function setStatus(patch) {
  Object.assign(state, patch);
  await publish();
}

function normalizeOllamaUrl(value) {
  const url = new URL(String(value || DEFAULT_OLLAMA_URLS[0]));
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('La URL de Ollama debe usar HTTP en 127.0.0.1 o localhost');
  }
  if (url.username || url.password || (url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('Ingresá solamente el origen de Ollama, por ejemplo http://127.0.0.1:11434');
  }
  return url.origin;
}

async function saveConfig(patch) {
  const { loxiWorkerConfig = {} } = await storageGet('loxiWorkerConfig');
  await storageSet({ loxiWorkerConfig: { ...loxiWorkerConfig, ...patch } });
}

async function discoverLocalModels(preferredUrl = state.ollamaUrl) {
  const preferred = normalizeOllamaUrl(preferredUrl);
  const candidates = [...new Set([preferred, ...DEFAULT_OLLAMA_URLS])];
  let lastError;
  for (const candidate of candidates) {
    const adapter = new OllamaAdapter({ baseUrl: candidate, timeoutMs: 10_000 });
    try {
      const models = await adapter.models();
      state.ollamaAdapter = adapter;
      state.ollamaUrl = candidate;
      state.models = models.map(model => model.name);
      await saveConfig({ ollamaUrl: candidate });
      return models;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Ollama no respondió en ${candidates.join(' ni ')} (${lastError?.message || 'sin respuesta'})`);
}

async function refreshCapabilities() {
  let ollamaError = null;
  let ollamaModels = [];
  try {
    ollamaModels = await discoverLocalModels();
  } catch (error) {
    ollamaError = error;
    state.models = [];
  }
  const webModels = await state.webllmAdapter.cachedModels();
  state.webModels = webModels.map(model => model.id);
  const selectedOllama = ollamaModels.filter(({ name }) => state.sharedModels.includes(name));
  const selectedWeb = webModels.filter(({ id }) => state.sharedModels.includes(id));
  state.capabilities = selectedOllama.length || selectedWeb.length ? [
    'ai.chat',
    ...selectedOllama.flatMap(({ name, tools }) => [
      `ai.model:${name}`, `ai.json:${name}`, ...(tools ? [`ai.tools:${name}`] : []),
    ]),
    ...selectedWeb.flatMap(({ id }) => [`ai.model:${id}`, `ai.json:${id}`]),
  ] : [];
  return { ollamaError, ollamaModels, webModels };
}

async function selectSharedModels(modelIds) {
  const next = [...new Set(Array.isArray(modelIds) ? modelIds.filter(id => typeof id === 'string' && id) : [])];
  const discovered = await refreshCapabilities();
  const available = [
    ...discovered.ollamaModels.map(model => model.name),
    ...discovered.webModels.map(model => model.id),
  ];
  if (next.some(id => !available.includes(id))) throw new Error('Uno de los modelos elegidos no está disponible en este equipo');
  state.sharedModels = next;
  await saveConfig({ sharedModels: next, sharedModel: null });
  await refreshCapabilities();
  if (!next.length && state.wantConnection) {
    state.epoch += 1;
    state.wantConnection = false;
    state.autoConnect = false;
    try { state.socket?.close(); } catch { /* noop */ }
    state.socket = null;
    await saveConfig({ autoConnect: false });
    await setStatus({ status: 'stopped', lastError: null });
    return;
  }
  refreshNetworkRegistration();
  await publish();
}

function adapterForModel(modelId) {
  if (state.webModels.includes(modelId)) return state.webllmAdapter;
  if (state.models.includes(modelId)) return state.ollamaAdapter;
  throw new Error(`El modelo ${modelId} no está disponible en este worker`);
}

function refreshNetworkRegistration() {
  if (!state.wantConnection) return;
  if (state.active || state.socket?.readyState !== WebSocket.OPEN) {
    state.registrationDirty = true;
    return;
  }
  send(state.socket, { RegisterNode: nodeSpecs() });
  state.registrationDirty = false;
}

function send(socket, message) {
  if (socket.readyState !== WebSocket.OPEN) throw new Error('Connection closed');
  socket.send(JSON.stringify(message));
}

async function sha256hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function nodeSpecs() {
  return {
    id: state.workerId,
    ram_mb: Math.floor((navigator.deviceMemory || 4) * 1024),
    vram_mb: 0,
    thread_count: navigator.hardwareConcurrency || 4,
    is_webgpu_enabled: state.sharedModels.some(model => state.webModels.includes(model)),
    capabilities: state.capabilities,
    affinity_hashes: [],
    verified_capacity: 0,
    owner_id: null,
  };
}

function scheduleReconnect() {
  if (!state.wantConnection) return;
  const epoch = state.epoch;
  const delay = state.reconnectDelay;
  state.reconnectDelay = Math.min(state.reconnectDelay * 2, RECONNECT_MAX_MS);
  setTimeout(() => {
    if (!state.wantConnection || epoch !== state.epoch) return;
    if (state.socket && state.socket.readyState !== WebSocket.CLOSED) return;
    connect().catch((error) => console.error('reconnect:', error.message));
  }, delay);
}

async function connect() {
  const epoch = state.epoch;
  await setStatus({ status: 'connecting', lastError: null });
  let discovered;
  try {
    discovered = await refreshCapabilities();
  } catch (error) {
    if (epoch !== state.epoch) return;
    await setStatus({ status: 'error', lastError: error.message });
    scheduleReconnect();
    return;
  }
  if (epoch !== state.epoch) return;
  if (!state.sharedModels.length || !state.capabilities.includes('ai.chat')) {
    const detail = state.sharedModels.length
      ? discovered?.ollamaError?.message || 'El modelo elegido ya no está disponible'
      : 'Elegí al menos un modelo para aportar desde la web antes de conectarte';
    await setStatus({ status: 'error', lastError: detail });
    state.wantConnection = false;
    state.autoConnect = false;
    await saveConfig({ autoConnect: false });
    return;
  }
  await setStatus({ models: state.models, webModels: state.webModels, ollamaUrl: state.ollamaUrl });

  let enrollment;
  try {
    if (!/^https:\/\//.test(API_BASE || '')) throw new Error('La extensión no tiene configurado un servidor HTTPS');
    const response = await fetch(`${API_BASE}/ai/workers/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worker_id: state.workerId }),
    });
    if (!response.ok) {
      const error = new Error((await response.text()) || `HTTP ${response.status}`);
      error.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw error;
    }
    enrollment = await response.json();
    state.gridUrl = enrollment.grid_url;
    state.workerToken = enrollment.worker_token;
    state.workerId = enrollment.worker_id;
  } catch (error) {
    await setStatus({ status: 'error', lastError: `No se pudo autorizar el worker (${error.message})` });
    if (error.retryable === false) {
      state.wantConnection = false;
      state.autoConnect = false;
      await saveConfig({ autoConnect: false });
    } else scheduleReconnect();
    return;
  }

  const socket = new WebSocket(state.gridUrl);
  state.socket = socket;
  socket.onopen = () => {
    if (epoch !== state.epoch) {
      try { socket.close(); } catch { /* noop */ }
      return;
    }
    try {
      send(socket, { Authenticate: { token: state.workerToken } });
      send(socket, { RegisterNode: nodeSpecs() });
    } catch (error) {
      console.error('register:', error.message);
      return;
    }
    state.reconnectDelay = RECONNECT_START_MS;
    setStatus({ status: 'connected', lastError: null }).catch(() => {});
  };
  socket.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (error) {
      console.error('parse:', error.message);
      return;
    }
    if (msg.CancelTask?.auction_id === state.active?.auction_id) state.controller?.abort();
    if (msg.LeaseAssignment) {
      run(msg.LeaseAssignment).catch((error) => {
        console.error('task:', error.message);
        setStatus({ lastError: error.message }).catch(() => {});
      });
    }
  };
  socket.onclose = () => {
    if (epoch !== state.epoch) return;
    state.controller?.abort();
    if (state.socket === socket) state.socket = null;
    if (!state.wantConnection) return;
    setStatus({ status: 'connecting', lastError: 'Conexión con el grid perdida, reintentando…' }).catch(() => {});
    scheduleReconnect();
  };
  socket.onerror = () => {};
}

async function run(lease) {
  if (state.active) throw new Error('Worker already reserved');
  state.active = lease;
  const controller = (state.controller = new AbortController());
  const startedAt = Date.now();
  await setStatus({
    status: 'working',
    lastTask: { auction_id: lease.auction_id, model: null, startedAt },
  });
  let dataSocket = null;
  let result = null;
  try {
    dataSocket = new WebSocket(lease.architect_address);
    dataSocket.onclose = () => controller.abort();
    dataSocket.onerror = () => {};
    const claimed = new Promise((resolve, reject) => {
      dataSocket.onopen = () => {
        try {
          send(dataSocket, { ClaimTask: { auction_id: lease.auction_id, ticket: lease.ticket } });
        } catch (error) {
          reject(error);
        }
      };
      dataSocket.onmessage = (event) => {
        try {
          resolve(JSON.parse(event.data));
        } catch (error) {
          reject(new Error(`Failed to parse Architect response: ${error.message}`));
        }
      };
    });
    controller.signal.addEventListener('abort', () => {
      try { dataSocket?.close(); } catch { /* noop */ }
    });
    const msg = await claimed;
    if (msg.Error) throw new Error(msg.Error);
    const task = JSON.parse(msg.PostTask.payload);
    if (!state.sharedModels.includes(task.model)) throw new Error('La red solicitó un modelo que este worker no comparte');
    await setStatus({ lastTask: { auction_id: lease.auction_id, model: task.model || null, startedAt } });
    let sequence = 0;
    await withLocalExecutionSlot(async () => {
      for await (const event of adapterForModel(task.model).chat(task, { signal: controller.signal })) {
        send(dataSocket, { AiEvent: { auction_id: lease.auction_id, sequence: sequence++, ...event } });
        if (event.type === 'completed') result = event;
      }
    });
    if (!result) throw new Error('Missing completion');
  } catch (error) {
    result = { type: controller.signal.aborted ? 'cancelled' : 'failed', error: error.message };
    if (dataSocket?.readyState === WebSocket.OPEN) {
      try {
        send(dataSocket, { AiEvent: { auction_id: lease.auction_id, ...result } });
      } catch { /* el Architect ya se fue */ }
    }
  } finally {
    try { dataSocket?.close(); } catch { /* noop */ }
    const payload = JSON.stringify(result);
    // Liberar la reserva local antes de que el grid mande la próxima tarea.
    state.active = null;
    state.controller = null;
    try {
      send(state.socket, {
        SubmitSolution: {
          auction_id: lease.auction_id,
          mission_id: lease.metadata?.find(([key]) => key === 'mission_id')?.[1] || lease.auction_id,
          worker_id: state.workerId,
          result_hash: await sha256hex(payload),
          payload,
          client_owner_id: null,
          metadata: [],
        },
      });
    } catch (error) {
      console.error('submit:', error.message);
    }
    if (state.socket?.readyState === WebSocket.OPEN) {
      if (state.registrationDirty) refreshNetworkRegistration();
      await setStatus({ status: 'connected', lastTask: state.lastTask });
    }
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;
  (async () => {
    if (message.command === 'connect') {
      if (!state.sharedModels.length) throw new Error('Elegí al menos un modelo para aportar desde la web antes de conectarte');
      state.epoch += 1;
      state.workerId = message.workerId;
      state.wantConnection = true;
      state.autoConnect = true;
      state.reconnectDelay = RECONNECT_START_MS;
      try { state.socket?.close(); } catch { /* noop */ }
      await saveConfig({ workerId: state.workerId, autoConnect: true, ollamaUrl: state.ollamaUrl });
      await connect();
      sendResponse({ ok: true });
    } else if (message.command === 'disconnect') {
      state.epoch += 1;
      state.wantConnection = false;
      state.autoConnect = false;
      state.controller?.abort();
      try { state.socket?.close(); } catch { /* noop */ }
      state.socket = null;
      await saveConfig({ workerId: state.workerId, autoConnect: false, ollamaUrl: state.ollamaUrl });
      await setStatus({ status: 'stopped', lastError: null });
      sendResponse({ ok: true });
    } else if (message.command === 'get-state') {
      sendResponse({
        ok: true,
        state: {
          status: state.status,
          ollamaUrl: state.ollamaUrl,
          gridUrl: state.gridUrl,
          workerId: state.workerId,
          lastError: state.lastError,
          lastTask: state.lastTask,
          models: state.models,
          webModels: state.webModels,
          sharedModels: state.sharedModels,
        },
      });
    } else if (message.command === 'local-models') {
      const models = await discoverLocalModels();
      await refreshCapabilities();
      await publish();
      sendResponse({ ok: true, models, runningModels: await state.ollamaAdapter.runningModels(), ollamaUrl: state.ollamaUrl, workerId: state.workerId,
        sharedModels: state.sharedModels, workerStatus: state.status });
    } else if (message.command === 'local-share-models') {
      await selectSharedModels(message.payload?.modelIds);
      sendResponse({ ok: true, workerId: state.workerId, sharedModels: state.sharedModels, workerStatus: state.status });
    } else if (message.command === 'local-ollama-load') {
      const runningModels = await state.ollamaAdapter.setLoaded(message.payload?.modelId, true);
      await publish();
      sendResponse({ ok: true, runningModels });
    } else if (message.command === 'local-ollama-unload') {
      const runningModels = await state.ollamaAdapter.setLoaded(message.payload?.modelId, false);
      await publish();
      sendResponse({ ok: true, runningModels });
    } else if (message.command === 'configure-ollama') {
      const models = await discoverLocalModels(message.ollamaUrl);
      await refreshCapabilities();
      await publish();
      sendResponse({ ok: true, models, runningModels: await state.ollamaAdapter.runningModels(), ollamaUrl: state.ollamaUrl, sharedModels: state.sharedModels });
    } else if (message.command === 'local-chat') {
      if (typeof message.requestId !== 'string') throw new Error('Missing local request id');
      const controller = new AbortController();
      localControllers.set(message.requestId, controller);
      let text = '';
      let completed;
      try {
        await withLocalExecutionSlot(async () => {
          for await (const event of state.ollamaAdapter.chat(message.payload, { signal: controller.signal })) {
            if (event.type === 'delta') text += event.text || '';
            if (event.type === 'completed') completed = event;
          }
        });
        if (!completed) throw new Error('Local inference ended without completion');
        sendResponse({ ok: true, text, model: completed.model, usage: completed.usage, finish_reason: completed.finish_reason });
      } finally {
        localControllers.delete(message.requestId);
      }
    } else if (message.command === 'local-webllm-catalog') {
      sendResponse({ ok: true, ...(await state.webllmAdapter.catalog({ refreshCache: Boolean(message.payload?.refreshCache) })) });
    } else if (message.command === 'local-webllm-status') {
      sendResponse({ ok: true, ...(await state.webllmAdapter.catalog()) });
    } else if (message.command === 'local-webllm-load') {
      const result = await state.webllmAdapter.load(message.payload?.modelId);
      await refreshCapabilities();
      await publish();
      // Actualiza la capacidad del mismo worker sin activar la red si el usuario
      // no había elegido compartirla.
      refreshNetworkRegistration();
      sendResponse({ ok: true, ...result });
    } else if (message.command === 'local-webllm-unload') {
      const result = await state.webllmAdapter.unload();
      await refreshCapabilities();
      await publish();
      refreshNetworkRegistration();
      sendResponse({ ok: true, ...result });
    } else if (message.command === 'local-webllm-delete') {
      if (state.sharedModels.includes(message.payload?.modelId)) await selectSharedModels(state.sharedModels.filter(id => id !== message.payload?.modelId));
      const result = await state.webllmAdapter.delete(message.payload?.modelId);
      await refreshCapabilities();
      await publish();
      refreshNetworkRegistration();
      sendResponse({ ok: true, ...result });
    } else if (message.command === 'local-webllm-chat') {
      if (typeof message.requestId !== 'string') throw new Error('Missing local request id');
      const controller = new AbortController();
      localControllers.set(message.requestId, controller);
      let text = '';
      let completed;
      try {
        await withLocalExecutionSlot(async () => {
          for await (const event of state.webllmAdapter.chat(message.payload, { signal: controller.signal })) {
            if (event.type === 'delta') text += event.text || '';
            if (event.type === 'completed') completed = event;
          }
        });
        if (!completed) throw new Error('WebLLM terminó sin completar la respuesta');
        sendResponse({ ok: true, text, model: completed.model, usage: completed.usage, finish_reason: completed.finish_reason });
      } finally {
        localControllers.delete(message.requestId);
      }
    } else if (message.command === 'local-cancel' || message.command === 'local-webllm-cancel') {
      const targetRequestId = message.payload?.requestId;
      localControllers.get(targetRequestId)?.abort();
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: 'Unknown command' });
    }
  })().catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
  return true;
});

// Al (re)crearse el documento — instalación, reinicio del navegador o reclamo
// por memoria — retomar solo si el usuario había dejado auto-conexión activa.
(async () => {
  try {
    const { loxiWorkerConfig } = await storageGet('loxiWorkerConfig');
    state.sharedModels = Array.isArray(loxiWorkerConfig?.sharedModels)
      ? loxiWorkerConfig.sharedModels.filter(id => typeof id === 'string' && id)
      : typeof loxiWorkerConfig?.sharedModel === 'string' && loxiWorkerConfig.sharedModel ? [loxiWorkerConfig.sharedModel] : [];
    if (loxiWorkerConfig?.ollamaUrl) {
      state.ollamaUrl = normalizeOllamaUrl(loxiWorkerConfig.ollamaUrl);
      state.ollamaAdapter = new OllamaAdapter({ baseUrl: state.ollamaUrl, timeoutMs: 90_000 });
    }
    if (loxiWorkerConfig?.autoConnect && loxiWorkerConfig.workerId) {
      state.workerId = loxiWorkerConfig.workerId;
      state.wantConnection = true;
      state.autoConnect = true;
      await connect();
    } else {
      await publish();
    }
  } catch (error) {
    console.error('init:', error.message);
  }
})();
