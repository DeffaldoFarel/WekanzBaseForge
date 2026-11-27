// ============================================================================
// M14/M30: STORAGE MANAGER — delegasi ke StorageAdapter (local disk atau S3)
//
// M14 (original): fs sync, path traversal guarded
// M30: di-refactor menjadi async wrapper → StorageAdapter
//      Semua call site (routes, records, multipart) kini async.
//
// Fungsi yang diekspor di sini adalah KONTRAK yang dipakai seluruh aplikasi:
//   saveFile, readFile, deleteFile, deleteRecordFiles, storedFilenames,
//   listProjectStorageFiles, cleanOrphanedFiles
// ============================================================================

import type { DatabaseSync } from 'node:sqlite';
import { getStorageAdapter, getStorageAdapter as adapter } from './storageAdapter.js';
import { listCollections } from './schema.js';
import type { StoredFileInfo } from './storageTypes.js';

export type { StoredFileInfo };

// ─── Simpan file ─────────────────────────────────────────────────────────────

export async function saveFile(
  projectId: string,
  recordId: string,
  filename: string,
  data: Buffer,
  contentType?: string
): Promise<string> {
  return getStorageAdapter().save(projectId, recordId, filename, data, contentType);
}

// ─── Baca file ───────────────────────────────────────────────────────────────

export async function readFile(
  projectId: string,
  recordId: string,
  filename: string
): Promise<Buffer | null> {
  return getStorageAdapter().read(projectId, recordId, filename);
}

// ─── Hapus satu file ─────────────────────────────────────────────────────────

export async function deleteFile(
  projectId: string,
  recordId: string,
  filename: string
): Promise<void> {
  return getStorageAdapter().delete(projectId, recordId, filename);
}

// ─── Hapus lampiran record yang sudah tidak dirujuk ──────────────────────────

export async function deleteRecordFiles(
  db: DatabaseSync,
  projectId: string,
  recordId: string,
  filenames: string[]
): Promise<void> {
  const unsafeComponent = /[/\\:\0?#%]/;
  if (!recordId || unsafeComponent.test(recordId)) return;
  const candidates = [...new Set(filenames)].filter(name => name && !unsafeComponent.test(name));
  if (candidates.length === 0) return;

  const storage = getStorageAdapter();
  const windowsDisk = storage.backend === 'local' && process.platform === 'win32';
  const idCollation = windowsDisk ? ' COLLATE NOCASE' : '';

  for (const filename of candidates) {
    const storedName = `${recordId}_${filename}`;
    const ids = recordFileIdCandidates(storedName);
    if (findRecordFileReference(db, storedName, ids, windowsDisk)) continue;

    const params = ids.map(() => '?').join(', ');
    const hasBucket = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_bucket_files'").get();
    if (hasBucket) {
      const files = db.prepare(`SELECT stored_name FROM _bucket_files WHERE file_id${idCollation} IN (${params})`)
        .all(...ids) as { stored_name: string }[];
      const key = comparableStoredName(storedName, windowsDisk);
      if (files.some(file => comparableStoredName(file.stored_name, windowsDisk) === key)) continue;
    }

    await storage.delete(projectId, recordId, filename);
  }
}

function recordFileIdCandidates(storedName: string): string[] {
  // Every underscore can separate the ID from the filename in flat storage.
  return Array.from(storedName.matchAll(/_/g), match => storedName.slice(0, match.index)).filter(Boolean);
}

function comparableStoredName(name: string, windowsDisk: boolean): string {
  return windowsDisk ? name.toLowerCase().replace(/[. ]+$/, '') : name;
}

function findRecordFileReference(
  db: DatabaseSync,
  storedName: string,
  ids: string[],
  windowsDisk: boolean,
): Pick<StoredFileInfo, 'collectionName' | 'recordId' | 'name'> | undefined {
  if (ids.length === 0) return undefined;
  const key = comparableStoredName(storedName, windowsDisk);
  const collation = windowsDisk ? ' COLLATE NOCASE' : '';
  const params = ids.map(() => '?').join(', ');
  for (const collection of listCollections(db)) {
    const fields = collection.fields.filter(field => field.type === 'file');
    if (fields.length === 0) continue;
    const columns = fields.map(field => `"${field.name}"`).join(', ');
    const rows = db.prepare(`SELECT id, ${columns} FROM "${collection.name}" WHERE id${collation} IN (${params})`)
      .all(...ids) as ({ id: string } & Record<string, unknown>)[];
    for (const row of rows) {
      for (const field of fields) {
        const name = storedFilenames(row[field.name]).find(filename =>
          comparableStoredName(`${row.id}_${filename}`, windowsDisk) === key);
        if (name !== undefined) return { collectionName: collection.name, recordId: row.id, name };
      }
    }
  }
}

// ─── Ekstrak nama file tersimpan dari nilai field file ──────────────────────

export function storedFilenames(value: unknown): string[] {
  if (typeof value === 'string') {
    if (value.startsWith('[')) {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
      } catch {
        return [];
      }
    }
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((x): x is string => typeof x === 'string');
  }
  return [];
}
// ─── STORAGE EXPLORER (perlu db untuk enrichment) ────────────────────────────
const PENDING_BUCKET_PHYSICAL_RE = /(?:^|_)[a-f0-9]{32}(?:\.[a-zA-Z0-9]{1,16})?$/;

export async function listProjectStorageFiles(
  projectId: string,
  db?: DatabaseSync
): Promise<StoredFileInfo[]> {
  const storage = getStorageAdapter();
  const files = await storage.list(projectId);

  if (!db) return files;
  const windowsDisk = storage.backend === 'local' && process.platform === 'win32';

  // Enrich: peta recordId → collectionName
  const recordMap = new Map<string, string>();
  try {
    const cols = listCollections(db);
    for (const col of cols) {
      const fileFields = col.fields.filter((f) => f.type === 'file');
      if (fileFields.length > 0) {
        try {
          const rows = db.prepare(`SELECT id FROM "${col.name}"`).all() as { id: string }[];
          for (const r of rows) {
            recordMap.set(r.id, col.name);
          }
        } catch {
          // skip
        }
      }
    }
  } catch {
    // skip
  }

  // M35: file bucket (decoupled) — recordId-nya = fileId di tabel _bucket_files,
  // BUKAN id record koleksi. Tanpa pengecekan ini SEMUA file bucket salah
  // ditandai orphaned, dan "Clean Orphaned Files" akan menghapus file sah
  // (data loss — termasuk lampiran hasil migrasi).
  const bucketById = new Map<string, { filename: string; contentType: string; storedName: string }>();
  try {
    const rows = db.prepare('SELECT file_id, filename, content_type, stored_name FROM _bucket_files').all() as {
      file_id: string; filename: string; content_type: string; stored_name: string;
    }[];
    for (const row of rows) {
      bucketById.set(row.file_id, {
        filename: row.filename, contentType: row.content_type, storedName: row.stored_name,
      });
    }
  } catch {
    // tabel _bucket_files belum ada → project tanpa file bucket
  }

  const bucketRows = [...bucketById.entries()].sort((a, b) => b[0].length - a[0].length);

  return files.flatMap((f): StoredFileInfo[] => {
    // Storage adapters historically split physical names at the FIRST
    // underscore. Bucket IDs themselves may contain underscores, so recover
    // identity from the authoritative metadata row and the full stored name.
    // Longest-prefix matching avoids a short ID shadowing a longer one.
    const bucketMatch = bucketRows.find(([fileId, row]) =>
      f.storedName === row.storedName ||
      (f.storedName.startsWith(`${fileId}_`) && PENDING_BUCKET_PHYSICAL_RE.test(f.storedName))
    );
    if (bucketMatch) {
      const [fileId, bucket] = bucketMatch;
      if (bucket.storedName !== f.storedName) {
        // Old/pending physical version: it is not a second logical file, and
        // must not be offered to generic orphan cleanup.
        return [];
      }
      const mime = bucket.contentType || f.mime;
      return [{
        ...f,
        recordId: fileId,
        name: bucket.filename,
        mime,
        isImage: mime.startsWith('image/'),
        collectionName: recordMap.get(fileId) ?? null,
        isBucket: true,
        isOrphaned: false,
      }];
    }

    const longerIds = recordFileIdCandidates(f.storedName).filter(id => id !== f.recordId && recordMap.has(id));
    const reference = findRecordFileReference(db, f.storedName, longerIds, windowsDisk);
    if (reference) return [{ ...f, ...reference, isBucket: false, isOrphaned: false }];

    return [{
      ...f,
      collectionName: recordMap.get(f.recordId) ?? null,
      isBucket: false,
      // A first upload can already have a physical object while its metadata
      // INSERT is still pending. Do not classify version-named objects as
      // cleanable orphans without a separate, coordinated retention process.
      isOrphaned: !PENDING_BUCKET_PHYSICAL_RE.test(f.storedName) && !recordMap.has(f.recordId),
    }];
  });
}

export async function cleanOrphanedFiles(projectId: string, db: DatabaseSync): Promise<number> {
  const files = await listProjectStorageFiles(projectId, db);
  let cleaned = 0;
  for (const f of files) {
    if (f.isOrphaned) {
      await deleteFile(projectId, f.recordId, f.name);
      cleaned++;
    }
  }
  return cleaned;
}
