// ============================================================================
// M05: RECORD API — CRUD generik untuk SEMUA collection
//
// Di sinilah M03 (skema) dan M04 (query parser) bertemu:
//   - Skema memberi tahu kita field apa yang valid & tipenya
//   - Query parser menerjemahkan filter string → SQL
//   - File ini merangkainya menjadi CRUD yang bekerja untuk collection APAPUN
//
// Tidak ada satu pun nama collection/field yang di-hardcode di sini.
// ============================================================================

import { DatabaseSync } from 'node:sqlite';
import { extname } from 'node:path';
import { generateId } from './router.js';
import { getCollectionByName, listCollections, CollectionMeta } from './schema.js';
import { FieldDefinition, validateValue } from './fieldTypes.js';
import { filterToSql, RequestContext } from './query/sqlBuilder.js';
import { decideRule, evaluateRuleOnData, ForbiddenError, CollectionRules } from './rules.js';
import { parseMultipart, extractBoundary, type MultipartFile, type MultipartResult } from './multipart.js';
import { assertStorageQuota } from './storageQuota.js';

import { cashflowRules, assertCashflowRecord, assertCashflowTargetUpdate, assertCashflowReparent, withCashflowWriteLock } from './cashflowIntegrity.js';
import { saveFile, deleteFile, deleteRecordFiles, storedFilenames } from './storage.js';
import { isViewCollection } from './schema.js';
import { hashPassword, hashPasswordSync, verifyPassword, validatePasswordStrength } from '../auth/password.js';
import { ftsTableName, sanitizeFtsQuery, ftsFields } from './fts.js';
import { tokenize } from './query/lexer.js';
// M19: expand relasi — modul ini sudah lengkap sejak M12/D6 tetapi tidak
// pernah diimpor oleh lapisan mana pun (modul yatim). M19 menyambungkannya.
import { expandRecords } from './relations.js';
import { deserializeRow } from './recordFormat.js';

// M16a: error khusus write ke view collection
export class ViewWriteError extends Error {
  constructor(collection: string) {
    super(`'${collection}' is a view collection (read-only) — INSERT/UPDATE/DELETE are not allowed`);
    this.name = 'ViewWriteError';
  }
}

// M34: error khusus custom ID yang sudah terpakai
export class DuplicateIdError extends Error {
  collection: string;
  id: string;
  constructor(collection: string, id: string) {
    super(`Document ID '${id}' already exists in collection '${collection}'`);
    this.name = 'DuplicateIdError';
    this.collection = collection;
    this.id = id;
  }
}

// M40: email sudah terpakai di auth collection (register duplikat)
export class DuplicateEmailError extends Error {
  collection: string;
  email: string;
  constructor(collection: string, email: string) {
    super(`Email '${email}' is already registered in collection '${collection}'`);
    this.name = 'DuplicateEmailError';
    this.collection = collection;
    this.email = email;
  }
}

// Ops-21: PATCH bersyarat — record sudah berubah sejak klien membacanya.
export class VersionConflictError extends Error {
  constructor() {
    super('The record was changed after it was read. Reload it before saving again.');
    this.name = 'VersionConflictError';
  }
}

/**
 * Ops-21: baca header `If-Match` untuk update record. Nilainya adalah `updated`
 * milik record yang dibaca klien, boleh dalam tanda kutip (bentuk ETag).
 * Tanpa header (atau `*`) → undefined = update tanpa syarat, perilaku lama.
 * Nilai yang tidak dikenali DITOLAK: mengabaikannya berarti klien mengira
 * terlindungi padahal tulisannya bisa menimpa versi yang lebih baru.
 */
export function parseIfMatch(header: string | string[] | undefined): string | undefined {
  if (header === undefined) return undefined;
  const value = String(header).trim().replace(/^"(.*)"$/, '$1');
  if (value === '*') return undefined;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new Error("Invalid If-Match header: must be the record's 'updated' value");
  }
  return value;
}

export function assertRecordVersion(existing: Record<string, unknown>, expectedUpdated: string | undefined): void {
  if (expectedUpdated !== undefined && existing.updated !== expectedUpdated) {
    throw new VersionConflictError();
  }
}

/**
 * Ops-21: `updated` adalah penanda versi, jadi harus SELALU berubah. Dua update
 * dalam milidetik yang sama (atau jam server yang mundur) dulu menghasilkan
 * nilai kembar, sehingga perubahan kedua tidak terdeteksi.
 */
function nextUpdated(previous: unknown): string {
  const prev = Date.parse(String(previous));
  const now = Date.now();
  return new Date(prev >= now ? prev + 1 : now).toISOString();
}

// M16a: guard view untuk operasi tulis
function assertNotView(meta: CollectionMeta): void {
  if (isViewCollection(meta)) {
    throw new ViewWriteError(meta.name);
  }
}

// ─── Tipe ────────────────────────────────────────────────────────────────────

export type ForgeRecord = { id: string; created: string; updated: string } & {
  [key: string]: unknown;
};

export interface ListOptions {
  filter?: string;
  sort?: string; // '-streak,+created' → DESC, ASC
  page?: number;
  perPage?: number;
  reqCtx?: RequestContext; // M11: identitas user untuk rules
  search?: string; // M17b: full-text search (jika collection punya FTS index)
  // M19: expand relasi ('author' atau nested 'author.profile').
  // Sebelum M19 route MENGIRIM opsi ini tetapi ListOptions tidak memilikinya,
  // sehingga dibuang diam-diam — klien dapat 200 tanpa key `expand`.
  expand?: string;
  /** Hanya field ini yang dibaca dan dikirim ('title,updated'); `id` selalu ikut. */
  fields?: string;
}

export interface ListResult {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: ForgeRecord[];
}

// ─── M11: RulesContext — operasi mana pun menerima konteks rules ────────────
// undefined = konteks admin (bypass semua rule) — dipakai admin API M05u.
// Dengan auth = end-user — rules dievaluasi.

export type RulesCtx = RequestContext | undefined;

// M11: pilih rule yang relevan + evaluasi
function ruleFor(meta: CollectionMeta, op: keyof CollectionRules): string | null {
  return meta.rules[op] ?? null;
}

// ─── M14: MULTIPART → DATA (dipanggil dari API layer sebelum createRecord) ──
// Mengubah multipart form menjadi: field teks + nama file tersimpan.
// File fisik ditulis ke disk DI SINI (setelah recordId diketahui).
//
// Flow create: id dibuat dulu → file disimpan sebagai <id>_<filename> →
// data field file = nama tersimpan → INSERT.

export async function multipartToRecordData(
  projectId: string,
  meta: CollectionMeta,
  recordId: string,
  body: Buffer,
  contentType: string,
  /** AUD-4-04: project DB untuk pengecekan kuota storage (opsional —
   *  caller lama tanpa db melewati kuota, backward compatible). */
  db?: DatabaseSync
): Promise<Record<string, unknown>> {
  const parts = await parseRecordMultipart(body, contentType);
  return storeMultipartRecordData(projectId, meta, parts,
    (file) => saveFile(projectId, recordId, file.filename, file.data, file.contentType), db);
}

async function parseRecordMultipart(body: Buffer, contentType: string): Promise<MultipartResult> {
  const boundary = extractBoundary(contentType);
  if (!boundary) throw new Error('Malformed multipart: boundary not found');
  return parseMultipart(body, boundary);
}

async function storeMultipartRecordData(
  projectId: string,
  meta: CollectionMeta,
  { fields, files }: MultipartResult,
  storeFile: (file: MultipartFile) => Promise<string>,
  db?: DatabaseSync
): Promise<Record<string, unknown>> {
  const data: Record<string, unknown> = { ...fields };
  const fmap = fieldMap(meta);

  // AUD-4-04: kuota storage per-project — dicek SETELAH parse (ukuran diketahui),
  // SEBELUM file pertama tersimpan. (Filename sudah tervalidasi parseMultipart
  // sanitizeFilename — pertahanan traversal #1 M14a; vektor AUD-4-01 adalah rid.)
  if (db && files.length > 0) {
    const incoming = files.reduce((acc, f) => acc + f.data.length, 0);
    await assertStorageQuota(projectId, db, incoming);
  }

  // Kelompokkan file per field
  const filesByField = new Map<string, MultipartFile[]>();
  for (const f of files) {
    const arr = filesByField.get(f.fieldName) ?? [];
    arr.push(f);
    filesByField.set(f.fieldName, arr);
  }

  for (const [fieldName, fieldFiles] of filesByField) {
    const field = fmap.get(fieldName);
    if (!field) {
      throw new Error(`Field '${fieldName}' does not exist in collection '${meta.name}'`);
    }
    if (field.type !== 'file') {
      throw new Error(`Field '${fieldName}' bukan tipe file — upload ditolak`);
    }

    const isMulti = (field.options?.maxSelect ?? 1) > 1;
    const maxSize = field.options?.maxSize ?? 5 * 1024 * 1024; // 5 MB default

    // Validasi ukuran SEBELUM simpan apa pun ke disk
    for (const f of fieldFiles) {
      if (f.data.length > maxSize) {
        throw new Error(
          `File '${f.filename}' exceeds the ${Math.floor(maxSize / 1024 / 1024)} MB limit for field '${fieldName}'`
        );
      }
    }

    if (isMulti) {
      const stored: string[] = [];
      for (const f of fieldFiles) {
        stored.push(await storeFile(f));
      }
      data[fieldName] = stored;
    } else {
      if (fieldFiles.length > 1) {
        throw new Error(`Field '${fieldName}' hanya menerima 1 file (maxSelect=1)`);
      }
      data[fieldName] = await storeFile(fieldFiles[0]);
    }
  }

  return data;
}

export async function createMultipartRecord(
  db: DatabaseSync,
  projectId: string,
  meta: CollectionMeta,
  body: Buffer,
  contentType: string,
  reqCtx?: RequestContext
): Promise<ForgeRecord> {
  assertNotView(meta);
  const parts = await parseRecordMultipart(body, contentType);
  const customId = availableCustomId(db, meta.name, parts.fields.id);

  // Pre-flight izin SEBELUM file ditulis: dulu file disimpan dulu lalu
  // createRule dicek di createRecord → pemanggil tanpa izin (bahkan anonim
  // di collection admin-only) tetap memicu penulisan hingga ~105MB.
  // Field file diwakili nama aslinya agar rule yang merujuknya tetap terevaluasi.
  const preview: Record<string, unknown> = { ...parts.fields };
  delete preview.id;
  const fmap = fieldMap(meta);
  for (const file of parts.files) {
    const field = fmap.get(file.fieldName);
    if ((field?.options?.maxSelect ?? 1) > 1) {
      const list = Array.isArray(preview[file.fieldName]) ? (preview[file.fieldName] as string[]) : [];
      preview[file.fieldName] = [...list, file.filename];
    } else {
      preview[file.fieldName] = file.filename;
    }
  }
  assertCreateAllowed(meta, preview, reqCtx);

  const id = customId ?? generateId();
  const uploaded: string[] = [];

  try {
    const data = await storeMultipartRecordData(projectId, meta, parts, async (file) => {
      let filename = file.filename;
      if (customId !== undefined) {
        // Concurrent creates can use the same custom ID and upload name.
        const ext = extname(filename);
        filename = `${filename.slice(0, filename.length - ext.length)}_${generateId(20)}${ext}`;
      }
      const stored = await saveFile(projectId, id, filename, file.data, file.contentType);
      uploaded.push(stored);
      return stored;
    }, db);
    return await createRecordAsync(db, meta.name, data, reqCtx, id);
  } catch (err) {
    try {
      await deleteRecordFiles(db, projectId, id, uploaded);
    } catch (cleanupErr) {
      console.warn('[storage] multipart create cleanup failed:', cleanupErr);
    }
    throw err;
  }
}

/**
 * PATCH multipart: simpan file baru lalu updateRecord. Kalau penyimpanan
 * berikutnya ATAU updateRecord gagal (validasi, backendManaged, constraint),
 * file yang baru ditulis dihapus lagi — dulu tertinggal sebagai orphan yang
 * terus memakan kuota storage. Nama tersimpan selalu unik (adapter tidak
 * pernah menimpa), jadi pembersihan tidak menyentuh file lama record.
 * Pemanggil tetap wajib menjalankan checkUpdateAccess lebih dulu.
 */
export async function updateMultipartRecord(
  db: DatabaseSync,
  projectId: string,
  meta: CollectionMeta,
  id: string,
  body: Buffer,
  contentType: string,
  reqCtx?: RequestContext,
  expectedUpdated?: string
): Promise<{ record: ForgeRecord | null; data: Record<string, unknown> }> {
  assertNotView(meta);
  const parts = await parseRecordMultipart(body, contentType);
  const uploaded: string[] = [];
  const cleanup = async (): Promise<void> => {
    try {
      await deleteRecordFiles(db, projectId, id, uploaded);
    } catch (cleanupErr) {
      console.warn('[storage] multipart update cleanup failed:', cleanupErr);
    }
  };

  try {
    const data = await storeMultipartRecordData(projectId, meta, parts, async (file) => {
      const stored = await saveFile(projectId, id, file.filename, file.data, file.contentType);
      uploaded.push(stored);
      return stored;
    }, db);
    const record = await updateRecordAsync(db, meta.name, id, data, reqCtx, expectedUpdated);
    if (!record) await cleanup(); // record hilang di tengah jalan → file tak dirujuk
    return { record, data };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

// ─── M14: hapus file lama yang diganti saat update ──────────────────────────

export async function cleanupReplacedFiles(
  projectId: string,
  meta: CollectionMeta,
  recordId: string,
  oldRecord: Record<string, unknown>,
  newData: Record<string, unknown>
): Promise<void> {
  const fmap = fieldMap(meta);
  for (const [key, field] of fmap) {
    if (field.type !== 'file' || !(key in newData)) continue;
    const oldFiles = storedFilenames(oldRecord[key]);
    const newFiles = storedFilenames(newData[key]);
    for (const f of oldFiles) {
      if (!newFiles.includes(f)) {
        await deleteFile(projectId, recordId, f);
      }
    }
  }
}

// ─── M14: hapus SEMUA file record (dipanggil deleteRecord) ──────────────────

export async function cleanupAllRecordFiles(
  db: DatabaseSync,
  projectId: string,
  meta: CollectionMeta,
  record: Record<string, unknown>
): Promise<void> {
  if (typeof record.id !== 'string') return;
  const files = meta.fields.flatMap(field => field.type === 'file' ? storedFilenames(record[field.name]) : []);
  await deleteRecordFiles(db, projectId, record.id, files);
}

// ─── Helper: ambil skema collection (gagal jelas kalau tidak ada) ────────────

function mustGetCollection(db: DatabaseSync, name: string): CollectionMeta {
  const meta = getCollectionByName(db, name);
  if (!meta) {
    throw new Error(`Collection '${name}' not found`);
  }
  return meta;
}

function fieldMap(meta: CollectionMeta): Map<string, FieldDefinition> {
  return new Map(meta.fields.map((f) => [f.name, f]));
}

// ─── D1: Error translator — error mesin → pesan ramah untuk produksi ────────
// SQLite melempar error mentah seperti:
//   "UNIQUE constraint failed: users.email"
// Untuk produksi, kita terjemahkan menjadi pesan yang bisa ditampilkan ke user:
//   "Email 'farel@x.com' sudah digunakan"

export class DuplicateError extends Error {
  constructor(
    public field: string,
    public value: unknown
  ) {
    super(`Value '${String(value)}' is already used for field '${field}' (must be unique)`);
    this.name = 'DuplicateError';
  }
}

function translateConstraintError(err: unknown, meta: CollectionMeta, data: Record<string, unknown>): never {
  const message = err instanceof Error ? err.message : String(err);

  // Pola error SQLite: "UNIQUE constraint failed: <table>.<column>"
  const match = message.match(/UNIQUE constraint failed: \w+\.(\w+)/i);
  if (match) {
    const column = match[1];
    const field = meta.fields.find((f) => f.name === column);
    if (field) {
      throw new DuplicateError(column, data[column]);
    }
    throw new DuplicateError(column, data[column]);
  }

  // Bukan error constraint → lempar apa adanya
  throw err;
}

// ─── SERIALIZE: nilai user → bentuk simpan di SQLite ────────────────────────
// bool → 1/0, json → string JSON. Tipe lain apa adanya.

function serializeValue(field: FieldDefinition, value: unknown, hashes?: PasswordHashes): unknown {
  if (value === null || value === undefined) return null;
  switch (field.type) {
    case 'bool':
      return value === true ? 1 : 0;
    case 'json':
      return JSON.stringify(value);
    case 'relation': {
      // D2: multi-relation disimpan sebagai JSON array string
      const isMulti = (field.options?.maxSelect ?? 1) > 1;
      if (isMulti) {
        return JSON.stringify(value); // ['a','b'] → '["a","b"]'
      }
      return value; // single: string biasa
    }
    case 'file': {
      // M14: multi-file disimpan sebagai JSON array string (sama dgn relation)
      const isMulti = (field.options?.maxSelect ?? 1) > 1;
      if (isMulti) {
        return JSON.stringify(value);
      }
      return value;
    }
    case 'geoPoint': {
      // M16b: { lat, lng } → TEXT JSON
      return JSON.stringify(value);
    }
    case 'vector': {
      // M29: embedding array → TEXT JSON `[0.1, 0.2, ...]`
      return JSON.stringify(value);
    }
    case 'password': {
      // M16b: HASH SAAT WRITE (M08 reuse) — plain never stored
      // (string apa pun yang lolos validateValue → hash scrypt)
      return passwordHashFor(hashes, field.name, value as string);
    }
    default:
      return value;
  }
}

// ─── DESERIALIZE ────────────────────────────────────────────────────────────
// AUD-2-02/03: deserializeRow kini hidup di core/recordFormat.ts agar bisa
// dipakai BERSAMA oleh records.ts, relations.ts (expand), dan vectorSearch.ts
// — sebelumnya expand/vector menempel raw row (hash password ikut bocor).

// ─── Audit #18: validasi relasi (existence + ownership) ─────────────────────
// End-user writes may not point a relation at a nonexistent record or at
// ANOTHER user's row. Admin/service (reqCtx undefined) keeps the privileged
// import path — bulk imports legitimately cross-reference existing rows.

class InvalidRelationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRelationError';
  }
}

function assertRelationsResolvable(
  db: DatabaseSync,
  collection: string,
  data: Record<string, unknown>,
  fields: Map<string, FieldDefinition>,
  reqCtx: RequestContext | undefined,
): void {
  // Admin/service context: no ownership restriction (privileged import path).
  if (reqCtx === undefined) return;

  for (const [key, value] of Object.entries(data)) {
    if (value === null || value === undefined) continue; // clearing a relation is allowed
    const field = fields.get(key);
    if (!field || field.type !== 'relation') continue;

    const targetCollection = field.options?.collectionId;
    if (!targetCollection) continue;

    const targetMeta = getCollectionByName(db, targetCollection);
    if (!targetMeta) {
      throw new InvalidRelationError(
        `Field '${key}' references collection '${targetCollection}' which does not exist`
      );
    }

    // When the TARGET is user-scoped (has a userId owner rule), the related
    // row must belong to the SAME authenticated user.
    const targetOwnerScoped = hasUserIdOwnerRule(targetMeta);

    const ids = Array.isArray(value) ? value : [value];
    for (const rawId of ids) {
      if (typeof rawId !== 'string' || rawId === '') {
        throw new InvalidRelationError(`Field '${key}' must contain record id(s)`);
      }
      const row = db
        .prepare(`SELECT id${targetOwnerScoped ? ', "userId"' : ''} FROM "${targetCollection}" WHERE id = ?`)
        .get(rawId) as { id: string; userId?: unknown } | undefined;
      if (!row) {
        throw new InvalidRelationError(
          `Field '${key}' references record '${rawId}' which does not exist in '${targetCollection}'`
        );
      }
      if (targetOwnerScoped && row.userId !== reqCtx.auth?.id) {
        throw new ForbiddenError(
          `Field '${key}' references a record in '${targetCollection}' that is not owned by the authenticated user`
        );
      }
    }
  }
}


// ─── CREATE ──────────────────────────────────────────────────────────────────

// ─── Hash password di luar jalur tulis sinkron ──────────────────────────────
// Jalur tulis record sinkron (pengecekan + INSERT/UPDATE tidak boleh disela),
// sedangkan scrypt mahal. Pemanggil HTTP/$db memakai varian *Async di bawah:
// hash dihitung lebih dulu tanpa membekukan event loop, lalu diserahkan ke
// fungsi sinkron.

/** Hash siap pakai, di-key dengan nama field. */
export type PasswordHashes = ReadonlyMap<string, { plain: string; hash: string }>;

function passwordHashFor(hashes: PasswordHashes | undefined, key: string, plain: string): string {
  const ready = hashes?.get(key);
  return ready && ready.plain === plain ? ready.hash : hashPasswordSync(plain);
}

/**
 * `allowed` = gerbang izin yang sama dengan jalur tulis; dipanggil hanya bila
 * memang ada password, supaya pemanggil tanpa izin tidak memicu scrypt. Error
 * yang sesungguhnya tetap dilempar oleh jalur sinkron.
 */
async function preparePasswordHashes(
  db: DatabaseSync,
  collection: string,
  data: Record<string, unknown> | undefined,
  allowed: (meta: CollectionMeta) => boolean
): Promise<PasswordHashes> {
  const hashes = new Map<string, { plain: string; hash: string }>();
  const meta = getCollectionByName(db, collection);
  if (!meta || !data) return hashes;

  const keys = new Set(meta.fields.filter((f) => f.type === 'password').map((f) => f.name));
  if (meta.type === 'auth') keys.add('password');
  const pending = [...keys].filter((key) => {
    const value = data[key];
    return typeof value === 'string' && validatePasswordStrength(value) === null;
  });
  if (pending.length === 0) return hashes;

  try {
    if (!allowed(meta)) return hashes;
  } catch {
    return hashes;
  }
  for (const key of pending) {
    const plain = data[key] as string;
    hashes.set(key, { plain, hash: await hashPassword(plain) });
  }
  return hashes;
}

export function prepareCreateHashes(
  db: DatabaseSync,
  collection: string,
  data: Record<string, unknown>,
  reqCtx?: RequestContext
): Promise<PasswordHashes> {
  return preparePasswordHashes(db, collection, data, (meta) => {
    assertCreateAllowed(meta, data, reqCtx);
    return true;
  });
}

export function prepareUpdateHashes(
  db: DatabaseSync,
  collection: string,
  id: string,
  data: Record<string, unknown>,
  reqCtx?: RequestContext
): Promise<PasswordHashes> {
  return preparePasswordHashes(db, collection, data, () => checkUpdateAccess(db, collection, id, reqCtx).allowed);
}

export async function createRecordAsync(
  db: DatabaseSync,
  collection: string,
  data: Record<string, unknown>,
  reqCtx?: RequestContext,
  preGeneratedId?: string
): Promise<ForgeRecord> {
  const hashes = await prepareCreateHashes(db, collection, data, reqCtx);
  return createRecord(db, collection, data, reqCtx, preGeneratedId, hashes);
}

export async function createRecordsBatchAsync(
  db: DatabaseSync,
  collection: string,
  recordsData: Record<string, unknown>[],
  reqCtx?: RequestContext
): Promise<ForgeRecord[]> {
  const hashes: PasswordHashes[] = [];
  for (const data of recordsData) {
    hashes.push(await prepareCreateHashes(db, collection, data, reqCtx));
  }
  return createRecordsBatch(db, collection, recordsData, reqCtx, hashes);
}

export async function updateRecordAsync(
  db: DatabaseSync,
  collection: string,
  id: string,
  data: Record<string, unknown>,
  reqCtx?: RequestContext,
  expectedUpdated?: string
): Promise<ForgeRecord | null> {
  const hashes = await prepareUpdateHashes(db, collection, id, data, reqCtx);
  return updateRecord(db, collection, id, data, reqCtx, hashes, expectedUpdated);
}

/** Treat userId as an ownership boundary only if a rule actually scopes it
 * to the authenticated principal. Explicitly public collections may use the
 * same field as ordinary data and must retain their public CRUD contract. */
const OWNER_RULE_FIELD = 'userId';

/** Parse the rule grammar before treating metadata as an owner boundary. */
function hasUserIdOwnerRule(meta: CollectionMeta): boolean {
  if (!meta.fields.some(f => f.name === 'userId')) return false;

  for (const rule of Object.values(meta.rules)) {
    if (typeof rule !== 'string' || rule.trim() === '') continue;
    try {
      const tokens = tokenize(rule);
      for (let index = 0; index + 2 < tokens.length; index++) {
        const left = tokens[index];
        const operator = tokens[index + 1];
        const right = tokens[index + 2];
        if (operator.type !== 'OPERATOR' || operator.value !== '=') continue;
        const direct = left.type === 'IDENT' && left.value === OWNER_RULE_FIELD &&
          right.type === 'AT_IDENT' && right.value === '@request.auth.id';
        const reverse = right.type === 'IDENT' && right.value === OWNER_RULE_FIELD &&
          left.type === 'AT_IDENT' && left.value === '@request.auth.id';
        if (direct || reverse) return true;
      }
    } catch {
      // Corrupt legacy owner rule metadata must not disable the owner guard.
      // Tokenize identified a real ownership predicate in the preceding
      // tokens; refuse writes rather than treating this collection as public.
      if (/\buserId\s*=\s*@request\.auth\.id\b|@request\.auth\.id\s*=\s*userId\b/.test(rule)) {
        throw new ForbiddenError('Invalid owner rule metadata; repair rules before writing');
      }
    }
  }
  return false;
}

export function createRecord(
  db: DatabaseSync,
  collection: string,
  data: Record<string, unknown>,
  reqCtx?: RequestContext,
  preGeneratedId?: string,
  hashes?: PasswordHashes
): ForgeRecord {
  return withCashflowWriteLock(db, () => createRecordInternal(db, collection, data, reqCtx, preGeneratedId, hashes));
}

function availableCustomId(db: DatabaseSync, collection: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) {
    throw new Error(`Invalid document ID '${String(value)}': must be 1-64 characters of [a-zA-Z0-9_-]`);
  }
  if (db.prepare(`SELECT id FROM "${collection}" WHERE id = ?`).get(value)) {
    throw new DuplicateIdError(collection, value);
  }
  return value;
}

/**
 * Gerbang izin CREATE untuk END USER (reqCtx undefined = admin/service → lolos).
 * Dipakai createRecordInternal DAN pre-flight createMultipartRecord, supaya
 * pemanggil tanpa izin ditolak SEBELUM file apa pun ditulis ke disk.
 */
function assertCreateAllowed(
  meta: CollectionMeta,
  data: Record<string, unknown>,
  reqCtx: RequestContext | undefined
): void {
  if (reqCtx === undefined) return;

  // User-owned base records must derive their owner from the authenticated
  // principal, not from a client-controlled body alone. This guard also covers
  // collections with an accidentally permissive createRule; service/admin
  // calls (undefined reqCtx) keep their explicitly privileged import path.
  if (meta.type !== 'auth' && hasUserIdOwnerRule(meta)) {
    if (!reqCtx.auth?.id || data.userId !== reqCtx.auth.id) {
      throw new ForbiddenError('Record userId must match the authenticated user');
    }
  }

  // ── M11: createRule dievaluasi terhadap DATA yang dikirim ──
  const cRule = ruleFor(meta, 'createRule');
  if (cRule === null) {
    throw new ForbiddenError();
  }
  if (cRule.trim() !== '' && !evaluateRuleOnData(cRule, data, reqCtx)) {
    throw new ForbiddenError();
  }
  // Backend-managed fields (options.backendManaged) are owned by functions
  // /admin — an end user must not forge them (audit: missions.generalStatus).
  const fmap = fieldMap(meta);
  for (const [key, value] of Object.entries(data)) {
    const field = fmap.get(key);
    if (field?.options?.backendManaged && value !== undefined && value !== null) {
      throw new ForbiddenError(`Field '${key}' is managed by the backend and cannot be set by an end user`);
    }
  }
}

function createRecordInternal(
  db: DatabaseSync,
  collection: string,
  data: Record<string, unknown>,
  reqCtx?: RequestContext,
  preGeneratedId?: string, // M14: multipart butuh id SEBELUM insert (nama file)
  hashes?: PasswordHashes
): ForgeRecord {
  const meta = mustGetCollection(db, collection);
  const fmap = fieldMap(meta);
  assertNotView(meta); // M16a: view read-only

  // ── M40: email duplikat di auth collection (fail fast, sebelum validasi) ──
  // Auth collections dipakai end-user apps (register/login) — email unik
  // adalah kontrak inti (paritas PocketBase). Tanpa ini, register kedua
  // dengan email sama sukses menimpa → akun lama ketinggalan / data kacau.
  if (meta.type === 'auth' && typeof data.email === 'string') {
    const dupe = db
      .prepare(`SELECT id FROM \"${collection}\" WHERE LOWER(email) = ?`)
      .get(data.email.trim().toLowerCase());
    if (dupe) {
      throw new DuplicateEmailError(collection, data.email.trim().toLowerCase());
    }
  }

  const customId = availableCustomId(db, collection, data.id);
  if (customId !== undefined) delete data.id;

  assertCreateAllowed(meta, data, reqCtx);

  // ── Validasi setiap field yang dikirim user ──
  const isAuth = meta.type === 'auth';
  for (const [key, value] of Object.entries(data)) {
    if (isAuth && (key === 'password' || key === 'passwordConfirm')) continue;
    const field = fmap.get(key);
    if (!field) {
      throw new Error(`Field '${key}' does not exist in collection '${collection}'`);
    }
    const err = validateValue(field, value);
    if (err) throw new Error(err);
  }

  // ── Validasi field required yang TIDAK dikirim ──
  for (const field of meta.fields) {
    // autodate dikelola sistem → tidak perlu dikirim user
    if (field.type === 'autodate') continue;
    if (field.required && !(field.name in data)) {
      throw new Error(`Field '${field.name}' is required`);
    }
  }

  // ── Audit #18: relasi harus resolve ke record milik user yang sama ──
  assertRelationsResolvable(db, collection, data, fmap, reqCtx);
  assertCashflowRecord(db, cashflowRules(db, meta), data);

  if (isAuth) {
    const pwd = data.password;
    if (typeof pwd !== 'string' || !pwd) {
      throw new Error('Password is required for auth collections');
    }
    const pwdErr = validatePasswordStrength(pwd);
    if (pwdErr) throw new Error(pwdErr);
  }

  // ── Bangun INSERT secara dinamis dari skema ──
  // M34: customId diutamakan → preGeneratedId (multipart) → auto-generate
  const id = customId ?? preGeneratedId ?? generateId();
  const columns: string[] = ['id'];
  const placeholders: string[] = ['?'];
  const params: unknown[] = [id];

  if (isAuth && typeof data.password === 'string') {
    columns.push('"password_hash"');
    placeholders.push('?');
    params.push(passwordHashFor(hashes, 'password', data.password));
  }

  const now = new Date().toISOString();

  for (const field of meta.fields) {
    // B1: autodate SEPENUHNYA dikelola sistem — nilai dari user diabaikan.
    if (field.type === 'autodate') {
      if (field.options?.onCreate) {
        columns.push(`"${field.name}"`);
        placeholders.push('?');
        params.push(now);
      }
      continue;
    }

    if (field.name in data) {
      columns.push(`"${field.name}"`);
      placeholders.push('?');
      params.push(serializeValue(field, data[field.name], hashes));
    }
  }

  const sql = `INSERT INTO "${collection}" (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`;
  try {
    db.prepare(sql).run(...(params as never[]));
  } catch (err) {
    translateConstraintError(err, meta, data as Record<string, unknown>);
  }

  return getRecord(db, collection, id)!;
}

// ─── B3.2: BATCH CREATE — insert banyak record dalam SATU transaksi ─────────
// Jauh lebih cepat dari createRecord berulang (ingat M02: transaksi = 230x!)
// dan atomik: satu gagal → semua batal (tidak ada setengah jadi).

export function createRecordsBatch(
  db: DatabaseSync,
  collection: string,
  recordsData: Record<string, unknown>[],
  reqCtx?: RequestContext, // Ops-2: diteruskan ke createRecord agar rules berlaku
  hashes?: PasswordHashes[] // sejajar dengan recordsData
): ForgeRecord[] {
  return withCashflowWriteLock(db, () => {
    mustGetCollection(db, collection);
    const created: ForgeRecord[] = [];
    for (const [index, data] of recordsData.entries()) {
      created.push(createRecordInternal(db, collection, data, reqCtx, undefined, hashes?.[index]));
    }
    return created;
  });
}

// ─── READ ONE ────────────────────────────────────────────────────────────────

export function getRecord(
  db: DatabaseSync,
  collection: string,
  id: string,
  reqCtx?: RequestContext,
  options?: { expand?: string } // M19
): ForgeRecord | null {
  const meta = mustGetCollection(db, collection);
  const record = getRecordRaw(db, meta, collection, id);
  if (!record) return null;

  // ── M11: viewRule — hanya untuk END USER (admin bypass) ──
  if (reqCtx !== undefined) {
    const vRule = ruleFor(meta, 'viewRule');
    if (vRule === null) return null; // admin-only view → "tidak terlihat"
    if (vRule.trim() !== '' && !evaluateRuleOnData(vRule, record as Record<string, unknown>, reqCtx)) {
      return null; // tidak lolos rule → null (bukan error — semantik PocketBase)
    }
  }

  // ── M19: expand dijalankan SETELAH viewRule lolos ──
  // Kalau dibalik, relasi record yang tak boleh dilihat ikut ter-query.
  if (options?.expand && options.expand.trim() !== '') {
    // AUD-2-02: reqCtx diteruskan — viewRule collection target dievaluasi
    const [expanded] = expandRecords(db, [record], meta, options.expand.trim(), undefined, 0, reqCtx);
    return expanded ?? record;
  }

  return record;
}

// M11: ambil record TANPA cek rules — untuk pemakaian INTERNAL
// (createRecord balikin hasil, updateRecord/deleteRecord cek rule sendiri).
function getRecordRaw(
  db: DatabaseSync,
  meta: CollectionMeta,
  collection: string,
  id: string
): ForgeRecord | null {
  const row = db
    .prepare(`SELECT * FROM "${collection}" WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  return deserializeRow(meta, row);
}

// ─── UPDATE ──────────────────────────────────────────────────────────────────

/**
 * AUD-4-01: pre-flight permission gate untuk PATCH — mirror dari gerbang
 * updateRecord (eksistensi + updateRule pada record EXISTING), supaya jalur
 * multipart bisa memvalidasi SEBELUM file ditulis ke disk. Sebelumnya
 * prepareBodyData → saveFile jalan lebih dulu: rid hasil decode %2F bisa
 * menulis file DI LUAR storage root (probe AUD-4-01) dan caller tanpa izin
 * meninggalkan file orphan sebelum 403.
 *
 * updateRecord tetap melakukan semua pemeriksaan ulang SETELAH body di-parse
 * (termasuk cek data-dependent: perubahan userId, backendManaged field) —
 * helper ini hanya gerbang yang tidak bergantung data.
 */
export type UpdateAccess =
  | { allowed: false; reason: 'not_found' | 'forbidden' }
  | { allowed: true; existing: Record<string, unknown> };

export function checkUpdateAccess(
  db: DatabaseSync,
  collection: string,
  id: string,
  reqCtx: RequestContext | undefined
): UpdateAccess {
  const meta = mustGetCollection(db, collection);
  assertNotView(meta);
  const existing = getRecordRaw(db, meta, collection, id);
  if (!existing) return { allowed: false, reason: 'not_found' };
  if (reqCtx !== undefined) {
    const uRule = ruleFor(meta, 'updateRule');
    if (uRule === null) return { allowed: false, reason: 'forbidden' };
    if (uRule.trim() !== '' && !evaluateRuleOnData(uRule, existing as Record<string, unknown>, reqCtx)) {
      return { allowed: false, reason: 'forbidden' };
    }
  }
  return { allowed: true, existing: existing as Record<string, unknown> };
}

export function updateRecord(
  db: DatabaseSync,
  collection: string,
  id: string,
  data: Record<string, unknown>,
  reqCtx?: RequestContext,
  hashes?: PasswordHashes,
  expectedUpdated?: string
): ForgeRecord | null {
  return withCashflowWriteLock(db, () =>
    updateRecordInternal(db, collection, id, data, reqCtx, hashes, expectedUpdated));
}

function updateRecordInternal(
  db: DatabaseSync,
  collection: string,
  id: string,
  data: Record<string, unknown>,
  reqCtx?: RequestContext,
  hashes?: PasswordHashes,
  expectedUpdated?: string
): ForgeRecord | null {
  const meta = mustGetCollection(db, collection);
  const fmap = fieldMap(meta);
  assertNotView(meta); // M16a: view read-only

  const existing = getRecordRaw(db, meta, collection, id);
  if (!existing) return null;

  // ── M11: updateRule — hanya END USER; record EXISTING harus lolos ──
  const uRule = ruleFor(meta, 'updateRule');
  if (reqCtx !== undefined) {
    if (uRule === null) {
      throw new ForbiddenError();
    }
    if (uRule.trim() !== '' && !evaluateRuleOnData(uRule, existing as Record<string, unknown>, reqCtx)) {
      throw new ForbiddenError();
    }
    // A rule evaluated on the OLD record does not authorize changing its
    // owner. End users may send an unchanged userId for compatibility, but
    // transferring ownership is reserved for admin/service (undefined ctx).
    if (meta.type !== 'auth' && hasUserIdOwnerRule(meta) &&
        data.userId !== undefined && data.userId !== existing.userId) {
      throw new ForbiddenError('Record userId cannot be changed by an end user');
    }
    // Backend-managed fields are function/admin-owned — reject end-user
    // attempts to move them (audit: forging missions.generalStatus).
    for (const [key, value] of Object.entries(data)) {
      const field = fmap.get(key);
      if (field?.options?.backendManaged && value !== undefined && value !== null) {
        throw new ForbiddenError(`Field '${key}' is managed by the backend and cannot be changed by an end user`);
      }
    }
  }

  // ── Ops-21: cek versi DI DALAM write lock, sehingga tidak ada penulis lain
  //    yang bisa menyela antara pengecekan dan UPDATE. Setelah cek izin:
  //    pemanggil tanpa izin tetap mendapat 403, bukan petunjuk versi. ──
  assertRecordVersion(existing, expectedUpdated);

  // ── Audit #18: relasi yang di-repoint harus resolve ke record milik user
  //    yang sama (nilai null dibiarkan — mengosongkan relasi sah). ──
  assertRelationsResolvable(db, collection, data, fmap, reqCtx);
  const cashflow = cashflowRules(db, meta);
  assertCashflowRecord(db, cashflow, { ...existing, ...data });
  assertCashflowReparent(db, cashflow, existing, { ...existing, ...data });
  assertCashflowTargetUpdate(db, meta, id, existing, { ...existing, ...data });

  // ── M14: simpan file baru yang di-upload via multipart & hapus yang diganti ──
  // data di sini bisa mengandung nama file tersimpan (dari multipartToRecordData)
  // atau file lama yang tetap dipakai — cleanupReplacedFiles membandingkan.

  // Validasi & bangun SET clause
  const setClauses: string[] = ['"updated" = ?'];
  const params: unknown[] = [nextUpdated(existing.updated)];

  const now = new Date().toISOString();

  // B1: autodate dengan onUpdate → perbarui otomatis
  for (const field of meta.fields) {
    if (field.type === 'autodate' && field.options?.onUpdate) {
      setClauses.push(`"${field.name}" = ?`);
      params.push(now);
    }
  }

  const isAuth = meta.type === 'auth';
  if (isAuth && data.password !== undefined) {
    const pwd = data.password;
    if (typeof pwd === 'string' && pwd.length > 0) {
      const pwdErr = validatePasswordStrength(pwd);
      if (pwdErr) throw new Error(pwdErr);
      setClauses.push('"password_hash" = ?');
      params.push(passwordHashFor(hashes, 'password', pwd));
    }
  }

  for (const [key, value] of Object.entries(data)) {
    if (isAuth && (key === 'password' || key === 'passwordConfirm')) continue;
    const field = fmap.get(key);
    if (!field) {
      throw new Error(`Field '${key}' does not exist in collection '${collection}'`);
    }
    // B1: autodate dikelola sistem — abaikan nilai dari user
    if (field.type === 'autodate') continue;

    const err = validateValue(field, value);
    if (err) throw new Error(err);

    setClauses.push(`"${key}" = ?`);
    params.push(serializeValue(field, value, hashes));
  }

  // ── M14: hapus file lama yang DIGANTI (sebelum UPDATE — kalau UPDATE gagal,
  // file sudah hilang... jadi urutan aman: UPDATE dulu, baru hapus file) ──
  // Catatan arsitektur: cleanup dilakukan oleh API layer setelah sukses
  // (lihat publicRoutes) karena core tidak tahu projectId.

  params.push(id);
  const sql = `UPDATE "${collection}" SET ${setClauses.join(', ')} WHERE id = ?`;
  try {
    db.prepare(sql).run(...(params as never[]));
  } catch (err) {
    translateConstraintError(err, meta, data as Record<string, unknown>);
  }

  return getRecord(db, collection, id);
}

// ─── DELETE ──────────────────────────────────────────────────────────────────

// D3: Error khusus saat penghapusan ditolak oleh restrict
export class RestrictError extends Error {
  constructor(
    public referencingCollection: string,
    public referencingField: string,
    public count: number
  ) {
    super(
      `Tidak bisa menghapus: masih ada ${count} record di '${referencingCollection}.${referencingField}' yang merujuk (restrict)`
    );
    this.name = 'RestrictError';
  }
}

// Mencari semua field relation di SEMUA collection yang menunjuk ke
// collection tertentu. Ini kebalikan arah relasi: bukan "record ini menunjuk
// ke mana", melainkan "siapa yang menunjuk ke sini".
interface ReferencingField {
  collection: string;
  field: FieldDefinition;
}

function findReferencingFields(db: DatabaseSync, targetCollection: string): ReferencingField[] {
  const result: ReferencingField[] = [];
  for (const meta of listCollections(db)) {
    for (const field of meta.fields) {
      if (field.type === 'relation' && field.options?.collectionId === targetCollection) {
        result.push({ collection: meta.name, field });
      }
    }
  }
  return result;
}

// Helper: normalisasi nilai multi jadi array (untuk cek referensi)
function idsOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((x): x is string => typeof x === 'string');
  if (typeof value === 'string' && value.startsWith('[')) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      return [];
    }
  }
  return [];
}

export function deleteRecord(
  db: DatabaseSync,
  collection: string,
  id: string,
  reqCtx?: RequestContext,
  /** AUD-6-03: collector opsional — diisi snapshot semua record yang ikut
   *  ter-cascade-delete (post-order). Pemanggil (routes/$db) memakainya
   *  untuk fan-out realtime/trigger/webhook + file cleanup anak. */
  cascaded?: { collection: string; record: Record<string, unknown> }[]
): boolean {
  const pending: { collection: string; record: Record<string, unknown> }[] = [];
  const deleted = withCashflowWriteLock(db, () => deleteRecordInternal(db, collection, id, reqCtx, pending));
  if (deleted && cascaded) cascaded.push(...pending);
  return deleted;
}

function deleteRecordInternal(
  db: DatabaseSync,
  collection: string,
  id: string,
  reqCtx?: RequestContext,
  cascaded?: { collection: string; record: Record<string, unknown> }[]
): boolean {
  const meta = mustGetCollection(db, collection);
  assertNotView(meta); // M16a: view read-only

  // ── M11: deleteRule — hanya END USER; record harus ada & lolos rule ──
  const record = getRecordRaw(db, meta, collection, id);
  if (!record) return false;

  const dRule = ruleFor(meta, 'deleteRule');
  if (reqCtx !== undefined) {
    if (dRule === null) {
      throw new ForbiddenError();
    }
    if (dRule.trim() !== '' && !evaluateRuleOnData(dRule, record as Record<string, unknown>, reqCtx)) {
      throw new ForbiddenError();
    }
  }

  // ── D3: Tangani record lain yang merujuk ke record ini ──
  // Semua dibungkus SATU transaksi: kalau ada restrict yang melarang,
  // tidak ada SATUPUN perubahan yang terjadi (atomik — M07!).
  //
  // AUD-6-03: cascade kini REKURSIF — dulu hanya 1 level (grandchild yang
  // merujuk child ter-cascade tetap hidup dengan relasi menggantung).
  // Anak yang ter-cascade juga dikumpulkan (snapshot penuh, ter-deserialize)
  // ke `cascaded` supaya pemanggil (routes / $db) bisa men-fan-out realtime,
  // trigger, webhook, DAN menghapus file-nya — dulu anak hilang diam-diam
  // tanpa event dan filenya jadi orphan.
  const cascadedOut = cascaded ?? [];
  const visited = new Set<string>([`${collection}:${id}`]);
  const referencingFields = findReferencingFields(db, collection);

  cascadeDeleteReferences(db, collection, id, referencingFields, visited, cascadedOut, 0);

  // Setelah semua rujukan ditangani, baru hapus record aslinya.
  const result = db.prepare(`DELETE FROM "${collection}" WHERE id = ?`).run(id);
  return result.changes > 0;
}

/** Batas kedalaman cascade — rantai relasi normal jauh di bawah ini; nilai
 *  lebih besar menandakan siklus yang lolos guard visited → gagal aman. */
const MAX_CASCADE_DEPTH = 50;

/**
 * AUD-6-03: proses SEMUA record yang merujuk `id` di `collection`, rekursif
 * untuk strategi cascade. Dipanggil DALAM transaksi deleteRecord.
 * Urutan `out`: post-order (subtree anak lebih dulu) — fan-out pemanggil
 * tetap mengirim record top-level lebih dulu, lalu entry `out`.
 */
function cascadeDeleteReferences(
  db: DatabaseSync,
  collection: string,
  id: string,
  referencingFields: ReferencingField[],
  visited: Set<string>,
  out: { collection: string; record: Record<string, unknown> }[],
  depth: number
): void {
  if (depth > MAX_CASCADE_DEPTH) {
    throw new Error(`Cascade delete exceeded depth ${MAX_CASCADE_DEPTH} (possible relation cycle)`);
  }

  for (const { collection: refCol, field } of referencingFields) {
    const strategy = field.options?.cascadeDelete ?? 'setNull';
    const isMulti = (field.options?.maxSelect ?? 1) > 1;

    // Ambil semua record di collection perujuk (kita periksa satu per satu
    // apakah merujuk ke id yang mau dihapus)
    const rows = db
      .prepare(`SELECT id, "${field.name}" AS refval FROM "${refCol}"`)
      .all() as { id: string; refval: unknown }[];

    for (const row of rows) {
      let refers = false;
      if (isMulti) {
        refers = idsOf(row.refval).includes(id);
      } else {
        refers = row.refval === id;
      }
      if (!refers) continue;

      // Record ini merujuk ke yang mau dihapus → terapkan strategi
      if (refers && cashflowRules(db, getCollectionByName(db, refCol)!).some(rule => rule.relation.name === field.name) &&
          !['restrict', 'cascade', 'setNull'].includes(String(strategy))) {
        throw new Error(`Cashflow integrity rejects unsupported cascadeDelete '${String(strategy)}' on ${refCol}.${field.name}`);
      }
      if (strategy === 'restrict') {
        // Hitung berapa banyak yang merujuk (untuk pesan error)
        const count = rows.filter((r) =>
          isMulti ? idsOf(r.refval).includes(id) : r.refval === id
        ).length;
        throw new RestrictError(refCol, field.name, count);
      }

      if (strategy === 'cascade') {
        // AUD-6-03: snapshot anak SEBELUM dihapus (payload event + anti-cycle)
        const childKey = `${refCol}:${row.id}`;
        if (visited.has(childKey)) continue; // cycle guard
        visited.add(childKey);
        const childMeta = getCollectionByName(db, refCol);
        const childRow = db
          .prepare(`SELECT * FROM "${refCol}" WHERE id = ?`)
          .get(row.id) as Record<string, unknown> | undefined;
        if (!childRow) continue;

        // Rekursif dulu: tangani grandchildren anak ini SEBELUM menghapusnya
        cascadeDeleteReferences(db, refCol, row.id, findReferencingFields(db, refCol), visited, out, depth + 1);

        db.prepare(`DELETE FROM "${refCol}" WHERE id = ?`).run(row.id);
        out.push({
          collection: refCol,
          record: (childMeta ? deserializeRow(childMeta, childRow) : childRow) as Record<string, unknown>,
        });
        continue;
      }

      if (strategy === 'setNull') {
        const refMeta = getCollectionByName(db, refCol);
        if (refMeta && cashflowRules(db, refMeta).some(rule => rule.relation.name === field.name)) {
          throw new Error('Cashflow integrity forbids clearing a referenced relation');
        }
        if (isMulti) {
          // Multi: hapus HANYA id ini dari array, sisakan yang lain
          const remaining = idsOf(row.refval).filter((x) => x !== id);
          db.prepare(`UPDATE "${refCol}" SET "${field.name}" = ? WHERE id = ?`).run(
            JSON.stringify(remaining),
            row.id
          );
        } else {
          // Single: kosongkan field relasinya
          db.prepare(`UPDATE "${refCol}" SET "${field.name}" = NULL WHERE id = ?`).run(row.id);
        }
      }
    }
  }
}

// ─── LIST (dengan filter M04 + sort + pagination) ───────────────────────────

export function listRecords(
  db: DatabaseSync,
  collection: string,
  options: ListOptions = {}
): ListResult {
  const meta = mustGetCollection(db, collection);

  // NaN (mis. ?page=abc lewat parseInt) / pecahan / ≤0 → default, bukan
  // diteruskan ke LIMIT/OFFSET (dulu: 400 "datatype mismatch").
  const page = positiveInt(options.page, 1);
  const perPage = Math.min(500, positiveInt(options.perPage, 20));

  // ── WHERE dari filter (memakai query parser M04!) ──
  let whereParts: string[] = [];
  const params: unknown[] = [];

  // ── M11: listRule — rule jadi WHERE TAMBAHAN sebelum filter user ──
  // Urutan penting: rule dulu (keamanan), filter user belakangan.
  // Hanya END USER (reqCtx !== undefined) — admin bypass.
  const lRule = ruleFor(meta, 'listRule');
  if (options.reqCtx !== undefined) {
    if (lRule === null) {
      // End user + admin-only → tidak ada baris sama sekali
      return { page, perPage, totalItems: 0, totalPages: 1, items: [] };
    }
    if (lRule.trim() !== '') {
      const decided = decideRule(lRule, options.reqCtx, meta.fields);
      if (decided.mode === 'filter' && decided.sql) {
        whereParts.push(`(${decided.sql})`);
        params.push(...(decided.params ?? []));
      }
      // mode 'public' tidak menambah apa-apa
    }
  }

  if (options.filter && options.filter.trim().length > 0) {
    const { where, params: filterParams } = filterToSql(options.filter, meta.fields, options.reqCtx);
    whereParts.push(`(${where})`);
    params.push(...filterParams);
  }

  const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';

  // ── M17b: full-text search (FTS5) ──
  // Hanya aktif kalau collection punya field options.fulltext (ada FTS table).
  // search user di-sanitasi (quote per token + prefix terakhir).
  const fromClause = `"${collection}"`;
  const searchParams: unknown[] = [];
  const ftsCols = meta.type === 'base' ? ftsFields(meta) : null;
  if (options.search && options.search.trim() !== '' && ftsCols) {
    const ftsQuery = sanitizeFtsQuery(options.search);
    if (ftsQuery === '') {
      // search kosong setelah sanitasi → hasil kosong (konsisten filter tak cocok)
      return { page, perPage, totalItems: 0, totalPages: 1, items: [] };
    }
    // Subquery, BUKAN JOIN: tabel FTS punya kolom bernama sama dengan field
    // fulltext ("title"), jadi JOIN membuat filter/rule/sort `"title"` menjadi
    // "ambiguous column name". Dengan IN (...) kolom FTS tidak masuk scope luar.
    const fts = ftsTableName(collection);
    whereParts.push(`"${collection}"."id" IN (SELECT "record_id" FROM "${fts}" WHERE "${fts}" MATCH ?)`);
    searchParams.push(ftsQuery);
  }
  const whereSqlFts = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';

  // ── ORDER BY dari sort ──
  // M16a: view tidak menjamin punya kolom created — deteksi dari fields meta
  // (fields view = kolom hasil SELECT; field sistem 'created' hanya ada
  // kalau query-nya memilihnya). buildOrderBy validasi terhadap fields+sys.
  const isView = meta.type === 'view';
  const hasCreated = !isView || meta.fields.some((f) => f.name === 'created');
  let orderSql = hasCreated ? 'ORDER BY "created" DESC' : '';
  if (options.sort && options.sort.trim().length > 0) {
    orderSql = 'ORDER BY ' + buildOrderBy(options.sort, meta);
  }

  // ── Hitung total (untuk pagination) ──
  // M17b: pakai whereSqlFts (sudah termasuk subquery MATCH)
  // URUTAN PARAM: params dulu (rule/filter — whereParts awal), search belakangan
  // (MATCH push dilakukan SETELAH rule/filter pada whereParts).
  const countRow = db
    .prepare(`SELECT COUNT(*) AS n FROM ${fromClause} ${whereSqlFts}`)
    .get(...([...params, ...searchParams] as never[])) as { n: number };
  const totalItems = countRow.n;
  const totalPages = Math.max(1, Math.ceil(totalItems / perPage));

  // ── Ambil halaman yang diminta ──
  // Field yang tidak diminta tidak dibaca sama sekali, jadi field yang besar
  // (json, text) tidak di-parse lalu dikirim percuma.
  const columnsSql = selectedColumns(options.fields, options.expand, meta)
    .map((name) => `"${collection}".${name}`)
    .join(', ');
  const offset = (page - 1) * perPage;
  const rows = db
    .prepare(`SELECT ${columnsSql} FROM ${fromClause} ${whereSqlFts} ${orderSql} LIMIT ? OFFSET ?`)
    .all(...([...params, ...searchParams, perPage, offset] as never[])) as Record<string, unknown>[];

  // ── M19: expand relasi (D2/D6) ──
  // expandRecords() memakai batch loading (1 query per level, bukan N+1),
  // jadi dipanggil SEKALI pada seluruh halaman — bukan per record.
  // Dijalankan setelah deserialize agar field multi-relation sudah berupa
  // array, bukan string JSON mentah.
  let items = rows.map((r) => deserializeRow(meta, r));
  if (options.expand && options.expand.trim() !== '') {
    // AUD-2-02: reqCtx diteruskan — viewRule collection target dievaluasi
    items = expandRecords(db, items, meta, options.expand.trim(), undefined, 0, options.reqCtx);
  }

  return {
    page,
    perPage,
    totalItems,
    totalPages,
    items,
  };
}

// ─── Helper: 'title,updated' → kolom SELECT ─────────────────────────────────
// Nama divalidasi terhadap skema (tidak bisa disisipi SQL). Tanpa `fields`,
// semua kolom.

function selectedColumns(
  fields: string | undefined,
  expand: string | undefined,
  meta: CollectionMeta
): string[] {
  const names = (fields ?? '').split(',').map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) return ['*'];
  const isView = meta.type === 'view';
  const valid = new Set(meta.fields.map((f) => f.name));
  if (!isView) for (const name of ['id', 'created', 'updated']) valid.add(name);
  for (const name of names) {
    if (!valid.has(name)) {
      throw new Error(`Field '${name}' does not exist in collection '${meta.name}'`);
    }
  }
  // Relasi yang di-expand dibaca dari kolomnya sendiri.
  const relation = expand?.trim().split('.')[0];
  const wanted = new Set(valid.has('id') ? ['id', ...names] : names);
  if (relation && valid.has(relation)) wanted.add(relation);
  return [...wanted].map((name) => `"${name}"`);
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

// ─── Helper: parse sort string → ORDER BY ────────────────────────────────────
// '-streak,+created' → '"streak" DESC, "created" ASC'
// Nama field divalidasi terhadap skema (tidak bisa disisipi SQL!)

function buildOrderBy(sort: string, meta: CollectionMeta): string {
  // M16a: view hanya punya kolom hasil SELECT (tanpa field sistem otomatis)
  const validNames =
    meta.type === 'view'
      ? new Set(meta.fields.map((f) => f.name))
      : new Set([...meta.fields.map((f) => f.name), 'id', 'created', 'updated']);

  const parts = sort.split(',').map((part) => {
    const trimmed = part.trim();
    let direction = 'ASC';
    let name = trimmed;

    if (trimmed.startsWith('-')) {
      direction = 'DESC';
      name = trimmed.slice(1);
    } else if (trimmed.startsWith('+')) {
      name = trimmed.slice(1);
    }

    if (!validNames.has(name)) {
      throw new Error(`Sort field '${name}' does not exist in collection '${meta.name}'`);
    }
    return `"${name}" ${direction}`;
  });

  return parts.join(', ');
}
