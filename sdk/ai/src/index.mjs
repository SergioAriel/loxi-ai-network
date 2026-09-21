/** Exact capability labels are mandatory; cache affinities are only preferences. */
export function chatRequirement(id, model) {
  if (!id || !model) throw new Error('Task id and model are required');
  return {
    id,
    required_capabilities: ['ai.chat', `ai.model:${model}`],
    affinities: [],
    min_ram_mb: 0,
    min_cpu_threads: 1,
    // The local inference runtime manages native GPU use, not browser WebGPU.
    use_gpu: false,
    task_type: { Custom: 'ai.chat' },
    priority_for_owner: null,
    metadata: [['domain', 'ai']],
  };
}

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

/** One local slot. No automatic model downloads or exposure of Ollama to the network. */
export class OllamaAdapter {
  constructor({ baseUrl = 'http://127.0.0.1:11434', timeoutMs = 120_000 } = {}) {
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

  async capabilities(options) {
    const models = await this.models(options);
    // Vision, tools and context capacity must be checked before advertising them.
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
          // Keep the small output budget for visible text in this chat prototype.
          think: false,
          options: { num_predict: task.max_output_tokens ?? 128, temperature: task.tools || task.format ? 0 : 0.2 },
          keep_alive: '1m',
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

/** Deterministic transport substitute for development on machines without a model. */
export class MockAdapter {
  constructor({ tools = true, name = 'mock-local' } = {}) { this.tools = tools; this.name = name; }
  async capabilities() { return ['ai.chat', `ai.model:${this.name}`, `ai.json:${this.name}`, ...(this.tools ? [`ai.tools:${this.name}`] : [])]; }
  async *chat(task, { signal } = {}) {
    validateTask(task);
    signal?.throwIfAborted();
    if (task.model !== this.name) throw new Error('Requested model is not installed');
    const done = task.messages.some(m => m.role === 'tool' || m.content?.startsWith('Tool results:') || m.content?.startsWith('Delegation results:'));
    const tasks = [
      { objective: 'Evaluar el pedido', context: task.messages.find(m => m.role === 'user')?.content || '', model: this.name, required_capabilities: ['ai.chat'] },
      { objective: 'Proponer próximos pasos', context: task.messages.find(m => m.role === 'user')?.content || '', model: this.name, required_capabilities: ['ai.chat'] },
    ];
    if (task.tools && !done) {
      yield { type: 'completed', model: this.name, tool_calls: tasks.map(arguments_ => ({ function: { name: 'delegate_task', arguments: arguments_ } })), usage: { input_tokens: null, output_tokens: null } };
      return;
    }
    const text = task.format ? JSON.stringify(done ? { action: 'final', answer: 'Respuesta simulada.', tasks: [] } : { action: 'delegate', answer: '', tasks }) : 'Respuesta simulada.';
    yield { type: 'delta', text };
    yield { type: 'completed', model: this.name, tool_calls: [], usage: { input_tokens: null, output_tokens: null } };
  }
}
