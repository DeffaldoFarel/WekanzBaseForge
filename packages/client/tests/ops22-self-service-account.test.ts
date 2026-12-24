import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { BaseForge, ClientResponseError } from '../src/index.js';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const user = { id: 'u1', email: 'a@x.com' };

function client(status: number, data: unknown) {
  const calls: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(data), { status });
  }) as typeof fetch;
  const bf = new BaseForge({ baseUrl: 'http://x', projectId: 'p1' });
  bf.authStore.save('lama', 'refresh-lama', user as never);
  return { bf, calls };
}

test('Ops-22: changePassword menyimpan sesi pengganti', async () => {
  const { bf, calls } = client(200, { accessToken: 'baru', refreshToken: 'refresh-baru', user });
  await bf.auth.changePassword('a', 'b');
  assert.deepEqual(calls, [
    { url: 'http://x/api/p/p1/auth/change-password', body: { currentPassword: 'a', newPassword: 'b' } },
  ]);
  assert.equal(bf.authStore.token, 'baru');
  assert.equal(bf.authStore.refreshToken, 'refresh-baru');
});

test('Ops-22: password salah tidak mengubah sesi', async () => {
  const { bf, calls } = client(400, { error: { code: 'INVALID_PASSWORD', message: 'x' } });
  await assert.rejects(
    bf.auth.deleteAccount('salah'),
    (e: ClientResponseError) => e.code === 'INVALID_PASSWORD'
  );
  assert.equal(calls.length, 1);
  assert.equal(bf.authStore.token, 'lama');
});

test('Ops-22: deleteAccount mengosongkan sesi', async () => {
  const { bf } = client(200, { success: true });
  await bf.auth.deleteAccount('benar');
  assert.equal(bf.authStore.token, '');
});
