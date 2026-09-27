import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('offscreen uses runtime proxy without chrome.storage, including restart', async () => {
  const stored = {};
  let sessionRules;
  let backgroundHandler, offscreenHandler;
  let offscreenExists = true;
  let relaunchOffscreen;
  let webCached = false;
  let enrollmentStatus = 200;
  let enrollmentCalls = 0;
  let localActive = 0;
  let maxLocalActive = 0;
  const listeners = { addListener() {} };
  const background = {
    storage: { local: {
      async get(key) { return { [key]: stored[key] }; },
      async set(values) { Object.assign(stored, values); },
    } },
    runtime: {
      id: 'test-extension',
      getContexts: async () => offscreenExists ? [{}] : [], getURL: p => p,
      sendMessage(message) {
        if (!offscreenHandler) return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
        return new Promise(resolve => offscreenHandler(message, {}, resolve));
      },
      onInstalled: listeners, onStartup: listeners,
      onMessage: { addListener(fn) { backgroundHandler = fn; } },
    },
    offscreen: {
      async closeDocument() { offscreenExists = false; offscreenHandler = undefined; },
      async createDocument() { offscreenExists = true; setTimeout(() => relaunchOffscreen?.(), 20); },
    },
    declarativeNetRequest: {
      async updateSessionRules(rules) { sessionRules = rules; },
    },
    alarms: { create() {}, onAlarm: listeners },
  };
  vm.runInNewContext(await readFile(new URL('../background.js', import.meta.url), 'utf8'), { chrome: background, console, setTimeout });
  const runtime = {
    onMessage: { addListener(fn) { offscreenHandler = fn; } },
    sendMessage(message) {
      if (message.target === 'popup') return Promise.resolve();
      return new Promise(resolve => backgroundHandler(message, {}, resolve));
    },
  };
  class Adapter {
    constructor() { this.running = []; }
    async capabilities() { return ['ai.chat']; }
    async models() { return [{name:'test-model'}, {name:'second-model'}]; }
    async runningModels() { return this.running.map(name => ({ name })); }
    async setLoaded(modelId, loaded) {
      this.running = loaded ? [...new Set([...this.running, modelId])] : this.running.filter(name => name !== modelId);
      return this.runningModels();
    }
    async *chat(task) {
      localActive += 1; maxLocalActive = Math.max(maxLocalActive, localActive);
      try {
        await new Promise(resolve => setTimeout(resolve, 5));
        yield { type: 'delta', text: `local:${task.messages.at(-1).content}` };
        yield { type: 'completed', model: task.model, finish_reason: 'stop', usage: { input_tokens: 2, output_tokens: 3 } };
      } finally { localActive -= 1; }
    }
  }
  class BrowserAdapter {
    constructor() { this.loaded = false; }
    async catalog() {
      return { webgpu: true, shaderF16: true, loading: false, progress: { progress: this.loaded ? 1 : 0, text: this.loaded ? 'Modelo listo' : '' }, modelId: this.loaded ? 'web-model' : null,
        models: [{ id:'web-model', label:'Web model', description:'test', cached:webCached, loaded:this.loaded, supported:true, requiresShaderF16:false, vramMB:128 }] };
    }
    async cachedModels() { return webCached ? [{ id:'web-model' }] : []; }
    async load() { webCached = true; this.loaded = true; return this.catalog(); }
    async unload() { this.loaded = false; return this.catalog(); }
    async delete() { webCached = false; this.loaded = false; return this.catalog(); }
    async *chat(task) {
      localActive += 1; maxLocalActive = Math.max(maxLocalActive, localActive);
      try {
        await new Promise(resolve => setTimeout(resolve, 5));
        yield { type: 'delta', text: `web:${task.messages.at(-1).content}` };
        yield { type: 'completed', model: task.model, finish_reason: 'stop', usage: { input_tokens: 1, output_tokens: 2 } };
      } finally { localActive -= 1; }
    }
  }
  class Socket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor() { this.readyState = 1; queueMicrotask(() => this.onopen?.()); }
    send() {}
    close() { this.readyState = 3; this.onclose?.(); }
  }
  const fetch = async () => ({
    ok: (++enrollmentCalls, enrollmentStatus >= 200 && enrollmentStatus < 300),
    status: enrollmentStatus,
    async text() { return `HTTP ${enrollmentStatus}`; },
    async json() { return { grid_url: 'wss://loxi.example/ai/grid', worker_token: 'signed-token', worker_id: 'ai-chrome' }; },
  });
  const code = (await readFile(new URL('../offscreen.js', import.meta.url), 'utf8')).replace(/^import .*;$/gm, '');
  function launch() {
    // MV3 offscreen exposes runtime, deliberately no storage property.
    vm.runInNewContext(code, { chrome: { runtime }, OllamaAdapter: Adapter, WebLLMAdapter: BrowserAdapter, WebSocket: Socket, fetch,
      LOXI_CONFIG: { apiBase: 'https://loxi.example' },
      navigator: {}, console, AbortController, setTimeout, crypto: globalThis.crypto, TextEncoder, URL });
  }
  relaunchOffscreen = launch;
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const command = message => new Promise(resolve => offscreenHandler({ target:'offscreen', ...message }, {}, resolve));
  const localRequest = request => new Promise(resolve => backgroundHandler({ target:'background', command:'local-request', request }, {}, resolve));
  launch(); await settle();
  assert.equal(stored.loxiWorker.status, 'idle');
  assert.deepEqual(JSON.parse(JSON.stringify(await localRequest({ requestId:'models-1', action:'models' }))), {
    ok: true,
    models: [{ name:'test-model' }, { name:'second-model' }],
    runningModels: [],
    ollamaUrl: 'http://127.0.0.1:11434',
    workerId: null,
    sharedModels: [],
    workerStatus: 'idle',
  });
  assert.equal((await localRequest({ requestId:'web-catalog-1', action:'webllm-catalog' })).models[0].cached, false);
  const loaded = await localRequest({ requestId:'web-load-1', action:'webllm-load', payload:{ modelId:'web-model' } });
  assert.equal(loaded.models[0].cached, true);
  assert.equal(loaded.loading, false);
  assert.deepEqual(JSON.parse(JSON.stringify(await localRequest({
    requestId:'web-chat-1', action:'webllm-chat',
    payload: { model:'web-model', messages:[{ role:'user', content:'hola' }] },
  }))), {
    ok: true,
    text: 'web:hola',
    model: 'web-model',
    finish_reason: 'stop',
    usage: { input_tokens: 1, output_tokens: 2 },
  });
  await Promise.all([
    localRequest({ requestId:'parallel-local', action:'chat', payload:{ model:'test-model', messages:[{ role:'user', content:'uno' }] } }),
    localRequest({ requestId:'parallel-web', action:'webllm-chat', payload:{ model:'web-model', messages:[{ role:'user', content:'dos' }] } }),
  ]);
  assert.equal(maxLocalActive, 1, 'Ollama and WebLLM share one local execution slot');
  const unloaded = await localRequest({ requestId:'web-unload-1', action:'webllm-unload' });
  assert.equal(unloaded.models[0].loaded, false);
  assert.equal(unloaded.models[0].cached, true);
  const deleted = await localRequest({ requestId:'web-delete-1', action:'webllm-delete', payload:{ modelId:'web-model' } });
  assert.equal(deleted.models[0].loaded, false);
  assert.equal(deleted.models[0].cached, false);
  assert.deepEqual(JSON.parse(JSON.stringify(await command({ command:'configure-ollama', ollamaUrl:'http://127.0.0.1:22434' }))), {
    ok: true,
    models: [{ name:'test-model' }, { name:'second-model' }],
    runningModels: [],
    ollamaUrl: 'http://127.0.0.1:22434',
    sharedModels: [],
  });
  assert.equal(stored.loxiWorkerConfig.ollamaUrl, 'http://127.0.0.1:22434');
  assert.equal(sessionRules.addRules[0].condition.initiatorDomains[0], 'test-extension');
  assert.deepEqual(JSON.parse(JSON.stringify(await localRequest({
    requestId:'chat-1',
    action:'chat',
    payload: { model:'test-model', messages:[{ role:'user', content:'hola' }] },
  }))), {
    ok: true,
    text: 'local:hola',
    model: 'test-model',
    finish_reason: 'stop',
    usage: { input_tokens: 2, output_tokens: 3 },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await localRequest({ requestId:'load-1', action:'ollama-load', payload:{ modelId:'test-model' } }))), {
    ok: true,
    runningModels: [{ name:'test-model' }],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await localRequest({ requestId:'load-2', action:'ollama-load', payload:{ modelId:'second-model' } }))).runningModels, [{ name:'test-model' }, { name:'second-model' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(await localRequest({ requestId:'unload-1', action:'ollama-unload', payload:{ modelId:'test-model' } }))), {
    ok: true,
    runningModels: [{ name:'second-model' }],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await localRequest({ requestId:'share-1', action:'share-models', payload:{ modelIds:['test-model','second-model'] } }))), {
    ok: true,
    workerId: null,
    sharedModels: ['test-model','second-model'],
    workerStatus: 'idle',
  });
  assert.equal((await command({command:'connect',workerId:'ai-chrome'})).ok, true);
  await settle();
  assert.equal(stored.loxiWorker.status, 'connected');
  assert.equal(stored.loxiWorkerConfig.autoConnect, true);
  assert.deepEqual(JSON.parse(JSON.stringify(stored.loxiWorkerConfig.sharedModels)), ['test-model','second-model']);
  launch(); await settle();
  assert.equal(stored.loxiWorker.status, 'connected');
  assert.equal(stored.loxiWorker.workerId, 'ai-chrome');
  await command({command:'disconnect'});
  assert.equal(stored.loxiWorkerConfig.autoConnect, false);
  launch(); await settle();
  assert.equal(stored.loxiWorker.status, 'idle');
  enrollmentStatus = 403;
  const callsBefore403 = enrollmentCalls;
  assert.equal((await command({command:'connect',workerId:'ai-chrome'})).ok, true);
  await settle();
  assert.equal(stored.loxiWorker.status, 'error');
  assert.equal(stored.loxiWorkerConfig.autoConnect, false);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(enrollmentCalls, callsBefore403 + 1, 'non-retryable enrollment errors do not reconnect');
});
