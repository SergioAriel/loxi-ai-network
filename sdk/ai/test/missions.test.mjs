import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { runMission, parseDecision, validateDelegation } from '../src/missions.mjs';
const input = { model: 'primary', messages: [{ role: 'user', content: 'Evaluá un servicio entre vecinos.' }], max_output_tokens: 128 };
const offers = [
  { model: 'primary', tools: true, structured: true, capabilities: ['ai.chat'] },
  { model: 'other', tools: false, structured: true, capabilities: ['ai.chat'] },
];
const args = { objective: 'Revisar costos', context: 'Datos pertinentes', model: 'other', required_capabilities: ['ai.chat'] };
const call = { function: { name: 'delegate_task', arguments: args } };
function fixture(handler) {
  const calls=[], emitted=[];
  const architect={ async executeTask(task, options) { calls.push({ task, ...options }); return handler(task, options); } };
  return { calls, emitted, run: (extra={}) => runMission({ architect, input, offers, emit:e=>emitted.push(e), ...extra }) };
}
test('native model requests another model and receives its result as a tool message', async () => {
  const f=fixture(async (_task,{stepId}) => stepId==='main-0' ? { text:'',tool_calls:[call] } : { text:stepId==='agent-1'?'Costo estimado':'Respuesta final',tool_calls:[] });
  await f.run();
  assert.deepEqual(f.calls.map(c=>c.task.model),['primary','other','primary']);
  assert.equal(f.calls[1].task.tools,undefined);
  assert.ok(f.calls[1].task.messages.some(m=>m.content.includes('Datos pertinentes')));
  assert.ok(f.calls[2].task.messages.some(m=>m.role==='tool'&&m.content.includes('Costo estimado')));
  assert.equal(f.emitted.at(-1).type,'mission_completed');
});
test('model without tools uses JSON decisions and can answer without delegation',async()=>{
  const f=fixture(async task=> { assert.ok(task.format); assert.equal(task.tools,undefined); return {text:JSON.stringify({action:'final',answer:'Respuesta directa',tasks:[]})}; });
  await f.run({offers:offers.map(o=>({...o,tools:false}))});
  assert.equal(f.calls.length,1); assert.equal(f.emitted.at(-1).mode,'json');
});
test('JSON delegation receives child data and then returns a final answer',async()=>{
  const f=fixture(async(_task,{stepId})=>({text:stepId==='main-0'?JSON.stringify({action:'delegate',answer:'',tasks:[args]}):stepId==='agent-1'?'Datos del agente':JSON.stringify({action:'final',answer:'Conclusión',tasks:[]})}));
  await f.run({input:{...input,delegation_mode:'json'}});
  assert.ok(f.calls[2].task.messages.some(m=>m.content?.includes('Datos del agente')));
  assert.equal(f.emitted.at(-1).text,'Conclusión');
});
test('malformed JSON, unknown models and incompatible requirements are rejected',()=>{
  assert.throws(()=>parseDecision('not json',offers),/JSON/);
  assert.throws(()=>validateDelegation({...args,model:'missing'},offers),/No offered/);
  assert.throws(()=>validateDelegation({...args,required_capabilities:['vision']},offers),/No offered/);
  assert.throws(()=>validateDelegation({...args,url:'https://example.com'},offers),/Invalid/);
  assert.throws(()=>parseDecision(JSON.stringify({action:'final',answer:'ok',tasks:[args]}),offers),/Invalid final/);
});
test('invalid tools dispatch no child',async()=>{
  const f=fixture(async()=>({text:'',tool_calls:[{function:{name:'shell',arguments:{}}}]}));
  await assert.rejects(f.run(),/Unknown tool/);assert.equal(f.calls.length,2);
});
test('child failure returns to principal without losing a successful sibling',async()=>{
  const f=fixture(async(_task,{stepId})=>{
    if(stepId==='main-0')return {text:'',tool_calls:[call,call]};
    if(stepId==='agent-1')throw Error('Provider failed');
    if(stepId==='agent-2')return {text:'Sibling result'};
    assert.ok(_task.messages.some(m=>m.content.includes('Provider failed')));
    assert.ok(_task.messages.some(m=>m.content.includes('Sibling result')));
    return {text:'Partial answer with failure explained'};
  });
  await f.run();
  assert.deepEqual(f.emitted.at(-1).results.map(r=>r.status),['failed','completed']);
});
test('repeated delegation is bounded and cannot create recursive children',async()=>{
  const f=fixture(async(_task,{stepId})=>stepId.startsWith('main')?{text:'',tool_calls:[call,call,call]}:{text:'Resultado'});
  await assert.rejects(f.run(),/budget exceeded/);
  assert.equal(f.calls.filter(c=>c.stepId.startsWith('agent')).length,3); // same-round calls stay independent; later completed requests are reused
});

test('automatic mode retries an empty native decision with JSON once',async()=>{
  const f=fixture(async(_task,{stepId})=>stepId==='main-0'?{text:'',tool_calls:[]}:{text:JSON.stringify({action:'final',answer:'Respuesta alternativa',tasks:[]})});
  await f.run();
  assert.ok(f.calls[0].task.tools);assert.ok(f.calls[1].task.format);
  assert.equal(f.emitted.filter(e=>e.type==='protocol_changed').length,1);
  assert.equal(f.emitted.at(-1).text,'Respuesta alternativa');
});

test('agent inherits no global prompt unless principal explicitly selects a source', async () => {
  const f=fixture(async (_task,{stepId}) => stepId==='main-0' ? {text:'',tool_calls:[call]} : {text:'Final'});
  await f.run();
  assert.ok(!f.calls[1].task.messages.some(m=>m.content.includes(input.messages[0].content)));
  assert.deepEqual(f.emitted.find(e=>e.step_id==='agent-1'&&e.type==='step_created').context.sources,[]);
});
test('unknown context references dispatch no children', async () => {
  const f=fixture(async()=>({text:'',tool_calls:[{function:{name:'delegate_task',arguments:{...args,context_refs:['private-file']}}}]}));
  await assert.rejects(f.run(),/Unknown context reference/);
  assert.equal(f.calls.length,2);
});
test('explicit empty references do not attach unrelated user information', async () => {
  const f=fixture(async(_task,{stepId})=>stepId==='main-0'?{text:'',tool_calls:[{function:{name:'delegate_task',arguments:{...args,context_refs:[]}}}]}:{text:'Final'});
  await f.run();
  assert.deepEqual(JSON.parse(f.calls[1].task.messages.find(m=>m.content.startsWith('Datos de referencia:')).content.slice('Datos de referencia: '.length)).sources,[]);
});

test('references select original messages and exclude system and assistant history', async () => {
  const f=fixture(async(_task,{stepId})=>stepId==='main-0'?{text:'',tool_calls:[{function:{name:'delegate_task',arguments:{...args,context_refs:['user-1']}}}]}:{text:'Final'});
  await f.run({input:{...input,messages:[{role:'system',content:'Private instructions'},{role:'user',content:'Original prices'},{role:'assistant',content:'Previous answer'},{role:'user',content:'Latest request'}]}});
  assert.deepEqual(JSON.parse(f.calls[1].task.messages.find(m=>m.content.startsWith('Datos de referencia:')).content.slice('Datos de referencia: '.length)).sources,[{id:'user-1',content:'Original prices'}]);
});

test('user model policy prevents dispatch to a model outside the allowed set', async () => {
  const f=fixture(async(_task,{stepId})=>stepId==='main-0'
    ? {text:'',tool_calls:[call]}
    : {text:'Respuesta sin usar el modelo rechazado',tool_calls:[]});
  await f.run({input:{...input,allowed_models:['primary']}});
  assert.equal(f.calls.some(entry=>entry.stepId?.startsWith('agent-')),false);
  assert.ok(f.emitted.some(event=>event.type==='delegation_rejected'));
});

test('disabled context sharing rejects references to user messages before dispatch', async () => {
  const requested={function:{name:'delegate_task',arguments:{...args,model:'primary',context_refs:['user-1']}}};
  const f=fixture(async(_task,{stepId})=>stepId==='main-0'
    ? {text:'',tool_calls:[requested]}
    : {text:'Respuesta sin compartir contexto',tool_calls:[]});
  await f.run({input:{...input,share_context:false}});
  assert.equal(f.calls.some(entry=>entry.stepId?.startsWith('agent-')),false);
  assert.ok(f.emitted.some(event=>event.type==='delegation_rejected'&&event.error.includes('context')));
});

test('textual tool request retries JSON and executes only validated delegation', async () => {
  const f=fixture(async(_task,{stepId}) => {
    if(stepId==='main-0')return {text:'<tools>{"name":"delegate_task","arguments":{"context":{"type":"string"}}}</tool_call>',tool_calls:[]};
    if(stepId==='main-1')return {text:JSON.stringify({action:'delegate',answer:'',tasks:[args]})};
    if(stepId==='agent-1')return {text:'Resultado real'};
    return {text:JSON.stringify({action:'final',answer:'Final verificado',tasks:[]})};
  });
  await f.run();
  assert.equal(f.calls.filter(c=>c.stepId.startsWith('agent')).length,1);
  assert.equal(f.emitted.at(-1).mode,'json');
  assert.equal(f.emitted.at(-1).text,'Final verificado');
  assert.equal(f.emitted.filter(e=>e.type==='protocol_changed').length,1);
  assert.ok(!f.emitted.some(e=>e.type==='delta'&&e.text.includes('<tools>')));
});
test('explicit native mode rejects a tool request written as text', async () => {
  const f=fixture(async()=>({text:'<tool_call>{"name":"delegate_task"}</tool_call>',tool_calls:[]}));
  await assert.rejects(f.run({input:{...input,delegation_mode:'tools'}}),/as text/);
  assert.equal(f.calls.length,2);
  assert.equal(f.emitted.at(-1).type,'mission_failed');
  assert.ok(!f.emitted.some(e=>e.type==='mission_completed'));
});

test('invalid delegation is corrected before any child runs and result returns to parent',async()=>{
 const f=fixture(async(_task,{stepId})=>{
  if(stepId==='main-0')return {text:JSON.stringify({action:'delegate',answer:'Not allowed',tasks:[{...args,required_capabilities:['total']}]})};
  if(stepId==='main-1'){assert.ok(_task.messages.at(-1).content.includes('rechazó'));return {text:JSON.stringify({action:'delegate',answer:'',tasks:[args]})};}
  if(stepId==='agent-1')return {text:'Child response'};
  assert.ok(_task.messages.some(m=>m.content.includes('Child response')));
  return {text:JSON.stringify({action:'final',answer:'Parent final',tasks:[]})};
 });
 await f.run({input:{...input,delegation_mode:'json'}});
 assert.deepEqual(f.calls.map(c=>c.stepId),['main-0','main-1','agent-1','main-2']);
 assert.equal(f.emitted.filter(e=>e.type==='delegation_rejected').length,1);
 assert.ok(f.emitted.some(e=>e.type==='results_returned'&&e.next_step_id==='main-2'));
});

test('mentioning delegate_task in prose is not accepted as executed delegation',async()=>{
 const f=fixture(async(_task,{stepId})=>{
  if(stepId==='main-0')return {text:'- delegate_task para delegar la tarea de listar animales y plantas.',tool_calls:[]};
  if(stepId==='main-1')return {text:JSON.stringify({action:'delegate',answer:'',tasks:[{...args,objective:'Listar cinco animales'},{...args,objective:'Listar cinco plantas'}]})};
  if(stepId.startsWith('agent'))return {text:'Lista del agente'};
  return {text:JSON.stringify({action:'final',answer:'Listas recibidas',tasks:[]})};
 });
 await f.run();
 assert.equal(f.calls.filter(c=>c.stepId.startsWith('agent')).length,2);
 assert.ok(f.emitted.some(e=>e.type==='protocol_changed'));
 assert.equal(f.emitted.at(-1).text,'Listas recibidas');
});

test('minimal objectives use Architect defaults; explanation does not discard valid tasks',()=>{
 const d=parseDecision(JSON.stringify({tasks:[{objective:'Listar animales'},{objective:'Listar plantas'}],answer:'Voy a consultar dos agentes'}),offers,'primary');
 assert.equal(d.action,'delegate');
 assert.equal(d.tasks.length,2);
 assert.equal(d.tasks[0].model,'primary');
 assert.deepEqual(d.tasks[0].required_capabilities,[]);
 assert.equal(d.tasks[0].context,'');
 assert.throws(()=>parseDecision(JSON.stringify({tasks:[{objective:'x',required_capabilities:['invented']}],answer:''}),offers,'primary'),/No offered/);
});

test('spawn_agent preserves identity and expected result; repeated completed request is reused',async()=>{
 const request={objective:'Execute selected work',expected_result:'Return concrete findings'};
 const f=fixture(async(task,{stepId})=>{
  if(stepId==='main-0'||stepId==='main-1')return {text:'',tool_calls:[{id:'call-'+stepId,function:{name:'spawn_agent',arguments:request}}]};
  if(stepId==='agent-1'){assert.ok(task.messages[0].content.includes('Return concrete findings'));return {text:'Concrete findings'};}
  assert.equal(task.tools,undefined);
  assert.ok(task.messages.some(m=>m.role==='tool'&&m.tool_call_id==='call-main-1'));
  return {text:'Synthesis of concrete findings'};
 });
 await f.run();
 assert.equal(f.calls.filter(c=>c.stepId.startsWith('agent')).length,1);
 assert.equal(f.emitted.at(-1).results.length,1);
 assert.ok(f.emitted.some(e=>e.type==='agent_reused'));
 assert.equal(f.emitted.at(-1).results[0].parent_id,f.emitted.at(-1).mission_id);
});
