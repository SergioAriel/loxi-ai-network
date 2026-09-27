import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';

test('offscreen HTML points to the bundle emitted by the unpacked-extension build', async () => {
  const extensionRoot = new URL('../', import.meta.url);
  const html = await readFile(new URL('offscreen.html', extensionRoot), 'utf8');
  const source = html.match(/<script[^>]+src=["']([^"']*offscreen\.bundle\.js)["']/)?.[1];

  assert.ok(source, 'offscreen.html must load offscreen.bundle.js');
  await access(new URL(source, extensionRoot), constants.R_OK);
});
