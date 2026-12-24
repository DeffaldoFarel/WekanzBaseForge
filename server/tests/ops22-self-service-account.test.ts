// ============================================================================
// Ops-22: ganti password dan hapus akun oleh pengguna sendiri.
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
import { Router } from '../src/core/router.js';
import { resetAllRateLimits } from '../src/auth/rateLimiter.js';

const DATA_DIR = path.resolve('../data/ops22-test');
const OLD = 'passwordLama123';
const NEW = 'passwordBaru456';
let server: http.Server;
let auth = '';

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
const register = async (email: string) => {
  const res = await call('POST', `${auth}/register`, { email, password: OLD });
  assert.equal(res.status, 201);
  return res.body;
};
const login = (email: string, password: string) =>
  call('POST', `${auth}/login`, { email, password });

before(async () => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.env.DATA_DIR = DATA_DIR;
  process.env.ADMIN_EMAIL = 'admin@test.local';
  process.env.ADMIN_PASSWORD = 'admin-test-pass';
  initPlatformDb();
  const router = new Router();
  router.merge(createAdminRouter());
  router.merge(createDatabaseRouter());
  router.merge(createProjectAuthRouter());
  server = http.createServer((req, res) => void router.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  const admin = await call('POST', `${base}/api/admin/auth/login`, {
    email: 'admin@test.local',
    password: 'admin-test-pass',
  });
  const project = await call('POST', `${base}/api/admin/projects`, { name: 'ops22' }, admin.body.token);
  auth = `${base}/api/p/${project.body.project.id}/auth`;
});

after(() => {
  closeAllProjectDbs();
  closePlatformDb();
  server.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('Ops-22: ganti password mencabut sesi lama dan memberi sesi baru', async () => {
  await resetAllRateLimits();
  const { accessToken, refreshToken } = await register('ganti@x.com');
  const other = (await login('ganti@x.com', OLD)).body;

  const res = await call('POST', `${auth}/change-password`, { currentPassword: OLD, newPassword: NEW }, accessToken);
  assert.equal(res.status, 200);
  assert.equal(res.body.user.email, 'ganti@x.com');

  for (const old of [refreshToken, other.refreshToken]) {
    assert.equal((await call('POST', `${auth}/refresh`, { refreshToken: old })).status, 401);
  }
  assert.equal((await call('POST', `${auth}/refresh`, { refreshToken: res.body.refreshToken })).status, 200);
  assert.equal((await login('ganti@x.com', OLD)).status, 401);
  assert.equal((await login('ganti@x.com', NEW)).status, 200);
});

test('Ops-22: password salah, lemah, atau tanpa sesi tidak mengubah apa pun', async () => {
  await resetAllRateLimits();
  const { accessToken } = await register('tetap@x.com');
  const change = (body: unknown, token?: string) => call('POST', `${auth}/change-password`, body, token);

  const wrong = await change({ currentPassword: 'salah-sekali', newPassword: NEW }, accessToken);
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error.code, 'INVALID_PASSWORD');
  assert.equal((await change({ newPassword: NEW }, accessToken)).body.error.code, 'INVALID_PASSWORD');
  assert.equal((await change({ currentPassword: OLD, newPassword: 'pendek' }, accessToken)).body.error.code, 'WEAK_PASSWORD');
  assert.equal((await change({ currentPassword: OLD }, accessToken)).body.error.code, 'WEAK_PASSWORD');
  assert.equal((await change({ currentPassword: OLD, newPassword: NEW })).status, 401);
  assert.equal((await login('tetap@x.com', OLD)).status, 200);
});

test('Ops-22: hapus akun butuh password, dan hanya menghapus akun itu', async () => {
  await resetAllRateLimits();
  const { accessToken, refreshToken } = await register('hapus@x.com');
  await register('lain@x.com');
  const remove = (password: string, token?: string) => call('POST', `${auth}/delete-account`, { password }, token);

  assert.equal((await remove(OLD)).status, 401);
  assert.equal((await remove('salah-sekali', accessToken)).body.error.code, 'INVALID_PASSWORD');
  assert.equal((await call('GET', `${auth}/me`, undefined, accessToken)).status, 200);

  assert.equal((await remove(OLD, accessToken)).status, 200);
  assert.equal((await call('GET', `${auth}/me`, undefined, accessToken)).status, 401);
  assert.equal((await call('POST', `${auth}/refresh`, { refreshToken })).status, 401);
  assert.equal((await login('hapus@x.com', OLD)).status, 401);
  assert.equal((await login('lain@x.com', OLD)).status, 200);
});

test('Ops-22: menebak password dengan token curian dibatasi per akun', async () => {
  await resetAllRateLimits();
  const { accessToken } = await register('tebak@x.com');
  const guess = () => call('POST', `${auth}/delete-account`, { password: 'tebakan-salah' }, accessToken);
  for (let i = 0; i < 10; i++) assert.equal((await guess()).status, 400);
  assert.equal((await guess()).status, 429);
  await resetAllRateLimits();
});
