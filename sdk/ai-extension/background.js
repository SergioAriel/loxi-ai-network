// Coordinador de ciclo de vida: el service worker NO computa (sin DOM ni WebGPU).
// Solo garantiza que el offscreen document exista y lo recrea si muere.
const OFFSCREEN_PATH = 'offscreen.html';
let creating = null;
let restarting = null;

const OLLAMA_ORIGIN_RULE_IDS = [91001, 91002];

async function setupOllamaOriginRules() {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: OLLAMA_ORIGIN_RULE_IDS,
    addRules: [
      {
        id: OLLAMA_ORIGIN_RULE_IDS[0],
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [
          { header: 'Origin', operation: 'set', value: 'http://127.0.0.1' },
        ] },
        condition: {
          regexFilter: '^http://127\\.0\\.0\\.1(?::[0-9]+)?/api/(show|chat|generate)$',
          initiatorDomains: [chrome.runtime.id],
          requestMethods: ['post'],
          resourceTypes: ['xmlhttprequest'],
        },
      },
      {
        id: OLLAMA_ORIGIN_RULE_IDS[1],
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [
          { header: 'Origin', operation: 'set', value: 'http://localhost' },
        ] },
        condition: {
          regexFilter: '^http://localhost(?::[0-9]+)?/api/(show|chat|generate)$',
          initiatorDomains: [chrome.runtime.id],
          requestMethods: ['post'],
          resourceTypes: ['xmlhttprequest'],
        },
      },
    ],
  });
}

async function setupOffscreenDocument() {
  await setupOllamaOriginRules();
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  if (existing.length > 0) return;
  if (creating) {
    await creating;
    return;
  }
  creating = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['WORKERS'],
    justification: 'Mantener la conexión con el grid Loxi y ejecutar inferencia local Ollama o WebLLM en segundo plano.',
  });
  try { await creating; } finally { creating = null; }
}

async function restartOffscreenDocument() {
  if (restarting) return restarting;
  restarting = (async () => {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
    });
    if (existing.length > 0) await chrome.offscreen.closeDocument();
    creating = null;
    await setupOffscreenDocument();
  })();
  try { await restarting; } finally { restarting = null; }
}

const wait = (milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds));

async function sendToOffscreen(message) {
  let lastError;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await setupOffscreenDocument();
    try {
      return await chrome.runtime.sendMessage({ target: 'offscreen', ...message });
    } catch (error) {
      lastError = error;
      const unavailable = /Receiving end does not exist|Could not establish connection/i.test(String(error?.message || error));
      if (!unavailable) throw error;
      // Chrome puede resolver createDocument() antes de ejecutar el script.
      // Si el receptor no aparece tras el primer tramo, recrearlo una vez.
      if (attempt === 9) await restartOffscreenDocument();
      await wait(100);
    }
  }
  throw lastError || new Error('El documento de cómputo de Loxi no inició');
}

chrome.runtime.onInstalled.addListener(() => {
  setupOffscreenDocument().catch((error) => console.error('offscreen:', error));
});
chrome.runtime.onStartup.addListener(() => {
  setupOffscreenDocument().catch((error) => console.error('offscreen:', error));
});

// El offscreen con razón WORKERS no tiene límite de vida, pero este chequeo
// por minuto lo recrea si el navegador lo reclamó bajo presión de memoria.
chrome.alarms.create('keepalive', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'keepalive') {
    setupOffscreenDocument().catch((error) => console.error('offscreen:', error));
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'background') return false;
  if (message.command === 'storage-get' || message.command === 'storage-set') {
    const operation = message.command === 'storage-get'
      ? chrome.storage.local.get(message.keys)
      : chrome.storage.local.set(message.values);
    operation.then(value => sendResponse({ ok: true, value }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.command === 'ensure-offscreen') {
    setupOffscreenDocument()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
    return true;
  }
  if (message.command === 'local-request') {
    const action = message.request.action;
    const resetsWebGPU = action === 'webllm-load' || action === 'webllm-unload' || action === 'webllm-delete';
    (resetsWebGPU ? restartOffscreenDocument() : setupOffscreenDocument())
      .then(() => sendToOffscreen({
        command: action === 'webllm-unload' ? 'local-webllm-status' : `local-${action}`,
        requestId: message.request.requestId, payload: message.request.payload }))
      .then(response => sendResponse(response))
      .catch(error => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  return false;
});
