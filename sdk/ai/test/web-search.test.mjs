import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSearchInput, webSearchRequirement, WebSearchAdapter } from '../web/web-search.mjs';

test('web search input is normalized and bounded', () => {
  assert.deepEqual(validateSearchInput({ query: '  Loxi AI  ' }), { query: 'Loxi AI', max_results: 5 });
  assert.throws(() => validateSearchInput({ query: '' }), /Invalid web_search/);
  assert.throws(() => validateSearchInput({ query: 'x', max_results: 11 }), /Invalid web_search/);
  assert.deepEqual(webSearchRequirement('task-1').required_capabilities, ['web.search']);
});

test('web search adapter returns only unique absolute web results', async () => {
  const client = { async text() { return [
    { title: 'Invalid', href: '/html/', body: 'wrapper' },
    { title: 'One', href: 'https://example.com/one', body: 'First result' },
    { title: 'Duplicate', href: 'https://example.com/one', body: 'duplicate' },
    { title: 'Two', href: 'http://example.com/two', body: 'Second result' },
  ]; } };
  const events = [];
  for await (const event of new WebSearchAdapter({ client }).chat({ query: 'test', max_results: 5 })) events.push(event);
  const body = JSON.parse(events[0].text);
  assert.deepEqual(body.results.map(result => result.url), ['https://example.com/one', 'http://example.com/two']);
  assert.equal(body.provider, 'duckduckgo');
});
