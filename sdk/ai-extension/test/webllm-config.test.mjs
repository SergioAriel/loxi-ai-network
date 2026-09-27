import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeModelRecord } from '../webllm.js';

test('Gemma 3 enables only one context-window strategy', () => {
  const source = {
    model_id: 'gemma3-1b-it-q4f16_1-MLC',
    overrides: { context_window_size: 4096 },
  };
  const normalized = normalizeModelRecord(source);

  assert.deepEqual(normalized.overrides, {
    context_window_size: 4096,
    sliding_window_size: -1,
  });
  assert.deepEqual(source.overrides, { context_window_size: 4096 });
});

test('unaffected records preserve their overrides', () => {
  const source = {
    model_id: 'other-model',
    overrides: { context_window_size: 2048 },
  };
  assert.deepEqual(normalizeModelRecord(source), source);
});
