import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request } from './api';

test('a 401 response asks the shared session provider to refresh', async () => {
  const priorWindow = globalThis.window;
  const priorFetch = globalThis.fetch;
  const events = new EventTarget();
  let refreshed = 0;
  globalThis.window = events as unknown as Window & typeof globalThis;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'Sign in.' } }), {
    status: 401, headers: { 'content-type': 'application/json' },
  });
  events.addEventListener('shade:unauthorized', () => { refreshed += 1; });
  try {
    await assert.rejects(request('/api/private'), (error: unknown) => (error as { status?: number }).status === 401);
    assert.equal(refreshed, 1);
  } finally {
    globalThis.window = priorWindow;
    globalThis.fetch = priorFetch;
  }
});
