// ============================================================================
// Ops-24: kunci API pribadi — bertindak sebagai pemiliknya, rules tetap berlaku.
// ============================================================================

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { initPlatformDb, closePlatformDb } from '../src/core/platformDb.js';
import { closeAllProjectDbs, getProjectDb } from '../src/core/projectDbManager.js';
import { createAdminRouter } from '../src/api/adminRoutes.js';
import { createBucketRouter } from '../src/api/bucketRoutes.js';
import { createDatabaseRouter } from '../src/api/databaseRoutes.js';
import { createProjectAuthRouter } from '../src/api/authRoutes.js';
import { createPublicRouter } from '../src/api/publicRoutes.js';
import { createStorageRouter } from '../src/api/storageRoutes.js';
import { createUserAdminRouter } from '../src/api/userAdminRoutes.js';
import { Router } from '../src/core/router.js';
import { resetAllRateLimits } from '../src/auth/rateLimiter.js';
import { flushApiKeyUsage } from '../src/auth/apiKeys.js';

const DATA_DIR = path.resolve('../data/ops24-test');
const PASSWORD = 'passwordKunci123';
let server: http.Server;
let base = '';
let pid = '';
let admin = '';
let project = '';

async function call(method: string, url: string, body?: unknown, token?: string, headers = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* isi file */ }
  return { status: res.status, body: parsed };
}

let counter = 0;
async function account() {
  const email = `user${++counter}@x.com`;
  const res = await call('POST', `${project}/auth/register`, { email, password: PASSWORD });
  assert.equal(res.status, 201);
  return { email, id: res.body.user.id as string, token: res.body.accessToken as string };
}
const makeKey = (token: string, scope?: string, password = PASSWORD) =>
  call('POST', `${project}/auth/api-keys`, { name: 'agen', scope, password }, token);
const notes = (suffix = '') => `${project}/collections/notes/records${suffix}`;

before(async () => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.env.DATA_DIR = DATA_DIR;
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'admin-test-pass';
  initPlatformDb();
  const router = new Router();
  for (const part of [
    createAdminRouter(), createDatabaseRouter(), createPublicRouter(), createProjectAuthRouter(),
    createStorageRouter(), createBucketRouter(), createUserAdminRouter(),
  ]) router.merge(part);
  server = http.createServer((req, res) => void router.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://localhost:${(server.address() as { port: number }).port}`;
  admin = (await call('POST', `${base}/api/admin/auth/login`, {
    email: 'admin@test.local', password: 'admin-test-pass',
  })).body.token;
  pid = (await call('POST', `${base}/api/admin/projects`, { name: 'ops24' }, admin)).body.project.id;
  project = `${base}/api/p/${pid}`;
  const owner = 'userId = @request.auth.id';
  const made = await call('POST', `${base}/api/admin/projects/${pid}/collections`, {
    name: 'notes',
    fields: [
      { name: 'userId', type: 'text', required: true },
      { name: 'title', type: 'text' },
      { name: 'file', type: 'file' },
    ],
    rules: { listRule: owner, viewRule: owner, createRule: owner, updateRule: owner, deleteRule: owner },
  }, admin);
  assert.equal(made.status, 201);
});

beforeEach(() => resetAllRateLimits());

after(() => {
  closeAllProjectDbs();
  closePlatformDb();
  server.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('Ops-24: kunci hanya melihat dan mengubah milik pemiliknya', async () => {
  const [a, b] = [await account(), await account()];
  const mine = await call('POST', notes(), { userId: a.id, title: 'punya a' }, a.token);
  const other = await call('POST', notes(), { userId: b.id, title: 'punya b' }, b.token);
  const { key } = (await makeKey(a.token, 'write')).body;
  assert.match(key, /^bfp_[0-9a-f]{40}$/);

  const list = await call('GET', notes(), undefined, key);
  assert.deepEqual(list.body.items.map((r: any) => r.title), ['punya a']);
  const viaHeader = await call('GET', notes(), undefined, undefined, { 'X-API-Key': key });
  assert.equal(viaHeader.body.items.length, 1);

  const theirs = notes(`/${other.body.record.id}`);
  assert.equal((await call('GET', theirs, undefined, key)).status, 404);
  assert.notEqual((await call('PATCH', theirs, { title: 'x' }, key)).status, 200);
  assert.notEqual((await call('DELETE', theirs, undefined, key)).status, 200);
  assert.notEqual((await call('POST', notes(), { userId: b.id, title: 'titipan' }, key)).status, 201);
  const batch = await call('POST', `${project}/batch`, {
    requests: [{ action: 'update', collection: 'notes', id: other.body.record.id, data: { title: 'x' } }],
  }, key);
  assert.notEqual(batch.status, 200);
  assert.equal((await call('GET', theirs, undefined, b.token)).body.record.title, 'punya b');

  const own = notes(`/${mine.body.record.id}`);
  assert.equal((await call('PATCH', own, { title: 'diubah agen' }, key)).status, 200);
});

test('Ops-24: file mengikuti viewRule pemiliknya, bucket milik user itu', async () => {
  const [a, b] = [await account(), await account()];
  const form = new FormData();
  form.append('userId', a.id);
  form.append('file', new Blob(['rahasia'], { type: 'text/plain' }), 'a.txt');
  const { record } = (await call('POST', notes(), form, a.token)).body;
  const url = `${base}/api/files/${pid}/notes/${record.id}/${record.file}`;
  const keyA = (await makeKey(a.token)).body.key;
  const keyB = (await makeKey(b.token)).body.key;
  assert.equal((await call('GET', url, undefined, keyA)).body, 'rahasia');
  assert.equal((await call('GET', url, undefined, keyB)).status, 404);
  assert.equal((await call('GET', url, undefined, `${keyA}0`)).status, 401);
});

test('Ops-24: scope read tidak bisa menulis', async () => {
  const a = await account();
  const made = await makeKey(a.token);
  assert.equal(made.body.apiKey.scope, 'read');
  const res = await call('POST', notes(), { userId: a.id, title: 'x' }, made.body.key);
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'INSUFFICIENT_SCOPE');
  assert.equal((await makeKey(a.token, 'admin')).status, 400);
});

test('Ops-24: membuat kunci butuh password, dan kunci tidak bisa mengurus akun', async () => {
  const a = await account();
  const wrong = await makeKey(a.token, 'write', 'salah');
  assert.equal(wrong.body.error.code, 'INVALID_PASSWORD');
  const { key } = (await makeKey(a.token, 'write')).body;

  assert.equal((await call('GET', `${project}/auth/me`, undefined, key)).body.user.id, a.id);
  for (const [method, route, body] of [
    ['GET', 'api-keys', undefined],
    ['POST', 'api-keys', { name: 'x', password: PASSWORD }],
    ['PATCH', 'me', { name: 'x' }],
    ['POST', 'change-password', { currentPassword: PASSWORD, newPassword: 'passwordLain456' }],
    ['POST', 'delete-account', { password: PASSWORD }],
  ] as const) {
    assert.equal((await call(method, `${project}/auth/${route}`, body, key)).status, 401, route);
  }
});

test('Ops-24: daftar tidak memuat kunci, dan hanya milik sendiri yang bisa dicabut', async () => {
  const [a, b] = [await account(), await account()];
  const { key, apiKey } = (await makeKey(a.token)).body;
  await call('GET', notes(), undefined, key);
  const keys = `${project}/auth/api-keys`;
  const read = async () => (await call('GET', keys, undefined, a.token)).body.keys;
  const listed = await read();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].requests, 1);
  assert.ok(!JSON.stringify(listed).includes(key));
  // Setelah di-flush, hitungannya tetap di tabel kunci pribadi.
  flushApiKeyUsage((id) => getProjectDb(id));
  assert.equal((await read())[0].requests, 1);

  assert.deepEqual((await call('GET', keys, undefined, b.token)).body.keys, []);
  assert.equal((await call('DELETE', `${keys}/${apiKey.id}`, undefined, b.token)).status, 404);
  assert.equal((await call('GET', notes(), undefined, key)).status, 200);
  assert.equal((await call('DELETE', `${keys}/${apiKey.id}`, undefined, a.token)).status, 200);
  assert.equal((await call('GET', notes(), undefined, key)).status, 401);
});

test('Ops-24: ganti password, akun nonaktif, dan akun terhapus mematikan kunci', async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const keyOf = async (user: { token: string }) => (await makeKey(user.token)).body.key as string;
  const [ka, kb, kc] = [await keyOf(a), await keyOf(b), await keyOf(c)];
  const status = async (key: string) => (await call('GET', notes(), undefined, key)).status;
  assert.equal(await status(ka), 200);

  await call('POST', `${project}/auth/change-password`,
    { currentPassword: PASSWORD, newPassword: 'passwordLain456' }, a.token);
  assert.equal(await status(ka), 401);

  const users = `${base}/api/admin/projects/${pid}/auth-users`;
  getProjectDb(pid).prepare('UPDATE _auth_users SET disabled = 1 WHERE id = ?').run(b.id);
  assert.equal(await status(kb), 401);

  assert.equal((await call('DELETE', `${users}/${c.id}`, undefined, admin)).status, 200);
  assert.equal(await status(kc), 401);
  const left = getProjectDb(pid)
    .prepare('SELECT COUNT(*) AS n FROM _user_api_keys WHERE user_id IN (?, ?)').get(a.id, c.id) as { n: number };
  assert.equal(left.n, 0);
});

test('Ops-24: paling banyak 20 kunci per akun', async () => {
  const a = await account();
  for (let i = 0; i < 20; i++) {
    if (i % 9 === 0) await resetAllRateLimits();
    assert.equal((await makeKey(a.token)).status, 201);
  }
  await resetAllRateLimits();
  assert.equal((await makeKey(a.token)).body.error.code, 'API_KEY_LIMIT');
});

test('Ops-24: kunci mengenali dan mencabut dirinya sendiri', async () => {
  const a = await account();
  const first = (await makeKey(a.token)).body;
  const second = (await makeKey(a.token, 'write')).body;
  const current = `${project}/auth/api-keys/current`;

  const seen = await call('GET', current, undefined, first.key);
  assert.equal(seen.status, 200);
  assert.equal(seen.body.apiKey.id, first.apiKey.id);
  assert.equal(seen.body.apiKey.scope, 'read');
  assert.equal(JSON.stringify(seen.body).includes(first.key), false, 'kunci lengkap tidak pernah dikirim');

  // Sesi biasa, kunci palsu, dan tanpa kunci ditolak.
  for (const token of [a.token, `${first.key}0`, undefined]) {
    assert.equal((await call('GET', current, undefined, token)).status, 401);
    assert.equal((await call('DELETE', current, undefined, token)).status, 401);
  }

  // Kunci baca pun boleh mencabut dirinya, dan hanya dirinya.
  assert.equal((await call('DELETE', current, undefined, first.key)).status, 200);
  assert.equal((await call('GET', notes(), undefined, first.key)).status, 401);
  assert.equal((await call('GET', notes(), undefined, second.key)).status, 200);
  const left = await call('GET', `${project}/auth/api-keys`, undefined, a.token);
  assert.deepEqual(left.body.keys.map((k: any) => k.id), [second.apiKey.id]);
});
