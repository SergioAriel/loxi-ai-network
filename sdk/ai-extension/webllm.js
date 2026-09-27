import { CreateMLCEngine, deleteModelAllInfoInCache, hasModelInCache, prebuiltAppConfig } from '@mlc-ai/web-llm';

const RECOMMENDED_MODELS = new Map([
  ['gemma3-1b-it-q4f16_1-MLC', { rank: 1, label: 'Gemma 3 1B', description: 'Liviano y con mejor calidad para empezar.' }],
  ['Llama-3.2-1B-Instruct-q4f16_1-MLC', { rank: 2, label: 'Llama 3.2 1B', description: 'Modelo general compacto y estable.' }],
  ['Qwen3.5-0.8B-q4f16_1-MLC', { rank: 3, label: 'Qwen 3.5 0.8B', description: 'Modelo moderno y eficiente para uso general.' }],
  ['Qwen2.5-1.5B-Instruct-q4f16_1-MLC', { rank: 4, label: 'Qwen 2.5 1.5B', description: 'Buen equilibrio entre calidad, idiomas y memoria.' }],
  ['Llama-3.2-3B-Instruct-q4f16_1-MLC', { rank: 5, label: 'Llama 3.2 3B', description: 'Mayor calidad general para equipos con más memoria.' }],
  ['Qwen2.5-3B-Instruct-q4f16_1-MLC', { rank: 6, label: 'Qwen 2.5 3B', description: 'General y multilingüe, con buen seguimiento de instrucciones.' }],
  ['Qwen3-4B-q4f16_1-MLC', { rank: 7, label: 'Qwen 3 4B', description: 'Más capaz para tareas complejas y razonamiento.' }],
  ['Phi-4-mini-instruct-q4f16_1-MLC', { rank: 8, label: 'Phi 4 Mini', description: 'Alternativa compacta orientada al razonamiento.' }],
]);

const MODEL_OVERRIDE_FIXES = new Map([
  // La configuración publicada de Gemma 3 declara sliding_window_size=512,
  // mientras WebLLM 0.2.85 añade context_window_size=4096. El runtime no
  // permite ambas estrategias activas simultáneamente.
  ['gemma3-1b-it-q4f16_1-MLC', { sliding_window_size: -1 }],
]);

export function normalizeModelRecord(record) {
  const fix = MODEL_OVERRIDE_FIXES.get(record.model_id);
  return fix ? { ...record, overrides: { ...(record.overrides || {}), ...fix } } : { ...record };
}

const appConfig = {
  ...prebuiltAppConfig,
  cacheBackend: 'cache',
  model_list: prebuiltAppConfig.model_list.map(normalizeModelRecord),
};
const records = new Map(appConfig.model_list.map(record => [record.model_id, record]));

function isChatModel(record) {
  const id = record.model_id;
  if (record.model_type === 1 || record.model_type === 2) return false;
  if (/embed|vision|vlm|-base-/i.test(id)) return false;
  return /instruct|chat|hermes|zephyr|reasoning|math|qwen3|gemma3|smollm/i.test(id);
}

const chatRecords = appConfig.model_list.filter(isChatModel);

function familyFor(id) {
  if (/qwen/i.test(id)) return 'Qwen';
  if (/llama/i.test(id)) return 'Llama';
  if (/gemma/i.test(id)) return 'Gemma';
  if (/phi/i.test(id)) return 'Phi';
  if (/mistral|ministral/i.test(id)) return 'Mistral';
  if (/smollm/i.test(id)) return 'SmolLM';
  if (/deepseek/i.test(id)) return 'DeepSeek';
  return id.split('-')[0];
}

function useCaseFor(id) {
  if (/coder|code/i.test(id)) return 'code';
  if (/reasoning|math|deepseek-r1|wizardmath/i.test(id)) return 'reasoning';
  return 'general';
}

function labelFor(id) {
  return id
    .replace(/-q\d+f\d+(?:_\d+)?(?:-MLC(?:-\d+k)?)?$/i, '')
    .replace(/-MLC(?:-\d+k)?$/i, '')
    .replaceAll('-', ' ');
}

function validateTask(task) {
  if (!task?.model || !Array.isArray(task.messages) || !task.messages.length) {
    throw new Error('A model and nonempty messages are required');
  }
  if (task.tools) throw new Error('Los modelos WebLLM de este POV todavía no ofrecen tools');
}

export class WebLLMAdapter {
  constructor({ cacheProbe = hasModelInCache, cacheDelete = deleteModelAllInfoInCache } = {}) {
    this.engine = null;
    this.modelId = null;
    this.loading = null;
    this.busy = false;
    this.cachedModelIds = null;
    this.cacheProbe = cacheProbe;
    this.cacheDelete = cacheDelete;
    this.progress = { progress: 0, text: '' };
  }

  async cacheState({ refresh = false } = {}) {
    if (this.cachedModelIds && !refresh) return this.cachedModelIds;
    const entries = await Promise.all(chatRecords.map(async record => {
      try { return [record.model_id, await this.cacheProbe(record.model_id, appConfig)]; }
      catch { return [record.model_id, false]; }
    }));
    this.cachedModelIds = new Set(entries.filter(([, cached]) => cached).map(([id]) => id));
    return this.cachedModelIds;
  }

  async support() {
    if (!navigator.gpu) return { webgpu: false, shaderF16: false, maxStorageBufferBindingSize: 0 };
    try {
      const adapter = await navigator.gpu.requestAdapter();
      return {
        webgpu: Boolean(adapter),
        shaderF16: Boolean(adapter?.features?.has('shader-f16')),
        maxStorageBufferBindingSize: Number(adapter?.limits?.maxStorageBufferBindingSize || 0),
      };
    } catch {
      return { webgpu: false, shaderF16: false, maxStorageBufferBindingSize: 0 };
    }
  }

  async catalog({ refreshCache = false } = {}) {
    const support = await this.support();
    const cachedModelIds = await this.cacheState({ refresh: refreshCache });
    const models = await Promise.all(chatRecords.map(async record => {
      const id = record.model_id;
      const recommendation = RECOMMENDED_MODELS.get(id);
      const requiresShaderF16 = record.required_features?.includes('shader-f16') || id.includes('f16');
      const requiredBufferBytes = Number(record.buffer_size_required_bytes || 0);
      const bufferSupported = !requiredBufferBytes || support.maxStorageBufferBindingSize >= requiredBufferBytes;
      const supported = support.webgpu && (!requiresShaderF16 || support.shaderF16) && bufferSupported;
      return {
        id,
        label: recommendation?.label || labelFor(id),
        description: recommendation?.description || `${familyFor(id)} · ${useCaseFor(id) === 'code' ? 'programación' : useCaseFor(id) === 'reasoning' ? 'razonamiento' : 'uso general'}`,
        family: familyFor(id),
        useCase: useCaseFor(id),
        quantization: id.match(/q\d+f\d+(?:_\d+)?/i)?.[0] || 'otra',
        recommended: Boolean(recommendation),
        recommendationRank: recommendation?.rank || 999,
        lowResource: Boolean(record.low_resource_required),
        cached: cachedModelIds.has(id),
        loaded: this.modelId === id,
        supported,
        unsupportedReason: !support.webgpu ? 'WebGPU no disponible'
          : requiresShaderF16 && !support.shaderF16 ? 'Requiere shader-f16'
            : !bufferSupported ? 'Supera el límite de buffers de esta GPU' : '',
        requiresShaderF16,
        vramMB: Math.round(record?.vram_required_MB || 0),
      };
    }));
    models.sort((a, b) => a.recommendationRank - b.recommendationRank || a.vramMB - b.vramMB || a.label.localeCompare(b.label));
    return { ...support, loading: Boolean(this.loading), progress: this.progress, modelId: this.modelId, models };
  }

  async cachedModels() {
    const catalog = await this.catalog();
    return catalog.models.filter(model => model.cached && model.supported);
  }

  hasModel(modelId) {
    return chatRecords.some(record => record.model_id === modelId);
  }

  async load(modelId) {
    const selected = chatRecords.find(record => record.model_id === modelId);
    if (!selected) throw new Error('El modelo WebLLM solicitado no es un modelo de chat compatible');
    const support = await this.support();
    if (!support.webgpu) throw new Error('Este navegador o equipo no expone WebGPU');
    if ((selected.required_features?.includes('shader-f16') || modelId.includes('f16')) && !support.shaderF16) {
      throw new Error('Este equipo no soporta shader-f16; elegí una variante q4f32');
    }
    if (selected.buffer_size_required_bytes && support.maxStorageBufferBindingSize < selected.buffer_size_required_bytes) {
      throw new Error('Este modelo supera el límite de buffers WebGPU del equipo');
    }
    if (this.modelId === modelId && this.engine) return this.catalog();
    if (this.loading) return this.loading;
    this.progress = { progress: 0, text: 'Preparando descarga…' };
    this.loading = (async () => {
      if (this.engine) await this.engine.unload();
      this.engine = null;
      this.modelId = null;
      this.engine = await CreateMLCEngine(modelId, {
        appConfig,
        initProgressCallback: report => {
          this.progress = {
            progress: Math.max(0, Math.min(1, Number(report?.progress || 0))),
            text: report?.text || 'Preparando el modelo…',
          };
        },
      });
      this.modelId = modelId;
      if (!this.cachedModelIds) this.cachedModelIds = new Set();
      if (await this.cacheProbe(modelId, appConfig)) this.cachedModelIds.add(modelId);
      else this.cachedModelIds.delete(modelId);
      this.progress = { progress: 1, text: 'Modelo listo' };
    })();
    try {
      await this.loading;
    } finally {
      this.loading = null;
    }
    // Construir el estado después de limpiar `this.loading`; de otro modo la
    // UI recibe 100% completado junto con loading=true y bloquea sus botones.
    return this.catalog();
  }

  async unload() {
    if (this.busy) throw new Error('Esperá a que termine la respuesta antes de liberar el modelo');
    if (this.loading) {
      try { await this.loading; } catch { /* nothing was left loaded */ }
    }
    if (this.engine) await this.engine.unload();
    this.engine = null;
    this.modelId = null;
    this.progress = { progress: 0, text: 'Memoria WebGPU liberada' };
    return this.catalog();
  }

  async delete(modelId) {
    if (!this.hasModel(modelId)) throw new Error('El modelo WebLLM solicitado no existe en el catálogo');
    if (this.busy) throw new Error('Esperá a que termine la respuesta antes de eliminar el modelo');
    if (this.loading) throw new Error('Esperá a que termine la operación actual');
    if (this.modelId === modelId) {
      if (this.engine) await this.engine.unload();
      this.engine = null;
      this.modelId = null;
    }
    this.progress = { progress: 0, text: 'Eliminando modelo de la caché…' };
    await this.cacheDelete(modelId, appConfig);
    if (!this.cachedModelIds) this.cachedModelIds = new Set();
    this.cachedModelIds.delete(modelId);
    this.progress = { progress: 0, text: 'Modelo eliminado de la caché' };
    return this.catalog({ refreshCache: true });
  }

  async ensureLoaded(modelId) {
    if (this.engine && this.modelId === modelId) return;
    if (!(await this.cacheState()).has(modelId)) {
      throw new Error('Primero descargá este modelo WebLLM desde la página');
    }
    await this.load(modelId);
  }

  async *chat(task, { signal } = {}) {
    validateTask(task);
    if (this.busy) throw new Error('El modelo WebLLM está ocupado');
    await this.ensureLoaded(task.model);
    this.busy = true;
    const interrupt = () => { this.engine?.interruptGenerate(); };
    signal?.addEventListener('abort', interrupt, { once: true });
    try {
      const responseFormat = task.format ? {
        type: 'json_object',
        ...(typeof task.format === 'object' ? { schema: JSON.stringify(task.format) } : {}),
      } : undefined;
      const stream = await this.engine.chat.completions.create({
        model: task.model,
        messages: task.messages,
        max_tokens: task.max_output_tokens ?? 128,
        temperature: task.format ? 0 : 0.2,
        stream: true,
        stream_options: { include_usage: true },
        ...(responseFormat ? { response_format: responseFormat } : {}),
      });
      let usage = null;
      let finishReason = null;
      for await (const chunk of stream) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const text = chunk.choices?.[0]?.delta?.content || '';
        if (text) yield { type: 'delta', text };
        finishReason = chunk.choices?.[0]?.finish_reason || finishReason;
        if (chunk.usage) usage = {
          input_tokens: chunk.usage.prompt_tokens ?? null,
          output_tokens: chunk.usage.completion_tokens ?? null,
        };
      }
      yield { type: 'completed', model: task.model, finish_reason: finishReason || 'stop', usage };
    } finally {
      signal?.removeEventListener('abort', interrupt);
      this.busy = false;
    }
  }
}
