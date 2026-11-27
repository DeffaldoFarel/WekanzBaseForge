// ============================================================================
// M30: TEST S3 STORAGE ADAPTER — mock S3 server lokal + signature V4
//
// Mock S3 server (127.0.0.1) mengimplementasi:
//   PUT /<bucket>/<key> → simpan ke memory Map
//   GET /<bucket>/<key> → return Buffer atau 404
//   DELETE /<bucket>/<key> → hapus dari Map (selalu 204)
//   GET /<bucket>?list-type=2&prefix= → ListBucketResult XML
//   HEAD /<bucket> → 200 (health check)
//
// Fokus test:
//  1. AWS Signature V4: request signed benar → server terima
//  2. Put/Get/Delete object via adapter
//  3. Anti-tabrakan filename (suffix random)
//  4. Exact-key deletion with a shared record ID prefix
//  5. List objects (parse XML)
//  6. Health check
//  7. Config resolution (env → local, env S3 → S3 adapter)
//  8. Admin API (PUT/GET/DELETE config, test connection)
// ============================================================================

import { test, before, after } from 'node:test';
import assert from 'node:assert';
import nodeHttp from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';

import { signS3Request } from '../src/core/s3.js';
import { LocalDiskAdapter, S3Adapter, getStorageInfo, resetStorageAdapter } from '../src/core/storageAdapter.js';
import type { S3Config } from '../src/core/s3.js';
import { cleanOrphanedFiles } from '../src/core/storage.js';
import { defineCollection, initSchemaTable } from '../src/core/schema.js';
import { createRecord } from '../src/core/records.js';

// ─── Mock S3 Server ───────────────────────────────────────────────────────────

let mockS3: nodeHttp.Server;
let mockPort: number;
let objects: Map<string, Buffer> = new Map();

before(async () => {
  mockS3 = nodeHttp.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const fullPath = url.pathname; // /<bucket>/<key> atau /<bucket>
    const key = fullPath.split('/').slice(2).map(decodeURIComponent).join('/');

    // HEAD /<bucket> → health check
    if (req.method === 'HEAD' && !key) {
      res.writeHead(200);
      res.end();
      return;
    }

    // GET /<bucket>?list-type=2&prefix= → LIST objects
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const encoding = url.searchParams.get('encoding-type');
      const token = url.searchParams.get('continuation-token');
      const offset = token ? Number(token.slice('offset+'.length)) : 0;
      const matching: Array<{ key: string; size: number; lastModified: string }> = [];
      for (const [objKey, buf] of objects.entries()) {
        if (objKey.startsWith(prefix)) {
          matching.push({ key: objKey, size: buf.length, lastModified: new Date().toISOString() });
        }
      }
      const page = matching.slice(offset, offset + 2);
      const truncated = offset + page.length < matching.length;
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
<IsTruncated>${truncated}</IsTruncated>
${truncated ? `<NextContinuationToken>offset+${offset + page.length}</NextContinuationToken>` : ''}
${encoding === 'url' ? '<EncodingType>url</EncodingType>' : ''}
${page.map((o) => `  <Contents>
    <Key>${encoding === 'url' ? encodeURIComponent(o.key) : o.key}</Key>
    <LastModified>${o.lastModified}</LastModified>
    <ETag>"${o.key.length}"</ETag>
    <Size>${o.size}</Size>
  </Contents>`).join('\n')}
</ListBucketResult>`;
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(xml);
      return;
    }

    // PUT /<bucket>/<key> → save
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        objects.set(key, Buffer.concat(chunks));
        res.writeHead(200);
        res.end();
      });
      return;
    }

    // GET /<bucket>/<key> → read
    if (req.method === 'GET' && key) {
      const data = objects.get(key);
      if (!data) {
        res.writeHead(404);
        res.end('NoSuchKey');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(data);
      return;
    }

    // DELETE /<bucket>/<key> → delete
    if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(400);
    res.end();
  });

  await new Promise<void>((r) => mockS3.listen(0, '127.0.0.1', r));
  const addr = mockS3.address() as { port: number };
  mockPort = addr.port;
});

after(async () => {
  await new Promise<void>((r) => mockS3.close(() => r()));
  objects.clear();
});

function testConfig(): S3Config {
  return {
    endpoint: `http://127.0.0.1:${mockPort}`,
    region: 'us-east-1',
    bucket: 'test-bucket',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  };
}

// ─── 1. AWS Signature V4 ─────────────────────────────────────────────────────

test('signS3Request: menghasilkan Authorization header AWS4-HMAC-SHA256', () => {
  const config = testConfig();
  const { url, headers } = signS3Request(config, 'GET', 'test/file.txt', null);
  assert.ok(url.includes('/test-bucket/test/file.txt'));
  assert.ok(headers.Authorization?.startsWith('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/'));
  assert.ok(headers.Authorization?.includes('Signature='));
  assert.ok(headers['x-amz-date']);
  assert.ok(headers['x-amz-content-sha256']);
});

// ─── 2. Put/Get/Delete via adapter ───────────────────────────────────────────

test('S3Adapter: put → get → delete lifecycle', async () => {
  const config = testConfig();
  const adapter = new S3Adapter(config);

  // Save
  const stored = await adapter.save('proj1', 'rec1', 'hello.txt', Buffer.from('hello world'));
  assert.equal(stored, 'hello.txt');

  // Read
  const data = await adapter.read('proj1', 'rec1', 'hello.txt');
  assert.ok(data);
  assert.equal(data.toString(), 'hello world');

  // Delete
  await adapter.delete('proj1', 'rec1', 'hello.txt');
  const deleted = await adapter.read('proj1', 'rec1', 'hello.txt');
  assert.equal(deleted, null);
});

// ─── 3. Anti-tabrakan filename ────────────────────────────────────────────────

test('S3Adapter: save file dengan nama sama → suffix random', async () => {
  const adapter = new S3Adapter(testConfig());
  const stored1 = await adapter.save('proj2', 'rec1', 'doc.pdf', Buffer.from('v1'));
  const stored2 = await adapter.save('proj2', 'rec1', 'doc.pdf', Buffer.from('v2'));
  assert.notEqual(stored1, stored2, 'nama file harus beda');
  assert.ok(stored2.includes('_'), 'harus ada suffix');
});

// ─── 4. Exact-key deletion ───────────────────────────────────────────────────

test('S3Adapter: delete preserves files for a longer record ID with the same prefix', async () => {
  const adapter = new S3Adapter(testConfig());
  await adapter.save('proj3', 'recA', 'file1.txt', Buffer.from('1'));
  await adapter.save('proj3', 'recA_child', 'file2.txt', Buffer.from('2'));

  await adapter.delete('proj3', 'recA', 'file1.txt');
  assert.equal(await adapter.read('proj3', 'recA', 'file1.txt'), null);
  assert.equal((await adapter.read('proj3', 'recA_child', 'file2.txt'))?.toString(), '2');
});

// ─── 5. List objects ──────────────────────────────────────────────────────────

test('S3Adapter: list mengembalikan file dengan metadata', async () => {
  const adapter = new S3Adapter(testConfig());
  await adapter.save('proj4', 'rec1', 'a.jpg', Buffer.from('image'));
  await adapter.save('proj4', 'rec2', 'b.txt', Buffer.from('text'));

  const files = await adapter.list('proj4');
  assert.equal(files.length, 2);
  const jpg = files.find((f) => f.name === 'a.jpg');
  assert.ok(jpg);
  assert.equal(jpg.mime, 'image/jpeg');
  assert.equal(jpg.size, 5);
  assert.ok(jpg.isImage);
});

test('S3Adapter uses one configured prefix and keeps legacy double-prefixed files accessible', async () => {
  const prefix = 'team.[prod] & docs/shared';
  const adapter = new S3Adapter({ ...testConfig(), prefix });
  const project = 'prefixed';
  const current = `${prefix}/${project}/new_report.txt`;
  const legacy = `${prefix}/${prefix}/${project}/old_report.txt`;
  objects.set(legacy, Buffer.from('legacy'));

  await adapter.save(project, 'new', 'report.txt', Buffer.from('new upload'));
  assert.equal(objects.get(current)?.toString(), 'new upload');
  assert.equal(objects.has(`${prefix}/${current}`), false);
  assert.equal((await adapter.read(project, 'old', 'report.txt'))?.toString(), 'legacy');
  const renamed = await adapter.save(project, 'old', 'report.txt', Buffer.from('distinct upload'));
  assert.notEqual(renamed, 'report.txt');

  const files = await adapter.list(project);
  assert.deepEqual(files.map(file => file.storedName).sort(), ['new_report.txt', `old_${renamed}`, 'old_report.txt'].sort());
  assert.equal(await adapter.healthCheck(), true);

  await adapter.delete(project, 'old', 'report.txt');
  assert.equal(objects.has(legacy), false);
  await adapter.delete(project, 'new', 'report.txt');
  assert.equal(objects.has(current), false);
  assert.equal((await adapter.read(project, 'old', renamed))?.toString(), 'distinct upload');
});

test('S3 orphan cleanup removes objects across pages and both prefix layouts', async () => {
  const config = testConfig();
  const project = 'cleanup';
  const prefix = project;
  const env = {
    S3_ENDPOINT: config.endpoint, S3_BUCKET: config.bucket, S3_REGION: config.region,
    S3_ACCESS_KEY_ID: config.accessKeyId, S3_SECRET_ACCESS_KEY: config.secretAccessKey, S3_PREFIX: prefix,
  };
  const previousEnv = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  const db = new DatabaseSync(':memory:');
  try {
    Object.assign(process.env, env);
    resetStorageAdapter();
    initSchemaTable(db);
    defineCollection(db, { name: 'attachments', fields: [{ name: 'file', type: 'file' }] });
    createRecord(db, 'attachments', { id: 'kept', file: 'report.txt' });

    const kept = `${prefix}/${project}/kept_report.txt`;
    const otherProject = `${prefix}/other/kept_report.txt`;
    const otherLegacy = `${prefix}/${prefix}/other/legacy_report.txt`;
    const orphanKeys = [
      `${prefix}/${project}/one_a.txt`, `${prefix}/${project}/two_b.txt`, `${prefix}/${project}/three_c.txt`,
      `${prefix}/${prefix}/${project}/legacy_d.txt`, `${prefix}/${prefix}/${project}/one_a.txt`,
    ];
    for (const key of [kept, otherProject, otherLegacy, ...orphanKeys]) objects.set(key, Buffer.from('file'));

    assert.equal(await cleanOrphanedFiles(project, db), 4);
    assert.ok(orphanKeys.every(key => !objects.has(key)));
    assert.ok(objects.has(kept));
    assert.ok(objects.has(otherProject));
    assert.ok(objects.has(otherLegacy));
    assert.equal(await cleanOrphanedFiles(project, db), 0);
  } finally {
    db.close();
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetStorageAdapter();
  }
});

// ─── 6. Health check ─────────────────────────────────────────────────────────

test('S3Adapter: healthCheck → true (HEAD bucket berhasil)', async () => {
  const adapter = new S3Adapter(testConfig());
  const healthy = await adapter.healthCheck();
  assert.equal(healthy, true);
});

// ─── 7. LocalDiskAdapter tetap bekerja ───────────────────────────────────────

test('LocalDiskAdapter: save/read/delete di disk lokal', async () => {
  process.env.STORAGE_DIR = 'data/m30-local-test';
  const adapter = new LocalDiskAdapter();

  const stored = await adapter.save('proj', 'rec', 'test.txt', Buffer.from('local data'));
  assert.equal(stored, 'test.txt');

  const data = await adapter.read('proj', 'rec', 'test.txt');
  assert.ok(data);
  assert.equal(data.toString(), 'local data');

  await adapter.delete('proj', 'rec', 'test.txt');
  const deleted = await adapter.read('proj', 'rec', 'test.txt');
  assert.equal(deleted, null);

  const healthy = await adapter.healthCheck();
  assert.equal(healthy, true);
});

// ─── 8. Config resolution (tanpa env → local) ───────────────────────────────

test('config resolution: tanpa S3 env → backend local', () => {
  delete process.env.S3_ENDPOINT;
  const info = getStorageInfo();
  assert.equal(info.backend, 'local');
});
