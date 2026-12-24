// ============================================================================
// Ops-21: PATCH bersyarat (If-Match) — mencegah lost update
//
// Regresi yang dilindungi: satu record terbuka di dua tab, tab lama menyimpan
// belakangan dan diam-diam menimpa tulisan yang lebih baru.
// ============================================================================

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import nodeHttp from 'node:http';

const TEST_DATA_DIR = path.resolve('../data/ops21-version-check-test');
const STORAGE_DIR = path.join(TEST_DATA_DIR, 'storage');
fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_DIR = STORAGE_DIR;
process.env.ADMIN_EMAIL = 'admin@ops21.test';
process.env.ADMIN_PASSWORD = 'ops21-secret-pass';
process.env.JWT_SECRET = 'ops21-test-jwt-secret-key-long-enough';

const { initPlatformDb, closePlatformDb } = await import('../src/core/platformDb.js');
const { getProjectDb, closeAllProjectDbs } = await import('../src/core/projectDbManager.js');
const { Router } = await import('../src/core/router.js');
const { corsMiddleware } = await import('../src/core/serverMiddleware.js');
const { createAdminRouter } = await import('../src/api/adminRoutes.js');
const { createDatabaseRouter } = await import('../src/api/databaseRoutes.js');
const { createPublicRouter } = await import('../src/api/publicRoutes.js');
const { createProjectAuthRouter } = await import('../src/api/authRoutes.js');
const { updateRecord } = await import('../src/core/records.js');

let server: nodeHttp.Server;
let base = '';
let adminToken = '';
let pid = '';
let owner = { token: '', id: '' };
let stranger = { token: '', id: '' };

async function http(method: string, p: string, body?: unknown, token?: string, ifMatch?: string) {
  const form = body instanceof FormData;
  const res = await fetch(base + p, {
    method,
    headers: {
      ...(form ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(ifMatch !== undefined ? { 'If-Match': ifMatch } : {}),
    },
    body: form ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
}

const records = () => `/api/p/${pid}/collections/pages/records`;

async function newPage(): Promise<{ id: string; updated: string }> {
  const res = await http('POST', records(), { title: 'awal', userId: owner.id }, owner.token);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.record;
}

async function readPage(id: string) {
  return (await http('GET', `${records()}/${id}`, undefined, owner.token)).data.record;
}

function storedFiles(): string[] {
  const dir = path.join(STORAGE_DIR, pid);
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

before(async () => {
  initPlatformDb();
  const router = new Router();
  router.use(corsMiddleware);
  router.merge(createAdminRouter());
  router.merge(createDatabaseRouter());
  router.merge(createProjectAuthRouter());
  router.merge(createPublicRouter());
  server = nodeHttp.createServer((req, res) => router.handle(req, res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  const login = await http('POST', '/api/admin/auth/login', {
    email: 'admin@ops21.test',
    password: 'ops21-secret-pass',
  });
  adminToken = login.data.token;
  const proj = await http('POST', '/api/admin/projects', { name: 'ops21' }, adminToken);
  pid = proj.data.project?.id ?? proj.data.id;

  const own = 'userId = @request.auth.id';
  const col = await http('POST', `/api/admin/projects/${pid}/collections`, {
    name: 'pages',
    fields: [
      { name: 'title', type: 'text' },
      { name: 'userId', type: 'text' },
      { name: 'attachment', type: 'file' },
    ],
    rules: { listRule: own, viewRule: own, createRule: own, updateRule: own, deleteRule: own },
  }, adminToken);
  assert.equal(col.status, 201, JSON.stringify(col.data));

  const register = async (email: string) => {
    const res = await http('POST', `/api/p/${pid}/auth/register`, { email, password: 'Ops21-Password!' });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return { token: res.data.accessToken as string, id: res.data.user.id as string };
  };
  owner = await register('owner@ops21.test');
  stranger = await register('stranger@ops21.test');
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  closeAllProjectDbs();
  closePlatformDb();
  setTimeout(() => {
    try {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    } catch {
      /* Windows kadang masih memegang file lock */
    }
  }, 100).unref();
});

test('dua tab: simpanan dari versi lama ditolak 412 dan tidak menimpa', async () => {
  const page = await newPage();
  const url = `${records()}/${page.id}`;

  const tabA = await http('PATCH', url, { title: 'dari tab A' }, owner.token, `"${page.updated}"`);
  assert.equal(tabA.status, 200, JSON.stringify(tabA.data));

  const tabB = await http('PATCH', url, { title: 'dari tab B' }, owner.token, `"${page.updated}"`);
  assert.equal(tabB.status, 412);
  assert.equal(tabB.data.error.code, 'VERSION_CONFLICT');
  const current = await readPage(page.id);
  assert.equal(current.title, 'dari tab A');
  assert.equal(current.updated, tabA.data.record.updated, 'penolakan tidak boleh menyentuh record');

  const retry = await http('PATCH', url, { title: 'gabungan' }, owner.token, `"${current.updated}"`);
  assert.equal(retry.status, 200, 'versi terbaru harus bisa disimpan');
});

test('dua PATCH bersamaan dengan versi sama: tepat satu yang berhasil', async () => {
  for (let i = 0; i < 10; i++) {
    const page = await newPage();
    const results = await Promise.all(
      ['x', 'y', 'z'].map((title) =>
        http('PATCH', `${records()}/${page.id}`, { title }, owner.token, page.updated))
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 412, 412]);
    const winner = results.find((r) => r.status === 200)!;
    assert.equal((await readPage(page.id)).title, winner.data.record.title);
  }
});

test('updated selalu naik, termasuk update dalam milidetik yang sama', async () => {
  const page = await newPage();
  const db = getProjectDb(pid);
  let previous = page.updated;
  for (let i = 0; i < 50; i++) {
    const next = String(updateRecord(db, 'pages', page.id, { title: `v${i}` })!.updated);
    assert.ok(next > previous, `${next} harus lebih baru dari ${previous}`);
    previous = next;
  }
});

test('tanpa If-Match dan If-Match: * tetap berperilaku seperti dulu', async () => {
  const page = await newPage();
  const url = `${records()}/${page.id}`;
  assert.equal((await http('PATCH', url, { title: '1' }, owner.token)).status, 200);
  assert.equal((await http('PATCH', url, { title: '2' }, owner.token)).status, 200);
  assert.equal((await http('PATCH', url, { title: '3' }, owner.token, '*')).status, 200);
  assert.equal((await readPage(page.id)).title, '3');
});

test('If-Match yang tidak valid ditolak 400, bukan diabaikan', async () => {
  const page = await newPage();
  for (const bad of ['"undefined"', '""', '2026-01-01', `"${page.updated}", "${page.updated}"`]) {
    const res = await http('PATCH', `${records()}/${page.id}`, { title: 'x' }, owner.token, bad);
    assert.equal(res.status, 400, `${bad} → ${JSON.stringify(res.data)}`);
  }
  assert.equal((await readPage(page.id)).title, 'awal');
});

test('izin dicek lebih dulu: bukan pemilik dapat 403, record hilang dapat 404', async () => {
  const page = await newPage();
  const stale = '2020-01-01T00:00:00.000Z';
  const denied = await http('PATCH', `${records()}/${page.id}`, { title: 'x' }, stranger.token, stale);
  assert.equal(denied.status, 403);
  const missing = await http('PATCH', `${records()}/tidakada`, { title: 'x' }, owner.token, stale);
  assert.equal(missing.status, 404);
});

test('multipart dengan versi lama ditolak tanpa meninggalkan file', async () => {
  const page = await newPage();
  const url = `${records()}/${page.id}`;
  const form = (name: string) => {
    const f = new FormData();
    f.set('attachment', new Blob(['isi']), name);
    return f;
  };
  const ok = await http('PATCH', url, form('a.txt'), owner.token, page.updated);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const files = storedFiles();

  const stale = await http('PATCH', url, form('b.txt'), owner.token, page.updated);
  assert.equal(stale.status, 412);
  assert.deepEqual(storedFiles(), files);
  assert.equal((await readPage(page.id)).attachment, ok.data.record.attachment);
});

test('endpoint admin menerapkan pengecekan yang sama', async () => {
  const page = await newPage();
  const url = `/api/admin/projects/${pid}/collections/pages/records/${page.id}`;
  assert.equal((await http('PATCH', url, { title: 'admin' }, adminToken, page.updated)).status, 200);
  const stale = await http('PATCH', url, { title: 'usang' }, adminToken, page.updated);
  assert.equal(stale.status, 412);
  assert.equal(stale.data.error.code, 'VERSION_CONFLICT');
  assert.equal((await http('PATCH', url, { title: 'x' }, adminToken, 'ngawur')).status, 400);
  assert.equal((await readPage(page.id)).title, 'admin');
});

test('preflight CORS mengizinkan If-Match', async () => {
  const res = await fetch(base + records(), { method: 'OPTIONS', headers: { Origin: 'https://app.test' } });
  assert.match(res.headers.get('access-control-allow-headers') ?? '', /\bIf-Match\b/);
});
