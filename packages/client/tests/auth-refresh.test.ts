import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { BaseForge, MemoryAuthStore, type AuthUser } from '../src/index.js';

const baseUrl = 'https://baseforge.example';
const projectId = 'project';

function session(id: string) {
  const user: AuthUser = { id, email: `${id}@example.com`, verified: true, created: '2026-01-01T00:00:00Z' };
  const authStore = new MemoryAuthStore();
  authStore.save(`expired-${id}`, `refresh-${id}`, user);
  return { user, authStore, client: new BaseForge({ baseUrl, projectId, authStore }) };
}

function refreshed(user: AuthUser) {
  return { user, accessToken: `access-${user.id}`, refreshToken: `rotated-${user.id}`, expiresIn: 900 };
}

test('simultaneous 401s refresh each session independently and coalesce requests that share a session', async (t) => {
  const alice = session('alice');
  const bob = session('bob');
  const sameSession = new BaseForge({ baseUrl, projectId, authStore: alice.authStore });
  const started = Promise.withResolvers<void>();
  const aliceRefresh = Promise.withResolvers<Response>();
  const refreshes: string[] = [];

  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    const bearer = new Headers(init?.headers).get('Authorization');
    if (path.endsWith('/auth/refresh')) {
      const { refreshToken } = JSON.parse(String(init?.body));
      refreshes.push(refreshToken);
      if (refreshToken === 'refresh-alice') {
        started.resolve();
        return aliceRefresh.promise;
      }
      assert.strictEqual(refreshToken, 'refresh-bob');
      return Response.json(refreshed(bob.user));
    }
    if (bearer === 'Bearer access-alice') {
      return Response.json(path.endsWith('/auth/me') ? { user: alice.user } : { record: { id: 'alice-note' } });
    }
    if (bearer === 'Bearer access-bob') return Response.json({ user: bob.user });
    return Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 });
  });

  const first = alice.client.auth.me();
  await started.promise;
  const results = Promise.allSettled([
    first, sameSession.collection('notes').getOne('alice-note'), bob.client.auth.me(), alice.client.auth.refresh(),
  ]);
  await setImmediate();
  aliceRefresh.resolve(Response.json(refreshed(alice.user)));

  assert.deepEqual(await results, [
    { status: 'fulfilled', value: { user: alice.user } },
    { status: 'fulfilled', value: { id: 'alice-note' } },
    { status: 'fulfilled', value: { user: bob.user } },
    { status: 'fulfilled', value: refreshed(alice.user) },
  ]);
  assert.deepEqual(refreshes, ['refresh-alice', 'refresh-bob']);
  assert.strictEqual(alice.authStore.refreshToken, 'rotated-alice');
  assert.strictEqual(bob.authStore.refreshToken, 'rotated-bob');
});

test('a late refresh response does not overwrite or clear a replacement session', async (t) => {
  const alice = session('alice');
  const bob = session('bob');
  const started = Promise.withResolvers<void>();
  const aliceRefresh = Promise.withResolvers<Response>();

  t.mock.method(globalThis, 'fetch', async (input: string) => {
    if (new URL(input).pathname.endsWith('/auth/refresh')) {
      started.resolve();
      return aliceRefresh.promise;
    }
    return Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 });
  });

  const request = alice.client.auth.me();
  const expired = assert.rejects(request, { code: 'SESSION_EXPIRED' });
  await started.promise;
  alice.authStore.save('access-bob', 'refresh-bob', bob.user);
  aliceRefresh.resolve(Response.json(refreshed(alice.user)));
  await expired;

  assert.strictEqual(alice.authStore.token, 'access-bob');
  assert.strictEqual(alice.authStore.refreshToken, 'refresh-bob');
  assert.deepEqual(alice.authStore.user, bob.user);
});
