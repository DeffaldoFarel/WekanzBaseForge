// ============================================================================
// M08: PASSWORD HASHING — melindungi kredensial dengan scrypt
//
// Kenapa scrypt dari node:crypto (bukan argon2/bcrypt)?
//   1. argon2 adalah native module → gagal compile di Windows (pelajaran
//      yang sama dengan better-sqlite3 di project ini!)
//   2. scrypt adalah finalist Password Hashing Competition (2013), battle-
//      tested, dan digunakan secara luas (termasuk oleh banyak produk besar)
//   3. Zero dependency — konsisten dengan filosofi BaseForge
//
// Parameter scrypt (salah satu konfigurasi minimum OWASP):
//   N=16384 (2^14) — biaya memori/CPU (16 MB per hash, ramah VPS kecil)
//   r=8            — block size
//   p=5            — paralelisme (dikerjakan berurutan → 5x biaya CPU)
//   keylen=64      — panjang hash hasil
//   → hasil: ~200-300ms per hash. Lambat itu FITUR (menghambat brute force).
//
// Hashing berjalan ASINKRON (threadpool libuv): login tidak membekukan event
// loop, request lain tetap dilayani selama scrypt menghitung.
// ============================================================================

import crypto from 'node:crypto';

// ─── Parameter scrypt ───────────────────────────────────────────────────────

const SCRYPT_N = 16384; // 2^14 — biaya memori
const SCRYPT_r = 8;     // block size
const SCRYPT_p = 5;     // paralelisme
const KEY_LENGTH = 64;  // panjang hash dalam bytes
const SALT_LENGTH = 16; // panjang salt dalam bytes

// ─── Validasi kekuatan password ──────────────────────────────────────────────

export interface PasswordPolicyError {
  code: string;
  message: string;
}

/**
 * Memeriksa kekuatan password. Mengembalikan pesan error jika lemah,
 * null jika lolos. Aturan minimal untuk produksi:
 *   - minimal 8 karakter
 *   - maksimal 128 (mencegah DoS via password raksasa — scrypt memakai
 *     memori sebanding panjang input!)
 */
export function validatePasswordStrength(password: string): string | null {
  if (typeof password !== 'string') {
    return 'Password must be a string';
  }
  if (password.length < 8) {
    return 'Password must be at least 8 characters';
  }
  if (password.length > 128) {
    return 'Password must be at most 128 characters';
  }
  return null;
}

// ─── HASH: password → "scrypt:N:r:p:salt:hash" ──────────────────────────────

interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

const CURRENT_PARAMS: ScryptParams = { N: SCRYPT_N, r: SCRYPT_r, p: SCRYPT_p };

function deriveKey(password: string, salt: Buffer, keyLength: number, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keyLength, params, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

function assertPolicy(password: string): void {
  const policyError = validatePasswordStrength(password);
  if (policyError) {
    throw new Error(policyError);
  }
}

function formatHash(salt: Buffer, hash: Buffer): string {
  return `scrypt:${SCRYPT_N}:${SCRYPT_r}:${SCRYPT_p}:${salt.toString('hex')}:${hash.toString('hex')}`;
}

/**
 * Meng-hash password dengan scrypt + salt acak.
 * Hasil format: "scrypt:N:r:p:<salt-hex>:<hash-hex>"
 *
 * Semua parameter tersimpan DI DALAM string hash → kalau parameternya
 * dinaikkan, password lama tetap bisa diverifikasi karena parameter lamanya
 * terbaca dari hash itu sendiri (lalu di-upgrade saat login, lihat
 * rehashIfOutdated).
 */
export async function hashPassword(password: string): Promise<string> {
  assertPolicy(password);
  // Salt acak per password — inilah yang membuat dua password sama
  // menghasilkan hash berbeda (merusak rainbow table)
  const salt = crypto.randomBytes(SALT_LENGTH);
  return formatHash(salt, await deriveKey(password, salt, KEY_LENGTH, CURRENT_PARAMS));
}

/**
 * Varian BLOKING — hanya untuk jalur tulis record yang sinkron (records.ts)
 * bila hash belum disiapkan. Jalur HTTP wajib memakai hashPassword.
 */
export function hashPasswordSync(password: string): string {
  assertPolicy(password);
  const salt = crypto.randomBytes(SALT_LENGTH);
  return formatHash(salt, crypto.scryptSync(password, salt, KEY_LENGTH, CURRENT_PARAMS));
}

// ─── VERIFY: password + hash tersimpan → true/false ─────────────────────────

function parseHash(storedHash: string): (ScryptParams & { salt: Buffer; hash: Buffer }) | null {
  const parts = storedHash.split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return null; // format tidak dikenal
  }

  const N = parseInt(parts[1], 10);
  const r = parseInt(parts[2], 10);
  const p = parseInt(parts[3], 10);
  const salt = Buffer.from(parts[4], 'hex');
  const hash = Buffer.from(parts[5], 'hex');

  if (isNaN(N) || isNaN(r) || isNaN(p) || salt.length === 0 || hash.length === 0) {
    return null;
  }
  return { N, r, p, salt, hash };
}

/**
 * Memverifikasi password terhadap hash tersimpan.
 * - Membaca parameter dari hash itu sendiri (forward-compatible)
 * - Membandingkan dengan timingSafeEqual (anti timing attack — lihat M00)
 * - Mengembalikan false (bukan throw) untuk hash rusak — hash korup
 *   adalah "password salah", bukan error server.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const stored = parseHash(storedHash);
  if (!stored) return false;
  const { N, r, p, salt, hash: expectedHash } = stored;

  // Hash password input dengan PARAMETER YANG SAMA dari hash tersimpan
  let actualHash: Buffer;
  try {
    actualHash = await deriveKey(password, salt, expectedHash.length, { N, r, p });
  } catch {
    return false; // parameter tersimpan tidak valid = hash korup
  }

  // AUD-1-10: hash lama (p lebih kecil) lebih murah diverifikasi → tambal
  // selisih biayanya, supaya akun yang belum di-upgrade tidak terbedakan dari
  // email tak terdaftar lewat timing.
  if (N === SCRYPT_N && r === SCRYPT_r && p < SCRYPT_p) {
    await deriveKey(password, salt, KEY_LENGTH, { N, r, p: SCRYPT_p - p });
  }

  // timingSafeEqual: perbandingan waktu-konstan (anti timing attack)
  return crypto.timingSafeEqual(actualHash, expectedHash);
}

// ─── UPGRADE HASH LAMA ──────────────────────────────────────────────────────

/**
 * Dipanggil SETELAH password terbukti benar: bila hash tersimpan memakai
 * parameter lama, kembalikan hash baru untuk disimpan; selain itu null.
 * Tidak pernah melempar — gagal upgrade tidak boleh menggagalkan login.
 */
export async function rehashIfOutdated(password: string, storedHash: string): Promise<string | null> {
  const stored = parseHash(storedHash);
  if (!stored || (stored.N === SCRYPT_N && stored.r === SCRYPT_r && stored.p === SCRYPT_p)) {
    return null;
  }
  try {
    return await hashPassword(password);
  } catch {
    return null;
  }
}

// ─── AUD-1-10: timing equalizer ──────────────────────────────────────────────
// Hash acak yang tidak cocok dengan password apa pun. Dipakai jalur login saat
// email TIDAK ditemukan — biaya scrypt tetap dibayar penuh supaya timing
// respons tidak membedakan "email ada" dari "password salah" (anti oracle).
// Disusun dari parameter yang berlaku, jadi tidak bisa ketinggalan.
export const TIMING_EQUALIZER_HASH = formatHash(
  crypto.randomBytes(SALT_LENGTH),
  crypto.randomBytes(KEY_LENGTH)
);
