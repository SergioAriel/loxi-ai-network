const LOXI_PRESENCE_SOURCE = 'loxi-ai-worker-extension';

function announcePresence() {
  window.postMessage({
    source: LOXI_PRESENCE_SOURCE,
    type: 'LOXI_EXTENSION_READY',
    version: chrome.runtime.getManifest().version,
  }, window.location.origin);
}

window.addEventListener('message', event => {
  if (event.source !== window || event.data?.source !== 'loxi-ai-web') return;
  if (event.data?.type === 'LOXI_EXTENSION_PING') {
    announcePresence();
    return;
  }
  if (event.data?.type !== 'LOXI_LOCAL_REQUEST') return;
  const { requestId, action, payload } = event.data;
  if (typeof requestId !== 'string' || ![
    'models', 'chat', 'cancel', 'share-models', 'ollama-load', 'ollama-unload',
    'webllm-catalog', 'webllm-status', 'webllm-load', 'webllm-unload', 'webllm-delete', 'webllm-chat', 'webllm-cancel',
  ].includes(action)) return;
  chrome.runtime.sendMessage({
    target: 'background',
    command: 'local-request',
    request: { requestId, action, payload },
  }).then(response => {
    window.postMessage({ source: LOXI_PRESENCE_SOURCE, type: 'LOXI_LOCAL_RESPONSE', requestId, response }, window.location.origin);
  }).catch(error => {
    window.postMessage({ source: LOXI_PRESENCE_SOURCE, type: 'LOXI_LOCAL_RESPONSE', requestId,
      response: { ok: false, error: String(error?.message || error) } }, window.location.origin);
  });
});

announcePresence();
