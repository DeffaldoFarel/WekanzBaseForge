import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { BaseForge, MemoryAuthStore } from '../src/index.js';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function record(status: number, data: unknown) {
  const calls: { method?: string; url: string; body: unknown; auth: string }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({
      method: init.method,
      url: String(url),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      auth: (init.headers as Record<string, string>).Authorization,
    });
    return new Response(JSON.stringify(data), { status });
  }) as typeof fetch;
  return calls;
}
const client = () =>
  new BaseForge({ baseUrl: 'http://x', projectId: 'p1', authStore: new MemoryAuthStore() });

test('Ops-24: useApiKey masuk sebagai pemilik kuncinya', async () => {
  const calls = record(200, { user: { id: 'u1', email: 'a@x.com' } });
  const bf = client();
  assert.equal((await bf.auth.useApiKey('bfp_1')).id, 'u1');
  assert.equal(calls[0].auth, 'Bearer bfp_1');
  assert.equal(bf.auth.isValid, true);
});

test('Ops-24: useApiKey dengan kunci yang ditolak tidak meninggalkan sesi', async () => {
  record(401, { error: { code: 'INVALID_API_KEY', message: 'x' } });
  const bf = client();
  await assert.rejects(bf.auth.useApiKey('bfp_1'), { status: 401 });
  assert.equal(bf.auth.token, '');
});

test('Ops-24: membuat, melihat, dan mencabut kunci', async () => {
  const calls = record(200, { keys: [], key: 'bfp_1', apiKey: {} });
  const bf = client();
  bf.authStore.save('t', '', { id: 'u1' } as never);
  await bf.auth.createApiKey({ name: 'agen', scope: 'read', password: 'p' });
  assert.deepEqual(await bf.auth.listApiKeys(), []);
  await bf.auth.revokeApiKey('k1');
  assert.deepEqual(calls.map(({ method, url }) => `${method} ${url}`), [
    'POST http://x/api/p/p1/auth/api-keys',
    'GET http://x/api/p/p1/auth/api-keys',
    'DELETE http://x/api/p/p1/auth/api-keys/k1',
  ]);
  assert.deepEqual(calls[0].body, { name: 'agen', scope: 'read', password: 'p' });
});
