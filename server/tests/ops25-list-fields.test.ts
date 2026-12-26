// ============================================================================
// Ops-25: `fields` di daftar record — hanya field yang diminta yang dikirim
//
// Tanpa ini, mencari "record mana yang memuat X" mengunduh seluruh isi record
// yang cocok, walau klien hanya butuh id-nya.
// ============================================================================

import { test, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import nodeHttp from 'node:http';
import { initPlatformDb, closePlatformDb } from '../src/core/platformDb.js';
import { closeAllProjectDbs } from '../src/core/projectDbManager.js';
import { Router } from '../src/core/router.js';
import { createAdminRouter } from '../src/api/adminRoutes.js';
import { createDatabaseRouter } from '../src/api/databaseRoutes.js';
import { createPublicRouter } from '../src/api/publicRoutes.js';

const TEST_DATA_DIR = path.resolve('../data/ops25-list-fields-test');
const rules = { listRule: '', viewRule: '' };

let server: nodeHttp.Server;
let base = '';
let token = '';
let projectId = '';

async function http(method: string, p: string, body?: unknown, auth = '') {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth && { Authorization: `Bearer ${auth}` }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as any };
}
/** Daftar lewat jalur publik dan jalur admin; keduanya harus menjawab sama. */
async function list(collection: string, query: Record<string, string>) {
  const rest = `/collections/${collection}/records?${new URLSearchParams(query)}`;
  const open = await http('GET', `/api/p/${projectId}${rest}`);
  const admin = await http('GET', `/api/admin/projects/${projectId}${rest}`, undefined, token);
  assert.equal(open.status, admin.status);
  assert.deepEqual(open.data.items, admin.data.items);
  return open;
}

before(async () => {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  process.env.DATA_DIR = TEST_DATA_DIR;
  process.env.STORAGE_DIR = path.join(TEST_DATA_DIR, 'storage');
  process.env.ADMIN_EMAIL = 'admin@ops25.test';
  process.env.ADMIN_PASSWORD = 'ops25-fields-pass';
  process.env.JWT_SECRET = 'ops25-fields-jwt-secret-long-enough';
  initPlatformDb();

  const router = new Router();
  router.merge(createAdminRouter());
  router.merge(createDatabaseRouter());
  router.merge(createPublicRouter());
  server = nodeHttp.createServer((req, res) => router.handle(req, res));
  await new Promise<void>((r) => server.listen(0, r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  const login = await http('POST', '/api/admin/auth/login', {
    email: 'admin@ops25.test',
    password: 'ops25-fields-pass',
  });
  token = login.data.token;
  const project = await http('POST', '/api/admin/projects', { name: 'ops25' }, token);
  projectId = project.data.project?.id ?? project.data.id;

  const make = async (p: string, body: unknown) => {
    const res = await http('POST', `/api/admin/projects/${projectId}${p}`, body, token);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data;
  };
  await make('/collections', { name: 'authors', fields: [{ name: 'nama', type: 'text' }], rules });
  await make('/collections', {
    name: 'notes',
    fields: [
      { name: 'title', type: 'text' },
      { name: 'body', type: 'json' },
      { name: 'done', type: 'bool' },
      { name: 'author', type: 'relation', options: { collectionId: 'authors' } },
      { name: 'pin', type: 'password' },
    ],
    rules,
  });
  await make('/collections', {
    name: 'members',
    type: 'auth',
    fields: [{ name: 'email', type: 'email' }],
    rules,
  });
  const author = await make('/collections/authors/records', { nama: 'Andrea' });
  for (const title of ['satu', 'dua']) {
    await make('/collections/notes/records', {
      title,
      body: [{ text: `isi ${title}` }],
      done: true,
      author: author.record.id,
      pin: 'rahasia-pin-123',
    });
  }
});

after(() => {
  closeAllProjectDbs();
  closePlatformDb();
  server?.close();
  setTimeout(() => {
    try {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }, 100);
});

const keys = (record: object) => Object.keys(record).sort().join(' ');

test('hanya field yang diminta, dan id selalu ikut', async () => {
  const { status, data } = await list('notes', { fields: 'title, done', sort: 'title' });
  assert.equal(status, 200);
  assert.equal(data.totalItems, 2);
  assert.equal(keys(data.items[0]), 'done id title');
  // Tetap diterjemahkan ke tipe aslinya.
  assert.equal(data.items[0].done, true);
  assert.equal(data.items[0].title, 'dua');
});

test('filter dan sort boleh memakai field yang tidak dikirim', async () => {
  const { data } = await list('notes', {
    fields: 'id',
    filter: 'body ~ "isi satu"',
    sort: '-title',
  });
  assert.equal(data.items.length, 1);
  assert.equal(keys(data.items[0]), 'id');
});

test('tanpa fields, atau kosong, semua field dikirim', async () => {
  for (const query of [{}, { fields: '' }, { fields: ' , ' }] as Record<string, string>[]) {
    const { data } = await list('notes', query);
    assert.equal(keys(data.items[0]), 'author body created done id title updated');
  }
});

test('expand tetap bekerja walau relasinya tidak ikut diminta', async () => {
  const { data } = await list('notes', { fields: 'title', expand: 'author' });
  assert.equal(data.items[0].expand.author.nama, 'Andrea');
  assert.equal(keys(data.items[0]), 'author expand id title');
});

test('field yang tidak ada ditolak, juga yang mencoba menyisipkan SQL', async () => {
  for (const fields of ['judul', 'title" FROM notes; --', '*']) {
    const { status, data } = await list('notes', { fields });
    assert.equal(status, 400, fields);
    assert.match(data.error.message, /does not exist/);
  }
});

test('kata sandi tetap tidak pernah dikirim', async () => {
  const { data } = await list('notes', { fields: 'pin' });
  assert.equal(keys(data.items[0]), 'id');
  assert.equal((await list('members', { fields: 'password_hash' })).status, 400);
});
