// ============================================================================
// Regresi dua bug hasil review:
//  7. LRU pool koneksi project menutup koneksi yang masih dipegang pemanggil
//     → "database is not open"; scheduler/cleanup yang menyapu semua project
//     mengaduk cache.
//  9. Rate limit ?search= memakai IP socket mentah → di belakang proxy semua
//     user berbagi satu jatah.
// ============================================================================

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import nodeHttp from 'node:http';

const TEST_DATA_DIR = path.resolve('../data/bugfix-dbpool-test');
fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_DIR = path.join(TEST_DATA_DIR, 'storage');
process.env.ADMIN_EMAIL = 'admin@dbpool.test';
process.env.ADMIN_PASSWORD = 'dbpool-secret-pass';
process.env.JWT_SECRET = 'dbpool-test-jwt-secret-key-long-enough';

const {
  initPlatformDb,
  closePlatformDb,
  createProject,
  provisionProjectStorage,
  DEFAULT_SERVICES,
} = await import('../src/core/platformDb.js');
const {
  getProjectDb,
  closeAllProjectDbs,
  withProjectDbPeek,
  projectDbCacheStats,
  setProjectDbRetireGraceMs,
} = await import('../src/core/projectDbManager.js');
const { scheduler } = await import('../src/core/scheduler.js');
const { Router } = await import('../src/core/router.js');
const { createAdminRouter } = await import('../src/api/adminRoutes.js');
const { createDatabaseRouter } = await import('../src/api/databaseRoutes.js');
const { createPublicRouter } = await import('../src/api/publicRoutes.js');
const { resetAllRateLimits } = await import('../src/auth/rateLimiter.js');

const pids: string[] = [];

before(() => {
  initPlatformDb();
  // 1 lebih dari kapasitas cache (100) → minimal satu penggusuran
  for (let i = 0; i < 101; i++) {
    const p = `pool${i}x${Math.random().toString(36).slice(2, 6)}`;
    createProject(p, `Pool ${i}`, DEFAULT_SERVICES);
    provisionProjectStorage(p);
    pids.push(p);
  }
});

after(() => {
  setProjectDbRetireGraceMs(null);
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

function openAll(): void {
  for (const p of pids) getProjectDb(p);
}

describe('bugfix: koneksi tergusur tidak ditutup saat masih dipakai', () => {
  test('koneksi tergusur tetap bisa dipakai dan dihidupkan kembali', () => {
    closeAllProjectDbs();
    setProjectDbRetireGraceMs(60_000);
    const held = getProjectDb(pids[0]); // dipegang "request yang sedang berjalan"
    openAll(); // pids[0] tergusur oleh 100 project lain

    assert.deepEqual(projectDbCacheStats(), { open: 100, retiring: 1 });
    assert.equal((held.prepare('SELECT 1 AS ok').get() as { ok: number }).ok, 1, 'koneksi lama masih terbuka');
    assert.equal(getProjectDb(pids[0]), held, 'diminta lagi → objek yang sama, bukan file dibuka dua kali');
    assert.equal(projectDbCacheStats().open, 100, 'kapasitas cache tetap dijaga');
  });

  test('koneksi tergusur ditutup setelah masa tenggang', async () => {
    closeAllProjectDbs();
    setProjectDbRetireGraceMs(30);
    const held = getProjectDb(pids[0]);
    openAll();
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(projectDbCacheStats().retiring, 0);
    assert.throws(() => held.prepare('SELECT 1').get(), /not open/i);
    const fresh = getProjectDb(pids[0]);
    assert.notEqual(fresh, held);
    assert.equal((fresh.prepare('SELECT 1 AS ok').get() as { ok: number }).ok, 1);
  });

  test('closeAllProjectDbs juga menutup koneksi yang sedang pensiun', () => {
    closeAllProjectDbs();
    setProjectDbRetireGraceMs(60_000);
    const held = getProjectDb(pids[0]);
    openAll();
    closeAllProjectDbs();
    assert.deepEqual(projectDbCacheStats(), { open: 0, retiring: 0 });
    assert.throws(() => held.prepare('SELECT 1').get(), /not open/i);
  });

  test('withProjectDbPeek tidak mengubah cache LRU', () => {
    closeAllProjectDbs();
    const tables = withProjectDbPeek(pids[5], (db) =>
      (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get() as { n: number }).n
    );
    assert.ok(tables >= 1);
    assert.deepEqual(projectDbCacheStats(), { open: 0, retiring: 0 });
  });

  test('tick scheduler tanpa job tidak membuka koneksi cache project', () => {
    closeAllProjectDbs();
    scheduler.forceTick();
    assert.deepEqual(projectDbCacheStats(), { open: 0, retiring: 0 });
  });
});

describe('bugfix: rate limit search memakai IP klien tepercaya', () => {
  let server: nodeHttp.Server;
  let baseURL: string;
  let projectId: string;

  function http(
    method: string,
    p: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; data: any }> {
    return new Promise((resolve, reject) => {
      const req = nodeHttp.request(
        new URL(p, baseURL),
        { method, headers: { 'Content-Type': 'application/json', ...headers } },
        (res) => {
          let raw = '';
          res.setEncoding('utf-8');
          res.on('data', (c) => (raw += c));
          res.on('end', () => {
            let data: any = raw;
            try {
              data = JSON.parse(raw);
            } catch {
              /* bukan JSON */
            }
            resolve({ status: res.statusCode ?? 0, data });
          });
        }
      );
      req.on('error', reject);
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });
  }

  before(async () => {
    const router = new Router();
    router.merge(createAdminRouter());
    router.merge(createDatabaseRouter());
    router.merge(createPublicRouter());
    server = nodeHttp.createServer((req, res) => router.handle(req, res));
    await new Promise<void>((r) => server.listen(0, r));
    const addr = server.address();
    baseURL = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

    const login = await http('POST', '/api/admin/auth/login', {
      email: 'admin@dbpool.test',
      password: 'dbpool-secret-pass',
    });
    assert.equal(login.status, 200);
    const auth = { Authorization: `Bearer ${login.data.token}` };
    const proj = await http('POST', '/api/admin/projects', { name: 'search-ip' }, auth);
    assert.equal(proj.status, 201);
    projectId = proj.data.project?.id ?? proj.data.id;
    const col = await http(
      'POST',
      `/api/admin/projects/${projectId}/collections`,
      {
        name: 'notes',
        fields: [{ name: 'body', type: 'text', options: { fulltext: true } }],
        rules: { listRule: '' },
      },
      auth
    );
    assert.equal(col.status, 201, JSON.stringify(col.data));
  });

  after(() => {
    server?.close();
    delete process.env.TRUST_PROXY;
  });

  test('klien berbeda di belakang proxy punya jatah sendiri', async () => {
    process.env.TRUST_PROXY = '1';
    await resetAllRateLimits();
    const url = `/api/p/${projectId}/collections/notes/records?search=kopi`;
    const asClient = (ip: string) => http('GET', url, undefined, { 'X-Forwarded-For': ip });

    for (let i = 0; i < 60; i++) {
      assert.equal((await asClient('203.0.113.10')).status, 200, `request ${i + 1}`);
    }
    assert.equal((await asClient('203.0.113.10')).status, 429, 'klien A melewati batas');
    assert.equal((await asClient('203.0.113.20')).status, 200, 'klien B tidak ikut terkena limit A');
  });
});
