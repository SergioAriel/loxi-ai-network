import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('offscreen uses runtime proxy without chrome.storage, including restart', async () => {
  const stored = {};
  let backgroundHandler, offscreenHandler;
  const listeners = { addListener() {} };
  const background = {
    storage: { local: {
      async get(key) { return { [key]: stored[key] }; },
      async set(values) { Object.assign(stored, values); },
    } },
    runtime: {
      getContexts: async () => [{}], getURL: p => p,
      onInstalled: listeners, onStartup: listeners,
      onMessage: { addListener(fn) { backgroundHandler = fn; } },
    },
    alarms: { create() {}, onAlarm: listeners },
  };
  vm.runInNewContext(await readFile(new URL('../background.js', import.meta.url), 'utf8'), { chrome: background, console });
  const runtime = {
    onMessage: { addListener(fn) { offscreenHandler = fn; } },
    sendMessage(message) {
      if (message.target === 'popup') return Promise.resolve();
      return new Promise(resolve => backgroundHandler(message, {}, resolve));
    },
  };
  class Adapter {
    async capabilities() { return ['ai.chat']; }
    async models() { return [{name:'test-model'}]; }
  }
  class Socket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor() { this.readyState = 1; queueMicrotask(() => this.onopen?.()); }
    send() {}
    close() { this.readyState = 3; this.onclose?.(); }
  }
  const code = (await readFile(new URL('../offscreen.js', import.meta.url), 'utf8')).replace(/^import .*;$/m, '');
  function launch() {
    // MV3 offscreen exposes runtime, deliberately no storage property.
    vm.runInNewContext(code, { chrome: { runtime }, OllamaAdapter: Adapter, WebSocket: Socket,
      navigator: {}, console, AbortController, setTimeout, crypto: globalThis.crypto, TextEncoder });
  }
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const command = message => new Promise(resolve => offscreenHandler({ target:'offscreen', ...message }, {}, resolve));
  launch(); await settle();
  assert.equal(stored.loxiWorker.status, 'idle');
  assert.equal((await command({command:'connect',gridUrl:'ws://127.0.0.1:3007',workerId:'ai-chrome'})).ok, true);
  await settle();
  assert.equal(stored.loxiWorker.status, 'connected');
  assert.equal(stored.loxiWorkerConfig.autoConnect, true);
  launch(); await settle();
  assert.equal(stored.loxiWorker.status, 'connected');
  assert.equal(stored.loxiWorker.workerId, 'ai-chrome');
  await command({command:'disconnect'});
  assert.equal(stored.loxiWorkerConfig.autoConnect, false);
  launch(); await settle();
  assert.equal(stored.loxiWorker.status, 'idle');
});
