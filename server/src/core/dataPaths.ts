// ============================================================================
// DATA PATHS — satu sumber kebenaran untuk lokasi file upload dan backup
//
// Dulu default-nya terpecah:
//   DATA_DIR    → path.resolve('../data')            (root repo bila start dari server/)
//   STORAGE_DIR → path.join(cwd, 'data', 'storage')  (server/data/storage)
//   BACKUP_DIR  → path.join(cwd, 'data', 'backups')  (server/data/backups)
//
// Server yang dijalankan tanpa env var menyimpan state di DUA folder, sehingga
// backup atau pindah server yang hanya menyalin DATA_DIR diam-diam kehilangan
// file upload. Sekarang keduanya default ke subfolder DATA_DIR. Env var
// eksplisit tetap menang.
//
// Dibaca LAZY setiap dipanggil (sama seperti sebelumnya) — test menyetel env
// setelah import. DATA_DIR sendiri di-cache oleh getDataDir().
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from './platformDb.js';

/** Akar file upload backend local disk: STORAGE_DIR, atau <DATA_DIR>/storage. */
export function getStorageDir(): string {
  return process.env.STORAGE_DIR || path.join(getDataDir(), 'storage');
}

/** Akar file backup: BACKUP_DIR, atau <DATA_DIR>/backups. */
export function getBackupDir(): string {
  return process.env.BACKUP_DIR || path.join(getDataDir(), 'backups');
}

// ─── Deteksi lokasi default lama ────────────────────────────────────────────

export interface LegacyDataDir {
  envVar: 'STORAGE_DIR' | 'BACKUP_DIR';
  /** Default lama: <cwd>/data/storage atau <cwd>/data/backups. */
  legacyPath: string;
  /** Lokasi yang sekarang dipakai server. */
  currentPath: string;
  /** true bila currentPath sudah ada dan berisi file (perlu merge, bukan move). */
  currentHasFiles: boolean;
}

function hasEntries(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false; // tidak ada / bukan folder / tidak bisa dibaca
  }
}

/**
 * Cari folder default LAMA yang masih berisi file tetapi tidak lagi dipakai.
 * Hanya berlaku bila env var terkait TIDAK diset (bila diset, admin sudah
 * memilih lokasinya sendiri) dan default lama berbeda dari lokasi sekarang.
 */
export function findLegacyDataDirs(cwd: string = process.cwd()): LegacyDataDir[] {
  const candidates = [
    { envVar: 'STORAGE_DIR' as const, sub: 'storage', current: getStorageDir },
    { envVar: 'BACKUP_DIR' as const, sub: 'backups', current: getBackupDir },
  ];
  const found: LegacyDataDir[] = [];
  for (const c of candidates) {
    if (process.env[c.envVar]) continue;
    const legacyPath = path.resolve(cwd, 'data', c.sub);
    const currentPath = path.resolve(c.current());
    if (legacyPath === currentPath) continue;
    if (!hasEntries(legacyPath)) continue;
    found.push({ envVar: c.envVar, legacyPath, currentPath, currentHasFiles: hasEntries(currentPath) });
  }
  return found;
}

/**
 * Peringatan startup untuk instalasi lama. Sengaja TIDAK memindahkan file:
 * folder lama bisa saja dipakai proses lain, dan memindahkan data tanpa
 * diminta lebih berbahaya daripada satu peringatan di log.
 */
export function warnAboutLegacyDataDirs(
  warn: (msg: string) => void = console.warn,
  cwd: string = process.cwd()
): LegacyDataDir[] {
  const found = findLegacyDataDirs(cwd);
  for (const f of found) {
    const action = f.currentHasFiles
      ? `Merge its contents into ${f.currentPath}`
      : `Move it to ${f.currentPath}`;
    warn(
      `[data] ${f.envVar} is not set and the old default folder ${f.legacyPath} still contains files. ` +
        `The default is now ${f.currentPath}, so the server no longer reads the old folder. ` +
        `${action}, or set ${f.envVar}=${f.legacyPath} to keep using it.`
    );
  }
  return found;
}
