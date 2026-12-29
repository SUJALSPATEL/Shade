import assert from 'node:assert/strict';
import { test } from 'node:test';
import { safeRedirect } from './redirect.js';

test('login redirects preserve same-origin paths and query data', () => {
  assert.equal(safeRedirect('/workspace?document=doc_123#result'), '/workspace?document=doc_123#result');
});

test('login redirects reject normalized external origins', () => {
  for (const value of ['https://evil.example', '//evil.example', '/\\evil.example']) {
    assert.equal(safeRedirect(value), '/dashboard', value);
  }
});
