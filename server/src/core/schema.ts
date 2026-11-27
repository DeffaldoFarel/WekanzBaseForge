// ============================================================================
// M03: SCHEMA MANAGER — jantung meta-tables
//
// Di sinilah "skema sebagai data" menjadi nyata:
//   1. Definisi collection disimpan sebagai BARIS di tabel _collections
//   2. Kita membaca baris itu → men-generate SQL CREATE TABLE
//   3. Tabel asli terbentuk — tanpa ada yang menulis SQL dengan tangan
//
// Ini persis cara PocketBase bekerja. Setelah file ini, kamu tidak akan
// pernah melihat "CREATE TABLE" dengan cara yang sama lagi.
// ============================================================================

import { DatabaseSync } from 'node:sqlite';
import { generateId } from './router.js';
import { CollectionRules, DEFAULT_RULES, validateRuleFields, collectRuleFieldNames } from './rules.js';
import { createFts, dropFts, ftsTableName } from './fts.js';
import { assertCashflowDataAffectedBy, cashflowRules, assertCashflowOptionsPreserved, assertCashflowRecord, withCashflowWriteLock } from './cashflowIntegrity.js';
import {
  FieldDefinition,
  fieldToSql,
  isValidName,
  isSystemName,
  isReservedFieldName,
  findDuplicateName,
} from './fieldTypes.js';

// ─── Tipe data meta ──────────────────────────────────────────────────────────

export interface CollectionDefinition {
  name: string;
  type?: 'base' | 'view' | 'auth';
  fields: FieldDefinition[];
  indexes?: IndexDefinition[];
  rules?: Partial<CollectionRules>; // M11: opsional, default semua null (admin-only)
}

// Definisi index — M06
export interface IndexDefinition {
  name: string;
  fields: string[]; // nama kolom yang di-index (bisa >1 = composite)
  unique?: boolean; // apakah UNIQUE index
}

export interface CollectionMeta {
  id: string;
  name: string;
  fields: FieldDefinition[];
  indexes: IndexDefinition[];
  rules: CollectionRules; // M11: API rules per collection
  type: 'base' | 'view' | 'auth'; // M16a: base = tabel fisik; view = SQL view read-only; auth = user auth collection
  viewQuery: string | null; // M16a: SELECT statement (hanya untuk type=view)
  created: string;
  updated: string;
  /** Migration count read in the same SQLite snapshot as this metadata. */
  schemaVersion?: number;
}

interface CollectionRow {
  id: string;
  name: string;
  fields: string; // JSON string di DB
  indexes: string; // JSON string di DB — M06
  rules: string | null; // JSON string di DB — M11 (null = belum ada kolomnya di DB lama)
  type: string | null; // M16a: 'base' | 'view' (null = base, kompatibel DB lama)
  viewQuery: string | null; // M16a
  created: string;
  updated: string;
  schemaVersion: number;
}

// ─── Inisialisasi tabel meta ─────────────────────────────────────────────────
// _collections = "database di dalam database".
// Diawali underscore: konvensi PocketBase untuk tabel sistem.

export function initSchemaTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _collections (
      id      TEXT PRIMARY KEY,
      name    TEXT UNIQUE NOT NULL,
      fields  TEXT NOT NULL DEFAULT '[]',
      indexes TEXT NOT NULL DEFAULT '[]',
      created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `);

  // Migrasi ringan: kalau tabel _collections lama belum punya kolom
  // indexes, tambahkan (ALTER TABLE). Ini pelajaran kecil migrasi skema!
  const cols = db.prepare(`PRAGMA table_info(_collections)`).all() as { name: string }[];
  if (!cols.some((c) => c.name === 'indexes')) {
    db.exec(`ALTER TABLE _collections ADD COLUMN indexes TEXT NOT NULL DEFAULT '[]'`);
  }

  // M11: kolom rules (JSON dengan 5 rule per collection)
  if (!cols.some((c) => c.name === 'rules')) {
    db.exec(`ALTER TABLE _collections ADD COLUMN rules TEXT`); // NULL = semua rule null (admin-only default)
  }

  // M16a: kolom type + viewQuery (view collections)
  if (!cols.some((c) => c.name === 'type')) {
    db.exec(`ALTER TABLE _collections ADD COLUMN type TEXT NOT NULL DEFAULT 'base'`);
  }
  if (!cols.some((c) => c.name.toLowerCase() === 'viewquery')) {
    db.exec(`ALTER TABLE _collections ADD COLUMN viewQuery TEXT`);
  }

  // ── D5: tabel _migrations — mencatat setiap perubahan skema ──
  // Schema-as-data (M03) sekarang juga punya HISTORY-as-data.
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id         TEXT PRIMARY KEY,
      collection TEXT NOT NULL,
      action     TEXT NOT NULL,
      changes    TEXT NOT NULL DEFAULT '{}',
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `);
}

// ─── D5: Migration recording ─────────────────────────────────────────────────

export type MigrationAction = 'create' | 'add_column' | 'rebuild' | 'drop' | 'update_rules';

export interface MigrationRecord {
  id: string;
  collection: string;
  action: MigrationAction;
  changes: Record<string, unknown>;
  applied_at: string;
}

// Mencatat satu perubahan skema ke _migrations.
// Dipanggil otomatis oleh defineCollection, updateCollection,
// rebuildCollection, dan deleteCollection.
function recordMigration(
  db: DatabaseSync,
  collection: string,
  action: MigrationAction,
  changes: Record<string, unknown>
): void {
  db.prepare(
    'INSERT INTO _migrations (id, collection, action, changes) VALUES (?, ?, ?, ?)'
  ).run(generateId(), collection, action, JSON.stringify(changes));
}

// Membaca history migrasi (urut waktu, terbaru terakhir).
// Kalau collectionName diisi, hanya migrasi untuk collection itu.
export function getMigrations(db: DatabaseSync, collectionName?: string): MigrationRecord[] {
  const sql = collectionName
    ? 'SELECT * FROM _migrations WHERE collection = ? ORDER BY applied_at ASC'
    : 'SELECT * FROM _migrations ORDER BY applied_at ASC';
  const rows = (collectionName
    ? db.prepare(sql).all(collectionName)
    : db.prepare(sql).all()) as unknown as {
    id: string;
    collection: string;
    action: MigrationAction;
    changes: string;
    applied_at: string;
  }[];

  return rows.map((r) => ({
    id: r.id,
    collection: r.collection,
    action: r.action,
    changes: JSON.parse(r.changes) as Record<string, unknown>,
    applied_at: r.applied_at,
  }));
}

// Versi skema sebuah collection = berapa kali ia berubah
export function getSchemaVersion(db: DatabaseSync, collectionName: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM _migrations WHERE collection = ?')
    .get(collectionName) as { n: number };
  return row.n;
}

function hasCashflowMarker(fields: FieldDefinition[]): boolean {
  return fields.some(field => field.options &&
    Object.prototype.hasOwnProperty.call(field.options, 'cashflowIntegrity'));
}

function cashflowTargetNames(db: DatabaseSync): Set<string> {
  const targets = new Set<string>();
  for (const source of listCollections(db)) {
    for (const field of source.fields) {
      const marker = field.options && Object.prototype.hasOwnProperty.call(field.options, 'cashflowIntegrity');
      if (marker && typeof field.options?.collectionId === 'string') targets.add(field.options.collectionId);
    }
  }
  return targets;
}

/** Called under the project write lock, before schema or constraint changes. */
function checkSchemaVersion(
  db: DatabaseSync,
  existing: CollectionMeta,
  edit: { fields: FieldDefinition[]; expectedSchemaVersion?: number },
): void {
  const supplied = Object.prototype.hasOwnProperty.call(edit, 'expectedSchemaVersion');
  const expected = edit.expectedSchemaVersion;
  if (supplied && (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0 || expected !== existing.schemaVersion)) {
    throw new Error('Stale schema version conflict; reload collection before editing');
  }
  // A source or target schema edit is versioned, but valid metadata is
  // revalidated against the complete candidate before the write commits.
  if (hasCashflowMarker(existing.fields) || hasCashflowMarker(edit.fields) || cashflowTargetNames(db).has(existing.name)) {
    if (!supplied || expected !== existing.schemaVersion) throw new Error('Schema version required for schema edit');
  }

}

// ─── SQL GENERATOR — bagian paling ajaib ─────────────────────────────────────
// Menerjemahkan definisi collection menjadi CREATE TABLE lengkap.
// Perhatikan: fungsi ini TIDAK menyentuh database — ia murni
// data → string SQL. Fungsi murni seperti ini mudah di-test!

export function generateCreateTableSql(def: CollectionDefinition): string {
  const isAuth = def.type === 'auth';
  // Kolom SISTEM — selalu ada, seperti PocketBase (id/created/updated)
  const systemColumns = [
    '"id" TEXT PRIMARY KEY',
    ...(isAuth ? ['"password_hash" TEXT NOT NULL'] : []),
    `"created" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
    `"updated" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
  ];

  // Kolom USER — dari definisi fields
  const userColumns = def.fields.map(fieldToSql);

  const allColumns = [...systemColumns, ...userColumns].join(',\n  ');

  return `CREATE TABLE "${def.name}" (\n  ${allColumns}\n);`;
}

// ─── Index SQL generator — M06 ───────────────────────────────────────────────
// Membuat CREATE INDEX untuk satu definisi index.
// Nama index & kolom divalidasi (sama seperti field — tidak bisa via binding!)

export function generateCreateIndexSql(
  collectionName: string,
  index: IndexDefinition,
  validFields: FieldDefinition[]
): string {
  const validNames = new Set([...validFields.map((f) => f.name), 'id', 'created', 'updated']);

  if (!isValidName(index.name)) {
    throw new Error(`Invalid index name: '${index.name}'`);
  }
  if (index.fields.length === 0) {
    throw new Error(`Index '${index.name}' must have at least 1 field`);
  }

  for (const fieldName of index.fields) {
    if (!validNames.has(fieldName)) {
      throw new Error(
        `Index '${index.name}' references field '${fieldName}' which does not exist in collection '${collectionName}'`
      );
    }
  }

  const cols = index.fields.map((f) => `"${f}"`).join(', ');
  const uniqueStr = index.unique ? 'UNIQUE ' : '';
  return `CREATE ${uniqueStr}INDEX IF NOT EXISTS "${index.name}" ON "${collectionName}" (${cols});`;
}

// ─── Unique index generator — D1 ─────────────────────────────────────────────
// Untuk setiap field dengan unique: true, kita buat UNIQUE INDEX.
// SQLite yang menegakkan keunikan secara atomik — tidak bisa dilewati
// race condition (lihat D1 docs: validasi di kode saja tidak cukup).

export function generateUniqueIndexSql(
  collectionName: string,
  field: FieldDefinition
): string {
  if (!isValidName(field.name)) {
    throw new Error(`Invalid field name for unique index: '${field.name}'`);
  }
  const indexName = `idx_${collectionName}_${field.name}_unique`;
  return `CREATE UNIQUE INDEX IF NOT EXISTS "${indexName}" ON "${collectionName}" ("${field.name}");`;
}

// ─── CRUD untuk collections (meta-level) ─────────────────────────────────────

/**
 * Ops-4 (B1): validasi kunci tingkat teratas body collection.
 *
 * Kenapa perlu: `POST /collections` dulu menerima rule yang dikirim FLAT
 * (`{ name, fields, listRule }`) dan membalas **201** sementara seluruh rule
 * tersimpan `null` → `decideRule` jatuh ke mode admin → end-user tidak bisa
 * mengakses datanya sama sekali. Terjadi nyata saat provisioning 21 collection
 * WekanzDashboard (2026-09-18): semua collection "sukses" dibuat tetapi tidak
 * satu pun berguna, dan tidak ada tanda apa pun.
 *
 * Server sudah ketat untuk field RECORD yang tak dikenal
 * ("Field 'updatedAt' does not exist in collection ..."); ini membawa
 * konsistensi yang sama ke jalur schema.
 *
 * @returns pesan error, atau null bila body bersih.
 */
export function validateCollectionBody(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'request body must be an object';
  }

  const allowed = new Set(['name', 'type', 'fields', 'indexes', 'rules', 'viewQuery', 'expectedSchemaVersion']);
  const ruleKeys = new Set([
    'listRule',
    'viewRule',
    'createRule',
    'updateRule',
    'deleteRule',
  ]);

  for (const key of Object.keys(body as Record<string, unknown>)) {
    if (allowed.has(key)) continue;

    // Kesalahan yang BENAR-BENAR terjadi: rule dikirim flat. Beri pesan yang
    // menuntun ke bentuk benar, bukan sekadar "unknown field".
    if (ruleKeys.has(key)) {
      return `unknown field '${key}' at top level — did you mean rules.${key}?`;
    }
    return `unknown field '${key}' in collection body (allowed: ${[...allowed].join(', ')})`;
  }

  return null;
}

/**
 * Ops-4 (B3): buat B-Tree index untuk setiap kolom yang direferensikan rule.
 *
 * Alasan ada: `listRule` seperti `userId = @request.auth.id` menjadi
 * `WHERE userId = ?` pada SETIAP pembacaan (`records.ts`), tetapi tidak pernah
 * ada index yang dibuat untuknya. Terukur pada project WekanzDashboard:
 * `EXPLAIN QUERY PLAN` menjawab `SCAN investments` di seluruh 21 collection
 * (hanya 3 index non-sistem yang ada, semuanya milik tabel auth internal).
 *
 * Aman secara semantik: index tidak mengubah hasil query, hanya rencana
 * eksekusinya. `IF NOT EXISTS` membuat pemanggilan berulang idempoten.
 *
 * Akhiran `_rule` menandai index ini lahir otomatis, sehingga bisa dibedakan
 * dari index buatan pengguna (yang tidak pernah disentuh fungsi ini).
 */
function createRuleIndexes(
  db: DatabaseSync,
  collectionName: string,
  rules: Partial<CollectionRules> | undefined,
  fields: FieldDefinition[],
  userIndexes: IndexDefinition[]
): void {
  const ruleFields = collectRuleFieldNames(rules, fields);
  if (ruleFields.length === 0) return;

  // Jangan duplikasi kolom yang SUDAH punya index buatan pengguna sebagai
  // kolom pertama — index tersebut sudah melayani predikat kesetaraan.
  const alreadyIndexed = new Set(
    userIndexes.map((ix) => ix.fields?.[0]).filter((f): f is string => typeof f === 'string')
  );
  // Field unique juga sudah punya UNIQUE INDEX sendiri.
  for (const f of fields) {
    if (f.unique) alreadyIndexed.add(f.name);
  }

  for (const fieldName of ruleFields) {
    if (alreadyIndexed.has(fieldName)) continue;
    db.exec(
      `CREATE INDEX IF NOT EXISTS "idx_${collectionName}_${fieldName}_rule" ` +
        `ON "${collectionName}" ("${fieldName}");`
    );
  }
}

export function defineCollection(
  db: DatabaseSync,
  def: CollectionDefinition
): CollectionMeta {
  return withCashflowWriteLock(db, () => defineCollectionLocked(db, def));
}

function defineCollectionLocked(
  db: DatabaseSync,
  def: CollectionDefinition
): CollectionMeta {
  // ── Validasi nama collection ──
  if (!isValidName(def.name)) {
    throw new Error(
      `Invalid collection name: '${def.name}' (hanya a-z, 0-9, _, diawali huruf)`
    );
  }
  if (isSystemName(def.name)) {
    throw new Error(`Collection name '${def.name}' is reserved (underscore = sistem)`);
  }

  // ── Cek duplikat ──
  const existing = getCollectionByName(db, def.name);
  if (existing) {
    throw new Error(`Collection '${def.name}' already exists`);
  }

  // ── Validasi semua field ──
  const isAuth = def.type === 'auth';
  const fieldsToUse = [...def.fields];
  if (isAuth) {
    if (!fieldsToUse.some((f) => f.name === 'email')) {
      fieldsToUse.unshift({ name: 'email', type: 'email', required: true });
    }
    if (!fieldsToUse.some((f) => f.name === 'verified')) {
      fieldsToUse.push({ name: 'verified', type: 'bool', required: false });
    }
  }

  for (const field of fieldsToUse) {
    if (!isValidName(field.name)) {
      throw new Error(`Invalid field name: '${field.name}'`);
    }
    // M21: case-insensitive — SQLite menganggap 'ID' dan 'id' kolom yang sama,
    // jadi menolak hanya huruf kecil akan meloloskan 'ID' lalu gagal jadi 500.
    if (isReservedFieldName(field.name) || field.name.toLowerCase() === 'password_hash') {
      throw new Error(`Field name '${field.name}' is reserved (field sistem)`);
    }
  }

  // M21 (B3): duplikat dideteksi SEBELUM SQL dibangun. Tanpa ini SQLite yang
  // menolak ("duplicate column name") dan errornya keluar sebagai 500 —
  // menyalahkan server untuk kesalahan input klien.
  const dupField = findDuplicateName(fieldsToUse.map((f) => f.name));
  if (dupField) {
    throw new Error(
      `Duplicate field name: '${dupField.second}' bentrok dengan '${dupField.first}' ` +
        `(nama kolom SQLite tidak membedakan huruf besar/kecil)`
    );
  }

  // Validate opted-in metadata before inserting collection metadata or SQL.
  if (fieldsToUse.some(field => field.options && Object.prototype.hasOwnProperty.call(field.options, 'cashflowIntegrity'))) {
    cashflowRules(db, {
      id: '', name: def.name, fields: fieldsToUse, indexes: def.indexes ?? [],
      rules: { ...DEFAULT_RULES, ...(def.rules ?? {}) }, type: def.type ?? 'base',
      viewQuery: null, created: '', updated: '',
    });
  }

  // ── Simpan definisi ke META table ──
  // Inilah "schema as data": skema disimpan sebagai BARIS DATA.
  const id = generateId();
  const indexes = def.indexes ?? [];
  const rules: CollectionRules = { ...DEFAULT_RULES, ...(def.rules ?? {}) };
  // M11: validasi field rule terhadap skema (typo rule tidak boleh diam)
  for (const [key, rule] of Object.entries(rules)) {
    if (typeof rule === 'string' && rule.trim() !== '') {
      const err = validateRuleFields(rule, fieldsToUse);
      if (err) throw new Error(`${key}: ${err}`);
    }
  }
  db.prepare(
    'INSERT INTO _collections (id, name, fields, indexes, rules, type, viewQuery) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(id, def.name, JSON.stringify(fieldsToUse), JSON.stringify(indexes), JSON.stringify(rules), def.type ?? 'base', null);

  // ── Generate & eksekusi CREATE TABLE untuk tabel ASLI ──
  const sql = generateCreateTableSql({ ...def, fields: fieldsToUse });
  db.exec(sql);

  // ── Buat UNIQUE INDEX untuk field unique (D1) ──
  for (const field of fieldsToUse) {
    if (field.unique) {
      db.exec(generateUniqueIndexSql(def.name, field));
    }
  }

  if (isAuth) {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS "idx_${def.name}_email" ON "${def.name}" ("email");`);
  }

  // ── M17b: FTS5 index untuk field dengan options.fulltext ──
  const ftsFields = def.fields.filter((f) => f.options?.fulltext === true).map((f) => f.name);
  if (ftsFields.length > 0) {
    createFts(db, def.name, ftsFields);
  }

  // ── Buat index yang didefinisikan (M06) ──
  for (const index of indexes) {
    const indexSql = generateCreateIndexSql(def.name, index, def.fields);
    db.exec(indexSql);
  }

  // ── Ops-4 (B3): index otomatis untuk kolom yang dipakai rule ──
  createRuleIndexes(db, def.name, rules, fieldsToUse, indexes);

  // ── D5: catat migrasi ──
  recordMigration(db, def.name, 'create', { fields: def.fields, indexes });

  // A source collection can protect a target that already exists. Advance the
  // target revision in this same outer transaction before exposing the result.
  if (hasCashflowMarker(fieldsToUse)) {
    for (const field of fieldsToUse) {
      const marker = field.options && Object.prototype.hasOwnProperty.call(field.options, 'cashflowIntegrity');
      if (marker && typeof field.options?.collectionId === 'string' && field.options.collectionId !== def.name && getCollectionByName(db, field.options.collectionId)) {
        recordMigration(db, field.options.collectionId, 'update_rules', { reason: 'cashflow_integrity_activation', source: def.name });
      }
    }
  }

  return getCollectionByName(db, def.name)!;
}

export function getCollectionByName(
  db: DatabaseSync,
  name: string
): CollectionMeta | undefined {
  const row = db
    .prepare('SELECT _collections.*, (SELECT COUNT(*) FROM _migrations WHERE collection = _collections.name) AS schemaVersion FROM _collections WHERE name = ?')
    .get(name) as unknown as CollectionRow | undefined;

  if (!row) return undefined;
  return rowToMeta(row);
}

export function listCollections(db: DatabaseSync): CollectionMeta[] {
  const rows = db
    .prepare('SELECT _collections.*, (SELECT COUNT(*) FROM _migrations WHERE collection = _collections.name) AS schemaVersion FROM _collections ORDER BY created ASC')
    .all() as unknown as CollectionRow[];
  return rows.map(rowToMeta);
}

// ─── Update collection: untuk M03, hanya dukung TAMBAH kolom ────────────────
// SQLite tidak bisa mengubah/menghapus kolom dengan mudah (harus rebuild
// tabel — itu materi advanced). PocketBase pun punya mekanisme khusus.
// Untuk M03: tambah kolom = ALTER TABLE ADD COLUMN. Aman & cukup.

export function updateCollection(
  db: DatabaseSync,
  name: string,
  updates: { fields: FieldDefinition[]; expectedSchemaVersion?: number }
): CollectionMeta {
  return withCashflowWriteLock(db, () => updateCollectionLocked(db, name, updates));
}

function updateCollectionLocked(
  db: DatabaseSync,
  name: string,
  updates: { fields: FieldDefinition[]; expectedSchemaVersion?: number }
): CollectionMeta {
  const existing = getCollectionByName(db, name);
  if (!existing) {
    throw new Error(`Collection '${name}' not found`);
  }

  checkSchemaVersion(db, existing, updates);

  assertCashflowOptionsPreserved(existing.fields, updates.fields);
  const existingNames = new Set(existing.fields.map((f) => f.name));
  const newFields = updates.fields.filter((f) => !existingNames.has(f.name));

  // Tolak jika ada field lama yang hilang (= hapus kolom, tidak didukung)
  const removedFields = existing.fields.filter(
    (f) => !updates.fields.some((nf) => nf.name === f.name)
  );
  if (removedFields.length > 0) {
    throw new Error(
      `Removing fields is not supported yet (would drop: ${removedFields
        .map((f) => f.name)
        .join(', ')}). SQLite needs table rebuild for that.`
    );
  }

  // AUD-6-02: seluruh perubahan skema fisik dalam SATU transaksi — dulu
  // ALTER + meta update berjalan terpisah (ALTER sukses, meta gagal = meta
  // bohong ke arah sebaliknya).
    // Tambah kolom baru satu per satu via ALTER TABLE
    for (const field of newFields) {
      const columnSql = fieldToSql(field);
      db.exec(`ALTER TABLE "${name}" ADD COLUMN ${columnSql};`);
    }

    // ── AUD-6-02: sinkronisasi options yang berdampak FISIK ──
    // Dulu hanya meta _collections yang ditimpa penuh (termasuk options field
    // LAMA) tanpa menyentuh fisik: toggle unique → duplikat tetap diterima
    // (meta bohong); field fulltext baru → FTS table tak pernah dibuat →
    // ?search= error. Sekarang: index unique dibuat/dihapus sesuai options
    // baru, dan FTS dibangun ulang saat set field fulltext berubah.
    const before = existing.fields;
    const after = updates.fields;
    for (const nf of after) {
      const of = before.find((f) => f.name === nf.name);
      if (!of) {
        // Field BARU dengan unique → index-nya belum pernah dibuat
        if (nf.unique) {
          db.exec(generateUniqueIndexSql(name, nf));
        }
        continue;
      }
      if (!!of.unique !== !!nf.unique) {
        if (nf.unique) {
          // Duplikat sudah ada di data → SQLite melempar error jujur di sini
          db.exec(generateUniqueIndexSql(name, nf));
        } else {
          db.exec(`DROP INDEX IF EXISTS "idx_${name}_${nf.name}_unique"`);
        }
      }
    }
    const ftsBefore = before.filter((f) => f.options?.fulltext === true).map((f) => f.name);
    const ftsAfter = after.filter((f) => f.options?.fulltext === true).map((f) => f.name);
    if (JSON.stringify(ftsBefore) !== JSON.stringify(ftsAfter)) {
      dropFts(db, name);
      if (ftsAfter.length > 0) {
        createFts(db, name, ftsAfter);
        const cols = ftsAfter.map((f) => `"${f}"`).join(', ');
        db.exec(
          `INSERT INTO "${ftsTableName(name)}" (record_id, ${cols}) SELECT "id", ${cols} FROM "${name}"`
        );
      }
    }

    // Update definisi di meta table
    db.prepare(
      `UPDATE _collections SET fields = ?,
       updated = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE name = ?`
    ).run(JSON.stringify(updates.fields), name);
    assertCashflowDataAffectedBy(db, name);

    // D5: catat migrasi
    recordMigration(db, name, 'add_column', { added: newFields.map((f) => f.name), fields: updates.fields });

  // Bump targets newly constrained by this schema, including a second
  // relation on an already opted-in source. Compare relations, not source-wide
  // marker presence: a stale draft for target B predates B's activation even
  // when target A was already protected.
  for (const field of updates.fields) {
    if (field.options?.cashflowIntegrity === undefined) continue;
    const beforeField = existing.fields.find(old => old.name === field.name);
    if (beforeField?.options?.cashflowIntegrity !== undefined) continue;
    if (typeof field.options?.collectionId === 'string' && field.options.collectionId !== name && getCollectionByName(db, field.options.collectionId)) {
      recordMigration(db, field.options.collectionId, 'update_rules', { reason: 'cashflow_integrity_activation', source: name });
    }
  }

  return getCollectionByName(db, name)!;
}

export function deleteCollection(db: DatabaseSync, name: string): boolean {
  return withCashflowWriteLock(db, () => deleteCollectionLocked(db, name));
}

function deleteCollectionLocked(db: DatabaseSync, name: string): boolean {
  const existing = getCollectionByName(db, name);
  if (!existing) return false;

  for (const source of listCollections(db)) {
    if (source.name === name) continue;
    if (source.fields.some(field => field.options &&
        Object.prototype.hasOwnProperty.call(field.options, 'cashflowIntegrity') &&
        field.options.collectionId === name)) {
      throw new Error('Cashflow integrity forbids deleting a referenced target collection');
    }
  }

  // Hapus dari meta + drop tabel/view asli
  db.prepare('DELETE FROM _collections WHERE name = ?').run(name);
  if (existing.type === 'view') {
    // M16a: view pakai DROP VIEW, bukan DROP TABLE
    db.exec(`DROP VIEW IF EXISTS "${name}";`);
  } else {
    db.exec(`DROP TABLE IF EXISTS "${name}";`);
    // M17b: bersihkan FTS index + triggers jika ada
    dropFts(db, name);
  }

  // ── D5: catat migrasi ──
  recordMigration(db, name, 'drop', { fields: existing.fields });

  return true;
}

// ─── M16a: VIEW COLLECTIONS — SQL view read-only ────────────────────────────
// "SELECT user, COUNT(*) AS total FROM orders GROUP BY user"
// → collection virtual: fields dari hasil query, read-only, rules tetap jalan.
//
// Aman karena: query dijalankan SEKALI saat create (validasi + ekstrak
// fields via PRAGMA-style stmt.columns()), bukan dieksekusi per request.
// Read = query biasa (rules list/view bekerja); write = ditolak (view
// bukan tabel — SQLite akan error, tapi kita beri pesan lebih ramah).

export function createViewCollection(
  db: DatabaseSync,
  def: { name: string; viewQuery: string; rules?: Partial<CollectionRules> }
): CollectionMeta {
  return withCashflowWriteLock(db, () => createViewCollectionLocked(db, def));
}

function createViewCollectionLocked(
  db: DatabaseSync,
  def: { name: string; viewQuery: string; rules?: Partial<CollectionRules> }
): CollectionMeta {
  if (!isValidName(def.name)) {
    throw new Error(`Invalid collection name: '${def.name}'`);
  }
  if (isSystemName(def.name)) {
    throw new Error(`Collection name '${def.name}' is reserved`);
  }
  if (getCollectionByName(db, def.name)) {
    throw new Error(`Collection '${def.name}' already exists`);
  }
  const query = def.viewQuery.trim();
  if (!/^select\s/i.test(query)) {
    throw new Error('viewQuery must start with SELECT');
  }
  // Anti multi-statement
  if (/;\s*\S/i.test(query)) {
    throw new Error('viewQuery must not contain multiple statements');
  }

  // Dry run: validasi + ekstrak kolom hasil
  let columns: { name: string; type: string }[];
  try {
    const stmt = db.prepare(query);
    stmt.all();
    columns = stmt.columns().map((c) => ({ name: c.name, type: String(c.column ?? '') }));
  } catch (err) {
    throw new Error(`Invalid viewQuery: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (columns.length === 0) {
    throw new Error('viewQuery must return at least 1 column');
  }

  // Fields dari kolom hasil (skip field sistem; semua dibaca sebagai json
  // — fleksibel utk read-only; SQLite mengembalikan tipe aslinya)
  const fields: FieldDefinition[] = [];
  for (const col of columns) {
    if (col.name === 'id' || col.name === 'created' || col.name === 'updated') continue;
    if (fields.some((f) => f.name === col.name)) continue;
    fields.push({ name: col.name, type: 'json' });
  }

  // Simpan meta + buat VIEW fisik
  const id = generateId();
  const rules: CollectionRules = { ...DEFAULT_RULES, ...(def.rules ?? {}) };
  db.prepare(
    `INSERT INTO _collections (id, name, fields, indexes, rules, type, viewQuery) VALUES (?, ?, ?, ?, ?, 'view', ?)`
  ).run(id, def.name, JSON.stringify(fields), '[]', JSON.stringify(rules), query);

  db.exec(`CREATE VIEW "${def.name}" AS ${query}`);

  // D5: catat migrasi
  recordMigration(db, def.name, 'create', { type: 'view', viewQuery: query });

  return getCollectionByName(db, def.name)!;
}

// ─── M16a: helper — apakah collection adalah view? ──────────────────────────

export function isViewCollection(meta: CollectionMeta): boolean {
  return meta.type === 'view';
}

export function isAuthCollection(meta: CollectionMeta): boolean {
  return meta.type === 'auth';
}

// ─── M11: UPDATE RULES — kebijakan keamanan adalah data, jadi bisa diubah ───
// Tanpa menyentuh tabel asli — rules hidup di meta, dievaluasi saat request.

type UpdatedCollectionRules = CollectionMeta & { previousSchemaVersion?: number };

export function updateCollectionRules(
  db: DatabaseSync,
  name: string,
  rules: Partial<CollectionRules>
): UpdatedCollectionRules {
  return withCashflowWriteLock(db, () => updateCollectionRulesLocked(db, name, rules));
}

function updateCollectionRulesLocked(
  db: DatabaseSync,
  name: string,
  rules: Partial<CollectionRules>
): UpdatedCollectionRules {
  const existing = getCollectionByName(db, name);
  if (!existing) {
    throw new Error(`Collection '${name}' not found`);
  }

  // Validasi field di rule terhadap skema
  for (const [key, rule] of Object.entries(rules)) {
    if (typeof rule === 'string' && rule.trim() !== '') {
      const err = validateRuleFields(rule, existing.fields);
      if (err) throw new Error(`${key}: ${err}`);
    }
  }

  const merged: CollectionRules = { ...existing.rules, ...rules };
  db.prepare(
    `UPDATE _collections SET rules = ?,
     updated = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE name = ?`
  ).run(JSON.stringify(merged), name);

  // D5: catat migrasi
  recordMigration(db, name, 'update_rules', { rules: merged });

  return { ...getCollectionByName(db, name)!, previousSchemaVersion: existing.schemaVersion };
}

// ─── D4: REBUILD COLLECTION — ubah skema tanpa kehilangan data ──────────────
//
// SQLite tidak bisa DROP/ALTER kolom secara langsung. Solusinya pola
// "rebuild": buat tabel baru dengan skema baru, pindahkan data, ganti.
// SEMUA dalam SATU transaksi — kalau gagal di tengah, tabel lama utuh.
//
// Yang bisa dilakukan (yang tidak bisa oleh updateCollection biasa):
//   - Hapus kolom
//   - Ubah tipe kolom
//   - Ubah required
//   - Sekaligus tambah kolom baru

export function rebuildCollection(
  db: DatabaseSync,
  name: string,
  // M21 (B2): `rules` ditambahkan. Sebelumnya tipe ini hanya { fields, indexes }
  // sementara route tetap mengirim body.rules — TypeScript tidak protes karena
  // nilainya datang dari variabel (excess property check hanya berlaku untuk
  // objek literal), sehingga rules dibuang diam-diam dan klien tetap dapat 200.
  newDef: {
    fields: FieldDefinition[];
    indexes?: IndexDefinition[];
    rules?: Partial<CollectionRules>;
    expectedSchemaVersion?: number;
  }
): CollectionMeta {
  return withCashflowWriteLock(db, () => rebuildCollectionLocked(db, name, newDef));
}

function rebuildCollectionLocked(
  db: DatabaseSync,
  name: string,
  newDef: {
    fields: FieldDefinition[];
    indexes?: IndexDefinition[];
    rules?: Partial<CollectionRules>;
    expectedSchemaVersion?: number;
  }
): CollectionMeta {
  const existing = getCollectionByName(db, name);
  if (!existing) {
    throw new Error(`Collection '${name}' not found`);
  }

  checkSchemaVersion(db, existing, newDef);

  assertCashflowOptionsPreserved(existing.fields, newDef.fields);

  // Validasi nama field baru
  for (const field of newDef.fields) {
    if (!isValidName(field.name)) {
      throw new Error(`Invalid field name: '${field.name}'`);
    }
    // M21: case-insensitive, konsisten dengan defineCollection
    if (isReservedFieldName(field.name)) {
      throw new Error(`Field name '${field.name}' is reserved (field sistem)`);
    }
  }

  // M21 (B3): duplikat → error yang bisa dipetakan ke 400, bukan 500 dari SQLite
  const dupField = findDuplicateName(newDef.fields.map((f) => f.name));
  if (dupField) {
    throw new Error(
      `Duplicate field name: '${dupField.second}' bentrok dengan '${dupField.first}' ` +
        `(nama kolom SQLite tidak membedakan huruf besar/kecil)`
    );
  }

  const tempName = `${name}__rebuild`;
  const isAuth = existing.type === 'auth';
  const oldFields = existing.fields;
  let newFields = [...newDef.fields];
  if (isAuth) {
    if (!newFields.some((f) => f.name === 'email')) {
      newFields.unshift({ name: 'email', type: 'email', required: true });
    }
    if (!newFields.some((f) => f.name === 'verified')) {
      newFields.push({ name: 'verified', type: 'bool', required: false });
    }
  }

  // Kolom yang ada di KEDUA skema (lama & baru) — hanya ini yang bisa di-copy
  const newFieldNames = new Set(newFields.map((f) => f.name));
  const commonFields = oldFields.filter((f) => newFieldNames.has(f.name));

  // Deteksi kolom yang berubah tipenya — nilainya perlu CAST saat copy
  const typeChanged = new Map<string, string>(); // fieldName → newType
  for (const nf of newFields) {
    const of = oldFields.find((f) => f.name === nf.name);
    if (of && of.type !== nf.type) {
      typeChanged.set(nf.name, nf.type);
    }
  }

    // ── 1. Buat tabel baru dengan skema baru ──
    const newTableDef: CollectionDefinition = { name: tempName, fields: newFields, type: existing.type };
    db.exec(generateCreateTableSql(newTableDef));

    // ── 2. Copy data dari tabel lama ──
    // Bangun daftar kolom untuk SELECT dengan transformasi tipe bila perlu
    const selectCols: string[] = ['id', 'created', 'updated'];
    const numberToText = new Set<string>();
    for (const field of commonFields) {
      const column = `"${field.name}"`;
      const newType = typeChanged.get(field.name);
      if (newType === 'text' && field.type === 'number') {
        numberToText.add(field.name);
        selectCols.push(`CASE WHEN typeof(${column}) = 'blob' THEN CAST(${column} AS TEXT) ELSE ${column} END AS ${column}`);
      } else if (newType) {
        const targetSqlType = newType === 'number' ? 'REAL' : 'TEXT';
        selectCols.push(`CAST(${column} AS ${targetSqlType}) AS ${column}`);
      } else {
        selectCols.push(column);
      }
    }

    const oldFieldNames = new Set(oldFields.map((f) => f.name));
    const insertCols: string[] = ['id', 'created', 'updated', ...commonFields.map((f) => f.name)];
    const insertVals: string[] = [...selectCols];

    if (isAuth) {
      insertCols.push('password_hash');
      insertVals.push('"password_hash"');
    }

    // SQLite supplies NULL for new nullable columns and its declared default
    // for new booleans. Backfill other new required columns explicitly.
    for (const field of newFields) {
      if (oldFieldNames.has(field.name) || !field.required || field.type === 'bool') continue;
      insertCols.push(field.name);
      insertVals.push(`${requiredBackfillValue(field)} AS "${field.name}"`);
    }

    const insertInto = `INSERT INTO "${tempName}" (${insertCols.map(column => `"${column}"`).join(', ')})`;
    const projection = insertVals.join(', ');
    if (numberToText.size === 0) {
      db.exec(`${insertInto} SELECT ${projection} FROM "${name}"`);
    } else {
      // Format SQLite numbers in JavaScript for a round-trip decimal across
      // SQLite versions. Keyset batches bound memory and work on Node 22.5.
      const select = `SELECT _rowid_ AS "_rebuild_rowid", ${projection} FROM "${name}"`;
      const firstBatch = db.prepare(`${select} ORDER BY _rowid_ LIMIT 500`);
      const nextBatch = db.prepare(`${select} WHERE _rowid_ > ? ORDER BY _rowid_ LIMIT 500`);
      firstBatch.setReadBigInts(true);
      nextBatch.setReadBigInts(true);
      const insert = db.prepare(`${insertInto} VALUES (${insertCols.map(() => '?').join(', ')})`);

      for (let rows = firstBatch.all(); rows.length > 0; rows = nextBatch.all(rows[rows.length - 1]._rebuild_rowid)) {
        for (const row of rows) {
          const values = insertCols.map(column => {
            const value = row[column];
            return numberToText.has(column) && value !== null ? String(value) : value;
          });
          insert.run(...values);
        }
      }
    }

    // ── 3. Hapus tabel lama ──
    db.exec(`DROP TABLE "${name}"`);

    // ── 4. Rename tabel baru menjadi nama asli ──
    db.exec(`ALTER TABLE "${tempName}" RENAME TO "${name}"`);

    // ── 5. Buat ulang index (unique D1 + custom M06) ──
    for (const field of newFields) {
      if (field.unique) {
        db.exec(generateUniqueIndexSql(name, field));
      }
    }
    if (isAuth) {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS "idx_${name}_email" ON "${name}" ("email");`);
    }
    const finalIndexes = newDef.indexes !== undefined ? newDef.indexes : existing.indexes;
    for (const index of finalIndexes) {
      // Hanya buat ulang index yang semua kolomnya masih ada
      const allExist = index.fields.every((f) => f === 'id' || f === 'created' || f === 'updated' || newFieldNames.has(f));
      if (allExist) {
        db.exec(generateCreateIndexSql(name, index, newFields));
      }
    }

    // ── Ops-4 (B3): index otomatis untuk kolom yang dipakai rule ──
    // Rebuild men-DROP tabel lama beserta seluruh index-nya, jadi index rule
    // harus dibuat ulang di sini. Rules efektif = yang dikirim bila ada,
    // selain itu yang sudah tersimpan (rebuild tidak boleh menghapus rules).
    createRuleIndexes(
      db,
      name,
      newDef.rules !== undefined ? { ...existing.rules, ...newDef.rules } : existing.rules,
      newFields,
      finalIndexes
    );

    // ── 6. Update definisi di _collections ──
    // M21 (B2): rules ikut disimpan bila dikirim. Sebelumnya parameter `rules`
    // diterima route lalu hilang di sini — klien mendapat 200 tanpa perubahan.
    // Semantik: field rule yang TIDAK dikirim dipertahankan (merge, bukan
    // timpa-total), konsisten dengan updateCollectionRules().
    if (newDef.rules !== undefined) {
      const mergedRules: CollectionRules = { ...existing.rules, ...newDef.rules };
      // Rule divalidasi terhadap skema BARU — rule yang menyebut field yang
      // baru saja dihapus harus ditolak, bukan disimpan lalu gagal saat request.
      for (const [key, rule] of Object.entries(mergedRules)) {
        if (typeof rule === 'string' && rule.trim() !== '') {
          const err = validateRuleFields(rule, newFields);
          if (err) throw new Error(`${key}: ${err}`);
        }
      }
      db.prepare(
        `UPDATE _collections SET fields = ?, indexes = ?, rules = ?,
         updated = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE name = ?`
      ).run(
        JSON.stringify(newFields),
        JSON.stringify(finalIndexes),
        JSON.stringify(mergedRules),
        name
      );
    } else {
      db.prepare(
        `UPDATE _collections SET fields = ?, indexes = ?,
         updated = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE name = ?`
      ).run(JSON.stringify(newFields), JSON.stringify(finalIndexes), name);
    }

    assertCashflowDataAffectedBy(db, name);

    // ── 7. AUD-6-01: FTS — DROP TABLE lama menghapus trigger FTS bersama
    // tabelnya; tanpa blok ini index membeku/stale selamanya setelah rebuild.
    // Selalu bangun ulang dari nol: drop sisa + createFts dengan daftar field
    // fulltext skema BARU + repopulasi dari tabel yang baru saja dibangun.
    // (Kolom fulltext bisa berbeda dari skema lama — repopulasi menjaga index
    // konsisten dengan data yang selamat.)
    dropFts(db, name);
    const ftsFields = newFields.filter((f) => f.options?.fulltext === true).map((f) => f.name);
    if (ftsFields.length > 0) {
      createFts(db, name, ftsFields);
      const cols = ftsFields.map((f) => `"${f}"`).join(', ');
      db.exec(
        `INSERT INTO "${ftsTableName(name)}" (record_id, ${cols}) SELECT "id", ${cols} FROM "${name}"`
      );
    }

    // ── 8. D5: catat migrasi rebuild (dengan before & after) ──
    recordMigration(db, name, 'rebuild', {
      before: oldFields,
      after: newFields,
    });
  // Compare per relation, not source-wide markers, so a second target's old
  // CAS token cannot survive that target's activation.
  for (const field of newFields) {
    if (field.options?.cashflowIntegrity === undefined) continue;
    const beforeField = oldFields.find(old => old.name === field.name);
    if (beforeField?.options?.cashflowIntegrity !== undefined) continue;
    if (typeof field.options?.collectionId === 'string' && field.options.collectionId !== name && getCollectionByName(db, field.options.collectionId)) {
      recordMigration(db, field.options.collectionId, 'update_rules', { reason: 'cashflow_integrity_activation', source: name });
    }
  }

  return getCollectionByName(db, name)!;
}

function requiredBackfillValue(field: FieldDefinition): string {
  switch (field.type) {
    case 'number':
      return '0';
    case 'json':
      return `'null'`;
    default:
      return `''`;
  }
}

// ─── B3.1: DUPLICATE COLLECTION ──────────────────────────────────────────────
// Menyalin skema collection ke nama baru, opsional beserta datanya.

export function duplicateCollection(
  db: DatabaseSync,
  sourceName: string,
  newName: string,
  options: { withData?: boolean } = {}
): CollectionMeta {
  return withCashflowWriteLock(db, () => duplicateCollectionLocked(db, sourceName, newName, options));
}

function duplicateCollectionLocked(
  db: DatabaseSync,
  sourceName: string,
  newName: string,
  options: { withData?: boolean }
): CollectionMeta {
  const source = getCollectionByName(db, sourceName);
  if (!source) {
    throw new Error(`Source collection '${sourceName}' not found`);
  }
  if (getCollectionByName(db, newName)) {
    throw new Error(`Collection '${newName}' sudah ada`);
  }
  if (source.type !== 'base') throw new Error('Only base collections can be duplicated');
  // Raw INSERT ... SELECT bypasses validation; validate the copied rows inside
  // the same locked operation before allowing the physical copy.
  const sourceRules = cashflowRules(db, source);
  if (sourceRules.length > 0) {
    for (const row of db.prepare(`SELECT * FROM "${sourceName}"`).all() as Record<string, unknown>[]) {
      assertCashflowRecord(db, sourceRules, row);
    }
  }

  // Buat collection baru dengan skema sama
  const created = defineCollectionLocked(db, {
    name: newName,
    fields: source.fields,
    indexes: source.indexes,
  });

  // Salin data kalau diminta
  if (options.withData) {
    const cols = ['id', 'created', 'updated', ...source.fields.map((f) => `"${f.name}"`)].join(', ');
    db.exec(`INSERT INTO "${newName}" (${cols}) SELECT ${cols} FROM "${sourceName}"`);
  }

  return created;
}

// ─── Helper ──────────────────────────────────────────────────────────────────

function rowToMeta(row: CollectionRow): CollectionMeta {
  return {
    id: row.id,
    name: row.name,
    fields: JSON.parse(row.fields) as FieldDefinition[],
    indexes: JSON.parse(row.indexes ?? '[]') as IndexDefinition[],
    rules: parseRules(row.rules),
    type: row.type === 'view' ? 'view' : row.type === 'auth' ? 'auth' : 'base', // null/unknown → base
    viewQuery: row.viewQuery ?? null,
    created: row.created,
    updated: row.updated,
    schemaVersion: row.schemaVersion,
  };
}

// M11: parse rules dari DB; null/invalid → DEFAULT_RULES (aman)
function parseRules(raw: string | null | undefined): CollectionRules {
  if (!raw) return { ...DEFAULT_RULES };
  try {
    return { ...DEFAULT_RULES, ...(JSON.parse(raw) as Partial<CollectionRules>) };
  } catch {
    return { ...DEFAULT_RULES };
  }
}
