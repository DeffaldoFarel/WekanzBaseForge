// ============================================================================
// M30: STORAGE ADAPTER — abstraction layer untuk LocalDisk vs S3-compatible
//
// Interface tunggal untuk SEMUA operasi file storage. Route handler dan
// records.ts TIDAK TAHU backend apa yang aktif — mereka memanggil fungsi
// yang sama, adapter yang menentukan ke mana file pergi.
//
// Adapters:
//   LocalDiskAdapter (default) — fs sync, path traversal guarded
//   S3Adapter — AWS Signature V4, fetch-based, kompatibel R2/MinIO/Spaces/B2
//
// Konfigurasi runtime: platform.db `_platform_settings` key='storage' →
// atau env vars (S3_ENDPOINT, S3_BUCKET, dst.) → fallback local disk.
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getPlatformDb } from './platformDb.js';
import { getStorageDir } from './dataPaths.js';
import { generateId } from './router.js';
import { S3Config, s3Put, s3Get, s3Delete, s3List, s3HeadBucket, s3BucketKey } from './s3.js';
import { encryptSecret, decryptSecret } from './secretsStore.js';
import type { StoredFileInfo } from './storageTypes.js';

// ─── Interface ────────────────────────────────────────────────────────────────

export interface StorageAdapter {
  readonly backend: 'local' | 's3';

  /** Simpan file. Return nama file TERSIMPAN (mungkin beda dari asli). */
  save(projectId: string, recordId: string, filename: string, data: Buffer, contentType?: string): Promise<string>;

  /** Baca file. Return Buffer atau null jika tidak ada. */
  read(projectId: string, recordId: string, filename: string): Promise<Buffer | null>;

  /** Hapus satu file. Idempotent. */
  delete(projectId: string, recordId: string, filename: string): Promise<void>;

  /** List file di project (untuk storage explorer). */
  list(projectId: string): Promise<StoredFileInfo[]>;

  /** Health check (untuk test koneksi dari dashboard). */
  healthCheck(): Promise<boolean>;
}

// ─── LocalDiskAdapter (default — behaviour identik storage.ts lama) ─────────

function storageRoot(): string {
  return getStorageDir(); // STORAGE_DIR, atau <DATA_DIR>/storage
}

function localPath(projectId: string, storedName: string): string {
  return path.join(storageRoot(), projectId, storedName);
}

// AUD-4-01/05: GUARD TRAVERSAL — nama fisik dibangun dari komponen yang tidak
// sepenuhnya terkendali (recordId bisa datang dari URL yang di-decode %2F).
// read() sudah lama punya guard; save()/delete() TIDAK — file bisa
// ditulis/dihapus DI LUAR storage root (probe AUD-4-01: PATCH multipart dengan
// rid '../..' menulis file di luar root SEBELUM updateRecord sempat 404).
// resolveInside mengembalikan path yang DIPASTIKAN di dalam dir, atau null.
function resolveInside(dir: string, full: string): string | null {
  const resolved = path.resolve(full);
  const root = path.resolve(dir) + path.sep;
  return resolved.startsWith(root) ? resolved : null;
}

const MIME_MAP: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.zip': 'application/zip',
};

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.svg']);

export class LocalDiskAdapter implements StorageAdapter {
  readonly backend = 'local' as const;

  async save(projectId: string, recordId: string, filename: string, data: Buffer): Promise<string> {
    const dir = path.join(storageRoot(), projectId);
    fs.mkdirSync(dir, { recursive: true });

    let stored = filename;
    let full = path.join(dir, `${recordId}_${stored}`);
    // AUD-4-01: tulis HARUS tetap di dalam folder project — jika tidak, tolak.
    // (Guard bersifat MELEMPAR, bukan senyap: percobaan traversal harus terlihat
    // di log/route, bukan ditelan sebagai "sukses".)
    if (!resolveInside(dir, full)) {
      throw new Error('storage: refusing to write outside the project storage directory (path traversal)');
    }
    if (fs.existsSync(full)) {
      const ext = path.extname(filename);
      const base = path.basename(filename, ext);
      stored = `${base}_${generateId(6)}${ext}`;
      full = path.join(dir, `${recordId}_${stored}`);
    }

    fs.writeFileSync(full, data);
    return stored;
  }

  async read(projectId: string, recordId: string, filename: string): Promise<Buffer | null> {
    const dir = path.join(storageRoot(), projectId);
    const full = path.join(dir, `${recordId}_${filename}`);

    const resolved = path.resolve(full);
    if (!resolved.startsWith(path.resolve(dir) + path.sep)) {
      return null; // path traversal
    }
    try {
      return fs.readFileSync(resolved);
    } catch {
      return null;
    }
  }

  async delete(projectId: string, recordId: string, filename: string): Promise<void> {
    try {
      const dir = path.join(storageRoot(), projectId);
      const full = path.join(dir, `${recordId}_${filename}`);
      // AUD-4-05: traversal pada delete → NO-OP senyap (delete idempotent;
      // tidak ada file sah yang pernah berada di luar root). read() memakai
      // pola yang sama (return null) — konsisten.
      const resolved = resolveInside(dir, full);
      if (!resolved) return;
      fs.unlinkSync(resolved);
    } catch {
      // idempotent
    }
  }

  async list(projectId: string): Promise<StoredFileInfo[]> {
    const dir = path.join(storageRoot(), projectId);
    if (!fs.existsSync(dir)) return [];

    const result: StoredFileInfo[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const storedName = entry.name;
      const underscoreIdx = storedName.indexOf('_');
      if (underscoreIdx === -1) continue;
      const recordId = storedName.slice(0, underscoreIdx);
      const filename = storedName.slice(underscoreIdx + 1);
      const fullPath = path.join(dir, storedName);
      try {
        const stat = fs.statSync(fullPath);
        const ext = path.extname(filename).toLowerCase();
        result.push({
          name: filename,
          recordId,
          storedName,
          size: stat.size,
          mtime: stat.mtime.toISOString(),
          mime: MIME_MAP[ext] ?? 'application/octet-stream',
          isImage: IMAGE_EXTS.has(ext),
          collectionName: null,
          isOrphaned: false,
        });
      } catch {
        // skip
      }
    }
    result.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
    return result;
  }

  async healthCheck(): Promise<boolean> {
    try {
      fs.accessSync(storageRoot());
      return true;
    } catch {
      return false;
    }
  }
}

// ─── S3Adapter (AWS S3 / Cloudflare R2 / MinIO / DO Spaces) ─────────────────

export class S3Adapter implements StorageAdapter {
  readonly backend = 's3' as const;
  private config: S3Config;

  constructor(config: S3Config) {
    this.config = config;
  }

  private legacyKey(relativeKey: string): string | undefined {
    // Older writes added the prefix here and again in the signer.
    return this.config.prefix ? s3BucketKey(this.config, relativeKey) : undefined;
  }

  async save(projectId: string, recordId: string, filename: string, data: Buffer, contentType?: string): Promise<string> {
    // Anti-tabrakan: cek apakah key sudah ada (S3 PUT overwrites silently)
    let stored = filename;
    if (await this.read(projectId, recordId, filename)) {
      const ext = path.extname(filename);
      const base = path.basename(filename, ext);
      stored = `${base}_${generateId(6)}${ext}`;
    }

    const key = `${projectId}/${recordId}_${stored}`;
    const ok = await s3Put(this.config, key, data, contentType ?? MIME_MAP[path.extname(filename).toLowerCase()] ?? 'application/octet-stream');
    if (!ok) throw new Error(`S3 PUT failed for ${key}`);
    return stored;
  }

  async read(projectId: string, recordId: string, filename: string): Promise<Buffer | null> {
    const key = `${projectId}/${recordId}_${filename}`;
    const data = await s3Get(this.config, key);
    const legacy = this.legacyKey(key);
    return data === null && legacy ? s3Get(this.config, legacy) : data;
  }

  async delete(projectId: string, recordId: string, filename: string): Promise<void> {
    const key = `${projectId}/${recordId}_${filename}`;
    const legacy = this.legacyKey(key);
    // Remove the fallback first so deleting a current object cannot expose it.
    if (legacy) await s3Delete(this.config, legacy);
    await s3Delete(this.config, key);
  }

  async list(projectId: string): Promise<StoredFileInfo[]> {
    const relativePrefix = `${projectId}/`;
    const prefixes = [relativePrefix];
    const legacy = this.legacyKey(relativePrefix);
    if (legacy) prefixes.push(legacy);

    const listings = await Promise.all(prefixes.map(async prefix => ({
      prefix: s3BucketKey(this.config, prefix),
      objects: await s3List(this.config, prefix),
    })));
    const files = new Map<string, StoredFileInfo>();
    for (const { prefix, objects } of listings) {
      for (const obj of objects) {
        if (!obj.key.startsWith(prefix)) continue;
        const storedName = obj.key.slice(prefix.length);
        // Only flat file keys belong to this project. A canonical prefix can
        // contain legacy directories when the configured prefix is a project ID.
        const underscoreIdx = storedName.indexOf('_');
        if (storedName.includes('/') || underscoreIdx <= 0 || files.has(storedName)) continue;
        const recordId = storedName.slice(0, underscoreIdx);
        const filename = storedName.slice(underscoreIdx + 1);
        const ext = path.extname(filename).toLowerCase();

        files.set(storedName, {
          name: filename,
          recordId,
          storedName,
          size: obj.size,
          mtime: obj.lastModified,
          mime: MIME_MAP[ext] ?? 'application/octet-stream',
          isImage: IMAGE_EXTS.has(ext),
          collectionName: null,
          isOrphaned: false,
        });
      }
    }
    return [...files.values()].sort((a, b) => b.mtime.localeCompare(a.mtime));
  }

  async healthCheck(): Promise<boolean> {
    return s3HeadBucket(this.config);
  }
}

// ─── Factory + Config Resolution ──────────────────────────────────────────────

export interface StorageConfig {
  backend: 'local' | 's3';
  s3?: S3Config;
}

let cachedAdapter: StorageAdapter | null = null;

/** Resolve konfigurasi: DB runtime → env → default local. */
function resolveConfig(): StorageConfig {
  // 1. Runtime config dari platform.db
  try {
    const db = getPlatformDb();
    db.exec(`CREATE TABLE IF NOT EXISTS _platform_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const row = db.prepare("SELECT value FROM _platform_settings WHERE key = 'storage'").get() as { value: string } | undefined;
    if (row) {
      const parsed = JSON.parse(row.value);
      if (parsed.backend === 's3' && parsed.s3?.endpoint && parsed.s3?.bucket) {
        // AUD-0-04: secretAccessKey tersimpan TERENKRIPSI (secretAccessKeyEnc).
        // Payload LEGACY masih menyimpan plaintext secretAccessKey — tetap
        // dibaca (re-encrypt terjadi otomatis saat admin menyimpan ulang
        // konfigurasi). Dekripsi gagal (key enkripsi berganti) → skip sumber
        // ini — JANGAN buat adapter S3 dengan secret kosong; fallback env/local.
        const s3: Record<string, unknown> = parsed.s3;
        if (typeof s3.secretAccessKeyEnc === 'string' && typeof s3.secretAccessKey !== 'string') {
          try {
            s3.secretAccessKey = decryptSecret(String(s3.secretAccessKeyEnc));
          } catch {
            console.error('[storage] decrypt secretAccessKeyEnc gagal (key enkripsi berganti?) — fallback ke env/local');
          }
        }
        delete s3.secretAccessKeyEnc; // jangan biarkan ciphertext bocor ke adapter/cache runtime
        if (typeof s3.secretAccessKey === 'string' && s3.secretAccessKey) {
          return parsed as StorageConfig;
        }
      }
    }
  } catch { /* DB belum ada — lanjut ke env */ }

  // 2. Environment variables
  const endpoint = process.env.S3_ENDPOINT;
  if (endpoint && process.env.S3_BUCKET && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY) {
    return {
      backend: 's3',
      s3: {
        endpoint,
        region: process.env.S3_REGION ?? 'us-east-1',
        bucket: process.env.S3_BUCKET,
        accessKeyId: process.env.S3_ACCESS_KEY_ID,
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
        prefix: process.env.S3_PREFIX,
      },
    };
  }

  // 3. Default: local disk
  return { backend: 'local' };
}

/**
 * Get active storage adapter. Cached — call resetStorageAdapter() setelah
 * konfigurasi berubah.
 */
export function getStorageAdapter(): StorageAdapter {
  if (cachedAdapter) return cachedAdapter;
  const config = resolveConfig();
  cachedAdapter = config.backend === 's3' && config.s3
    ? new S3Adapter(config.s3)
    : new LocalDiskAdapter();
  return cachedAdapter;
}

/** Reset cache adapter (dipanggil setelah update konfigurasi). */
export function resetStorageAdapter(): void {
  cachedAdapter = null;
}

/** Info konfigurasi untuk dashboard (secret disamarkan). */
export function getStorageInfo(): { backend: string; s3?: Partial<S3Config> & { hasCredentials: boolean } } {
  const config = resolveConfig();
  if (config.backend === 's3' && config.s3) {
    return {
      backend: 's3',
      s3: {
        endpoint: config.s3.endpoint,
        region: config.s3.region,
        bucket: config.s3.bucket,
        prefix: config.s3.prefix,
        hasCredentials: true,
      },
    };
  }
  return { backend: 'local' };
}

/** Simpan konfigurasi storage ke platform.db (runtime config). */
export function saveStorageConfig(config: { backend: 'local' | 's3'; s3?: S3Config }): void {
  const db = getPlatformDb();
  db.exec(`CREATE TABLE IF NOT EXISTS _platform_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);

  // AUD-0-04: JANGAN simpan secretAccessKey plaintext di platform.db.
  // Enkripsi at-rest dengan skema secretsStore (AES-256-GCM) — melindungi
  // artefak yang KELUAR dari server (backup data/, dump SQLite).
  // Plaintext legacy (payload lama) tetap terbaca di resolveConfig dan
  // otomatis di-re-encrypt saat admin menyimpan ulang konfigurasi.
  const toStore: Record<string, unknown> = { backend: config.backend };
  if (config.s3) {
    toStore.s3 = {
      endpoint: config.s3.endpoint,
      region: config.s3.region,
      bucket: config.s3.bucket,
      prefix: config.s3.prefix,
      accessKeyId: config.s3.accessKeyId, // key ID: setengah-publik (muncul di log S3), boleh plaintext
      secretAccessKeyEnc: encryptSecret(config.s3.secretAccessKey),
    };
  }

  db.prepare(
    `INSERT INTO _platform_settings (key, value) VALUES ('storage', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(JSON.stringify(toStore));

  resetStorageAdapter();
}
