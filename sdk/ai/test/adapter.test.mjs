import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chatRequirement, MockAdapter, OllamaAdapter } from '../src/index.mjs';

async function server(t, handler) {
  const http = createServer(handler);
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { http.close(resolve); http.closeAllConnections(); }));
  return `http://127.0.0.1:${http.address().port}`;
}
async function collect(iterable) {
  const values = [];
  for await (const value of iterable) values.push(value);
  return values;
}
const task = { model: 'tiny:test', messages: [{ role: 'user', content: 'Hola' }], max_output_tokens: 32 };

test('model is a mandatory capability, not a cache affinity', () => {
  const req = chatRequirement('one', task.model);
  assert.deepEqual(req.required_capabilities, ['ai.chat', 'ai.model:tiny:test']);
  assert.deepEqual(req.affinities, []);
  assert.equal(req.use_gpu, false);
});

test('mock works with no inference runtime', async () => {
  const events = await collect(new MockAdapter().chat({ ...task, model: 'mock-local' }));
  assert.equal(events.filter(e => e.type === 'delta').map(e => e.text).join(''), 'Respuesta simulada.');
  assert.equal(events.at(-1).type, 'completed');
});

test('discovers installed models and parses fragmented streaming responses', async t => {
  let body;
  const baseUrl = await server(t, async (req, res) => {
    if (req.url === '/api/show') return res.end('{"capabilities":["completion"]}');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: task.model, digest: 'test-digest' }] }));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = JSON.parse(Buffer.concat(chunks));
    res.write('{"message":{"content":"Ho');
    res.write('la"},"done":false}\n');
    res.end('{"done":true,"prompt_eval_count":5,"eval_count":2}');
  });
  const adapter = new OllamaAdapter({ baseUrl });
  assert.deepEqual(await adapter.capabilities(), ['ai.chat', `ai.model:${task.model}`, `ai.json:${task.model}`]);
  const events = await collect(adapter.chat(task));
  assert.equal(events[0].text, 'Hola');
  assert.deepEqual(events[1].usage, { input_tokens: 5, output_tokens: 2 });
  assert.equal(body.options.num_predict, 32);
  assert.equal(adapter.busy, false);
});

test('does not run a missing model or download it', async t => {
  let calls = 0;
  const baseUrl = await server(t, (_req, res) => { calls++; res.end('{"models":[]}'); });
  const adapter = new OllamaAdapter({ baseUrl });
  await assert.rejects(collect(adapter.chat(task)), /not installed/);
  assert.equal(calls, 1);
  assert.equal(adapter.busy, false);
});

test('broken stream is an error and releases the slot', async t => {
  const baseUrl = await server(t, (req, res) => {
    if (req.url === '/api/show') return res.end('{"capabilities":["completion"]}');
    res.end(req.url === '/api/tags' ? JSON.stringify({ models: [{ name: task.model }] }) : '{"message":{"content":"partial"}}\n');
  });
  const adapter = new OllamaAdapter({ baseUrl });
  await assert.rejects(collect(adapter.chat(task)), /without completion/);
  assert.equal(adapter.busy, false);
});

test('cancellation releases the slot and concurrent inference is rejected', async t => {
  let started;
  const start = new Promise(resolve => { started = resolve; });
  const baseUrl = await server(t, (req, res) => {
    if (req.url === '/api/show') return res.end('{"capabilities":["completion"]}');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: task.model }] }));
    res.writeHead(200); res.flushHeaders(); started();
  });
  const adapter = new OllamaAdapter({ baseUrl });
  const controller = new AbortController();
  const running = collect(adapter.chat(task, { signal: controller.signal }));
  const rejected = assert.rejects(running, { name: 'AbortError' });
  await start;
  await assert.rejects(collect(adapter.chat(task)), /busy/);
  controller.abort();
  await rejected;
  assert.equal(adapter.busy, false);
});

 test('embedding models and cloud aliases are not advertised as local chat', async t => {
  const baseUrl = await server(t, async (req, res) => {
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'embed' }, { name: 'cloud' }] }));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model } = JSON.parse(Buffer.concat(chunks));
    res.end(JSON.stringify(model === 'embed' ? { capabilities: ['embedding'] } : { capabilities: ['completion'], remote_host: 'cloud' }));
  });
  assert.deepEqual(await new OllamaAdapter({ baseUrl }).capabilities(), []);
});

test('Ollama adapter forwards tool history and captures streamed calls', async t => {
  let body;
  const call = { function: { name: 'delegate_task', arguments: { objective: 'test' } } };
  const baseUrl = await server(t, async (req, res) => {
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: task.model }] }));
    if (req.url === '/api/show') return res.end('{"capabilities":["completion","tools"]}');
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    body = JSON.parse(Buffer.concat(chunks));
    res.end(JSON.stringify({ message: { tool_calls: [call] }, done: false })+'\n'+JSON.stringify({ done: true })+'\n');
  });
  const adapter = new OllamaAdapter({ baseUrl });
  const tools = [{ type: 'function', function: { name: 'delegate_task', parameters: { type: 'object' } } }];
  const events = await collect(adapter.chat({ ...task, tools, messages: [...task.messages, { role: 'assistant', tool_calls: [call] }, { role: 'tool', tool_name: 'delegate_task', content: 'result' }] }));
  assert.deepEqual(body.tools, tools); assert.equal(body.messages.at(-1).role, 'tool');
  assert.deepEqual(events.at(-1).tool_calls, [call]);
});

test('structured schema is passed to a model without native tools', async t => {
  let body;
  const baseUrl = await server(t, async (req, res) => {
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: task.model }] }));
    if (req.url === '/api/show') return res.end('{"capabilities":["completion"]}');
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    body = JSON.parse(Buffer.concat(chunks));
    res.end('{"done":true,"message":{"content":"{}"}}\n');
  });
  const format = { type: 'object' };
  await collect(new OllamaAdapter({ baseUrl }).chat({ ...task, format }));
  assert.deepEqual(body.format, format); assert.equal(body.tools, undefined);
});
