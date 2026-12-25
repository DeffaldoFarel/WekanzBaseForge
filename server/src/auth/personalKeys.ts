// ============================================================================
// Ops-24: PERSONAL API KEYS — kunci milik satu end user
//
// Berbeda dari API key project (M26) yang MELEWATI API Rules, kunci ini
// bertindak sebagai pemiliknya: setiap rule tetap dievaluasi dengan
// @request.auth.id milik user itu. Untuk skrip, integrasi, dan agen AI yang
// bekerja atas nama seseorang tanpa memegang kata sandi atau sesinya.
//
// Disimpan di tabel SENDIRI dengan awalan `bfp_`. Bila satu tabel dengan
// `_api_keys`, server versi lama (setelah rollback) akan mengenalinya sebagai
// API key project dan melewati semua rule. Dengan tabel terpisah, versi lama
// hanya menjawab 401.
//
// Dicabut otomatis saat password diganti/di-reset dan saat akunnya dihapus
// (lihat users.ts), karena kunci dibuat dengan bukti password itu.
// ============================================================================

import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '../core/router.js';
import {
  ApiKeyError,
  assertScope,
  assertWithinRateLimit,
  hashKey,
  keyHint,
  mergeKeyUsage,
  rowToInfo,
  trackKeyUsage,
  type ApiKeyInfo,
  type ApiKeyScope,
  type KeyRow,
} from './apiKeys.js';

export const PERSONAL_KEY_PREFIX = 'bfp_';
export const MAX_PERSONAL_KEYS = 20;
export const PERSONAL_KEYS_TABLE = '_user_api_keys';

export function initPersonalKeysTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${PERSONAL_KEYS_TABLE} (
      id        TEXT PRIMARY KEY,
      user_id   TEXT NOT NULL,
      name      TEXT NOT NULL,
      key_hash  TEXT NOT NULL UNIQUE,
      key_hint  TEXT NOT NULL,
      scope     TEXT NOT NULL CHECK (scope IN ('read', 'write')),
      created   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      last_used TEXT,
      requests  INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_user_api_keys_user ON ${PERSONAL_KEYS_TABLE} (user_id);
  `);
}

/** Dilempar bila user sudah punya terlalu banyak kunci. */
export class PersonalKeyLimitError extends Error {}

/** `key` lengkap hanya dikembalikan di sini, sekali. */
export function createPersonalKey(
  db: DatabaseSync,
  userId: string,
  { name, scope }: { name: string; scope: ApiKeyScope }
): { info: ApiKeyInfo; key: string } {
  initPersonalKeysTable(db);
  const { n } = db
    .prepare(`SELECT COUNT(*) AS n FROM ${PERSONAL_KEYS_TABLE} WHERE user_id = ?`)
    .get(userId) as { n: number };
  if (n >= MAX_PERSONAL_KEYS) {
    throw new PersonalKeyLimitError(`At most ${MAX_PERSONAL_KEYS} API keys per account`);
  }
  const key = `${PERSONAL_KEY_PREFIX}${crypto.randomBytes(20).toString('hex')}`;
  const id = generateId();
  db.prepare(
    `INSERT INTO ${PERSONAL_KEYS_TABLE} (id, user_id, name, key_hash, key_hint, scope)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, userId, name, hashKey(key), keyHint(key), scope);
  const row = db
    .prepare(`SELECT * FROM ${PERSONAL_KEYS_TABLE} WHERE id = ?`)
    .get(id) as unknown as KeyRow;
  return { info: rowToInfo(row), key };
}

export function listPersonalKeys(db: DatabaseSync, userId: string): ApiKeyInfo[] {
  initPersonalKeysTable(db);
  const rows = db
    .prepare(`SELECT * FROM ${PERSONAL_KEYS_TABLE} WHERE user_id = ? ORDER BY created DESC`)
    .all(userId) as unknown as KeyRow[];
  return rows.map((row) => mergeKeyUsage(rowToInfo(row)));
}

/** Hanya kunci milik `userId`; kunci orang lain dianggap tidak ada. */
export function revokePersonalKey(db: DatabaseSync, userId: string, keyId: string): boolean {
  initPersonalKeysTable(db);
  return db
    .prepare(`DELETE FROM ${PERSONAL_KEYS_TABLE} WHERE id = ? AND user_id = ?`)
    .run(keyId, userId).changes > 0;
}

export function revokeAllPersonalKeys(db: DatabaseSync, userId: string): void {
  initPersonalKeysTable(db);
  db.prepare(`DELETE FROM ${PERSONAL_KEYS_TABLE} WHERE user_id = ?`).run(userId);
}

/** Kandidat kunci pribadi dari header, dengan aturan yang sama seperti extractApiKey. */
export function extractPersonalKey(headers: Record<string, unknown>): string | null {
  const xKey = headers['x-api-key'];
  if (typeof xKey === 'string' && xKey.trim().startsWith(PERSONAL_KEY_PREFIX)) return xKey.trim();
  const auth = headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token.startsWith(PERSONAL_KEY_PREFIX)) return token;
  }
  return null;
}

/** Kunci yang sedang dipakai, beserta pemiliknya. */
export async function currentPersonalKey(
  db: DatabaseSync,
  key: string,
  pid: string
): Promise<{ userId: string; info: ApiKeyInfo }> {
  const { id: userId } = await resolvePersonalKey(db, key, { pid });
  const row = db
    .prepare(`SELECT * FROM ${PERSONAL_KEYS_TABLE} WHERE key_hash = ?`)
    .get(hashKey(key)) as unknown as KeyRow;
  return { userId, info: mergeKeyUsage(rowToInfo(row)) };
}

/**
 * Pemilik kunci, atau ApiKeyError. Status akun dibaca di setiap request, jadi
 * akun yang dinonaktifkan langsung kehilangan akses.
 */
export async function resolvePersonalKey(
  db: DatabaseSync,
  key: string,
  opts: { write?: boolean; pid: string }
): Promise<{ id: string; email: string }> {
  initPersonalKeysTable(db);
  const hash = hashKey(key);
  const row = db
    .prepare(`SELECT * FROM ${PERSONAL_KEYS_TABLE} WHERE key_hash = ?`)
    .get(hash) as unknown as (KeyRow & { user_id: string }) | undefined;
  const user = row && (db
    .prepare('SELECT * FROM _auth_users WHERE id = ?')
    .get(row.user_id) as { id: string; email: string; disabled?: number } | undefined);
  if (!row || !user || user.disabled === 1) {
    throw new ApiKeyError(401, 'INVALID_API_KEY', 'Invalid or revoked API key');
  }
  assertScope(row.scope, opts.write);
  await assertWithinRateLimit(row.id);
  trackKeyUsage(opts.pid, row.id, PERSONAL_KEYS_TABLE);
  return { id: user.id, email: user.email };
}
