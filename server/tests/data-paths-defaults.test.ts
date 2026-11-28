// ============================================================================
// DATA PATHS: STORAGE_DIR dan BACKUP_DIR default ke subfolder DATA_DIR
//
// Bug yang ditutup: dulu DATA_DIR default ke path.resolve('../data') sedangkan
// STORAGE_DIR/BACKUP_DIR default ke <cwd>/data/{storage,backups}. Server tanpa
// env var memecah state ke dua folder, sehingga backup/pindah server yang hanya
// menyalin DATA_DIR diam-diam kehilangan file upload.
//
// Test ini SENGAJA tidak menyetel STORAGE_DIR/BACKUP_DIR (kecuali saat menguji
// bahwa env eksplisit tetap menang) — justru default-nya yang diuji.
// ============================================================================

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  initPlatformDb,
  resetPlatformDbForTests,
  createProject,
  provisionProjectStorage,
  destroyProjectStorage,
  DEFAULT_SERVICES,
} from '../src/core/platformDb.js';
import {
  getStorageDir,
  getBackupDir,
  findLegacyDataDirs,
  warnAboutLegacyDataDirs,
} from '../src/core/dataPaths.js';
import { LocalDiskAdapter } from '../src/core/storageAdapter.js';
import { backupProject } from '../src/core/backupScheduler.js';
import { closeProjectDb, closeAllProjectDbs } from '../src/core/projectDbManager.js';

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-data-paths-'));
const TEST_DATA_DIR = path.join(SCRATCH, 'data');
/** Pengganti working directory server untuk menguji deteksi default lama. */
const FAKE_CWD = path.join(SCRATCH, 'server');

before(() => {
  delete process.env.STORAGE_DIR;
  delete process.env.BACKUP_DIR;
  process.env.DATA_DIR = TEST_DATA_DIR;
  initPlatformDb();
});

after(() => {
  closeAllProjectDbs();
  resetPlatformDbForTests();
  delete process.env.DATA_DIR;
  delete process.env.STORAGE_DIR;
  delete process.env.BACKUP_DIR;
  fs.rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  delete process.env.STORAGE_DIR;
  delete process.env.BACKUP_DIR;
  fs.rmSync(FAKE_CWD, { recursive: true, force: true });
});

test('tanpa env var: storage dan backups berada DI DALAM DATA_DIR', () => {
  assert.equal(getStorageDir(), path.join(TEST_DATA_DIR, 'storage'));
  assert.equal(getBackupDir(), path.join(TEST_DATA_DIR, 'backups'));
});

test('env var eksplisit tetap menang atas default', () => {
  const s = path.join(SCRATCH, 'elsewhere', 'files');
  const b = path.join(SCRATCH, 'elsewhere', 'snapshots');
  process.env.STORAGE_DIR = s;
  process.env.BACKUP_DIR = b;
  assert.equal(getStorageDir(), s);
  assert.equal(getBackupDir(), b);
});

test('upload local disk dan backup mendarat di DATA_DIR, bukan <cwd>/data', async () => {
  const p = createProject('dpdefault', 'Data Paths', DEFAULT_SERVICES);
  provisionProjectStorage(p.id);

  const stored = await new LocalDiskAdapter().save(p.id, 'rec1', 'hello.txt', Buffer.from('hi'));
  assert.ok(
    fs.existsSync(path.join(TEST_DATA_DIR, 'storage', p.id, `rec1_${stored}`)),
    'file upload harus ada di <DATA_DIR>/storage/<pid>/'
  );

  const info = backupProject(p.id);
  assert.ok(
    fs.existsSync(path.join(TEST_DATA_DIR, 'backups', p.id, info.filename)),
    'file backup harus ada di <DATA_DIR>/backups/<pid>/'
  );

  // Hapus project → file upload ikut terhapus dari root yang SAMA.
  closeProjectDb(p.id); // Windows: data.db tidak bisa dihapus selama masih terbuka
  destroyProjectStorage(p.id);
  assert.equal(fs.existsSync(path.join(TEST_DATA_DIR, 'storage', p.id)), false);
});

test('destroyProjectStorage menghapus file di STORAGE_DIR eksplisit', async () => {
  const custom = path.join(SCRATCH, 'custom-storage');
  process.env.STORAGE_DIR = custom;
  const p = createProject('dpcustom', 'Custom Storage', DEFAULT_SERVICES);
  provisionProjectStorage(p.id);
  await new LocalDiskAdapter().save(p.id, 'rec1', 'a.txt', Buffer.from('a'));
  assert.ok(fs.existsSync(path.join(custom, p.id)));

  destroyProjectStorage(p.id);
  assert.equal(fs.existsSync(path.join(custom, p.id)), false);
});

test('folder default lama yang berisi file memicu peringatan startup', () => {
  fs.mkdirSync(path.join(FAKE_CWD, 'data', 'storage', 'proj1'), { recursive: true });
  fs.mkdirSync(path.join(FAKE_CWD, 'data', 'backups', 'proj1'), { recursive: true });

  const messages: string[] = [];
  const found = warnAboutLegacyDataDirs((m) => messages.push(m), FAKE_CWD);

  assert.deepEqual(found.map((f) => f.envVar).sort(), ['BACKUP_DIR', 'STORAGE_DIR']);
  assert.equal(messages.length, 2);
  const storageMsg = messages.find((m) => m.includes('STORAGE_DIR'))!;
  assert.ok(storageMsg.includes(path.join(FAKE_CWD, 'data', 'storage')), 'menyebut folder lama');
  assert.ok(storageMsg.includes(path.join(TEST_DATA_DIR, 'storage')), 'menyebut folder baru');
});

test('tidak ada peringatan bila folder lama kosong/tidak ada atau env var diset', () => {
  assert.deepEqual(findLegacyDataDirs(FAKE_CWD), [], 'folder lama tidak ada');

  fs.mkdirSync(path.join(FAKE_CWD, 'data', 'storage'), { recursive: true });
  assert.deepEqual(findLegacyDataDirs(FAKE_CWD), [], 'folder lama kosong');

  fs.mkdirSync(path.join(FAKE_CWD, 'data', 'storage', 'proj1'));
  process.env.STORAGE_DIR = path.join(FAKE_CWD, 'data', 'storage');
  assert.deepEqual(findLegacyDataDirs(FAKE_CWD), [], 'admin sudah memilih lokasi sendiri');
});

test('tidak ada peringatan bila default lama SAMA dengan lokasi sekarang', () => {
  // cwd = induk DATA_DIR → <cwd>/data/storage === <DATA_DIR>/storage
  fs.mkdirSync(path.join(TEST_DATA_DIR, 'storage', 'proj1'), { recursive: true });
  assert.deepEqual(findLegacyDataDirs(SCRATCH), []);
});
