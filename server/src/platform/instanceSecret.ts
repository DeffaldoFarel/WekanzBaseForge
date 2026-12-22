// ============================================================================
// SERVER SECRETS — satu sumber untuk secret penanda-tangan dan enkripsi
//
// Dulu, tanpa JWT_SECRET / ADMIN_PASSWORD, server menandatangani token dan
// mengenkripsi kredensial dengan konstanta yang terbaca di source code, jadi
// siapa pun bisa memalsukan token. Sekarang server membuat secret acak sekali
// dan menyimpannya di <DATA_DIR>/.instance-secret.
//
// Konstanta lama HANYA tersisa untuk mendekripsi data yang ditulis sebelum
// perubahan ini. Tidak pernah dipakai untuk menandatangani atau mengenkripsi.
//
// Env var dibaca setiap dipanggil (bukan saat module load), seperti dulu.
// ============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from '../core/platformDb.js';

export const INSTANCE_SECRET_FILE = '.instance-secret';

/** Hanya untuk MEMBACA ciphertext lama. Publik, jadi jangan dipakai menulis. */
const LEGACY_DEV_SECRET = 'dev-only-insecure-secret-change-me';

const instanceCache = new Map<string, string>();
const keyCache = new Map<string, Buffer>();

export function instanceSecretPath(): string {
  return path.join(getDataDir(), INSTANCE_SECRET_FILE);
}

/** Secret acak yang dipersistenkan; dibuat saat pertama kali dibutuhkan. */
function instanceSecret(): string {
  const file = instanceSecretPath();
  const cached = instanceCache.get(file);
  if (cached) return cached;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    // 'wx' tidak pernah menimpa: mengganti secret membuat data terenkripsi yatim.
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }

  const secret = fs.readFileSync(file, 'utf8').trim();
  if (secret.length < 32) {
    throw new Error(
      `${file} is empty or truncated. Restore it from a backup, or delete it to generate a new one ` +
        '(values encrypted with the old secret will become unreadable).'
    );
  }
  instanceCache.set(file, secret);
  return secret;
}

/** Secret penanda-tangan access token. Env var kosong dianggap tidak diset. */
export function signingSecret(): string {
  return process.env.JWT_SECRET || process.env.ADMIN_PASSWORD || instanceSecret();
}

function encryptionSecret(): string {
  return (
    process.env.OAUTH_SECRET || process.env.JWT_SECRET || process.env.ADMIN_PASSWORD || instanceSecret()
  );
}

/** Secret yang dipakai server ini sebelum perubahan (rantai `??` lama). */
function legacyEncryptionSecret(): string {
  return (
    process.env.OAUTH_SECRET ??
    process.env.JWT_SECRET ??
    process.env.ADMIN_PASSWORD ??
    LEGACY_DEV_SECRET
  );
}

function deriveKey(secret: string, salt: string): Buffer {
  const cacheKey = JSON.stringify([secret, salt]);
  let key = keyCache.get(cacheKey);
  if (!key) {
    key = crypto.scryptSync(secret, salt, 32);
    keyCache.set(cacheKey, key);
  }
  return key;
}

/** Kunci AES-256-GCM untuk ciphertext baru; `salt` memisahkan tiap kegunaan. */
export function encryptionKey(salt: string): Buffer {
  return deriveKey(encryptionSecret(), salt);
}

/**
 * Dekripsi nilai AES-256-GCM: coba kunci sekarang, lalu kunci yang dipakai
 * sebelum instance secret ada. Melempar error bila keduanya gagal.
 */
export function decryptWithFallback(salt: string, iv: Buffer, tag: Buffer, data: Buffer): string {
  const open = (secret: string): string => {
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret, salt), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  };

  const current = encryptionSecret();
  try {
    return open(current);
  } catch (err) {
    const legacy = legacyEncryptionSecret();
    if (legacy === current) throw err;
    return open(legacy);
  }
}
