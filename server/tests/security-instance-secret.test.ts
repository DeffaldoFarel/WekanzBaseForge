// ============================================================================
// Tanpa JWT_SECRET / ADMIN_PASSWORD, server tidak boleh memakai konstanta yang
// terbaca di source code. Ciphertext lama (dibuat dengan konstanta itu) harus
// tetap bisa dibaca.
// ============================================================================

import { test, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SignJWT } from 'jose';
import { resetPlatformDbForTests } from '../src/core/platformDb.js';
import { signToken, verifyToken } from '../src/auth/jwt.js';
import * as mail from '../src/auth/mailer.js';
import * as oauth from '../src/auth/oauth.js';
import * as fnSecrets from '../src/core/secretsStore.js';
import { instanceSecretPath, signingSecret } from '../src/platform/instanceSecret.js';

const TEST_DIR = path.resolve('../data/instance-secret-test');
const OLD_CONSTANT = 'dev-only-insecure-secret-change-me';
const ENV_KEYS = ['DATA_DIR', 'JWT_SECRET', 'ADMIN_PASSWORD', 'OAUTH_SECRET'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

before(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.DATA_DIR = TEST_DIR;
  resetPlatformDbForTests();
});

after(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetPlatformDbForTests();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

test('tanpa env: secret acak dibuat sekali dan dipakai ulang', () => {
  const first = signingSecret();
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(fs.readFileSync(instanceSecretPath(), 'utf8'), first);
  assert.equal(signingSecret(), first);
});

test('token yang dipalsukan dengan konstanta lama ditolak', async () => {
  const forged = await new SignJWT({ sub: 'attacker' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .setIssuer('baseforge')
    .sign(new TextEncoder().encode(OLD_CONSTANT));
  assert.equal((await verifyToken(forged)).valid, false);

  const own = await signToken({ sub: 'user-1' }, 60);
  assert.equal((await verifyToken(own)).valid, true);
});

test('ciphertext lama tetap terbaca; yang baru tidak memakai konstanta lama', () => {
  const cases = [
    { salt: 'baseforge-mail-encryption-salt', mod: mail },
    { salt: 'baseforge-oauth-encryption-salt', mod: oauth },
    { salt: 'baseforge-secrets-v1', mod: fnSecrets },
  ];
  for (const { salt, mod } of cases) {
    const oldKey = crypto.scryptSync(OLD_CONSTANT, salt, 32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', oldKey, iv);
    const data = Buffer.concat([cipher.update('rahasia-lama', 'utf8'), cipher.final()]);
    const legacy = ['v1', iv, cipher.getAuthTag(), data]
      .map((p) => (typeof p === 'string' ? p : p.toString('base64')))
      .join(':');
    assert.equal(mod.decryptSecret(legacy), 'rahasia-lama', salt);

    const [, newIv, tag, body] = mod.encryptSecret('rahasia-baru').split(':');
    const d = crypto.createDecipheriv('aes-256-gcm', oldKey, Buffer.from(newIv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    d.update(Buffer.from(body, 'base64'));
    assert.throws(() => d.final(), salt);
  }
});

test('env var tetap menang; env kosong dianggap tidak diset', () => {
  process.env.JWT_SECRET = 'dari-env-var';
  assert.equal(signingSecret(), 'dari-env-var');
  process.env.JWT_SECRET = '';
  assert.match(signingSecret(), /^[0-9a-f]{64}$/);
  delete process.env.JWT_SECRET;
});

test('file secret yang terpotong ditolak, bukan ditimpa', () => {
  process.env.DATA_DIR = path.join(TEST_DIR, 'truncated');
  resetPlatformDbForTests();
  fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
  fs.writeFileSync(instanceSecretPath(), 'abc');
  assert.throws(() => signingSecret(), /empty or truncated/);
  assert.equal(fs.readFileSync(instanceSecretPath(), 'utf8'), 'abc');
});
