import { AiWorker } from './grid.mjs';
import { MockAdapter, OllamaAdapter } from './index.mjs';
import { randomUUID } from 'node:crypto';
import { McpFetchAdapter } from '../web/mcp-fetch.mjs';
import { WebSearchAdapter } from '../web/web-search.mjs';
const web = process.argv.includes('--web');
const search = process.argv.includes('--search');
if (web && search) throw new Error('Choose either --web or --search');
const worker = await new AiWorker({
  id: process.env.LOXI_WORKER_ID || `${search ? 'search' : web ? 'web' : 'ai'}-${randomUUID()}`,
  gridUrl: process.env.LOXI_GRID_URL || 'ws://127.0.0.1:3007',
  authToken: process.env.LOXI_WORKER_TOKEN,
  adapter: search ? new WebSearchAdapter() : web ? new McpFetchAdapter() : process.argv.includes('--mock') ? new MockAdapter() : new OllamaAdapter({ timeoutMs: 90_000 }),
  requiredCapability: search ? 'web.search' : web ? 'web.fetch' : 'ai.chat',
}).start();
console.log('Worker connected:', worker.id);
process.once('SIGINT', () => worker.stop().then(() => process.exit(0)));
process.once('SIGTERM', () => worker.stop().then(() => process.exit(0)));
