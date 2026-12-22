// ============================================================================
// SECURITY: hashing password async + upgrade parameter
//
// Yang dijaga di sini:
//   1. Hashing tidak membekukan event loop
//   2. Hash lama (p=1) tetap bisa login, lalu di-upgrade otomatis
//   3. Jeda `await` tidak membuka race (setup admin ganda, password yang
//      diganti selagi login/ganti password berjalan)
//   4. Jalur tulis record async tetap menegakkan izin & tidak berbagi salt
// ============================================================================

import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'baseforge-pwhash-'));
process.env.DATA_DIR = TEST_DATA_DIR;

import { hashPassword, verifyPassword, rehashIfOutdated, TIMING_EQUALIZER_HASH } from '../src/auth/password.js';
import {
  initAuthUsersTable, createAuthUser, verifyAuthCredentials, changeAuthUserPassword,
} from '../src/auth/users.js';
import { createInitialAdmin, loginAdmin, changeAdminPassword } from '../src/platform/adminAuth.js';
import { initPlatformDb, getPlatformDb, closePlatformDb } from '../src/core/platformDb.js';
import { initSchemaTable, defineCollection } from '../src/core/schema.js';
import { ForbiddenError } from '../src/core/rules.js';
import { createRecordsBatchAsync, createRecordAsync, updateRecordAsync } from '../src/core/records.js';

after(() => {
  closePlatformDb();
  try {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* best-effort */
  }
});

/** Hash berformat lama (N=2^14, r=8, p=1) seperti yang tersimpan sebelum upgrade. */
function legacyHash(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt:16384:8:1:${salt.toString('hex')}:${hash.toString('hex')}`;
}

function authDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initAuthUsersTable(db);
  return db;
}

const storedHash = (db: DatabaseSync, id: string): string =>
  (db.prepare('SELECT password_hash FROM _auth_users WHERE id = ?').get(id) as { password_hash: string }).password_hash;

test('hashing berjalan async: event loop tetap hidup', async () => {
  let ticked = false;
  setImmediate(() => { ticked = true; });
  await hashPassword('passwordRahasia123');
  assert.equal(ticked, true, 'callback lain harus sempat jalan selama scrypt');
});

test('hash baru memakai p=5, equalizer mengikuti parameter yang sama', async () => {
  assert.match(await hashPassword('passwordRahasia123'), /^scrypt:16384:8:5:/);
  assert.match(TIMING_EQUALIZER_HASH, /^scrypt:16384:8:5:/);
});

test('hash lama tetap terverifikasi dan ditandai perlu upgrade', async () => {
  const old = legacyHash('passwordRahasia123');
  assert.equal(await verifyPassword('passwordRahasia123', old), true);
  assert.equal(await verifyPassword('passwordSalah999', old), false);
  const upgraded = await rehashIfOutdated('passwordRahasia123', old);
  assert.match(upgraded ?? '', /^scrypt:16384:8:5:/);
  assert.equal(await rehashIfOutdated('passwordRahasia123', upgraded!), null);
});

test('parameter hash yang tidak valid → false, bukan reject', async () => {
  const bad = `scrypt:3:8:1:${'ab'.repeat(16)}:${'cd'.repeat(64)}`;
  assert.equal(await verifyPassword('passwordRahasia123', bad), false);
});

test('login user meng-upgrade hash lama, termasuk dua login bersamaan', async () => {
  const db = authDb();
  const user = await createAuthUser(db, { email: 'a@x.com', password: 'passwordRahasia123' });
  db.prepare('UPDATE _auth_users SET password_hash = ? WHERE id = ?').run(legacyHash('passwordRahasia123'), user.id);

  const results = await Promise.all([
    verifyAuthCredentials(db, 'a@x.com', 'passwordRahasia123'),
    verifyAuthCredentials(db, 'a@x.com', 'passwordRahasia123'),
  ]);
  assert.ok(results[0] && results[1], 'kedua login harus berhasil');
  assert.match(storedHash(db, user.id), /^scrypt:16384:8:5:/);
  db.close();
});

test('password diganti selagi login berjalan → password lama ditolak', async () => {
  const db = authDb();
  const user = await createAuthUser(db, { email: 'a@x.com', password: 'passwordLama999' });
  const newHash = await hashPassword('passwordBaru777');

  const login = verifyAuthCredentials(db, 'a@x.com', 'passwordLama999');
  db.prepare('UPDATE _auth_users SET password_hash = ? WHERE id = ?').run(newHash, user.id);

  assert.equal(await login, null);
  assert.equal(storedHash(db, user.id), newHash, 'upgrade tidak boleh menimpa password baru');
  db.close();
});

test('changeAuthUserPassword tetap bekerja untuk hash lama', async () => {
  const db = authDb();
  const user = await createAuthUser(db, { email: 'a@x.com', password: 'passwordLama999' });
  assert.equal(await changeAuthUserPassword(db, user.id, 'passwordBaru777'), true);
  assert.ok(await verifyAuthCredentials(db, 'a@x.com', 'passwordBaru777'));
  db.close();
});

test('dua setup admin bersamaan → hanya satu admin terbuat', async () => {
  initPlatformDb();
  getPlatformDb().prepare('DELETE FROM _platform_admins').run();

  const results = await Promise.allSettled([
    createInitialAdmin('one@x.com', 'passwordRahasia123'),
    createInitialAdmin('two@x.com', 'passwordRahasia123'),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const { n } = getPlatformDb().prepare('SELECT COUNT(*) AS n FROM _platform_admins').get() as { n: number };
  assert.equal(n, 1);
});

test('admin: login upgrade hash lama; ganti password bersamaan hanya satu menang', async () => {
  initPlatformDb();
  const db = getPlatformDb();
  db.prepare('DELETE FROM _platform_admins').run();
  await createInitialAdmin('admin@x.com', 'passwordRahasia123');
  db.prepare('UPDATE _platform_admins SET password_hash = ?').run(legacyHash('passwordRahasia123'));

  assert.ok(await loginAdmin('admin@x.com', 'passwordRahasia123'));
  const row = () => db.prepare('SELECT password_hash FROM _platform_admins').get() as { password_hash: string };
  assert.match(row().password_hash, /^scrypt:16384:8:5:/);

  const results = await Promise.allSettled([
    changeAdminPassword('admin@x.com', 'passwordRahasia123', 'passwordBaruSatu1'),
    changeAdminPassword('admin@x.com', 'passwordRahasia123', 'passwordBaruDua22'),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(await loginAdmin('admin@x.com', 'passwordRahasia123'), null);
});

test('record auth & field password: hash lewat jalur async, salt unik, izin tetap berlaku', async () => {
  const db = new DatabaseSync(':memory:');
  initSchemaTable(db);
  defineCollection(db, { name: 'members', type: 'auth', fields: [{ name: 'pin', type: 'password' }] });

  const created = await createRecordsBatchAsync(db, 'members', [
    { email: 'a@x.com', password: 'passwordSamaSaja1', pin: 'pinRahasia123' },
    { email: 'b@x.com', password: 'passwordSamaSaja1' },
  ]);
  const raw = db.prepare('SELECT password_hash, pin FROM members ORDER BY email').all() as
    { password_hash: string; pin: string | null }[];
  assert.notEqual(raw[0].password_hash, raw[1].password_hash, 'password sama tidak boleh berbagi hash');
  assert.ok(await verifyPassword('passwordSamaSaja1', raw[0].password_hash));
  assert.ok(await verifyPassword('pinRahasia123', raw[0].pin!));

  await updateRecordAsync(db, 'members', created[0].id, { password: 'passwordGanti456' });
  const updated = db.prepare('SELECT password_hash FROM members WHERE id = ?').get(created[0].id) as { password_hash: string };
  assert.ok(await verifyPassword('passwordGanti456', updated.password_hash));

  // end user (reqCtx) tanpa izin: rules default null = admin-only → ditolak
  await assert.rejects(
    createRecordAsync(db, 'members', { email: 'c@x.com', password: 'passwordSamaSaja1' }, { auth: null } as never),
    ForbiddenError
  );
  db.close();
});
