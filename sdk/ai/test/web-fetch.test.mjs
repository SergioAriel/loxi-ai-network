import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertPublicUrl, validateFetchInput, webFetchRequirement } from '../web/mcp-fetch.mjs';

test('web fetch input is normalized and bounded', () => {
  assert.deepEqual(validateFetchInput({ url: 'https://example.com' }), {
    url: 'https://example.com/', max_length: 4000, start_index: 0, raw: false,
  });
  assert.throws(() => validateFetchInput({ url: 'file:///etc/passwd' }), /public HTTP/);
  assert.throws(() => validateFetchInput({ url: 'https://example.com', max_length: 6001 }), /limits/);
  assert.deepEqual(webFetchRequirement('task-1').required_capabilities, ['web.fetch']);
});

test('web fetch refuses loopback and private network destinations', async () => {
  for (const url of ['http://127.0.0.1/', 'http://10.0.0.1/', 'http://192.168.1.1/', 'http://[::1]/']) {
    await assert.rejects(assertPublicUrl({ url }), /Private network/);
  }
  await assert.rejects(assertPublicUrl({ url: 'http://localhost/' }), /Private network/);
});
