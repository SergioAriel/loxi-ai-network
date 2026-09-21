import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { runMission } from '../orchestration/supervisor.mjs';
import { LoxiChatModel, toWorkerMessages } from '../orchestration/loxi-chat-model.mjs';

const input = { model: 'local', messages: [{ role: 'user', content: 'Pedido libre del usuario' }], max_output_tokens: 128 };
const offers = [{ model: 'local', tools: true, structured: true, capabilities: ['ai.chat'] }];
const request = (id, objective) => ({ id, function: { name: 'spawn_agent', arguments: { objective } } });
function fixture(handler) {
  const calls = [], events = [];
  const architect = {
    executeTask(task, options) { calls.push({ task, ...options }); return handler(task, options); },
    executeWebFetch(task, options) { calls.push({ task, kind: 'web_fetch', ...options }); return handler(task, options); },
    executeWebSearch(task, options) { calls.push({ task, kind: 'web_search', ...options }); return handler(task, options); },
  };
  return { calls, events, run: extra => runMission({ architect, input, offers, emit: event => events.push(event), ...extra }) };
}
for (const protocol of ['tools', 'json']) {
  test(`${protocol}: preserves the full conversation through two delegation rounds`, async () => {
    const f = fixture(async (task, { stepId }) => {
      if (stepId.startsWith('agent')) return { text: `Resultado ${stepId}` };
      if (stepId === 'main-0') return protocol === 'tools'
        ? { text: 'Mi primer análisis', tool_calls: [request('first', 'Primer trabajo independiente')] }
        : { text: JSON.stringify({ answer: 'Mi primer análisis', tasks: [{ objective: 'Primer trabajo independiente' }] }) };
      if (stepId === 'main-1') return protocol === 'tools'
        ? { text: 'Necesito profundizar', tool_calls: [request('second', 'Profundizar el primer resultado')] }
        : { text: JSON.stringify({ answer: 'Necesito profundizar', tasks: [{ objective: 'Profundizar el primer resultado' }] }) };
      const previous = f.calls.find(call => call.stepId === 'main-1').task.messages;
      assert.deepEqual(task.messages.slice(0, previous.length), previous);
      assert.ok(task.messages.some(message => message.content.includes('Mi primer análisis')));
      assert.ok(task.messages.some(message => message.content.includes('Resultado agent-1')));
      assert.ok(task.messages.some(message => message.content.includes('Resultado agent-2')));
      if (protocol === 'tools') assert.deepEqual(task.messages.filter(message => message.role === 'tool').map(message => message.tool_call_id), ['first', 'second']);
      return { text: protocol === 'tools' ? 'Síntesis concreta' : JSON.stringify({ answer: 'Síntesis concreta', tasks: [] }) };
    });
    const final = await f.run({ input: { ...input, delegation_mode: protocol } });
    assert.equal(final.text, 'Síntesis concreta');
    assert.equal(f.events.at(-1).orchestrator, 'langgraph');
  });
}
test('ToolNode runs the model-selected number of agents concurrently and joins before synthesis', async () => {
  for (const count of [1, 3]) {
    let started = 0, finished = 0;
    let release;
    const allStarted = new Promise(resolve => { release = resolve; });
    const f = fixture(async (task, { stepId }) => {
      if (stepId === 'main-0') return { text: '', tool_calls: Array.from({ length: count }, (_, i) => request(`call-${i}`, `Trabajo libre ${i}`)) };
      if (stepId.startsWith('agent')) {
        if (++started === count) release();
        await allStarted;
        finished++;
        return { text: task.messages.at(-1).content };
      }
      assert.equal(finished, count);
      assert.equal(task.messages.filter(message => message.role === 'tool').length, count);
      return { text: 'Respuesta que reúne los resultados' };
    });
    await f.run();
    assert.equal(f.events.at(-1).results.length, count);
    assert.equal(f.calls.filter(call => call.stepId.startsWith('agent')).length, count);
  }
});
test('mixed valid/invalid batch rejects atomically; repaired history has no dangling native call', async () => {
  const f = fixture(async (task, { stepId }) => {
    if (stepId === 'main-0') return { text: '', tool_calls: [request('valid', 'Trabajo válido'), { id: 'invalid', function: { name: 'shell', arguments: {} } }] };
    assert.equal(f.calls.filter(call => call.stepId.startsWith('agent')).length, 0);
    assert.ok(!task.messages.some(message => message.tool_calls?.length));
    return { text: 'Respuesta directa con el error explicado' };
  });
  await f.run();
  assert.equal(f.events.filter(event => event.type === 'delegation_rejected').length, 1);
});
test('reused native call ID is rejected rather than silently skipped by ToolNode', async () => {
  const f = fixture(async (_task, { stepId }) => {
    if (stepId.startsWith('agent')) return { text: 'Resultado' };
    if (stepId === 'main-0' || stepId === 'main-1') return { text: '', tool_calls: [request('same-id', stepId === 'main-0' ? 'Primero' : 'Segundo')] };
    return { text: 'Síntesis del resultado realmente ejecutado' };
  });
  await f.run();
  assert.equal(f.calls.filter(call => call.stepId.startsWith('agent')).length, 1);
  assert.ok(f.events.some(event => event.type === 'delegation_rejected' && event.error.includes('already used')));
});
test('cancellation aborts all active child leases and never calls synthesis', async () => {
  const controller = new AbortController();
  let started = 0;
  const f = fixture(async (_task, { stepId, signal }) => {
    if (stepId === 'main-0') return { text: '', tool_calls: [request('a', 'A'), request('b', 'B')] };
    assert.ok(stepId.startsWith('agent'));
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Error('Cancelled')), { once: true });
      if (++started === 2) controller.abort();
    });
  });
  await assert.rejects(f.run({ signal: controller.signal }));
  assert.equal(f.events.at(-1).type, 'mission_cancelled');
  assert.ok(!f.calls.some(call => call.stepId === 'main-1'));
  assert.equal(f.events.filter(event => event.type === 'agent_finished' && event.status === 'cancelled').length, 2);
});
test('LoxiChatModel projects JSON tool/result messages without changing canonical messages', async () => {
  const messages = [new HumanMessage('Usuario'), new AIMessage({ content: 'Plan', tool_calls: [{ id: 'id', name: 'spawn_agent', args: { objective: 'Trabajo' }, type: 'tool_call' }] }),
    new ToolMessage({ content: '{"text":"Respuesta del agente"}', name: 'spawn_agent', tool_call_id: 'id' })];
  const json = toWorkerMessages(messages, 'json');
  assert.deepEqual(JSON.parse(json[1].content), { answer: 'Plan', tasks: [{ objective: 'Trabajo' }] });
  assert.equal(json[2].role, 'user');
  assert.ok(json[2].content.startsWith('Tool results:'));
  const native = toWorkerMessages(messages, 'tools');
  assert.equal(native[1].tool_calls[0].id, native[2].tool_call_id);
  let executions = 0;
  const model = new LoxiChatModel({ model: 'local', execute: async (_step, _name, task) => { executions++; assert.deepEqual(task.messages, native); return { text: 'Final', worker_id: 'network-worker' }; } });
  const result = await model.invoke(messages);
  assert.equal(executions, 1);
  assert.equal(result.response_metadata.loxi.worker_id, 'network-worker');
});

test('plain truncated text remains usable while truncated structured decisions are rejected', async () => {
  const model = new LoxiChatModel({ model: 'local', offers,
    execute: async () => ({ text: 'Respuesta parcial útil', finish_reason: 'length', tool_calls: [] }) });
  const plain = await model.invoke([new HumanMessage('Explicá')]);
  assert.equal(plain.content, 'Respuesta parcial útil');
  assert.equal(plain.response_metadata.loxi.truncated, true);
  await assert.rejects(model.invoke([new HumanMessage('Decidí')], { decisionSchema: { type: 'object' } }), /output budget/);
});

test('web_fetch runs through Architect and its result returns to the principal', async () => {
  const f = fixture(async (task, { stepId }) => {
    if (stepId === 'main-0') return { text: '', tool_calls: [{ id: 'fetch-1', function: { name: 'web_fetch', arguments: { url: 'https://example.com/' } } }] };
    if (stepId === 'web-1') return { text: '# Example Domain', worker_id: 'web-network-worker' };
    assert.ok(task.messages.some(message => message.role === 'tool' && message.content.includes('# Example Domain')));
    return { text: 'La página fue inspeccionada por el worker web.' };
  });
  const final = await f.run({ capabilities: ['web.fetch'] });
  assert.equal(final.text, 'La página fue inspeccionada por el worker web.');
  assert.equal(f.calls.find(call => call.stepId === 'web-1').kind, 'web_fetch');
  assert.equal(f.events.at(-1).tool_results[0].worker_id, 'web-network-worker');
});

test('JSON fallback can request web_fetch and then synthesize its result', async () => {
  const f = fixture(async (task, { stepId }) => {
    if (stepId === 'main-0') return { text: JSON.stringify({ answer: '', tasks: [], web_fetches: [{ url: 'https://example.com/' }] }) };
    if (stepId === 'web-1') return { text: 'Contenido web' };
    assert.ok(task.messages.some(message => message.content.includes('Contenido web')));
    return { text: JSON.stringify({ answer: 'Síntesis web', tasks: [], web_fetches: [] }) };
  });
  const final = await f.run({ input: { ...input, delegation_mode: 'json' }, capabilities: ['web.fetch'] });
  assert.equal(final.text, 'Síntesis web');
});

test('web_search discovers sources through Architect before principal synthesis', async () => {
  const f = fixture(async (task, { stepId }) => {
    if (stepId === 'main-0') return { text: '', tool_calls: [{ id: 'search-1', function: { name: 'web_search', arguments: { query: 'Loxi distributed AI' } } }] };
    if (stepId === 'search-1') return { text: JSON.stringify({ results: [{ title: 'Loxi', url: 'https://example.com/loxi', snippet: 'Distributed agents' }] }), worker_id: 'search-network-worker' };
    assert.ok(task.messages.some(message => message.role === 'tool' && message.content.includes('https://example.com/loxi')));
    return { text: 'Encontré una fuente mediante búsqueda real.' };
  });
  const final = await f.run({ capabilities: ['web.search'] });
  assert.equal(final.text, 'Encontré una fuente mediante búsqueda real.');
  assert.equal(f.calls.find(call => call.stepId === 'search-1').kind, 'web_search');
  assert.equal(f.events.at(-1).tool_results[0].worker_id, 'search-network-worker');
});

test('JSON-only provider receives schema descriptions as well as the generation constraint', async () => {
  const f = fixture(async (task, { stepId }) => {
    assert.equal(stepId, 'main-0');
    const contract = task.messages.find(message => message.content.startsWith('Contrato de salida JSON:'));
    assert.ok(contract);
    const visibleSchema = JSON.parse(contract.content.slice('Contrato de salida JSON:\n'.length));
    assert.deepEqual(visibleSchema, task.format);
    assert.ok(visibleSchema.properties.tasks.items.properties.objective.description);
    return { text: JSON.stringify({ answer: 'Respuesta directa', tasks: [] }) };
  });
  await f.run({ input: { ...input, delegation_mode: 'json' } });
});
