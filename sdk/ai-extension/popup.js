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
    idle: ['idle', 'Inactivo'],
    connecting: ['busy', 'Conectando…'],
    connected: ['ok', 'Conectado, esperando tareas'],
    working: ['busy', 'Ejecutando tarea…'],
    error: ['bad', 'Error'],
    stopped: ['idle', 'Detenido'],
  };
  const [cls, label] = labels[snapshot.status] || labels.idle;
  dot.className = `dot ${cls}`;
  text.textContent = snapshot.status === 'error' && snapshot.lastError ? snapshot.lastError : label;
  const lines = [];
  if (snapshot.workerId) lines.push(`worker: ${snapshot.workerId}`);
  if (snapshot.models?.length) lines.push(`modelos: ${snapshot.models.join(', ')}`);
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
  if (loxiWorkerConfig?.gridUrl && !el('gridUrl').value) el('gridUrl').value = loxiWorkerConfig.gridUrl;
  if (loxiWorkerConfig?.workerId && !el('workerId').value) el('workerId').value = loxiWorkerConfig.workerId;
  if (!el('workerId').value) el('workerId').value = randomId();
  render(loxiWorker);
}

el('connect').onclick = async () => {
  const gridUrl = el('gridUrl').value.trim();
  const workerId = el('workerId').value.trim() || randomId();
  if (!gridUrl) {
    render({ status: 'error', lastError: 'Falta la URL del grid (ws://…:3007)' });
    return;
  }
  render({ status: 'connecting' });
  try {
    await chrome.runtime.sendMessage({ target: 'background', command: 'ensure-offscreen' });
    const res = await chrome.runtime.sendMessage({ target: 'offscreen', command: 'connect', gridUrl, workerId });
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
