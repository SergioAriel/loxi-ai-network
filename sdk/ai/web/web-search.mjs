import { DDGS } from '@phukon/duckduckgo-search';

export function validateSearchInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid web_search arguments');
  const keys = Object.keys(input);
  if (keys.some(key => !['query', 'max_results'].includes(key)) || typeof input.query !== 'string') throw new Error('Invalid web_search arguments');
  const query = input.query.trim();
  const maxResults = input.max_results ?? 5;
  if (!query || query.length > 500 || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > 10) throw new Error('Invalid web_search arguments');
  return { query, max_results: maxResults };
}

export function webSearchRequirement(id) {
  return {
    id, required_capabilities: ['web.search'], affinities: [], min_ram_mb: 0, min_cpu_threads: 1,
    use_gpu: false, task_type: { Custom: 'web.search' }, priority_for_owner: null, metadata: [['domain', 'ai'], ['tool', 'web.search']],
  };
}

export class WebSearchAdapter {
  constructor({ timeoutMs = 15_000, client } = {}) {
    this.client = client || new DDGS({ timeout: timeoutMs });
  }
  async capabilities() { return ['web.search']; }
  async *chat(task, { signal } = {}) {
    signal?.throwIfAborted();
    const input = validateSearchInput(task);
    const raw = await this.client.text({ keywords: input.query, maxResults: input.max_results, backend: 'auto' });
    signal?.throwIfAborted();
    const seen = new Set();
    const results = (raw || []).flatMap(item => {
      if (!item || typeof item.href !== 'string' || !/^https?:\/\//i.test(item.href) || seen.has(item.href)) return [];
      seen.add(item.href);
      return [{ title: String(item.title || '').trim().slice(0, 300), url: item.href,
        snippet: String(item.body || '').replace(/\s+/g, ' ').trim().slice(0, 500) }];
    }).slice(0, input.max_results);
    if (!results.length) throw new Error('Web search returned no results');
    yield { type: 'completed', text: JSON.stringify({ query: input.query, provider: 'duckduckgo', results }),
      tool: 'web.search', query: input.query };
  }
}
