// Coordinador de ciclo de vida: el service worker NO computa (sin DOM ni WebGPU).
// Solo garantiza que el offscreen document exista y lo recrea si muere.
const OFFSCREEN_PATH = 'offscreen.html';
let creating = null;

async function setupOffscreenDocument() {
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
    justification: 'Mantener la conexión con el grid Loxi y ejecutar inferencia Ollama en segundo plano.',
  });
  try { await creating; } finally { creating = null; }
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
  return false;
});
