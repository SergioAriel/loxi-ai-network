import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { AiArchitect, verifyTicket } from '../src/architect.mjs';
import { AiWorker, connect, send } from '../src/grid.mjs';
import { MockAdapter } from '../src/index.mjs';

class SlowMock extends MockAdapter {
  async *chat(task, { signal } = {}) {
    await delay(150, undefined, { signal });
    yield* super.chat(task, { signal });
  }
}
async function events(response) { return (await response.text()).trim().split('\n').map(JSON.parse); }
const input = { model: 'mock-local', messages: [{ role: 'user', content: 'Hola' }] };

test('real grid routes, streams, cancels and verifies tickets without models', { timeout: 20_000 }, async t => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const dir = await mkdtemp(join(tmpdir(), 'loxi-ai-test-'));
  const portServer = createServer();
  await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const binary = fileURLToPath(new URL('../../../protocol/target/debug/loxi-orchestrator', import.meta.url));
  const grid = spawn(binary, [], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, RSA_PRIVATE_KEY: privateKey, RSA_PUBLIC_KEY: publicKey,
    LOXI_PORT: String(port), LOXI_BIND_ADDRESS: '127.0.0.1', LOXI_STORE_PATH: join(dir, 'store'),
  } });
  let logs = '';
  grid.stdout.on('data', d => { logs = (logs + d).slice(-20000); });
  grid.stderr.on('data', d => { logs = (logs + d).slice(-20000); });
  let architect; const workers = [];
  t.after(async () => {
    await architect?.stop(); await Promise.all(workers.map(w => w.stop()));
    const exit = once(grid, 'exit'); grid.kill(); await exit; await rm(dir, { recursive: true, force: true });
  });
  const gridUrl = `ws://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { const ws = await connect(gridUrl); ws.close(); ready = true; break; } catch { await delay(30); }
  }
  assert.ok(ready, 'orchestrator started');
  architect = await new AiArchitect({ gridUrl, publicKey, port: 0, timeoutMs: 2000, recordsPath: join(dir, 'executions.ndjson') }).start();
  for (let i = 0; i < 2; i++) workers.push(await new AiWorker({ id: `mock-${i}`, gridUrl, adapter: new SlowMock() }).start());
  await delay(50);
  const url = `http://127.0.0.1:${architect.port}`;
  const chat = (body = input, signal, route = '/ai/chat') => fetch(`${url}${route}`,  { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });

  await t.test('public catalogue exposes models without leaking scheduler topology', async () => {
    const catalogue = await fetch(`${url}/ai/models`).then(response => response.json());
    assert.deepEqual(catalogue, { models: ['mock-local'], catalog: [
      { id: 'mock-local', providers: 2, available: 2, tools: true, structured: true },
    ] });
    assert.equal(JSON.stringify(catalogue).includes('mock-0'), false);
    assert.equal(JSON.stringify(catalogue).includes('worker_id'), false);
  });

  await t.test('two concurrent requests use different providers and complete', async () => {
    const results = await Promise.all([chat().then(events), chat().then(events)]);
    assert.notEqual(results[0].find(e => e.type === 'assigned').worker_id, results[1].find(e => e.type === 'assigned').worker_id);
    for (const result of results) {
      assert.equal(result.filter(e => e.type === 'delta').map(e => e.text).join(''), 'Respuesta simulada.');
      assert.equal(result.at(-1).type, 'completed');
    }
  });
  await t.test('execution receipts persist timing, usage and executor without prompts', async () => {
    const { executions } = await fetch(`${url}/ai/executions`).then(response => response.json());
    assert.equal(executions.length, 2);
    assert.ok(executions.every(record => record.worker_id && record.duration_ms >= 0));
    assert.ok(executions.every(record => !Object.hasOwn(record, 'messages') && !Object.hasOwn(record, 'prompt')));
  });
  await t.test('web.fetch is scheduled only on a matching distributed worker', async () => {
    const webAdapter = {
      async capabilities() { return ['web.fetch']; },
      async *chat(task) { yield { type: 'completed', text: `Fetched ${task.url}` }; },
    };
    const webWorker = await new AiWorker({ id: 'web-worker', gridUrl, adapter: webAdapter, requiredCapability: 'web.fetch' }).start();
    workers.push(webWorker);
    await delay(50);
    const result = await architect.executeWebFetch({ url: 'https://example.com/' });
    assert.equal(result.worker_id, 'web-worker');
    assert.equal(result.text, 'Fetched https://example.com/');
    await workers.pop().stop();
    await delay(50);
  });
  await t.test('web.search is scheduled only on a matching distributed worker', async () => {
    const searchAdapter = {
      async capabilities() { return ['web.search']; },
      async *chat(task) { yield { type: 'completed', text: JSON.stringify({ query: task.query, results: [] }) }; },
    };
    const searchWorker = await new AiWorker({ id: 'search-worker', gridUrl, adapter: searchAdapter, requiredCapability: 'web.search' }).start();
    workers.push(searchWorker);
    await delay(50);
    const result = await architect.executeWebSearch({ query: 'Loxi' });
    assert.equal(result.worker_id, 'search-worker');
    assert.match(result.text, /"query":"Loxi"/);
    await workers.pop().stop();
    await delay(50);
  });
  await t.test('forged ticket cannot access a queued prompt', async () => {
    const controller = new AbortController();
    const response = await chat({ ...input, model: 'missing' }, controller.signal);
    const reader = response.body.getReader();
    const { value } = await reader.read();
    const taskId = JSON.parse(new TextDecoder().decode(value).trim()).task_id;
    const ws = await connect(`ws://127.0.0.1:${architect.port}/ai/data`);
    const reply = once(ws, 'message');
    send(ws, { ClaimTask: { auction_id: taskId, ticket: 'forged.ticket.value' } });
    assert.ok(JSON.parse((await reply)[0]).Error); ws.close(); controller.abort();
    await delay(50);
    assert.equal(architect.tasks.size, 0);
    assert.throws(() => verifyTicket('a.b.c', publicKey, taskId));
  });
  await t.test('cancellation releases running capacity for the next request', async () => {
    const controller = new AbortController();
    const response = await chat(input, controller.signal);
    const reader = response.body.getReader();
    let text = '';
    while (!text.includes('assigned')) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort(); await delay(100);
    assert.equal(architect.tasks.size, 0);
    assert.equal((await events(await chat())).at(-1).type, 'completed');
  });
  await t.test('model tool calls distribute children and resume the main agent', async () => {
    const result = await events(await chat(input, undefined, '/ai/missions'));
    assert.equal(result[0].type, 'mission_started');
    assert.equal(result.at(-1).type, 'mission_completed');
    const specialists = result.filter(e => e.type === 'subtask' && e.status === 'completed' && e.step_id.startsWith('agent-'));
    assert.equal(specialists.length, 2);
    const assignments = result.filter(e => e.type === 'subtask' && e.status === 'assigned');
    assert.equal(new Set(assignments.map(e => e.task_id)).size, 4);
    assert.equal(new Set(assignments.filter(e => e.step_id.startsWith('agent-')).map(e => e.worker_id)).size, 2);
    const integratorIndex = result.findIndex(e => e.type === 'subtask' && e.step_id === 'main-1' && e.status === 'queued');
    assert.ok(specialists.every(e => result.indexOf(e) < integratorIndex));
    assert.equal(result.filter(e => e.type === 'delta').map(e => e.text).join(''), 'Respuesta simulada.');
  });
  await t.test('mission cancellation stops active and queued subtasks without integration', async () => {
    const controller = new AbortController();
    const response = await chat(input, controller.signal, '/ai/missions');
    const reader = response.body.getReader();
    let text = '';
    while (!text.includes('agent-1') || !text.includes('assigned')) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort(); await delay(250);
    assert.equal(architect.tasks.size, 0);
    assert.equal(architect.missions.size, 0);
    assert.equal((await events(await chat())).at(-1).type, 'completed');
  });
  await t.test('structured JSON decisions run through the real grid too', async () => {
    const result = await events(await chat({ ...input, delegation_mode: 'json' }, undefined, '/ai/missions'));
    assert.equal(result[0].mode, 'json');
    assert.equal(result.at(-1).type, 'mission_completed');
    assert.equal(result.at(-1).results.length, 2);
    assert.equal(result.at(-1).text, 'Respuesta simulada.');
  });
  await t.test('mission also completes sequentially with one provider', async () => {
    await workers.pop().stop(); await delay(100);
    const result = await events(await chat(input, undefined, '/ai/missions'));
    assert.equal(result.at(-1).type, 'mission_completed', JSON.stringify(result) + logs);
    const assignments = result.filter(e => e.type === 'subtask' && e.status === 'assigned');
    assert.equal(assignments.length, 4);
    assert.equal(new Set(assignments.map(e => e.worker_id)).size, 1);
  });
  await t.test('invalid input fails before scheduling', async () => {
    assert.equal((await chat({ ...input, max_output_tokens: -1 })).status, 400);
  });
});
