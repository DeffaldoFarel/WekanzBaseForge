// Sesi login: tidak hilang karena gangguan sementara, dan aman antar-tab.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { BaseForge, LocalStorageAuthStore, MemoryAuthStore, type AuthUser } from '../src/index.js';

const baseUrl = 'https://baseforge.example';
const projectId = 'project';
const user: AuthUser = { id: 'alice', email: 'alice@example.com', verified: true, created: '2026-01-01T00:00:00Z' };
const unauthorized = () => Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 });

/** Server tiruan: refresh token sekali pakai, access token `access-<n>`. */
function fakeServer(t: TestContext, delay = 0) {
  let generation = 1;
  const refreshes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (new URL(input).pathname.endsWith('/auth/refresh')) {
      const { refreshToken } = JSON.parse(String(init?.body));
      refreshes.push(refreshToken);
      if (refreshToken !== `refresh-${generation}`) return unauthorized();
      generation += 1;
      const tokens = { user, accessToken: `access-${generation}`, refreshToken: `refresh-${generation}`, expiresIn: 900 };
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      return Response.json(tokens);
    }
    const bearer = new Headers(init?.headers).get('Authorization');
    return generation > 1 && bearer === `Bearer access-${generation}` ? Response.json({ user }) : unauthorized();
  });
  return refreshes;
}

/** Dua tab berbagi localStorage; `locks` meniru Web Locks. */
function fakeBrowser(t: TestContext, { locks }: { locks: boolean }) {
  const items = new Map<string, string>();
  const listeners: ((event: { key: string }) => void)[] = [];
  const changed = (key: string) => queueMicrotask(() => listeners.forEach((listener) => listener({ key })));
  const queues = new Map<string, Promise<unknown>>();
  const originals = ['window', 'navigator'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => { items.set(key, value); changed(key); },
        removeItem: (key: string) => { items.delete(key); changed(key); },
      },
      addEventListener: (_: string, listener: (event: { key: string }) => void) => listeners.push(listener),
    },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: locks
      ? {
          locks: {
            request: (name: string, work: () => Promise<unknown>) => {
              const result = (queues.get(name) ?? Promise.resolve()).then(work);
              queues.set(name, result.catch(() => {}));
              return result;
            },
          },
        }
      : {},
  });
  t.after(() => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  });
  items.set('baseforge_auth', JSON.stringify({ token: 'access-1', refreshToken: 'refresh-1', user }));
  const tab = () => {
    const authStore = new LocalStorageAuthStore();
    return { authStore, client: new BaseForge({ baseUrl, projectId, authStore }) };
  };
  return { items, tab };
}

for (const [name, failure, expected] of [
  ['jaringan putus', () => Promise.reject(new TypeError('fetch failed')), { status: 0, code: 'NETWORK_ERROR' }],
  ['server error', async () => Response.json({}, { status: 503 }), { status: 503 }],
  ['dibatasi', async () => Response.json({ error: { code: 'RATE_LIMITED' } }, { status: 429 }), { status: 429, code: 'RATE_LIMITED' }],
] as const) {
  test(`refresh gagal (${name}) tidak mengeluarkan pengguna`, async (t) => {
    const authStore = new MemoryAuthStore();
    authStore.save('access-1', 'refresh-1', user);
    const client = new BaseForge({ baseUrl, projectId, authStore });
    t.mock.method(globalThis, 'fetch', (input: string) =>
      new URL(input).pathname.endsWith('/auth/refresh') ? failure() : Promise.resolve(unauthorized()));

    await assert.rejects(client.auth.me(), expected);
    assert.equal(authStore.refreshToken, 'refresh-1');
    assert.deepEqual(authStore.user, user);
  });
}

test('refresh yang ditolak server mengosongkan sesi', async (t) => {
  const authStore = new MemoryAuthStore();
  authStore.save('access-1', 'mati', user);
  const client = new BaseForge({ baseUrl, projectId, authStore });
  fakeServer(t);

  await assert.rejects(client.auth.me(), { code: 'SESSION_EXPIRED' });
  assert.equal(authStore.refreshToken, '');
});

test('dua tab yang kedaluwarsa bersamaan hanya me-refresh sekali', async (t) => {
  const { tab } = fakeBrowser(t, { locks: true });
  const refreshes = fakeServer(t, 5);
  const first = tab();
  const second = tab();

  assert.deepEqual(await Promise.all([first.client.auth.me(), second.client.auth.me()]), [{ user }, { user }]);
  assert.deepEqual(refreshes, ['refresh-1']);
  assert.equal(first.authStore.refreshToken, 'refresh-2');
  assert.equal(second.authStore.refreshToken, 'refresh-2');
});

test('tanpa Web Locks, tab yang kalah memakai sesi tab pemenang', async (t) => {
  const { items, tab } = fakeBrowser(t, { locks: false });
  const first = tab();
  const second = tab();
  const lost = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) => {
    if (new URL(input).pathname.endsWith('/auth/refresh')) {
      sent.resolve();
      return lost.promise;
    }
    const bearer = new Headers(init?.headers).get('Authorization');
    return Promise.resolve(bearer === 'Bearer access-2' ? Response.json({ user }) : unauthorized());
  });

  const request = second.client.auth.me();
  await sent.promise;
  first.authStore.save('access-2', 'refresh-2', user); // tab pertama menang
  lost.resolve(unauthorized());

  assert.deepEqual(await request, { user });
  assert.equal(second.authStore.refreshToken, 'refresh-2');
  assert.ok(items.has('baseforge_auth'));
});

test('keluar atau ganti akun di satu tab berlaku di tab lain', async (t) => {
  const { tab } = fakeBrowser(t, { locks: true });
  const first = tab();
  const second = tab();
  const seen: string[] = [];
  second.authStore.onChange((token) => seen.push(token));

  first.authStore.clear();
  await Promise.resolve();
  assert.equal(second.authStore.isValid, false);

  first.authStore.save('access-9', 'refresh-9', { ...user, id: 'bob' });
  await Promise.resolve();
  assert.equal(second.authStore.user?.id, 'bob');
  assert.deepEqual(seen, ['', 'access-9']);
});

test('redirectTo dikirim pada pendaftaran dan permintaan email', async (t) => {
  const client = new BaseForge({ baseUrl, projectId, authStore: new MemoryAuthStore() });
  const bodies: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ user, accessToken: 'access-1', refreshToken: 'refresh-1' });
  });
  const redirectTo = 'https://app.example/kembali';

  await client.auth.register('a@b.co', 'password123', 'A', undefined, { redirectTo });
  await client.auth.requestVerification('a@b.co', { redirectTo });
  await client.auth.requestPasswordReset('a@b.co', { redirectTo });
  await client.auth.requestPasswordReset('a@b.co');

  assert.deepEqual(bodies, [
    { email: 'a@b.co', password: 'password123', name: 'A', redirectTo },
    { email: 'a@b.co', redirectTo },
    { email: 'a@b.co', redirectTo },
    { email: 'a@b.co' },
  ]);
});

test('batch mengirim semua operasi dalam satu permintaan', async (t) => {
  const authStore = new MemoryAuthStore();
  authStore.save('access-1', 'refresh-1', user);
  const client = new BaseForge({ baseUrl, projectId, authStore });
  const sent: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    sent.push([new URL(input).pathname, init?.method, JSON.parse(String(init?.body))]);
    return Response.json({ results: [{ success: true }] });
  });
  const requests = [{ action: 'delete' as const, collection: 'notes', id: 'n1' }];

  assert.deepEqual(await client.batch(requests), [{ success: true }]);
  assert.deepEqual(sent, [[`/api/p/${projectId}/batch`, 'POST', { requests }]]);
});
