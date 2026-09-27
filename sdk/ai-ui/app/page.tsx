'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AssistantRuntimeProvider, ComposerPrimitive, MessagePartPrimitive,
  MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime,
} from '@assistant-ui/react';
import { AlertTriangle, Bot, Boxes, Check, ChevronDown, CircleStop, Cpu, Download, MessageSquare, MonitorCog, Radio, RefreshCw, Send, Settings2, Sparkles, User, Wifi } from 'lucide-react';

type Role = 'user' | 'assistant';
type UiMessage = { id: string; role: Role; text: string };
type ModelCatalog = { id: string; providers: number; available: number; tools: boolean; structured: boolean };
type WebModel = { id: string; label: string; description: string; family: string; useCase: 'general' | 'code' | 'reasoning'; quantization: string; recommended: boolean; recommendationRank: number; lowResource: boolean; cached: boolean; loaded: boolean; supported: boolean; unsupportedReason: string; requiresShaderF16: boolean; vramMB: number };
type WebLLMState = { webgpu: boolean; shaderF16: boolean; loading: boolean; progress: { progress: number; text: string }; modelId: string | null; models: WebModel[] };
type Receipt = { execution_id: string; worker_id?: string | null; model?: string | null; queue_ms?: number | null; ttft_ms?: number | null; duration_ms: number; usage?: { input_tokens?: number | null; output_tokens?: number | null }; output_characters?: number };
type Step = { id: string; name: string; model?: string; status: string; worker?: string; text: string; context?: unknown; error?: string; receipt?: Receipt };
type Trace = { state: string; phase: string; steps: Step[]; protocol?: string };
type ExecutionMode = 'local' | 'network';
type PrincipalSource = 'local' | 'network';
type LocalBackend = 'ollama' | 'webllm';
type AppScreen = 'chat' | 'local-models' | 'network-agents' | 'settings';
type OllamaRunning = { name: string; size?: number | null; sizeVram?: number | null; expiresAt?: string | null; contextLength?: number | null };
type AgentChoice = { key: string; source: 'local' | 'network'; backend?: LocalBackend; model: string; label: string };
type NetworkResult = { text: string; workerId?: string; receipt?: Receipt };

const initialTrace: Trace = { state: 'idle', phase: '', steps: [] };
const initialWebLLM: WebLLMState = { webgpu: false, shaderF16: false, loading: false, progress: { progress: 0, text: '' }, modelId: null, models: [] };
const selectionStorageKey = 'loxi-execution-selection';
const uid = () => globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const apiBase = (process.env.NEXT_PUBLIC_LOXI_API_BASE || '').replace(/\/$/, '');
const apiUrl = (path: string) => `${apiBase}${path}`;
const localAgentKey = (backend: LocalBackend, model: string) => `local:${backend}:${model}`;
const networkAgentKey = (model: string) => `network:${model}`;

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
  const [localCatalog, setLocalCatalog] = useState<ModelCatalog[]>([]);
  const [webLLM, setWebLLM] = useState<WebLLMState>(initialWebLLM);
  const [webLLMError, setWebLLMError] = useState('');
  const [webModelSearch, setWebModelSearch] = useState('');
  const [webModelView, setWebModelView] = useState<'recommended' | 'downloaded' | 'all'>('recommended');
  const [webModelUseCase, setWebModelUseCase] = useState<'all' | 'general' | 'code' | 'reasoning'>('all');
  const [webModelMemory, setWebModelMemory] = useState<'all' | '2' | '4' | '8'>('all');
  const [screen, setScreen] = useState<AppScreen>('chat');
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('local');
  const [principalSource, setPrincipalSource] = useState<PrincipalSource>('local');
  const [localBackend, setLocalBackend] = useState<LocalBackend>('ollama');
  const [model, setModel] = useState('');
  const [agentsEnabled, setAgentsEnabled] = useState(true);
  const [selectionLoaded, setSelectionLoaded] = useState(false);
  const [publicAccepted, setPublicAccepted] = useState(false);
  const [extensionVersion, setExtensionVersion] = useState('');
  const [localError, setLocalError] = useState('');
  const [localEndpoint, setLocalEndpoint] = useState('');
  const [ownWorkerId, setOwnWorkerId] = useState('');
  const [sharedModels, setSharedModels] = useState<string[]>([]);
  const [runningOllama, setRunningOllama] = useState<OllamaRunning[]>([]);
  const [localAgentKeys, setLocalAgentKeys] = useState<string[]>([]);
  const [networkAgentModels, setNetworkAgentModels] = useState<string[]>([]);
  const [workerStatus, setWorkerStatus] = useState('idle');
  const [shareError, setShareError] = useState('');
  const [trace, setTrace] = useState<Trace>(initialTrace);
  const abort = useRef<AbortController | null>(null);
  const webLLMLoadGeneration = useRef(0);
  const releasingWebLLM = useRef(false);
  const publicSession = useRef<{ token: string; expiresAt: number }>({ token: '', expiresAt: 0 });
  const localRequests = useRef(new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: number }>());

  useEffect(() => {
    setPublicAccepted(localStorage.getItem('loxi-public-notice') === 'accepted');
    try {
      const saved = JSON.parse(localStorage.getItem(selectionStorageKey) || 'null');
      if (saved?.executionMode === 'local' || saved?.executionMode === 'network') setExecutionMode(saved.executionMode);
      if (saved?.principalSource === 'local' || saved?.principalSource === 'network') setPrincipalSource(saved.principalSource);
      if (saved?.localBackend === 'ollama' || saved?.localBackend === 'webllm') setLocalBackend(saved.localBackend);
      if (typeof saved?.model === 'string') setModel(saved.model);
      if (typeof saved?.agentsEnabled === 'boolean') setAgentsEnabled(saved.agentsEnabled);
      if (Array.isArray(saved?.localAgentKeys)) setLocalAgentKeys(saved.localAgentKeys.filter((key: unknown) => typeof key === 'string'));
      if (Array.isArray(saved?.networkAgentModels)) setNetworkAgentModels(saved.networkAgentModels.filter((id: unknown) => typeof id === 'string'));
    } catch { /* ignore invalid local preferences */ }
    setSelectionLoaded(true);
  }, []);
  useEffect(() => {
    if (!selectionLoaded) return;
    localStorage.setItem(selectionStorageKey, JSON.stringify({ executionMode, principalSource, localBackend, model, agentsEnabled, localAgentKeys, networkAgentModels }));
  }, [agentsEnabled, executionMode, localAgentKeys, localBackend, model, networkAgentModels, principalSource, selectionLoaded]);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source === window
          && event.data?.source === 'loxi-ai-worker-extension'
          && event.data?.type === 'LOXI_EXTENSION_READY') {
        setExtensionVersion(typeof event.data.version === 'string' ? event.data.version : 'instalada');
      }
      if (event.source === window
          && event.data?.source === 'loxi-ai-worker-extension'
          && event.data?.type === 'LOXI_LOCAL_RESPONSE') {
        const pending = localRequests.current.get(event.data.requestId);
        if (!pending) return;
        window.clearTimeout(pending.timer);
        localRequests.current.delete(event.data.requestId);
        if (event.data.response?.ok) pending.resolve(event.data.response);
        else pending.reject(new Error(event.data.response?.error || 'La extensión no pudo completar la solicitud local'));
      }
    };
    window.addEventListener('message', onMessage);
    const ping = () => window.postMessage({ source: 'loxi-ai-web', type: 'LOXI_EXTENSION_PING' }, window.location.origin);
    ping();
    const retry = window.setTimeout(ping, 750);
    return () => {
      window.removeEventListener('message', onMessage);
      window.clearTimeout(retry);
      for (const pending of localRequests.current.values()) {
        window.clearTimeout(pending.timer);
        pending.reject(new Error('La página se cerró'));
      }
      localRequests.current.clear();
    };
  }, []);
  const requestLocal = useCallback((action: 'models' | 'chat' | 'share-models' | 'ollama-load' | 'ollama-unload' | 'webllm-catalog' | 'webllm-status' | 'webllm-load' | 'webllm-unload' | 'webllm-delete' | 'webllm-chat', payload?: unknown, signal?: AbortSignal) => {
    const requestId = uid();
    return new Promise<any>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        localRequests.current.delete(requestId);
        reject(new Error('La extensión local no respondió'));
      }, action === 'webllm-load' ? 30 * 60_000 : action === 'webllm-unload' || action === 'webllm-delete' || action === 'chat' || action === 'webllm-chat' ? 120_000 : 10_000);
      localRequests.current.set(requestId, { resolve, reject, timer });
      if (signal) signal.addEventListener('abort', () => {
        const pending = localRequests.current.get(requestId);
        if (!pending) return;
        window.clearTimeout(pending.timer);
        localRequests.current.delete(requestId);
        window.postMessage({ source: 'loxi-ai-web', type: 'LOXI_LOCAL_REQUEST', requestId: uid(), action: 'cancel', payload: { requestId } }, window.location.origin);
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
      window.postMessage({ source: 'loxi-ai-web', type: 'LOXI_LOCAL_REQUEST', requestId, action, payload }, window.location.origin);
    });
  }, []);
  useEffect(() => {
    if (!extensionVersion) { setLocalCatalog([]); setWebLLM(initialWebLLM); setLocalError(''); setWebLLMError(''); return; }
    setLocalError('');
    requestLocal('models').then(response => {
      setLocalEndpoint(response.ollamaUrl || '');
      setOwnWorkerId(response.workerId || '');
      setSharedModels(Array.isArray(response.sharedModels) ? response.sharedModels : []);
      setRunningOllama(Array.isArray(response.runningModels) ? response.runningModels : []);
      setWorkerStatus(response.workerStatus || 'idle');
      setLocalCatalog((response.models || []).map((entry: any) => ({
        id: entry.name,
        providers: 1,
        available: 1,
        tools: Boolean(entry.tools),
        structured: true,
      })));
    }).catch(error => {
      setLocalCatalog([]);
      setLocalError(error?.message || 'No se pudo acceder a Ollama');
    });
    setWebLLMError('');
    requestLocal('webllm-catalog').then(response => {
      setWebLLM(response as WebLLMState);
    }).catch(error => {
      setWebLLM(initialWebLLM);
      setWebLLMError(error?.message || 'No se pudo iniciar WebLLM');
    });
  }, [extensionVersion, requestLocal]);

  const setModelShared = useCallback(async (modelId: string, shared: boolean) => {
    setShareError('');
    try {
      const next = shared
        ? Array.from(new Set([...sharedModels, modelId]))
        : sharedModels.filter(id => id !== modelId);
      const response = await requestLocal('share-models', { modelIds: next });
      setSharedModels(Array.isArray(response.sharedModels) ? response.sharedModels : next);
      setOwnWorkerId(response.workerId || ownWorkerId);
      setWorkerStatus(response.workerStatus || workerStatus);
    } catch (error: any) {
      setShareError(error?.message || 'No se pudieron actualizar los modelos aportados');
    }
  }, [ownWorkerId, requestLocal, sharedModels, workerStatus]);

  const setOllamaLoaded = useCallback(async (modelId: string, loaded: boolean) => {
    setLocalError('');
    try {
      const response = await requestLocal(loaded ? 'ollama-load' : 'ollama-unload', { modelId });
      setRunningOllama(Array.isArray(response.runningModels) ? response.runningModels : []);
    } catch (error: any) {
      setLocalError(error?.message || `No se pudo ${loaded ? 'cargar' : 'liberar'} el modelo de Ollama`);
    }
  }, [requestLocal]);

  const loadWebLLM = useCallback(async (modelId: string) => {
    if (!modelId || webLLM.loading) return false;
    const generation = ++webLLMLoadGeneration.current;
    setWebLLMError('');
    const cached = webLLM.models.find(item => item.id === modelId)?.cached;
    setWebLLM(current => ({ ...current, loading: true, progress: { progress: 0, text: cached ? 'Cargando en memoria WebGPU…' : 'Descargando y cargando…' } }));
    const poll = window.setInterval(() => {
      requestLocal('webllm-status').then(response => {
        if (webLLMLoadGeneration.current === generation) setWebLLM(response as WebLLMState);
      }).catch(() => {});
    }, 700);
    try {
      await requestLocal('webllm-load', { modelId });
      window.clearInterval(poll);
      if (webLLMLoadGeneration.current === generation) webLLMLoadGeneration.current += 1;
      const settled = await requestLocal('webllm-status');
      setWebLLM({ ...(settled as WebLLMState), loading: false });
      return true;
    } catch (error: any) {
      if (webLLMLoadGeneration.current === generation) webLLMLoadGeneration.current += 1;
      setWebLLMError(error?.message || 'No se pudo cargar el modelo WebLLM');
      try {
        const settled = await requestLocal('webllm-status') as WebLLMState;
        setWebLLM({ ...settled, loading: false });
      } catch { setWebLLM(current => ({ ...current, loading: false })); }
      return false;
    } finally {
      window.clearInterval(poll);
    }
  }, [requestLocal, webLLM.loading, webLLM.models]);
  const unloadWebLLM = useCallback(async () => {
    if (releasingWebLLM.current) return;
    releasingWebLLM.current = true;
    setWebLLMError('');
    setWebLLM(current => ({ ...current, loading: true, progress: { progress: 0, text: 'Liberando memoria WebGPU…' } }));
    try {
      const response = await requestLocal('webllm-unload');
      setWebLLM({ ...(response as WebLLMState), loading: false });
    } catch (error: any) {
      setWebLLMError(error?.message || 'No se pudo liberar la memoria WebGPU');
      try {
        const settled = await requestLocal('webllm-status') as WebLLMState;
        setWebLLM({ ...settled, loading: false });
      } catch { setWebLLM(current => ({ ...current, loading: false })); }
    } finally {
      releasingWebLLM.current = false;
    }
  }, [requestLocal]);
  const deleteWebLLM = useCallback(async (modelId: string) => {
    if (!modelId || webLLM.loading || running) return;
    setWebLLMError('');
    setWebLLM(current => ({ ...current, loading: true, progress: { progress: 0, text: 'Eliminando modelo de la caché…' } }));
    try {
      const response = await requestLocal('webllm-delete', { modelId });
      setWebLLM({ ...(response as WebLLMState), loading: false });
      setSharedModels(current => current.filter(id => id !== modelId));
      setLocalAgentKeys(current => current.filter(key => key !== `local:webllm:${modelId}`));
      if (principalSource === 'local' && localBackend === 'webllm' && model === modelId) setModel('');
    } catch (error: any) {
      setWebLLMError(error?.message || 'No se pudo eliminar el modelo de la caché');
      try {
        const settled = await requestLocal('webllm-status') as WebLLMState;
        setWebLLM({ ...settled, loading: false });
      } catch { setWebLLM(current => ({ ...current, loading: false })); }
    }
  }, [localBackend, model, principalSource, requestLocal, running, webLLM.loading]);
  const acceptPublicNotice = (accepted: boolean) => {
    setPublicAccepted(accepted);
    if (accepted) localStorage.setItem('loxi-public-notice', 'accepted');
    else localStorage.removeItem('loxi-public-notice');
  };
  const getPublicSession = useCallback(async () => {
    const now = Date.now();
    if (publicSession.current.token && publicSession.current.expiresAt > now + 60_000) return publicSession.current.token;
    try {
      const cached = JSON.parse(localStorage.getItem('loxi-public-session') || 'null');
      if (cached?.token && cached?.expiresAt > now + 60_000) {
        publicSession.current = cached;
        return cached.token as string;
      }
    } catch { /* request a fresh anonymous session */ }
    const response = await fetch(apiUrl('/ai/sessions'), { method: 'POST' });
    if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
    const data = await response.json();
    const session = { token: data.access_token as string, expiresAt: now + Number(data.expires_in || 3600) * 1000 };
    publicSession.current = session;
    localStorage.setItem('loxi-public-session', JSON.stringify(session));
    return session.token;
  }, []);

  const refresh = useCallback(async () => {
    try {
      const query = ownWorkerId ? `?exclude_worker_id=${encodeURIComponent(ownWorkerId)}` : '';
      const r = await fetch(apiUrl(`/ai/models${query}`));
      if (!r.ok) throw new Error();
      const data = await r.json();
      const models: string[] = data.models || [];
      const nextCatalog: ModelCatalog[] = data.catalog || models.map(id => ({ id, providers: 1, available: 1, tools: false, structured: true }));
      setCatalog(nextCatalog);
    } catch { setCatalog([]); }
  }, [ownWorkerId]);
  useEffect(() => {
    if (executionMode !== 'network' && screen !== 'network-agents') return;
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [executionMode, refresh, screen]);

  const webCatalog: ModelCatalog[] = webLLM.models.map(item => ({
    id: item.id,
    providers: 1,
    available: item.cached && item.supported ? 1 : 0,
    tools: false,
    structured: true,
  }));
  const activeCatalog = principalSource === 'network' ? catalog : localBackend === 'ollama' ? localCatalog : webCatalog;
  const activeModels = activeCatalog.map(item => item.id);
  const localAgentChoices = useMemo<AgentChoice[]>(() => [
    ...localCatalog.map(item => ({ key: localAgentKey('ollama', item.id), source: 'local' as const, backend: 'ollama' as const, model: item.id, label: `Ollama · ${item.id}` })),
    ...webLLM.models.filter(item => item.cached && item.supported).map(item => ({ key: localAgentKey('webllm', item.id), source: 'local' as const, backend: 'webllm' as const, model: item.id, label: `WebLLM · ${item.label}` })),
  ], [localCatalog, webLLM.models]);
  const networkAgentChoices = useMemo<AgentChoice[]>(() => catalog.filter(item => item.available > 0).map(item => ({
    key: networkAgentKey(item.id), source: 'network' as const, model: item.id, label: `Red Loxi · ${item.id}`,
  })), [catalog]);
  const permittedAgents = useMemo(() => [
    ...localAgentChoices.filter(item => localAgentKeys.includes(item.key)),
    ...(executionMode === 'network' ? networkAgentChoices.filter(item => networkAgentModels.includes(item.model)) : []),
  ], [executionMode, localAgentChoices, localAgentKeys, networkAgentChoices, networkAgentModels]);
  const downloadedWebModelCount = useMemo(() => webLLM.models.filter(item => item.cached).length, [webLLM.models]);
  const visibleWebModels = useMemo(() => {
    const query = webModelSearch.trim().toLowerCase();
    const memoryLimit = webModelMemory === 'all' ? Infinity : Number(webModelMemory) * 1024;
    const models = webLLM.models.filter(item => {
      if (webModelView === 'recommended' && !item.recommended) return false;
      if (webModelView === 'downloaded' && !item.cached) return false;
      if (query && !`${item.label} ${item.id} ${item.family} ${item.description}`.toLowerCase().includes(query)) return false;
      if (webModelUseCase !== 'all' && item.useCase !== webModelUseCase) return false;
      if (item.vramMB > memoryLimit) return false;
      if (webModelView !== 'all' && !item.supported) return false;
      return true;
    });
    return models.sort((a, b) => webModelView === 'downloaded'
      ? Number(b.loaded) - Number(a.loaded) || a.label.localeCompare(b.label)
      : webModelView === 'recommended'
        ? a.recommendationRank - b.recommendationRank
        : a.vramMB - b.vramMB || a.label.localeCompare(b.label));
  }, [webLLM.models, webModelMemory, webModelSearch, webModelUseCase, webModelView]);
  const chooseWebModelView = useCallback((nextView: typeof webModelView) => {
    setWebModelView(nextView);
    if (nextView !== 'downloaded') return;
    // "Descargados" parte siempre del estado real de la caché, sin heredar
    // una búsqueda o filtros de la vista anterior.
    setWebModelSearch('');
    setWebModelUseCase('all');
    setWebModelMemory('all');
    if (!extensionVersion || webLLM.loading) return;
    requestLocal('webllm-catalog', { refreshCache: true })
      .then(response => setWebLLM(response as WebLLMState))
      .catch(error => setWebLLMError(error?.message || 'No se pudo actualizar la lista de modelos descargados'));
  }, [extensionVersion, requestLocal, webLLM.loading]);
  useEffect(() => {
    if (!activeModels.length) return;
    setModel(current => activeModels.includes(current) ? current : activeModels[0]);
  }, [principalSource, localBackend, localCatalog, catalog, webLLM.models]);
  useEffect(() => {
    if (executionMode === 'local' && principalSource !== 'local') setPrincipalSource('local');
  }, [executionMode, principalSource]);
  const localChat = useCallback((backend: LocalBackend, payload: unknown, signal?: AbortSignal) => requestLocal(
    backend === 'ollama' ? 'chat' : 'webllm-chat', payload, signal,
  ), [requestLocal]);

  const networkChat = useCallback(async (taskModel: string, taskMessages: Array<{ role: string; content: string }>, signal: AbortSignal, format?: unknown): Promise<NetworkResult> => {
    const token = await getPublicSession();
    const response = await fetch(apiUrl('/ai/chat'), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, signal,
      body: JSON.stringify({ model: taskModel, messages: taskMessages, max_output_tokens: 1024,
        ...(format ? { format } : {}),
        ...(ownWorkerId ? { exclude_worker_id: ownWorkerId } : {}) }),
    });
    if (!response.ok || !response.body) throw new Error((await response.text()) || `HTTP ${response.status}`);
    const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = ''; let text = ''; let workerId = ''; let receipt: Receipt | undefined;
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = buffer.split('\n'); buffer = lines.pop() || '';
      for (const line of lines) if (line.trim()) {
        const event = JSON.parse(line);
        if (event.type === 'assigned') workerId = event.worker_id || workerId;
        if (event.type === 'delta') text += event.text || '';
        if (event.type === 'completed') { if (event.text && !text) text = event.text; receipt = event.receipt || receipt; workerId = event.worker_id || receipt?.worker_id || workerId; }
        if (event.type === 'failed') throw new Error(event.error || 'La tarea remota falló');
      }
      if (done) break;
    }
    return { text, workerId, receipt };
  }, [getPublicSession, ownWorkerId]);

  const run = useCallback(async (input: string) => {
    if (!input.trim() || running || !model) return;
    const coordinated = agentsEnabled && permittedAgents.length > 0;
    const user: UiMessage = { id: uid(), role: 'user', text: input.trim() };
    const answer: UiMessage = { id: uid(), role: 'assistant', text: '' };
    const history = [...messages, user].map(m => ({ role: m.role, content: m.text }));
    setMessages(v => [...v, user, answer]);
    setTrace({ ...initialTrace, state: coordinated ? 'running' : 'idle' });
    setRunning(true);
    abort.current = new AbortController();
    try {
      const signal = abort.current.signal;
      const invokePrincipal = async (principalMessages: Array<{ role: string; content: string }>, format?: unknown) => {
        if (principalSource === 'local') {
          const result = await localChat(localBackend, { model, messages: principalMessages, max_output_tokens: format ? 512 : 1024, ...(format ? { format } : {}) }, signal);
          return { text: result.text || '', workerId: `Este equipo · ${localBackend === 'ollama' ? 'Ollama' : 'WebLLM'}` } as NetworkResult;
        }
        return networkChat(model, principalMessages, signal, format);
      };
      if (!coordinated) {
        const result = await invokePrincipal(history);
        setMessages(current => current.map(message => message.id === answer.id ? { ...message, text: result.text } : message));
        return;
      }

      const agentByKey = new Map(permittedAgents.map(agent => [agent.key, agent]));
      const decisionSchema = {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['answer', 'delegate'] },
          answer: { type: 'string' },
          tasks: { type: 'array', maxItems: 3, items: { type: 'object', additionalProperties: false, properties: {
            objective: { type: 'string' }, executorKey: { type: 'string', enum: permittedAgents.map(agent => agent.key) },
          }, required: ['objective', 'executorKey'] } },
        },
        required: ['action', 'answer', 'tasks'],
      };
      const options = permittedAgents.map(agent => `${agent.key}: ${agent.label}`).join('\n');
      const decisionResult = await invokePrincipal([
        { role: 'system', content: `Sos el principal de Loxi. Respondé con JSON. Si podés resolver bien sin delegar, usá action=answer. Si delegás, creá hasta tres tareas independientes y elegí executorKey únicamente de esta lista:\n${options}` },
        ...history,
      ], decisionSchema);
      let decision: { action?: string; answer?: string; tasks?: Array<{ objective?: string; executorKey?: string }> };
      try { decision = JSON.parse(decisionResult.text || '{}'); } catch { decision = { action: 'answer', answer: decisionResult.text || '', tasks: [] }; }
      const tasks = decision.action === 'delegate'
        ? (decision.tasks || []).filter(task => task.objective?.trim() && task.executorKey && agentByKey.has(task.executorKey)).slice(0, 3) as Array<{ objective: string; executorKey: string }>
        : [];
      if (!tasks.length) {
        setMessages(current => current.map(message => message.id === answer.id ? { ...message, text: decision.answer || decisionResult.text || '' } : message));
        setTrace(initialTrace);
        return;
      }

      const steps: Step[] = tasks.map(task => {
        const agent = agentByKey.get(task.executorKey)!;
        return { id: `agent-${uid()}`, name: task.objective, model: agent.model, worker: agent.source === 'local' ? `Este equipo · ${agent.backend === 'ollama' ? 'Ollama' : 'WebLLM'}` : undefined, status: 'En cola', text: '' };
      });
      setTrace({ state: 'running', phase: 'ejecutando agentes permitidos', steps });
      const results: Array<Record<string, unknown>> = new Array(tasks.length);
      const executeTask = async (index: number) => {
        const task = tasks[index]; const step = steps[index]; const agent = agentByKey.get(task.executorKey)!;
        setTrace(current => ({ ...current, steps: current.steps.map(item => item.id === step.id ? { ...item, status: 'Ejecutando' } : item) }));
        try {
          const result: NetworkResult = agent.source === 'local'
            ? { ...(await localChat(agent.backend!, { model: agent.model, messages: [{ role: 'user', content: task.objective }], max_output_tokens: 768 }, signal)), workerId: `Este equipo · ${agent.backend === 'ollama' ? 'Ollama' : 'WebLLM'}` }
            : await networkChat(agent.model, [{ role: 'user', content: task.objective }], signal);
          setTrace(current => ({ ...current, steps: current.steps.map(item => item.id === step.id ? { ...item, status: 'Resultado enviado', text: result.text, worker: result.workerId || item.worker, receipt: result.receipt } : item) }));
          results[index] = { objective: task.objective, executor: agent.label, text: result.text };
        } catch (error: any) {
          const message = error?.message || String(error);
          setTrace(current => ({ ...current, steps: current.steps.map(item => item.id === step.id ? { ...item, status: 'Falló', error: message } : item) }));
          results[index] = { objective: task.objective, executor: agent.label, error: message };
        }
      };
      const external = tasks.map((task, index) => ({ task, index })).filter(({ task }) => agentByKey.get(task.executorKey)?.source === 'network');
      const externalPromise = Promise.all(external.map(({ index }) => executeTask(index)));
      for (const { index } of tasks.map((task, index) => ({ task, index })).filter(({ task }) => agentByKey.get(task.executorKey)?.source === 'local')) await executeTask(index);
      await externalPromise;
      setTrace(current => ({ ...current, phase: principalSource === 'local' ? 'sintetizando localmente' : 'enviando resultados al principal externo' }));
      const synthesis = await invokePrincipal([...history, { role: 'user', content: `Resultados de los agentes permitidos:\n${JSON.stringify(results, null, 2)}\n\nRespondé la solicitud original integrando únicamente resultados útiles. Indicá cualquier fallo relevante.` }]);
      setMessages(current => current.map(message => message.id === answer.id ? { ...message, text: synthesis.text } : message));
      setTrace(current => ({ ...current, state: 'completed', phase: 'completado' }));
    } catch (error: any) {
      const msg = error?.name === 'AbortError' ? 'Ejecución cancelada.' : `No pude completar la solicitud: ${error?.message || error}`;
      setMessages(v => v.map(m => m.id === answer.id ? { ...m, text: m.text || msg } : m));
    } finally { setRunning(false); abort.current = null; }
  }, [agentsEnabled, executionMode, localBackend, localChat, messages, model, networkChat, permittedAgents, principalSource, running]);

  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: running,
    convertMessage: m => ({ id: m.id, role: m.role, content: [{ type: 'text' as const, text: m.text }] }),
    onNew: async m => run(textFromContent(m.content)),
    onCancel: async () => abort.current?.abort(),
  });
  const availableModels = activeModels;
  const executionReady = Boolean(model && activeCatalog.find(item => item.id === model)?.available);
  const distributed = agentsEnabled && permittedAgents.length > 0;
  const policyReady = executionMode === 'local' || publicAccepted;
  const principalLabel = principalSource === 'network' ? 'Red Loxi' : localBackend === 'ollama' ? 'Ollama local' : 'WebLLM local';
  const chooseLocalModel = (backend: LocalBackend, id: string) => {
    setPrincipalSource('local'); setLocalBackend(backend); setModel(id);
  };
  const chooseNetworkPrincipal = (id: string) => {
    setExecutionMode('network'); setPrincipalSource('network'); setModel(id);
  };
  const toggleLocalAgent = (backend: LocalBackend, id: string) => {
    const key = localAgentKey(backend, id);
    setLocalAgentKeys(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key]);
  };
  const toggleNetworkAgent = (id: string) => setNetworkAgentModels(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
  const activateWebLLM = async (id: string) => {
    if (webLLM.modelId === id) {
      chooseLocalModel('webllm', id);
      return;
    }
    if (await loadWebLLM(id)) chooseLocalModel('webllm', id);
  };

  return <AssistantRuntimeProvider runtime={runtime}>
    <div className="shell">
      <header>
        <div className="brand"><div className="mark"><Boxes/></div><div><b>Loxi AI</b><span>Red de agentes distribuida</span></div></div>
        <div className="header-actions">
          {extensionVersion ? <span className="extension-status compact" title={`Extensión Loxi ${extensionVersion} instalada`}><Check/></span> : <a className="extension-download compact" href="/loxi-ai-worker.zip" download title="Descargar extensión de Loxi"><Download/></a>}
          <div className={`network ${executionReady ? 'online' : ''}`}><Wifi/> {executionMode === 'network' ? `${catalog.filter(item => item.available).length} modelos en red` : executionReady ? `${principalLabel} listo` : 'Modelo local no disponible'}</div>
        </div>
      </header>
      <main>
        <aside className="settings app-nav">
          <div className="eyebrow">Espacio de trabajo</div>
          <nav>
            <button className={screen === 'chat' ? 'active' : ''} onClick={() => setScreen('chat')}><MessageSquare/><span><b>Chat</b><small>Conversación y misiones</small></span></button>
            <button className={screen === 'local-models' ? 'active' : ''} onClick={() => setScreen('local-models')}><Cpu/><span><b>Modelos locales</b><small>Ollama y WebLLM</small></span></button>
            <button className={screen === 'network-agents' ? 'active' : ''} onClick={() => setScreen('network-agents')}><Radio/><span><b>Agentes externos</b><small>Principales disponibles</small></span></button>
            <button className={screen === 'settings' ? 'active' : ''} onClick={() => setScreen('settings')}><Settings2/><span><b>Configuración</b><small>Modo y participación</small></span></button>
          </nav>
          <div className="route-summary"><span>{executionMode === 'local' ? 'Local privado' : 'Red Loxi'}</span><b>{principalLabel}</b><small>{model || 'Sin modelo seleccionado'}</small></div>
        </aside>

        {screen === 'chat' && <section className="chat">
          <ThreadPrimitive.Root className="thread-root">
            <ThreadPrimitive.Viewport className="viewport">
              <div className="execution-bar">
                <button onClick={() => setScreen('settings')}><span>Modo</span><b>{executionMode === 'local' ? 'Local privado' : 'Red Loxi'}</b></button>
                <button onClick={() => setScreen(principalSource === 'network' ? 'network-agents' : 'local-models')}><span>Principal</span><b>{principalLabel}</b></button>
                <label><span>Modelo</span><select value={model} onChange={event => setModel(event.target.value)} disabled={running}>{availableModels.map(id => <option key={id} value={id}>{webLLM.models.find(item => item.id === id)?.label || id}</option>)}</select></label>
              </div>
              <ThreadPrimitive.Empty><div className="welcome"><div className="hero-icon"><Sparkles/></div><h1>¿Qué querés resolver?</h1><p>{executionMode === 'local' ? `La respuesta se ejecuta de forma privada con ${principalLabel}.` : principalSource === 'local' ? `Tu ${principalLabel} dirige la misión y decide qué delegar a Loxi.` : distributed ? 'Un principal de la red puede distribuir el trabajo y combinar resultados.' : 'El agente externo seleccionado responde directamente.'}</p>{distributed && <div className="suggestions"><button onClick={() => run('Investigá un producto de IA distribuida: delegá en paralelo la búsqueda de alternativas y el análisis de necesidades de usuarios, inspeccioná fuentes públicas y después compará los resultados con enlaces.')}>Probar misión distribuida</button><button onClick={() => run('Analizá este pedido y distribuí únicamente las partes que se beneficien de trabajo independiente.')}>Probar decisión automática</button></div>}</div></ThreadPrimitive.Empty>
              <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }}/>
              {trace.state !== 'idle' && <MissionTrace trace={trace}/>}
              <ThreadPrimitive.ViewportFooter className="footer">
                {executionMode === 'network' && !publicAccepted && <label className="mobile-public-consent visible"><input type="checkbox" checked={publicAccepted} onChange={event => acceptPublicNotice(event.target.checked)}/><span><b>Pool público:</b> otro participante puede leer las subtareas enviadas a la red. No envíes secretos.</span></label>}
                <ComposerPrimitive.Root className="composer"><ComposerPrimitive.Input placeholder={executionReady ? executionMode === 'network' ? 'Escribí una tarea para Loxi…' : `Escribí un mensaje para ${principalLabel}…` : 'Elegí y cargá un modelo principal…'} disabled={!executionReady || !policyReady}/>{running ? <ComposerPrimitive.Cancel className="send cancel"><CircleStop/></ComposerPrimitive.Cancel> : <ComposerPrimitive.Send className="send" disabled={!executionReady || !policyReady}><Send/></ComposerPrimitive.Send>}</ComposerPrimitive.Root>
                <small>{executionMode === 'local' ? 'Privado: esta ejecución no utiliza Architect, Orchestrator ni el pool público.' : !publicAccepted ? 'Aceptá el aviso del pool público para comenzar.' : principalSource === 'local' ? 'Tu principal corre localmente; solo las subtareas que decida delegar salen a la red.' : distributed ? 'Loxi distribuye las subtareas y el principal remoto sintetiza la respuesta.' : 'Un agente externo de la red ejecutará la solicitud.'}</small>
              </ThreadPrimitive.ViewportFooter>
            </ThreadPrimitive.Viewport>
          </ThreadPrimitive.Root>
        </section>}

        {screen === 'local-models' && <section className="workspace-screen">
          <div className="screen-head"><div><span>Este equipo</span><h1>Modelos locales</h1><p>Elegí qué modelo usar como principal. Esto no activa la participación pública.</p></div></div>
          <div className={`extension-card wide ${extensionVersion ? 'installed' : ''}`}>{extensionVersion ? <Check/> : <Download/>}<div><b>{extensionVersion ? `Extensión Loxi ${extensionVersion} conectada` : 'Instalá la extensión para usar modelos locales'}</b><span>{extensionVersion ? 'La página puede comunicarse de forma privada con Ollama y WebLLM.' : 'Descargala, descomprimila y cargá la carpeta desde chrome://extensions.'}</span>{!extensionVersion && <a href="/loxi-ai-worker.zip" download>Descargar extensión</a>}</div></div>
          {extensionVersion && <div className="sharing-card"><Radio/><div><b>{sharedModels.length ? `${sharedModels.length} modelo${sharedModels.length === 1 ? '' : 's'} elegido${sharedModels.length === 1 ? '' : 's'} para aportar` : 'No estás aportando modelos'}</b><span>{sharedModels.length ? ['connected','working'].includes(workerStatus) ? 'El worker anuncia solamente esta selección. Tus demás modelos siguen privados.' : 'La selección está guardada. Conectá el worker desde la extensión para publicarla.' : 'Elegir un principal o un agente local no lo publica automáticamente.'}</span>{shareError && <small>{shareError}</small>}</div>{sharedModels.length > 0 && <button onClick={() => requestLocal('share-models', { modelIds: [] }).then(() => setSharedModels([])).catch(error => setShareError(error?.message || 'No se pudo quitar la selección'))}>Quitar todos</button>}</div>}
          <div className="screen-section"><div className="section-title"><div><h2>Ollama</h2><p>{localEndpoint || 'Detección local automática'}</p></div></div><div className="model-grid">{localCatalog.length ? localCatalog.map(item => {
            const selected = principalSource === 'local' && localBackend === 'ollama' && model === item.id;
            const shared = sharedModels.includes(item.id);
            const loaded = runningOllama.some(runningModel => runningModel.name === item.id);
            const agent = localAgentKeys.includes(localAgentKey('ollama', item.id));
            return <div key={item.id} className={`model-card ${selected ? 'selected' : ''} ${shared ? 'shared' : ''}`}><Cpu/><div><b>{item.id}</b><span>Instalado en Ollama · {item.tools ? 'tools y JSON' : 'JSON'}</span><small>{loaded ? 'Cargado en memoria por Ollama' : 'En disco · se carga al usarlo'}{agent ? ' · agente local permitido' : ''}{shared ? ' · elegido para aportar' : ''}</small></div><div className="model-actions"><button className="primary" disabled={running} onClick={() => chooseLocalModel('ollama', item.id)}>{selected ? 'Principal' : 'Usar como principal'}</button><button disabled={running} onClick={() => setOllamaLoaded(item.id, !loaded)}>{loaded ? 'Liberar memoria' : 'Cargar en memoria'}</button><button className={agent ? 'share active' : 'share'} disabled={running} onClick={() => toggleLocalAgent('ollama', item.id)}>{agent ? 'Agente local permitido' : 'Permitir como agente'}</button><button className={shared ? 'share active' : 'share'} disabled={running} onClick={() => setModelShared(item.id, !shared)}>{shared ? 'Elegido para aportar' : 'Aportar a Loxi'}</button></div></div>;
          }) : <div className="empty-panel">{localError ? `Ollama no respondió: ${localError}` : 'Iniciá Ollama o configurá su puerto desde la extensión.'}</div>}</div></div>
          <div className="screen-section"><div className="section-title"><div><h2>WebLLM</h2><p>Solo un modelo puede ocupar memoria WebGPU. Los demás permanecen descargados en disco.</p></div><span className="catalog-count">{visibleWebModels.length} de {webLLM.models.length}</span></div>
          <div className="model-browser">
            <div className="model-search"><input value={webModelSearch} onChange={event => setWebModelSearch(event.target.value)} placeholder="Buscar por nombre, familia o variante…"/></div>
            <div className="model-view-tabs"><button className={webModelView === 'recommended' ? 'active' : ''} onClick={() => chooseWebModelView('recommended')}>Recomendados</button><button className={webModelView === 'downloaded' ? 'active' : ''} onClick={() => chooseWebModelView('downloaded')}>Descargados ({downloadedWebModelCount})</button><button className={webModelView === 'all' ? 'active' : ''} onClick={() => chooseWebModelView('all')}>Catálogo completo</button></div>
            <div className="model-filters"><label>Uso<select value={webModelUseCase} onChange={event => setWebModelUseCase(event.target.value as typeof webModelUseCase)}><option value="all">Todos</option><option value="general">General</option><option value="code">Programación</option><option value="reasoning">Razonamiento</option></select></label><label>Memoria estimada<select value={webModelMemory} onChange={event => setWebModelMemory(event.target.value as typeof webModelMemory)}><option value="all">Sin límite</option><option value="2">Hasta 2 GB</option><option value="4">Hasta 4 GB</option><option value="8">Hasta 8 GB</option></select></label></div>
          </div>
          {webLLM.loading && <div className="webllm-progress wide"><i style={{ width: `${Math.round(webLLM.progress.progress * 100)}%` }}/><span>{webLLM.progress.text || 'Procesando…'}{/^(Liberando|Eliminando)/.test(webLLM.progress.text || '') ? '' : ` (${Math.round(webLLM.progress.progress * 100)}%)`}</span></div>}
          <div className="model-grid">{visibleWebModels.map(item => {
            const selected = principalSource === 'local' && localBackend === 'webllm' && model === item.id;
            const shared = sharedModels.includes(item.id);
            const agent = localAgentKeys.includes(localAgentKey('webllm', item.id));
            return <div key={item.id} className={`model-card web ${selected ? 'selected' : ''} ${shared ? 'shared' : ''} ${item.supported ? '' : 'unsupported'}`}><Bot/><div><div className="model-badges">{item.recommended && <em>Recomendado</em>}<i>{item.family}</i><i>{item.useCase === 'code' ? 'Código' : item.useCase === 'reasoning' ? 'Razonamiento' : 'General'}</i><i>{item.quantization}</i></div><b title={item.id}>{item.label}</b><span>{item.description} · ~{item.vramMB} MB</span><small className={item.supported ? '' : 'unsupported-status'}>{!item.supported ? item.unsupportedReason : item.loaded ? 'Cargado en memoria WebGPU' : item.cached ? 'Descargado en disco · no ocupa memoria WebGPU' : 'No descargado'}{agent ? ' · agente local permitido' : ''}{shared ? ' · elegido para aportar' : ''}</small></div><div className="model-actions"><button className="primary" disabled={!item.supported || webLLM.loading || (item.loaded && selected)} onClick={() => activateWebLLM(item.id)}>{item.loaded ? selected ? 'Principal' : 'Usar como principal' : item.cached ? 'Cargar y usar' : 'Descargar y usar'}</button>{item.cached && <button className={agent ? 'share active' : 'share'} disabled={!item.supported || webLLM.loading} onClick={() => toggleLocalAgent('webllm', item.id)}>{agent ? 'Agente local permitido' : 'Permitir como agente'}</button>}{item.cached && <button className={shared ? 'share active' : 'share'} disabled={!item.supported || webLLM.loading} onClick={() => setModelShared(item.id, !shared)}>{shared ? 'Elegido para aportar' : 'Aportar a Loxi'}</button>}{item.loaded && <button disabled={webLLM.loading || running} onClick={unloadWebLLM}>Liberar memoria</button>}{item.cached && <button className="delete" disabled={webLLM.loading || running} onClick={() => deleteWebLLM(item.id)}>Eliminar descarga</button>}</div></div>;
          })}{!visibleWebModels.length && <div className="empty-panel">{webModelView === 'downloaded' ? 'Todavía no hay modelos WebLLM descargados en este navegador.' : 'No encontramos modelos para esos filtros. Probá ampliar la memoria o buscar en el catálogo completo.'}</div>}</div>{webLLMError && <p className="webllm-error">{webLLMError}</p>}</div>
        </section>}

        {screen === 'network-agents' && <section className="workspace-screen">
          <div className="screen-head"><div><span>Red Loxi</span><h1>Agentes externos</h1><p>Ofertas de otros equipos disponibles para actuar como principal. Los modelos aportados por este equipo se excluyen.</p></div><button className="secondary-action" onClick={refresh}><RefreshCw/>Actualizar</button></div>
          <div className="network-explainer"><Radio/><div><b>Catálogo externo agregado</b><span>Cada tarjeta representa un modelo ofrecido por otros workers. La selección del worker concreto la realiza Loxi al comenzar la tarea.</span></div></div>
          <div className="agent-grid">{catalog.length ? catalog.map(item => { const principal = principalSource === 'network' && model === item.id; const agent = networkAgentModels.includes(item.id); return <div key={item.id} className={`agent-card ${principal ? 'selected' : ''} ${item.available ? '' : 'busy'}`}><div className="agent-icon"><Bot/></div><div><b>{item.id}</b><span>{item.available} disponible{item.available === 1 ? '' : 's'} de {item.providers} · {item.tools ? 'tools' : 'JSON'}</span></div><div className="model-actions"><button disabled={!item.available} onClick={() => chooseNetworkPrincipal(item.id)}>{principal ? 'Principal actual' : item.available ? 'Usar como principal' : 'Sin capacidad'}</button><button className={agent ? 'share active' : 'share'} disabled={!item.available} onClick={() => toggleNetworkAgent(item.id)}>{agent ? 'Agente permitido' : 'Permitir como agente'}</button></div></div>; }) : <div className="empty-panel">Todavía no hay agentes externos disponibles. La lista se actualiza automáticamente.</div>}</div>
        </section>}

        {screen === 'settings' && <section className="workspace-screen settings-screen">
          <div className="screen-head"><div><span>Preferencias</span><h1>Configuración de ejecución</h1><p>El modo y el principal son decisiones independientes.</p></div></div>
          <div className="config-block"><h2>1. Modo de ejecución</h2><div className="choice-grid"><button className={executionMode === 'local' ? 'selected' : ''} onClick={() => setExecutionMode('local')}><MonitorCog/><b>Local privado</b><span>Todo se ejecuta en este equipo. Ningún prompt sale a Loxi.</span></button><button className={executionMode === 'network' ? 'selected' : ''} onClick={() => setExecutionMode('network')}><Radio/><b>Red Loxi</b><span>El principal puede delegar trabajo en agentes externos.</span></button></div></div>
          <div className="config-block"><h2>2. Origen del principal</h2>{executionMode === 'local' ? <div className="locked-choice"><Check/><div><b>Mi equipo</b><span>El modo privado requiere un modelo local.</span></div></div> : <div className="choice-grid"><button className={principalSource === 'local' ? 'selected' : ''} onClick={() => setPrincipalSource('local')}><Cpu/><b>Mi equipo</b><span>Ollama o WebLLM dirige y delega solo lo necesario.</span></button><button className={principalSource === 'network' ? 'selected' : ''} onClick={() => setPrincipalSource('network')}><Bot/><b>Red Loxi</b><span>Un agente externo dirige la misión.</span></button></div>}</div>
          <div className="config-block inline-config"><div><h2>3. Coordinación con agentes</h2><p>El principal puede usar únicamente los {permittedAgents.length} agente{permittedAgents.length === 1 ? '' : 's'} que permitiste. Los agentes locales se ejecutan de a uno en este equipo.</p></div><AgentSwitch enabled={agentsEnabled} disabled={running} onChange={setAgentsEnabled}/></div>
          {principalSource === 'network' && localAgentKeys.length > 0 && <div className="public-notice"><AlertTriangle/><div><b>Principal externo con agentes locales</b><span>Las respuestas producidas por tus agentes locales se enviarán al principal externo para que sintetice el resultado final.</span></div></div>}
          {executionMode === 'network' && <div className="public-notice"><AlertTriangle/><div><b>Pool público experimental</b><span>Los participantes que procesen subtareas pueden leerlas. No envíes secretos ni información confidencial.</span><label><input type="checkbox" checked={publicAccepted} onChange={event => acceptPublicNotice(event.target.checked)}/> Entiendo y quiero utilizar la red</label></div></div>}
          <div className="config-block participation"><h2>Aportar capacidad</h2><p>Usar un modelo como principal o agente local no lo publica. Podés elegir varios modelos en <b>Modelos locales</b>; la extensión solamente conecta o desconecta el worker. Los modelos no elegidos siguen privados.</p></div>
        </section>}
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
