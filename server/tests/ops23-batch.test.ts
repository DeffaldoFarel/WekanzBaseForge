// ============================================================================
// Ops-23: batch lintas koleksi — atomik, rules per operasi, ownership tetap.
// ============================================================================

import { test, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { initPlatformDb, closePlatformDb } from '../src/core/platformDb.js';
import { closeAllProjectDbs } from '../src/core/projectDbManager.js';
import { createAdminRouter } from '../src/api/adminRoutes.js';
import { createDatabaseRouter } from '../src/api/databaseRoutes.js';
import { createProjectAuthRouter } from '../src/api/authRoutes.js';
import { createPublicRouter } from '../src/api/publicRoutes.js';
import { Router } from '../src/core/router.js';
import { resetAllRateLimits } from '../src/auth/rateLimiter.js';

const DATA_DIR = path.resolve('../data/ops23-test');
let server: http.Server;
let project = '';
let alice = { token: '', id: '' };
let bob = { token: '', id: '' };

async function call(method: string, url: string, body?: unknown, token?: string) {
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const batch = (requests: unknown[], token = alice.token) =>
  call('POST', `${project}/batch`, { requests }, token);
const list = async (collection: string, token = alice.token) =>
  (await call('GET', `${project}/collections/${collection}/records?perPage=500`, undefined, token)).body.items as any[];

const createFolder = (id: string, extra: Record<string, unknown> = {}) =>
  ({ action: 'create', collection: 'folders', id, data: { userId: alice.id, title: id, ...extra } });
const createNote = (id: string, folder: string, extra: Record<string, unknown> = {}) =>
  ({ action: 'create', collection: 'notes', id, data: { userId: alice.id, folder, ...extra } });

before(async () => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.env.DATA_DIR = DATA_DIR;
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'admin-test-pass';
  initPlatformDb();
  await resetAllRateLimits();
  const router = new Router();
  router.merge(createAdminRouter());
  router.merge(createDatabaseRouter());
  router.merge(createProjectAuthRouter());
  router.merge(createPublicRouter());
  server = http.createServer((req, res) => void router.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  const admin = (await call('POST', `${base}/api/admin/auth/login`, {
    email: 'admin@test.local',
    password: 'admin-test-pass',
  })).body.token;
  const created = await call('POST', `${base}/api/admin/projects`, { name: 'ops23' }, admin);
  const pid = created.body.project.id;
  project = `${base}/api/p/${pid}`;

  const owner = 'userId = @request.auth.id';
  const rules = { listRule: owner, viewRule: owner, createRule: owner, updateRule: owner, deleteRule: owner };
  const collections = [
    { name: 'folders', fields: [{ name: 'userId', type: 'text', required: true }, { name: 'title', type: 'text' }] },
    {
      name: 'notes',
      fields: [
        { name: 'userId', type: 'text', required: true },
        { name: 'title', type: 'text' },
        { name: 'folder', type: 'relation', options: { collectionId: 'folders', cascadeDelete: 'cascade' } },
      ],
    },
  ];
  for (const collection of collections) {
    const made = await call('POST', `${base}/api/admin/projects/${pid}/collections`, collection, admin);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const ruled = await call('PATCH', `${base}/api/admin/projects/${pid}/collections/${collection.name}/rules`, rules, admin);
    assert.equal(ruled.status, 200, JSON.stringify(ruled.body));
  }

  const register = async (email: string) => {
    const res = await call('POST', `${project}/auth/register`, { email, password: 'passwordKuat123' });
    assert.equal(res.status, 201);
    return { token: res.body.accessToken as string, id: res.body.user.id as string };
  };
  alice = await register('alice@x.com');
  bob = await register('bob@x.com');
});

after(() => {
  closeAllProjectDbs();
  closePlatformDb();
  server.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('Ops-23: create, update, dan delete lintas koleksi dalam satu permintaan', async () => {
  const made = await batch([createFolder('f1'), createNote('n1', 'f1'), createNote('n2', 'f1')]);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual(made.body.results.map((r: any) => r.record.id), ['f1', 'n1', 'n2']);

  const changed = await batch([
    { action: 'update', collection: 'notes', id: 'n1', data: { title: 'baru' } },
    { action: 'delete', collection: 'notes', id: 'n2' },
  ]);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.results[0].record.title, 'baru');
  assert.deepEqual(changed.body.results[1], { success: true });
  assert.deepEqual((await list('notes')).map((n) => [n.id, n.title]), [['n1', 'baru']]);
});

test('Ops-23: satu operasi ditolak → tidak ada yang tersimpan', async () => {
  const theirs = await batch(
    [{ action: 'create', collection: 'folders', id: 'milikbob', data: { userId: bob.id } }], bob.token);
  assert.equal(theirs.status, 200);
  const before = await list('notes');

  const attempts: [unknown, number][] = [
    [{ action: 'update', collection: 'folders', id: 'milikbob', data: { title: 'curi' } }, 403],
    [{ action: 'delete', collection: 'folders', id: 'milikbob' }, 403],
    [createNote('nx', 'milikbob'), 403],
    [{ action: 'create', collection: 'folders', data: { userId: bob.id } }, 403],
    [{ action: 'update', collection: 'notes', id: 'tidakada', data: { title: 'x' } }, 404],
    [{ action: 'delete', collection: 'notes', id: 'tidakada' }, 404],
    [{ action: 'create', collection: 'notes', data: { userId: alice.id, salah: 1 } }, 400],
    [createFolder('f1'), 409],
  ];
  for (const [bad, status] of attempts) {
    const res = await batch([createFolder('batal'), bad]);
    assert.equal(res.status, status, `${JSON.stringify(bad)} → ${JSON.stringify(res.body)}`);
    assert.match(res.body.error.message, /^requests\[1\]: /);
  }
  assert.deepEqual((await list('folders')).map((f) => f.id), ['f1']);
  assert.deepEqual(await list('notes'), before);
  assert.equal((await list('folders', bob.token))[0].title, null);
});

test('Ops-23: expectedUpdated yang basi membatalkan seluruh batch', async () => {
  const [note] = await list('notes');
  const update = (title: string) =>
    ({ action: 'update', collection: 'notes', id: note.id, data: { title }, expectedUpdated: note.updated });

  assert.equal((await batch([update('pertama')])).status, 200);
  const stale = await batch([createFolder('batal'), update('kedua')]);
  assert.equal(stale.status, 412);
  assert.equal(stale.body.error.code, 'VERSION_CONFLICT');
  assert.equal((await list('notes'))[0].title, 'pertama');
  assert.equal((await list('folders')).length, 1);
});

test('Ops-23: menghapus induk lalu anaknya yang sudah ikut ter-cascade tetap sukses', async () => {
  const res = await batch([
    createFolder('f2'),
    createNote('n3', 'f2'),
    { action: 'delete', collection: 'folders', id: 'f2' },
    { action: 'delete', collection: 'notes', id: 'n3' },
  ]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(!(await list('notes')).some((n) => n.id === 'n3'));
});

test('Ops-23: bentuk permintaan diperiksa, tanpa sesi ditolak', async () => {
  const tooMany = Array.from({ length: 201 }, (_, i) => createFolder(`banyak${i}`));
  for (const requests of [[], tooMany, [{ action: 'upsert', collection: 'folders' }], [{ action: 'update', collection: 'notes', data: {} }]]) {
    assert.equal((await batch(requests)).status, 400);
  }
  assert.equal((await call('POST', `${project}/batch`, { requests: [createFolder('anon')] })).status, 403);
  assert.equal((await list('folders')).length, 1);
});
