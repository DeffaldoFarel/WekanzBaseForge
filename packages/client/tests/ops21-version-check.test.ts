import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { BaseForge, ClientResponseError } from '../src/index.js';

// Ops-21: opsi `expectedUpdated` pada update() → header If-Match.
// Memakai server tiruan, jadi tidak butuh BaseForge di :5100.

const V1 = '2026-01-01T00:00:00.000Z';
let server: http.Server;
let bf: BaseForge;
let seen: (string | undefined)[] = [];

before(async () => {
  server = http.createServer((req, res) => {
    const ifMatch = req.headers['if-match'];
    seen.push(ifMatch);
    const stale = ifMatch !== undefined && ifMatch !== `"${V1}"`;
    res.writeHead(stale ? 412 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(stale
      ? { error: { code: 'VERSION_CONFLICT', message: 'changed' } }
      : { record: { id: 'r1' } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  bf = new BaseForge({ baseUrl: `http://127.0.0.1:${port}`, projectId: 'p1' });
});

after(() => {
  server.closeAllConnections();
  server.close();
});

test('update() mengirim If-Match hanya bila expectedUpdated diisi', async () => {
  seen = [];
  await bf.collection('pages').update('r1', { title: 'a' });
  await bf.collection('pages').update('r1', { title: 'a' }, { expectedUpdated: V1 });
  assert.deepEqual(seen, [undefined, `"${V1}"`]);
});

test('412 diteruskan sebagai ClientResponseError VERSION_CONFLICT', async () => {
  await assert.rejects(
    bf.collection('pages').update('r1', { title: 'a' }, { expectedUpdated: '2025-01-01T00:00:00.000Z' }),
    (err: unknown) => err instanceof ClientResponseError && err.status === 412 && err.code === 'VERSION_CONFLICT'
  );
});

test('expectedUpdated kosong tetap dikirim agar server menolaknya, bukan diabaikan', async () => {
  seen = [];
  await assert.rejects(bf.collection('pages').update('r1', { title: 'a' }, { expectedUpdated: '' }));
  assert.deepEqual(seen, ['""']);
});
