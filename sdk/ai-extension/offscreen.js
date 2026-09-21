// Worker Loxi en documento oculto: sin pestañas, sin DOM visible.
// Port de sdk/ai/src/grid.mjs (AiWorker) + reconexión automática + reporte de estado.
// Habla el mismo protocolo JSON: RegisterNode / LeaseAssignment / ClaimTask /
// PostTask / AiEvent / SubmitSolution / CancelTask.
import { OllamaAdapter } from './ollama.js';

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

const state = {
  socket: null,
  epoch: 0,
  adapter: new OllamaAdapter({ timeoutMs: 90_000 }),
  gridUrl: null,
  workerId: null,
  capabilities: [],
  models: [],
  active: null,
  controller: null,
  wantConnection: false,
  autoConnect: false,
  reconnectDelay: RECONNECT_START_MS,
  status: 'idle', // idle | connecting | connected | working | error | stopped
  lastError: null,
  lastTask: null,
};

async function publish() {
  const snapshot = {
    status: state.status,
    gridUrl: state.gridUrl,
    workerId: state.workerId,
    lastError: state.lastError,
    lastTask: state.lastTask,
    models: state.models,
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
    // Ollama gestiona la GPU nativa; el worker web no usa WebGPU en esta v1.
    is_webgpu_enabled: false,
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
  let capabilities;
  try {
    capabilities = await state.adapter.capabilities();
  } catch (error) {
    if (epoch !== state.epoch) return;
    await setStatus({ status: 'error', lastError: `Ollama no disponible en 127.0.0.1:11434 (${error.message})` });
    scheduleReconnect();
    return;
  }
  if (epoch !== state.epoch) return;
  if (!capabilities.includes('ai.chat')) {
    await setStatus({ status: 'error', lastError: 'Ollama responde pero no tiene modelos de chat instalados (ollama pull <modelo>)' });
    scheduleReconnect();
    return;
  }
  state.capabilities = capabilities;
  let models = [];
  try {
    models = (await state.adapter.models()).map((m) => m.name);
  } catch {
    models = [];
  }
  await setStatus({ models });

  const socket = new WebSocket(state.gridUrl);
  state.socket = socket;
  socket.onopen = () => {
    if (epoch !== state.epoch) {
      try { socket.close(); } catch { /* noop */ }
      return;
    }
    try {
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
    await setStatus({ lastTask: { auction_id: lease.auction_id, model: task.model || null, startedAt } });
    let sequence = 0;
    for await (const event of state.adapter.chat(task, { signal: controller.signal })) {
      send(dataSocket, { AiEvent: { auction_id: lease.auction_id, sequence: sequence++, ...event } });
      if (event.type === 'completed') result = event;
    }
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
      await setStatus({ status: 'connected', lastTask: state.lastTask });
    }
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;
  (async () => {
    if (message.command === 'connect') {
      state.epoch += 1;
      state.gridUrl = message.gridUrl;
      state.workerId = message.workerId;
      state.wantConnection = true;
      state.autoConnect = true;
      state.reconnectDelay = RECONNECT_START_MS;
      try { state.socket?.close(); } catch { /* noop */ }
      await storageSet({ loxiWorkerConfig: { gridUrl: state.gridUrl, workerId: state.workerId, autoConnect: true } });
      await connect();
      sendResponse({ ok: true });
    } else if (message.command === 'disconnect') {
      state.epoch += 1;
      state.wantConnection = false;
      state.autoConnect = false;
      state.controller?.abort();
      try { state.socket?.close(); } catch { /* noop */ }
      state.socket = null;
      await storageSet({ loxiWorkerConfig: { gridUrl: state.gridUrl, workerId: state.workerId, autoConnect: false } });
      await setStatus({ status: 'stopped', lastError: null });
      sendResponse({ ok: true });
    } else if (message.command === 'get-state') {
      sendResponse({
        ok: true,
        state: {
          status: state.status,
          gridUrl: state.gridUrl,
          workerId: state.workerId,
          lastError: state.lastError,
          lastTask: state.lastTask,
          models: state.models,
        },
      });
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
    if (loxiWorkerConfig?.autoConnect && loxiWorkerConfig.gridUrl && loxiWorkerConfig.workerId) {
      state.gridUrl = loxiWorkerConfig.gridUrl;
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
