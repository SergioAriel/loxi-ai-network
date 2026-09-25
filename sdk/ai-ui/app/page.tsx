'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AssistantRuntimeProvider, ComposerPrimitive, MessagePartPrimitive,
  MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime,
} from '@assistant-ui/react';
import { Bot, Boxes, Check, ChevronDown, CircleStop, RefreshCw, Send, Sparkles, User, Wifi } from 'lucide-react';

type Role = 'user' | 'assistant';
type UiMessage = { id: string; role: Role; text: string };
type ModelCatalog = { id: string; providers: number; available: number; tools: boolean; structured: boolean };
type Receipt = { execution_id: string; worker_id?: string | null; model?: string | null; queue_ms?: number | null; ttft_ms?: number | null; duration_ms: number; usage?: { input_tokens?: number | null; output_tokens?: number | null }; output_characters?: number };
type Step = { id: string; name: string; model?: string; status: string; worker?: string; text: string; context?: unknown; error?: string; receipt?: Receipt };
type Trace = { state: string; phase: string; steps: Step[]; protocol?: string };

const initialTrace: Trace = { state: 'idle', phase: '', steps: [] };
const uid = () => globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const apiBase = (process.env.NEXT_PUBLIC_LOXI_API_BASE || '').replace(/\/$/, '');
const apiUrl = (path: string) => `${apiBase}${path}`;

function textFromContent(content: readonly any[]) {
  return content.filter(p => p.type === 'text').map(p => p.text).join('\n');
}

function applyEvent(trace: Trace, event: any): Trace {
  const next: Trace = { ...trace, steps: trace.steps.map(s => ({ ...s })) };
  if (event.type === 'mission_phase') next.phase = event.phase;
  if (event.type === 'mission_started') next.state = 'running';
  if (event.type === 'protocol_changed') next.protocol = event.protocol;
  if (event.type === 'step_created') {
    const existing = next.steps.find(s => s.id === event.step_id);
    if (existing) Object.assign(existing, { name: event.name || existing.name, model: event.model || existing.model, context: event.context || existing.context });
    else next.steps.push({ id: event.step_id, name: event.name || 'Agente', model: event.model, status: 'Creado', text: '', context: event.context });
  }
  if (event.type === 'agent_started' && !next.steps.some(s => s.id === event.step_id)) next.steps.push({ id: event.step_id || uid(), name: event.objective || event.name || 'Agente', model: event.model, status: 'Iniciando', text: '', context: event.context });
  const id = event.step_id || event.task_id;
  // Mission-level deltas intentionally have no step id. Never attribute them
  // to the only visible agent, because that duplicates the final synthesis.
  const step = id ? next.steps.find(s => s.id === id) : undefined;
  if (step) {
    if (event.type === 'queued') step.status = 'En cola';
    if (event.type === 'assigned') { step.status = 'Ejecutando'; step.worker = event.worker_id; }
    if (event.type === 'delta') step.text += event.text || '';
    if (event.type === 'subtask') {
      step.status = event.status === 'completed' && step.id.startsWith('main-') ? 'Turno completado'
        : ({ queued: 'En cola', assigned: 'Ejecutando', completed: 'Resultado enviado', failed: 'Falló', cancelled: 'Cancelado' } as any)[event.status] || event.status;
      step.worker = event.worker_id || step.worker;
      step.error = event.error;
      step.receipt = event.receipt || step.receipt;
      if (event.status === 'delta') step.text += event.text || '';
    }
    if (event.type === 'agent_finished') {
      step.status = event.status === 'failed' ? 'Falló' : event.status === 'partial' ? 'Resultado parcial' : 'Resultado enviado';
      step.worker = event.worker_id || step.worker;
      step.error = event.error || step.error;
      step.receipt = event.receipt || step.receipt;
      if (!step.text && event.text) step.text = event.text;
    }
  }
  if (event.type === 'mission_completed') {
    next.state = 'completed';
    const principal = [...next.steps].reverse().find(candidate => candidate.id.startsWith('main-'));
    if (principal) principal.status = 'Respuesta final';
  }
  if (event.type === 'mission_failed') next.state = 'failed';
  if (event.type === 'mission_cancelled') next.state = 'cancelled';
  return next;
}

function LoxiApp() {
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [running, setRunning] = useState(false);
  const [catalog, setCatalog] = useState<ModelCatalog[]>([]);
  const [model, setModel] = useState('');
  const [agentsEnabled, setAgentsEnabled] = useState(true);
  const [agentPolicy, setAgentPolicy] = useState<'auto' | 'manual'>('auto');
  const [allowedModels, setAllowedModels] = useState<string[]>([]);
  const [shareContext, setShareContext] = useState(true);
  const [trace, setTrace] = useState<Trace>(initialTrace);
  const abort = useRef<AbortController | null>(null);
  const catalogInitialized = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const r = await fetch(apiUrl('/ai/models'));
      if (!r.ok) throw new Error();
      const data = await r.json();
      const models: string[] = data.models || [];
      const nextCatalog: ModelCatalog[] = data.catalog || models.map(id => ({ id, providers: 1, available: 1, tools: false, structured: true }));
      setCatalog(nextCatalog);
      setModel(current => models.includes(current) ? current : models[0] || '');
      setAllowedModels(current => {
        if (!catalogInitialized.current) { catalogInitialized.current = true; return models; }
        return current.filter(item => models.includes(item));
      });
    } catch { setCatalog([]); }
  }, []);
  useEffect(() => { refresh(); const t = setInterval(refresh, 5000); return () => clearInterval(t); }, [refresh]);

  const run = useCallback(async (input: string) => {
    if (!input.trim() || running || !model) return;
    const user: UiMessage = { id: uid(), role: 'user', text: input.trim() };
    const answer: UiMessage = { id: uid(), role: 'assistant', text: '' };
    const history = [...messages, user].map(m => ({ role: m.role, content: m.text }));
    setMessages(v => [...v, user, answer]);
    setTrace({ ...initialTrace, state: agentsEnabled ? 'running' : 'idle' });
    setRunning(true);
    abort.current = new AbortController();
    try {
      const response = await fetch(apiUrl(agentsEnabled ? '/ai/missions' : '/ai/chat'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: abort.current.signal,
        body: JSON.stringify({ model, messages: history, max_output_tokens: 1024, delegation_mode: 'auto',
          allowed_models: agentPolicy === 'auto' ? catalog.map(item => item.id) : allowedModels,
          share_context: shareContext }),
      });
      if (!response.ok || !response.body) throw new Error((await response.text()) || `HTTP ${response.status}`);
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        const lines = buffer.split('\n'); buffer = lines.pop() || '';
        for (const line of lines) if (line.trim()) {
          const event = JSON.parse(line);
          setTrace(t => applyEvent(t, event));
          if (event.type === 'delta' && (!event.step_id || !agentsEnabled)) setMessages(v => v.map(m => m.id === answer.id ? { ...m, text: m.text + (event.text || '') } : m));
          if (event.type === 'mission_completed') setMessages(v => v.map(m => m.id === answer.id ? { ...m, text: event.text || m.text } : m));
          if (event.type === 'completed' && !agentsEnabled && event.text) setMessages(v => v.map(m => m.id === answer.id && !m.text ? { ...m, text: event.text } : m));
          if (['mission_failed','failed'].includes(event.type)) throw new Error(event.error || 'La ejecución falló');
        }
        if (done) break;
      }
    } catch (error: any) {
      const msg = error?.name === 'AbortError' ? 'Ejecución cancelada.' : `No pude completar la solicitud: ${error?.message || error}`;
      setMessages(v => v.map(m => m.id === answer.id ? { ...m, text: m.text || msg } : m));
    } finally { setRunning(false); abort.current = null; }
  }, [agentPolicy, agentsEnabled, allowedModels, catalog, messages, model, running, shareContext]);

  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: running,
    convertMessage: m => ({ id: m.id, role: m.role, content: [{ type: 'text' as const, text: m.text }] }),
    onNew: async m => run(textFromContent(m.content)),
    onCancel: async () => abort.current?.abort(),
  });
  const availableModels = catalog.map(item => item.id);
  const networkReady = catalog.some(item => item.available > 0);
  const policyReady = !agentsEnabled || agentPolicy === 'auto' || allowedModels.length > 0;
  const toggleModel = (id: string) => setAllowedModels(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);

  return <AssistantRuntimeProvider runtime={runtime}>
    <div className="shell">
      <header><div className="brand"><div className="mark"><Boxes/></div><div><b>Loxi AI</b><span>Red de agentes distribuida</span></div></div><div className="header-actions"><AgentSwitch compact enabled={agentsEnabled} disabled={running} onChange={setAgentsEnabled}/><div className={`network ${networkReady ? 'online' : ''}`}><Wifi/> {networkReady ? `${availableModels.length} modelo${availableModels.length > 1 ? 's' : ''} en red` : 'Red sin capacidad'}</div></div></header>
      <main>
        <aside className="settings">
          <div className="eyebrow">Configuración</div>
          <div className="agent-setting"><div><b>Usar agentes</b><span>{agentsEnabled ? 'El principal puede distribuir la tarea entre modelos.' : 'Una sola ejecución responderá directamente.'}</span></div><AgentSwitch enabled={agentsEnabled} disabled={running} onChange={setAgentsEnabled}/></div>
          <label>Modelo principal<select value={model} onChange={e => setModel(e.target.value)}>{availableModels.map(m => <option key={m}>{m}</option>)}</select></label>
          {agentsEnabled && <>
            <label>Modelos para agentes<select value={agentPolicy} onChange={event => setAgentPolicy(event.target.value as 'auto' | 'manual')}><option value="auto">Elección automática</option><option value="manual">Elegir permitidos</option></select></label>
            {agentPolicy === 'manual' && <div className="model-policy">{availableModels.map(item => <label key={item}><input type="checkbox" checked={allowedModels.includes(item)} onChange={() => toggleModel(item)}/><span>{item}</span></label>)}</div>}
            <div className="agent-setting context-setting"><div><b>Compartir contexto</b><span>Permite adjuntar al agente únicamente mensajes seleccionados por el principal.</span></div><AgentSwitch enabled={shareContext} disabled={running} onChange={setShareContext}/></div>
          </>}
          <div className="providers-title"><span>Modelos disponibles</span><button onClick={refresh} title="Actualizar"><RefreshCw/></button></div>
          <div className="providers">{catalog.length ? catalog.map(item => <div className={`provider ${item.available ? '' : 'busy'}`} key={item.id}><Bot/><div><b>{item.id}</b><span>{item.available} libre{item.available === 1 ? '' : 's'} de {item.providers} · {item.tools ? 'tools' : 'JSON'}</span></div><i/></div>) : <div className="empty-small">Esperando modelos en la red…</div>}</div>
        </aside>
        <section className="chat">
          <ThreadPrimitive.Root className="thread-root">
            <ThreadPrimitive.Viewport className="viewport">
              <ThreadPrimitive.Empty><div className="welcome"><div className="hero-icon"><Sparkles/></div><h1>¿Qué querés resolver?</h1><p>{agentsEnabled ? 'El principal decidirá si conviene distribuir el trabajo y combinar los resultados.' : 'El modelo seleccionado responderá directamente en una sola ejecución.'}</p>{agentsEnabled && <div className="suggestions"><button onClick={() => run('Investigá un producto de IA distribuida: delegá en paralelo la búsqueda de alternativas y el análisis de necesidades de usuarios, inspeccioná fuentes públicas y después compará los resultados con enlaces.')}>Probar misión distribuida</button><button onClick={() => run('Analizá este pedido y distribuí únicamente las partes que se beneficien de trabajo independiente.')}>Probar decisión automática</button></div>}</div></ThreadPrimitive.Empty>
              <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }}/>
              {trace.state !== 'idle' && <MissionTrace trace={trace}/>}
              <ThreadPrimitive.ViewportFooter className="footer">
                <ComposerPrimitive.Root className="composer"><ComposerPrimitive.Input placeholder={networkReady ? (agentsEnabled ? 'Escribí una tarea para la red…' : 'Escribí un mensaje para el modelo…') : 'Esperando modelos disponibles…'} disabled={!networkReady || !policyReady}/>{running ? <ComposerPrimitive.Cancel className="send cancel"><CircleStop/></ComposerPrimitive.Cancel> : <ComposerPrimitive.Send className="send" disabled={!networkReady || !policyReady}><Send/></ComposerPrimitive.Send>}</ComposerPrimitive.Root>
                <small>{agentsEnabled ? 'Loxi distribuye cada subtarea y elige dónde ejecutarla.' : 'La solicitud se ejecuta una sola vez con el modelo seleccionado.'}</small>
              </ThreadPrimitive.ViewportFooter>
            </ThreadPrimitive.Viewport>
          </ThreadPrimitive.Root>
        </section>
      </main>
    </div>
  </AssistantRuntimeProvider>;
}

function UserMessage() { return <MessagePrimitive.Root className="message user-message"><div className="avatar user"><User/></div><div className="bubble"><MessagePrimitive.Parts components={{ Text: () => <MessagePartPrimitive.Text component="p"/> }}/></div></MessagePrimitive.Root>; }
function AssistantMessage() { return <MessagePrimitive.Root className="message assistant-message"><div className="avatar"><Bot/></div><div className="bubble"><MessagePrimitive.Parts components={{ Text: () => <MessagePartPrimitive.Text component="p" smooth/> }}/></div></MessagePrimitive.Root>; }

function AgentSwitch({ enabled, disabled = false, compact = false, onChange }: { enabled: boolean; disabled?: boolean; compact?: boolean; onChange: (enabled: boolean) => void }) {
  return <div className={`agent-switch-wrap ${compact ? 'compact' : ''}`}>
    {compact && <span>{enabled ? 'Agentes' : 'Directo'}</span>}
    <button type="button" role="switch" aria-checked={enabled} aria-label="Usar agentes" className={`agent-switch ${enabled ? 'on' : ''}`} disabled={disabled} onClick={() => onChange(!enabled)}><span/></button>
  </div>;
}

function MissionTrace({ trace }: { trace: Trace }) {
  const [open,setOpen] = useState(true);
  const label = trace.state === 'completed' ? 'Misión completada' : trace.state === 'failed' ? 'Misión fallida' : 'Misión en curso';
  return <div className="trace"><button className="trace-head" onClick={() => setOpen(!open)}><span className={`state-dot ${trace.state}`}>{trace.state === 'completed' && <Check/>}</span><div><b>{label}</b><span>{trace.steps.length} paso{trace.steps.length === 1 ? '' : 's'} · {trace.phase || 'preparando'}</span></div><ChevronDown className={open ? 'rot' : ''}/></button>{open && <div className="steps">{trace.steps.map((s,i) => <StepCard key={s.id} step={s} index={i}/>)}</div>}</div>;
}

function StepCard({ step, index }: { step: Step; index: number }) {
  const [open, setOpen] = useState(false);
  const hasDetails = Boolean(step.text || step.error || step.context || step.receipt);
  return <div className={`step ${open ? 'open' : ''}`}>
    <button className="step-toggle" onClick={() => hasDetails && setOpen(!open)} aria-expanded={open} disabled={!hasDetails}>
      <span className="step-number">{index + 1}</span>
      <span className="step-identity"><b>{step.name}</b><small>{step.worker || 'Buscando ejecución'} · {step.model || 'modelo por asignar'}</small></span>
      <em>{step.status}</em>
      {hasDetails && <ChevronDown className={open ? 'rot' : ''}/>}
    </button>
    {open && <div className="step-details">
      {step.context != null && <div className="agent-context"><label>Contexto enviado</label><pre>{JSON.stringify(step.context, null, 2)}</pre></div>}
      {step.text && <div className="agent-output"><label>{step.id.startsWith('agent-') ? 'Respuesta del subagente' : step.id.startsWith('web-') ? 'Contenido recuperado de la web' : step.id.startsWith('search-') ? 'Resultados de búsqueda' : 'Decisión del agente principal'}</label><pre>{step.text}</pre></div>}
      {step.receipt && <ExecutionReceipt receipt={step.receipt}/>}
      {step.error && <p className="error">{step.error}</p>}
    </div>}
  </div>;
}

function ExecutionReceipt({ receipt }: { receipt: Receipt }) {
  const tokens = (receipt.usage?.input_tokens ?? 0) + (receipt.usage?.output_tokens ?? 0);
  const duration = (value?: number | null) => value == null ? '—' : value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(1)} s`;
  return <div className="execution-receipt"><label>Registro de ejecución</label><div>
    <span><b>Ejecutor</b>{receipt.worker_id || '—'}</span><span><b>Cola</b>{duration(receipt.queue_ms)}</span>
    <span><b>Primer token</b>{duration(receipt.ttft_ms)}</span><span><b>Total</b>{duration(receipt.duration_ms)}</span>
    <span><b>Tokens</b>{tokens || '—'}</span><span><b>Salida</b>{receipt.output_characters ?? 0} caracteres</span>
  </div></div>;
}

export default function Page() {
  return <LoxiApp/>;
}
