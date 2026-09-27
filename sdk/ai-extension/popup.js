const el = (id) => document.getElementById(id);

function randomId() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return `ai-${Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function render(snapshot = {}) {
  const dot = document.querySelector('#status .dot');
  const text = el('statusText');
  const detail = el('detail');
  const labels = {
    idle: ['idle', 'Disponible para uso local'],
    connecting: ['busy', 'Conectando a la red…'],
    connected: ['ok', 'Aportando a la red'],
    working: ['busy', 'Procesando una tarea de la red…'],
    error: ['bad', 'Error'],
    stopped: ['idle', 'Uso local disponible; no compartido'],
  };
  const [cls, label] = labels[snapshot.status] || labels.idle;
  dot.className = `dot ${cls}`;
  text.textContent = snapshot.status === 'error' && snapshot.lastError ? snapshot.lastError : label;
  const lines = [];
  if (snapshot.workerId) lines.push(`worker: ${snapshot.workerId}`);
  if (snapshot.ollamaUrl) lines.push(`ollama: ${snapshot.ollamaUrl}`);
  if (snapshot.sharedModels?.length) lines.push(`aportados: ${snapshot.sharedModels.join(', ')}`);
  if (snapshot.models?.length) lines.push(`Ollama local: ${snapshot.models.join(', ')}`);
  if (snapshot.webModels?.length) lines.push(`WebLLM local: ${snapshot.webModels.join(', ')}`);
  if (snapshot.lastTask) lines.push(`última tarea: ${snapshot.lastTask.auction_id.slice(0, 8)}…`);
  detail.textContent = lines.join('\n');
  el('connect').disabled = snapshot.status === 'connected' || snapshot.status === 'working' || snapshot.status === 'connecting';
  el('disconnect').disabled = !el('connect').disabled;
}

async function refresh() {
  try {
    await chrome.runtime.sendMessage({ target: 'background', command: 'ensure-offscreen' });
  } catch { /* el background lo crea igual por alarma/instalación */ }
  const { loxiWorker, loxiWorkerConfig } = await chrome.storage.local.get(['loxiWorker', 'loxiWorkerConfig']);
  if (loxiWorkerConfig?.workerId && !el('workerId').value) el('workerId').value = loxiWorkerConfig.workerId;
  if (loxiWorkerConfig?.ollamaUrl) el('ollamaUrl').value = loxiWorkerConfig.ollamaUrl;
  if (!el('workerId').value) el('workerId').value = randomId();
  render(loxiWorker);
}

async function configureOllama() {
  await chrome.runtime.sendMessage({ target: 'background', command: 'ensure-offscreen' });
  const res = await chrome.runtime.sendMessage({
    target: 'offscreen',
    command: 'configure-ollama',
    ollamaUrl: el('ollamaUrl').value.trim(),
  });
  if (!res?.ok) throw new Error(res?.error || 'No se pudo detectar Ollama');
  el('ollamaUrl').value = res.ollamaUrl;
  await refresh();
  return res;
}

el('testOllama').onclick = async () => {
  el('testOllama').disabled = true;
  try {
    await configureOllama();
  } catch (error) {
    render({ status: 'error', lastError: String((error && error.message) || error) });
  } finally {
    el('testOllama').disabled = false;
  }
};

el('connect').onclick = async () => {
  const workerId = el('workerId').value.trim() || randomId();
  render({ status: 'connecting' });
  try {
    const res = await chrome.runtime.sendMessage({ target: 'offscreen', command: 'connect', workerId });
    if (!res?.ok) render({ status: 'error', lastError: res?.error || 'No se pudo conectar' });
  } catch (error) {
    render({ status: 'error', lastError: String((error && error.message) || error) });
  }
};

el('disconnect').onclick = async () => {
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', command: 'disconnect' });
  } catch (error) {
    render({ status: 'error', lastError: String((error && error.message) || error) });
  }
};

chrome.runtime.onMessage.addListener((message) => {
  if (message?.target === 'popup' && message.type === 'loxi-status') render(message);
});

refresh();
