// ============================================================================
// M05u: PROJECT DB MANAGER — mengelola koneksi database per project
//
// Tantangan teknis: setiap project punya file SQLite sendiri
// (data/projects/<id>/data.db). Kita tidak bisa membuka koneksi baru untuk
// SETIAP request (mahal!), jadi koneksi di-CACHE per project.
//
// Ini pelajaran connection pooling versi sederhana: buka sekali, pakai
// berulang, tutup saat tidak dipakai lagi.
// ============================================================================

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { projectDbPath, getProject } from './platformDb.js';
import { initSchemaTable } from './schema.js';

// Cache koneksi: projectId → DatabaseSync (LRU dengan batas maksimum untuk mencegah EMFILE)
const MAX_CACHED_PROJECT_DBS = 100;
const connections = new Map<string, DatabaseSync>();

// Koneksi yang tergusur dari LRU TIDAK langsung ditutup: pemanggil yang
// sedang memegangnya (request async, function sampai 120s, retry webhook)
// akan gagal "database is not open". Koneksi itu "pensiun" dulu dan baru
// ditutup setelah masa tenggang; diminta lagi selama tenggang → dipakai
// ulang (objek yang sama, tanpa buka file kedua kalinya).
// Tenggang > MAX_FUNCTION_TIMEOUT_MS (120s) + retry webhook (~50s).
const DEFAULT_RETIRE_GRACE_MS = 180_000;
let retireGraceMs = DEFAULT_RETIRE_GRACE_MS;
const retiring = new Map<string, { db: DatabaseSync; timer: NodeJS.Timeout }>();

function closeQuietly(db: DatabaseSync, checkpoint: boolean): void {
  try {
    if (checkpoint) db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    db.close();
  } catch {
    // abaikan kalau sudah tertutup
  }
}

function retire(projectId: string, db: DatabaseSync): void {
  const timer = setTimeout(() => {
    const entry = retiring.get(projectId);
    if (entry?.db === db) retiring.delete(projectId);
    closeQuietly(db, true);
  }, retireGraceMs);
  timer.unref(); // jangan menahan proses tetap hidup saat shutdown
  retiring.set(projectId, { db, timer });
}

function evictIfFull(): void {
  if (connections.size < MAX_CACHED_PROJECT_DBS) return;
  const oldestEntry = connections.entries().next().value;
  if (!oldestEntry) return;
  const [oldestId, oldestDb] = oldestEntry;
  connections.delete(oldestId);
  retire(oldestId, oldestDb);
}

function openProjectDb(projectId: string): DatabaseSync {
  // Pastikan project ada di registry
  const project = getProject(projectId);
  if (!project) {
    throw new Error(`Project '${projectId}' not found`);
  }

  const dbPath = projectDbPath(projectId);
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database for project '${projectId}' has not been created`);
  }

  // Buka koneksi baru + pastikan tabel meta ada
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000'); // Ops-1: tunggu lock, jangan gagal seketika
  initSchemaTable(db);
  return db;
}

/**
 * Mendapatkan koneksi database untuk sebuah project.
 * Membuka koneksi baru (dan meng-cache) kalau belum ada.
 * Menggusur koneksi terlama (LRU) jika melebihi batas kapasitas cache —
 * koneksi tergusur ditutup setelah masa tenggang, bukan seketika.
 * Melempar error kalau project tidak ditemukan.
 */
export function getProjectDb(projectId: string): DatabaseSync {
  // Sudah di-cache? Refresh posisi LRU dan pakai langsung.
  const cached = connections.get(projectId);
  if (cached) {
    connections.delete(projectId);
    connections.set(projectId, cached);
    return cached;
  }

  // Masih dalam masa tenggang? Hidupkan kembali objek yang sama.
  const retired = retiring.get(projectId);
  if (retired) {
    clearTimeout(retired.timer);
    retiring.delete(projectId);
    evictIfFull();
    connections.set(projectId, retired.db);
    return retired.db;
  }

  const db = openProjectDb(projectId);
  evictIfFull();
  connections.set(projectId, db);
  return db;
}

/**
 * Jalankan `work` dengan DB project TANPA mengubah cache LRU. Untuk loop
 * latar belakang yang menyapu SEMUA project (scheduler tiap 30s, token
 * cleanup): lewat getProjectDb mereka akan mengaduk cache dan menggusur
 * koneksi project yang sedang aktif. Koneksi yang sudah terbuka dipakai;
 * kalau belum, dibuka sementara lalu ditutup setelah `work` selesai.
 * `work` harus SINKRON — koneksi sementara tidak boleh disimpan.
 */
export function withProjectDbPeek<T>(projectId: string, work: (db: DatabaseSync) => T): T {
  const open = connections.get(projectId) ?? retiring.get(projectId)?.db;
  if (open) return work(open);
  const temp = openProjectDb(projectId);
  try {
    return work(temp);
  } finally {
    closeQuietly(temp, false);
  }
}

/** Untuk test/observabilitas: jumlah koneksi aktif & yang sedang pensiun. */
export function projectDbCacheStats(): { open: number; retiring: number } {
  return { open: connections.size, retiring: retiring.size };
}

/** Untuk test: ubah masa tenggang penutupan koneksi tergusur. */
export function setProjectDbRetireGraceMs(ms: number | null): void {
  retireGraceMs = ms ?? DEFAULT_RETIRE_GRACE_MS;
}

/**
 * Menutup koneksi sebuah project (misalnya saat project dihapus).
 * Segera — termasuk yang sedang pensiun (file project akan dihapus).
 */
export function closeProjectDb(projectId: string): void {
  const db = connections.get(projectId);
  if (db) {
    closeQuietly(db, false);
    connections.delete(projectId);
  }
  const retired = retiring.get(projectId);
  if (retired) {
    clearTimeout(retired.timer);
    closeQuietly(retired.db, false);
    retiring.delete(projectId);
  }
}

/**
 * Menutup SEMUA koneksi (saat server shutdown), termasuk yang sedang pensiun.
 */
export function closeAllProjectDbs(): void {
  for (const [id, db] of connections.entries()) {
    closeQuietly(db, true);
    connections.delete(id);
  }
  for (const [id, { db, timer }] of retiring.entries()) {
    clearTimeout(timer);
    closeQuietly(db, true);
    retiring.delete(id);
  }
}

export interface ProjectResourceCounts {
  collections: number;
  authUsers: number;
  storageFiles: number;
  functions: number;
}

/**
 * Menghitung jumlah data riil (koleksi, user, fungsi, berkas) pada sebuah project.
 * Query super ringan ke sqlite_master dan tabel terkait.
 */
export function getProjectResourceCounts(projectId: string): ProjectResourceCounts {
  const counts: ProjectResourceCounts = {
    collections: 0,
    authUsers: 0,
    storageFiles: 0,
    functions: 0,
  };

  try {
    // Dipanggil untuk SETIAP project di daftar dashboard → peek, jangan
    // mengaduk cache LRU milik project yang sedang aktif.
    withProjectDbPeek(projectId, (db) => {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('_collections', '_auth_users', '_functions', '_bucket_files')"
      )
      .all() as unknown as { name: string }[];
    const tableSet = new Set(tables.map((t) => t.name));

    if (tableSet.has('_collections')) {
      const row = db.prepare('SELECT COUNT(*) as c FROM _collections').get() as { c: number } | undefined;
      counts.collections = row?.c ?? 0;
    }
    if (tableSet.has('_auth_users')) {
      const row = db.prepare('SELECT COUNT(*) as c FROM _auth_users').get() as { c: number } | undefined;
      counts.authUsers = row?.c ?? 0;
    }
    if (tableSet.has('_functions')) {
      const row = db.prepare('SELECT COUNT(*) as c FROM _functions').get() as { c: number } | undefined;
      counts.functions = row?.c ?? 0;
    }
    if (tableSet.has('_bucket_files')) {
      const row = db.prepare('SELECT COUNT(*) as c FROM _bucket_files').get() as { c: number } | undefined;
      counts.storageFiles = row?.c ?? 0;
    }
    });
  } catch {
    // Project DB mungkin belum diinisialisasi
  }

  // Cek juga file fisik di direktori jika tabel _bucket_files belum mencakupnya
  if (counts.storageFiles === 0) {
    try {
      const dbPath = projectDbPath(projectId);
      const filesDir = path.join(path.dirname(dbPath), 'files');
      if (fs.existsSync(filesDir)) {
        counts.storageFiles = fs.readdirSync(filesDir).length;
      }
    } catch {
      // abaikan
    }
  }

  return counts;
}
