import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const MAX_LENGTH = 6_000;
export function validateFetchInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid web_fetch arguments');
  const keys = Object.keys(input);
  if (keys.some(key => !['url', 'max_length', 'start_index', 'raw'].includes(key)) || typeof input.url !== 'string') throw new Error('Invalid web_fetch arguments');
  let url;
  try { url = new URL(input.url); } catch { throw new Error('Invalid web URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only public HTTP(S) URLs are allowed');
  const maxLength = input.max_length ?? 4_000;
  const startIndex = input.start_index ?? 0;
  if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > MAX_LENGTH
      || !Number.isInteger(startIndex) || startIndex < 0 || startIndex > 1_000_000
      || (input.raw !== undefined && typeof input.raw !== 'boolean')) throw new Error('Invalid web_fetch limits');
  return { url: url.href, max_length: maxLength, start_index: startIndex, raw: input.raw ?? false };
}

function isPrivateAddress(address) {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 0 || b === 168)) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (isIP(address) === 6) {
    const normalized = address.toLowerCase();
    return normalized === '::' || normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd')
      || /^fe[89ab]/.test(normalized) || normalized.startsWith('ff') || normalized.startsWith('::ffff:127.')
      || normalized.startsWith('::ffff:10.') || normalized.startsWith('::ffff:192.168.');
  }
  return true;
}

export async function assertPublicUrl(input) {
  const normalized = validateFetchInput(input);
  const hostname = new URL(normalized.url).hostname.replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) throw new Error('Private network URLs are not allowed');
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) throw new Error('Private network URLs are not allowed');
  return normalized;
}

export function webFetchRequirement(id) {
  return {
    id, required_capabilities: ['web.fetch'], affinities: [], min_ram_mb: 0, min_cpu_threads: 1,
    use_gpu: false, task_type: { Custom: 'web.fetch' }, priority_for_owner: null, metadata: [['domain', 'ai'], ['tool', 'web.fetch']],
  };
}

export class McpFetchAdapter {
  constructor({ command = process.env.LOXI_MCP_FETCH_COMMAND || 'uvx', args = ['mcp-server-fetch'] } = {}) {
    Object.assign(this, { command, args });
  }
  async start() {
    if (this.client) return;
    this.transport = new StdioClientTransport({ command: this.command, args: this.args, stderr: 'pipe' });
    this.client = new Client({ name: 'loxi-web-fetch-worker', version: '0.1.0' });
    try {
      await this.client.connect(this.transport);
      const tools = await this.client.listTools();
      if (!tools.tools.some(tool => tool.name === 'fetch')) throw new Error('MCP Fetch server does not expose fetch');
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  async capabilities() { await this.start(); return ['web.fetch']; }
  async *chat(task, { signal } = {}) {
    signal?.throwIfAborted();
    const input = await assertPublicUrl(task);
    await this.start();
    const result = await this.client.callTool({ name: 'fetch', arguments: input });
    signal?.throwIfAborted();
    if (result.isError) throw new Error(result.content?.map(item => item.text || '').join('\n') || 'MCP Fetch failed');
    const text = (result.content || []).filter(item => item.type === 'text').map(item => item.text).join('\n');
    if (!text.trim()) throw new Error('MCP Fetch returned no text');
    yield { type: 'completed', text, tool: 'web.fetch', url: input.url };
  }
  async close() {
    const client = this.client;
    this.client = null;
    this.transport = null;
    await client?.close().catch(() => {});
  }
}
