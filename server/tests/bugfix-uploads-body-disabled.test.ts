// ============================================================================
// Regresi empat bug hasil review:
//  10. Upload multipart: file orphan saat PATCH gagal; create menulis file
//      sebelum createRule dicek.
//  11. Router membaca body (hingga 105MB) sebelum route/auth dicek.
//  12. User disabled/terhapus: access token & stream realtime tetap hidup.
//  13. scheduler.lastRuns dikunci nama function saja (bentrok antar project).
// ============================================================================

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import nodeHttp from 'node:http';

const TEST_DATA_DIR = path.resolve('../data/bugfix-uploads-test');
const STORAGE_DIR = path.join(TEST_DATA_DIR, 'storage');
fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_DIR = STORAGE_DIR;
process.env.ADMIN_EMAIL = 'admin@uploads.test';
process.env.ADMIN_PASSWORD = 'uploads-secret-pass';
process.env.JWT_SECRET = 'uploads-test-jwt-secret-key-long-enough';

const { initPlatformDb, closePlatformDb } = await import('../src/core/platformDb.js');
const { getProjectDb, closeAllProjectDbs } = await import('../src/core/projectDbManager.js');
const { Router } = await import('../src/core/router.js');
const { createAdminRouter } = await import('../src/api/adminRoutes.js');
const { createDatabaseRouter } = await import('../src/api/databaseRoutes.js');
const { createPublicRouter } = await import('../src/api/publicRoutes.js');
const { createProjectAuthRouter } = await import('../src/api/authRoutes.js');
const { createRealtimeRouter } = await import('../src/api/realtimeRoutes.js');
const { createUserAdminRouter } = await import('../src/api/userAdminRoutes.js');
const { signToken } = await import('../src/auth/jwt.js');
const { createFunction } = await import('../src/core/functionsStore.js');
const { scheduler } = await import('../src/core/scheduler.js');

let server: nodeHttp.Server;
let port = 0;
let adminToken = '';

type Res = { status: number; data: any };

function http(
  method: string,
  p: string,
  body?: unknown,
  token?: string,
  raw?: { body: Buffer; contentType: string }
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = nodeHttp.request(
      { host: '127.0.0.1', port, path: p, method, headers: {
        'Content-Type': raw ? raw.contentType : 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      } },
      (res) => {
        let text = '';
        res.setEncoding('utf-8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let data: any = text;
          try {
            data = JSON.parse(text);
          } catch {
            /* bukan JSON */
          }
          resolve({ status: res.statusCode ?? 0, data });
        });
      }
    );
    req.on('error', reject);
    if (raw) req.write(raw.body);
    else if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

function multipart(fields: Record<string, string>, file?: { field: string; name: string; data: string }) {
  const boundary = '----bugfixboundary';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  }
  if (file) {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name}"\r\n` +
        `Content-Type: text/plain\r\n\r\n${file.data}\r\n`
    );
  }
  parts.push(`--${boundary}--\r\n`);
  return { body: Buffer.from(parts.join('')), contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * Kirim header dengan Content-Length besar + sepotong kecil body, lalu tunggu
 * status line. Router yang membaca body lebih dulu tidak akan pernah menjawab
 * (masih menunggu sisa body) → timeout.
 */
function statusBeforeBody(method: string, p: string, contentLength: number, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('no response before the body was sent'));
    }, 3000);
    let buf = '';
    sock.on('data', (c) => {
      buf += c.toString();
      const m = /^HTTP\/1\.1 (\d{3})/.exec(buf);
      if (m) {
        clearTimeout(timer);
        sock.destroy();
        resolve(Number(m[1]));
      }
    });
    sock.on('error', () => {});
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    sock.write(`${method} ${p} HTTP/1.1\r\nHost: t\r\nContent-Length: ${contentLength}\r\n${extra}\r\n`);
    sock.write('x'.repeat(1024));
  });
}

function storedFiles(projectId: string): string[] {
  const dir = path.join(STORAGE_DIR, projectId);
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

async function newProject(name: string): Promise<string> {
  const proj = await http('POST', '/api/admin/projects', { name }, adminToken);
  assert.equal(proj.status, 201, JSON.stringify(proj.data));
  return proj.data.project?.id ?? proj.data.id;
}

before(async () => {
  initPlatformDb();
  const router = new Router();
  router.merge(createAdminRouter());
  router.merge(createDatabaseRouter());
  router.merge(createProjectAuthRouter());
  router.merge(createPublicRouter());
  router.merge(createRealtimeRouter());
  router.merge(createUserAdminRouter());
  server = nodeHttp.createServer((req, res) => router.handle(req, res));
  await new Promise<void>((r) => server.listen(0, r));
  const addr = server.address();
  port = typeof addr === 'object' && addr ? addr.port : 0;

  const login = await http('POST', '/api/admin/auth/login', {
    email: 'admin@uploads.test',
    password: 'uploads-secret-pass',
  });
  assert.equal(login.status, 200);
  adminToken = login.data.token;
});

after(() => {
  scheduler.stop();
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

describe('bugfix #10: upload multipart tidak meninggalkan file', () => {
  let pid = '';
  before(async () => {
    pid = await newProject('uploads');
    const base = `/api/admin/projects/${pid}/collections`;
    const open = await http('POST', base, {
      name: 'docs',
      fields: [{ name: 'title', type: 'text' }, { name: 'attachment', type: 'file' }],
      rules: { listRule: '', viewRule: '', createRule: '', updateRule: '' },
    }, adminToken);
    assert.equal(open.status, 201, JSON.stringify(open.data));
    const locked = await http('POST', base, {
      name: 'locked',
      fields: [{ name: 'attachment', type: 'file' }],
    }, adminToken); // semua rule null = admin-only
    assert.equal(locked.status, 201, JSON.stringify(locked.data));
  });

  test('PATCH multipart yang gagal validasi menghapus file yang baru ditulis', async () => {
    const created = await http('POST', `/api/p/${pid}/collections/docs/records`, { title: 'a' }, adminToken);
    assert.equal(created.status, 201);
    const id = created.data.record.id;
    const before = storedFiles(pid);

    const bad = multipart({ nope: 'x' }, { field: 'attachment', name: 'new.txt', data: 'hello' });
    const res = await http('PATCH', `/api/p/${pid}/collections/docs/records/${id}`, undefined, undefined, bad);
    assert.equal(res.status, 400, JSON.stringify(res.data));
    assert.deepEqual(storedFiles(pid), before, 'tidak boleh ada file orphan');
  });

  test('PATCH multipart yang sukses tetap menyimpan file', async () => {
    const created = await http('POST', `/api/p/${pid}/collections/docs/records`, { title: 'b' }, adminToken);
    const id = created.data.record.id;
    const ok = multipart({ title: 'b2' }, { field: 'attachment', name: 'keep.txt', data: 'hi' });
    const res = await http('PATCH', `/api/p/${pid}/collections/docs/records/${id}`, undefined, undefined, ok);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.ok(storedFiles(pid).includes(`${id}_${res.data.record.attachment}`));
  });

  test('create multipart tanpa izin ditolak SEBELUM file ditulis', async () => {
    const before = storedFiles(pid);
    const form = multipart({}, { field: 'attachment', name: 'intrude.txt', data: 'x'.repeat(2048) });
    const res = await http('POST', `/api/p/${pid}/collections/locked/records`, undefined, undefined, form);
    assert.equal(res.status, 403, JSON.stringify(res.data));
    assert.deepEqual(storedFiles(pid), before);
  });
});

describe('bugfix #11: body tidak dibaca sebelum route & auth', () => {
  test('route tidak dikenal → 404 tanpa menunggu body 50MB', async () => {
    assert.equal(await statusBeforeBody('POST', '/api/does-not-exist', 50 * 1024 * 1024), 404);
  });

  test('route admin tanpa token → 401 tanpa menunggu body', async () => {
    assert.equal(await statusBeforeBody('POST', '/api/admin/projects', 50 * 1024 * 1024), 401);
  });

  test('multipart 20MB ke route non-upload → 413 (batas 10MB), bukan 105MB', async () => {
    const status = await statusBeforeBody('POST', '/api/admin/projects', 20 * 1024 * 1024, {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'multipart/form-data; boundary=x',
    });
    assert.equal(status, 413);
  });
});

describe('bugfix #12: user disabled / terhapus kehilangan akses seketika', () => {
  let pid = '';
  before(async () => {
    pid = await newProject('disabled');
    const col = await http('POST', `/api/admin/projects/${pid}/collections`, {
      name: 'notes',
      fields: [{ name: 'body', type: 'text' }],
      rules: { listRule: '', viewRule: '', createRule: '' },
    }, adminToken);
    assert.equal(col.status, 201);
  });

  async function register(email: string): Promise<{ id: string; token: string }> {
    const reg = await http('POST', `/api/p/${pid}/auth/register`, { email, password: 'Passw0rd-1234' });
    assert.equal(reg.status, 201, JSON.stringify(reg.data));
    return { id: reg.data.user.id, token: reg.data.accessToken };
  }

  function openStream(token: string): Promise<nodeHttp.IncomingMessage> {
    return new Promise((resolve, reject) => {
      const req = nodeHttp.get({ host: '127.0.0.1', port, path: `/api/p/${pid}/realtime?token=${token}` }, resolve);
      req.on('error', reject);
    });
  }

  function closed(stream: nodeHttp.IncomingMessage, ms = 2000): Promise<boolean> {
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), ms);
      stream.on('end', () => { clearTimeout(t); resolve(true); });
      stream.on('close', () => { clearTimeout(t); resolve(true); });
      stream.resume();
    });
  }

  test('token user yang dinonaktifkan langsung ditolak, stream realtime ditutup', async () => {
    const u = await register('dis@x.test');
    assert.equal((await http('GET', `/api/p/${pid}/collections/notes/records`, undefined, u.token)).status, 200);
    const stream = await openStream(u.token);
    assert.equal(stream.statusCode, 200);
    const done = closed(stream);

    const dis = await http('POST', `/api/admin/projects/${pid}/auth-users/${u.id}/disable`, {}, adminToken);
    assert.equal(dis.status, 200);

    assert.equal((await http('GET', `/api/p/${pid}/collections/notes/records`, undefined, u.token)).status, 401);
    assert.equal((await http('GET', `/api/p/${pid}/auth/me`, undefined, u.token)).status, 401);
    assert.equal(await done, true, 'stream realtime harus ditutup');

    await http('POST', `/api/admin/projects/${pid}/auth-users/${u.id}/disable`, { disabled: false }, adminToken);
    assert.equal((await http('GET', `/api/p/${pid}/collections/notes/records`, undefined, u.token)).status, 200,
      'diaktifkan lagi → token yang belum kedaluwarsa berlaku kembali');
  });

  test('token user yang dihapus ditolak', async () => {
    const u = await register('del@x.test');
    const stream = await openStream(u.token);
    const done = closed(stream);
    const del = await http('DELETE', `/api/admin/projects/${pid}/auth-users/${u.id}`, undefined, adminToken);
    assert.equal(del.status, 200);
    assert.equal((await http('GET', `/api/p/${pid}/collections/notes/records`, undefined, u.token)).status, 401);
    assert.equal(await done, true);
  });

  test('stream realtime ditutup setelah access token kedaluwarsa', async () => {
    const u = await register('exp@x.test');
    const shortLived = await signToken({ sub: u.id, email: 'exp@x.test', projectId: pid }, 1);
    const stream = await openStream(shortLived);
    assert.equal(stream.statusCode, 200);
    const done = closed(stream, 4000);
    await new Promise((r) => setTimeout(r, 1300));
    // Event apa pun di project ini memicu pengecekan kedaluwarsa
    await http('POST', `/api/p/${pid}/collections/notes/records`, { body: 'ping' }, adminToken);
    assert.equal(await done, true);
  });
});

describe('bugfix #13: riwayat run scheduler per project', () => {
  test('function bernama sama di dua project tidak saling menimpa', async () => {
    const pidA = await newProject('sched-a');
    const pidB = await newProject('sched-b');
    for (const pid of [pidA, pidB]) {
      createFunction(getProjectDb(pid), { name: 'same_name', code: 'return 1;', schedule: '* * * * *' });
    }
    scheduler.resetRunHistory();
    scheduler.start();
    scheduler.forceTick();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !(scheduler.getLastRun('same_name', pidA) && scheduler.getLastRun('same_name', pidB))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    scheduler.stop();
    assert.ok(scheduler.getLastRun('same_name', pidA), 'run project A tercatat');
    assert.ok(scheduler.getLastRun('same_name', pidB), 'run project B tercatat');
  });
});
