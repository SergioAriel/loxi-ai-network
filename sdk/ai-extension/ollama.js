// Port del OllamaAdapter de sdk/ai/src/index.mjs al navegador.
// La única diferencia: WebSocket/fetch son nativos (sin dependencia 'ws').
// El protocolo contra Ollama local es idéntico: /api/tags, /api/show, /api/chat.
function validateTask(task) {
  if (!task?.model || !Array.isArray(task.messages) || !task.messages.length) {
    throw new Error('A model and nonempty messages are required');
  }
  for (const message of task.messages) {
    if (!['system', 'user', 'assistant', 'tool'].includes(message.role) || (typeof message.content !== 'string' && !(message.role === 'assistant' && Array.isArray(message.tool_calls)))) {
      throw new Error('This first version supports text messages only');
    }
  }
  if (!Number.isInteger(task.max_output_tokens ?? 128) || (task.max_output_tokens ?? 128) < 1) {
    throw new Error('max_output_tokens must be a positive integer');
  }
}

async function* records(body) {
  if (!body) throw new Error('Missing inference response body');
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      if (line) yield JSON.parse(line);
    }
  }
  pending += decoder.decode();
  if (pending.trim()) yield JSON.parse(pending);
}

/** Un slot local. Sin descargas automáticas de modelos. */
export class OllamaAdapter {
  constructor({ baseUrl = 'http://127.0.0.1:11434', timeoutMs = 90_000 } = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.timeoutMs = timeoutMs;
    this.busy = false;
  }

  async models({ signal } = {}) {
    const response = await fetch(`${this.baseUrl}/api/tags`, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`Model discovery failed: HTTP ${response.status}`);
    const data = await response.json();
    const models = [];
    for (const { name, digest } of data.models || []) {
      const details = await fetch(`${this.baseUrl}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: name }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs),
      });
      if (!details.ok) throw new Error(`Model inspection failed: HTTP ${details.status}`);
      const info = await details.json();
      // Embedding-only models and cloud aliases cannot serve this local chat offer.
      if (info.capabilities?.includes('completion') && !info.remote_host && !info.remote_model) {
        models.push({ name, digest, tools: info.capabilities.includes('tools') });
      }
    }
    return models;
  }

  async runningModels({ signal } = {}) {
    const response = await fetch(`${this.baseUrl}/api/ps`, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`Running model discovery failed: HTTP ${response.status}`);
    const data = await response.json();
    return (data.models || []).map(model => ({
      name: model.name || model.model,
      size: model.size ?? null,
      sizeVram: model.size_vram ?? null,
      expiresAt: model.expires_at ?? null,
      contextLength: model.context_length ?? null,
    }));
  }

  async setLoaded(modelId, loaded, { signal } = {}) {
    const models = await this.models({ signal });
    if (!models.some(model => model.name === modelId)) throw new Error('El modelo solicitado no está instalado en Ollama');
    const response = await fetch(`${this.baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({ model: modelId, prompt: '', stream: false, keep_alive: loaded ? -1 : 0 }),
    });
    if (!response.ok) throw new Error(`${loaded ? 'Model load' : 'Model unload'} failed: HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    await response.json();
    return this.runningModels({ signal });
  }

  async capabilities(options) {
    const models = await this.models(options);
    return models.length ? ['ai.chat', ...models.flatMap(({ name, tools }) => [`ai.model:${name}`, `ai.json:${name}`, ...(tools ? [`ai.tools:${name}`] : [])])] : [];
  }

  async *chat(task, { signal } = {}) {
    validateTask(task);
    if (this.busy) throw new Error('Worker is busy');
    this.busy = true;
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const models = await this.models({ signal: combined });
      const model = models.find(({ name }) => name === task.model);
      if (!model) throw new Error('Requested model is not installed');
      if (task.tools && !model.tools) throw new Error('Requested model does not support tools');
      const response = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: combined,
        body: JSON.stringify({
          model: task.model,
          messages: task.messages,
          ...(task.tools ? { tools: task.tools } : {}),
          ...(task.format ? { format: task.format } : {}),
          stream: true,
          think: false,
          options: { num_predict: task.max_output_tokens ?? 128, temperature: task.tools || task.format ? 0 : 0.2 },
          // Loaded models remain resident until the user explicitly releases
          // them from the web UI (or Ollama evicts them under resource pressure).
          keep_alive: -1,
        }),
      });
      if (!response.ok) throw new Error(`Inference failed: HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
      const calls = [];
      for await (const record of records(response.body)) {
        if (record.error) throw new Error(record.error);
        if (record.message?.tool_calls) calls.push(...record.message.tool_calls);
        if (record.message?.content) yield { type: 'delta', text: record.message.content };
        if (record.done) {
          yield {
            type: 'completed',
            model: task.model,
            tool_calls: calls,
            finish_reason: record.done_reason ?? null,
            usage: { input_tokens: record.prompt_eval_count ?? null, output_tokens: record.eval_count ?? null },
          };
          return;
        }
      }
      throw new Error('Inference stream ended without completion');
    } finally {
      this.busy = false;
    }
  }
}
