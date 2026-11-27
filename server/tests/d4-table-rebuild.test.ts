// ============================================================================
// D4: TEST TABLE REBUILD
//
// Membuktikan skema bisa berubah (hapus kolom, ubah tipe, tambah required)
// TANPA kehilangan data, dan index dibuat ulang.
// ============================================================================

import { test, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initSchemaTable, defineCollection, rebuildCollection, getCollectionByName, getSchemaVersion } from '../src/core/schema.js';
import { createRecord, getRecord } from '../src/core/records.js';

const TEST_DIR = path.resolve('../data/d4-test');

// Bersihkan direktori test setelah suite selesai. Tanpa ini, file DB yang
// dinamai unik per-test (tidak pernah tertimpa) menumpuk di data/ tiap run.
after(() => {
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows menahan handle SQLite sampai GC; kegagalan cleanup tidak boleh
    // menggagalkan suite yang assertion-nya sudah lulus.
  }
});
let counter = 0;

function freshDb(): DatabaseSync {
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = new DatabaseSync(path.join(TEST_DIR, `t-${Date.now()}-${counter++}.db`));
  db.exec('PRAGMA journal_mode = WAL');
  initSchemaTable(db);
  return db;
}

// Helper: daftar kolom aktual dari tabel SQLite
function actualColumns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
  return rows.map((r) => r.name);
}

// ════════════════════════════════════════════════════════════════════════════
// SKENARIO A: Hapus kolom
// ════════════════════════════════════════════════════════════════════════════

test('D4: hapus kolom → kolom hilang, data kolom lain selamat', () => {
  const db = freshDb();

  defineCollection(db, {
    name: 'habits',
    fields: [
      { name: 'title', type: 'text', required: true },
      { name: 'streak', type: 'number' },
      { name: 'note', type: 'text' },
    ],
  });

  const rec = createRecord(db, 'habits', { title: 'Olahraga', streak: 7, note: 'penting' });

  // Rebuild: hapus kolom 'streak'
  rebuildCollection(db, 'habits', {
    expectedSchemaVersion: getSchemaVersion(db, 'habits'),
    fields: [
      { name: 'title', type: 'text', required: true },
      { name: 'note', type: 'text' },
    ],
  });

  // Kolom streak harus hilang dari tabel
  const cols = actualColumns(db, 'habits');
  console.log('\n   🗑️  Kolom setelah rebuild:', cols);
  assert.ok(!cols.includes('streak'), 'streak harus hilang');
  assert.ok(cols.includes('title') && cols.includes('note'), 'kolom lain tetap');

  // Data kolom lain harus SELAMAT
  const surviving = getRecord(db, 'habits', rec.id);
  assert.equal(surviving?.title, 'Olahraga');
  assert.equal(surviving?.note, 'penting');

  db.close();
});

// ════════════════════════════════════════════════════════════════════════════
// SKENARIO B: Ubah tipe kolom
// ════════════════════════════════════════════════════════════════════════════

test('D4: ubah tipe kolom → nilai dikonversi', () => {
  const db = freshDb();

  defineCollection(db, {
    name: 'habits',
    fields: [
      { name: 'title', type: 'text' },
      { name: 'score', type: 'number' },
    ],
  });

  const rec = createRecord(db, 'habits', { title: 'Test', score: 42 });

  // Rebuild: ubah score dari number → text
  rebuildCollection(db, 'habits', {
    expectedSchemaVersion: getSchemaVersion(db, 'habits'),
    fields: [
      { name: 'title', type: 'text' },
      { name: 'score', type: 'text' },
    ],
  });

  const surviving = getRecord(db, 'habits', rec.id);
  console.log('\n   🔄 Score setelah ubah tipe:', surviving?.score, `(tipe: ${typeof surviving?.score})`);
  // Nilai harus dikonversi menjadi string "42"
  assert.equal(String(surviving?.score), '42');

  db.close();
});

test('D4: number to text preserves precision and NULL across rebuild batches', () => {
  const db = freshDb();
  try {
    const meta = defineCollection(db, {
      name: 'measurements',
      fields: [{ name: 'value', type: 'number', options: { signed: true } }],
    });
    const values = [null, 0, 42, 1234567.89, 1.2345678901234567, -123456.78901234567,
      Number.MAX_SAFE_INTEGER, Number.MIN_VALUE, Number.MAX_VALUE];
    const records = values.map(value => createRecord(db, 'measurements', { value }));
    db.exec(`WITH RECURSIVE sequence(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM sequence WHERE n < 500)
             INSERT INTO measurements (id, value) SELECT 'filler_' || n, n FROM sequence`);
    const last = createRecord(db, 'measurements', { value: 1.0000000000000002 });

    rebuildCollection(db, 'measurements', {
      expectedSchemaVersion: meta.schemaVersion,
      fields: [{ name: 'value', type: 'text' }, { name: 'label', type: 'text', required: true }],
    });

    for (const [index, record] of records.entries()) {
      const value = values[index];
      assert.deepEqual(getRecord(db, 'measurements', record.id), {
        ...record, value: value === null ? null : String(value), label: '',
      });
    }
    assert.strictEqual(getRecord(db, 'measurements', last.id)?.value, '1.0000000000000002');
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS count FROM measurements').get()?.count, values.length + 501);
  } finally {
    db.close();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// SKENARIO C: Tambah kolom required
// ════════════════════════════════════════════════════════════════════════════

test('D4: tambah kolom required → data lama terisi default', () => {
  const db = freshDb();

  defineCollection(db, {
    name: 'habits',
    fields: [{ name: 'title', type: 'text' }],
  });

  const rec = createRecord(db, 'habits', { title: 'Olahraga' });

  // Rebuild: tambah kolom 'category' yang REQUIRED
  rebuildCollection(db, 'habits', {
    expectedSchemaVersion: getSchemaVersion(db, 'habits'),
    fields: [
      { name: 'title', type: 'text' },
      { name: 'category', type: 'text', required: true },
    ],
  });

  // Data lama harus punya category (default, tidak NULL)
  const surviving = getRecord(db, 'habits', rec.id);
  console.log('\n   ➕ Category data lama:', JSON.stringify(surviving?.category));
  assert.ok(surviving?.category !== null && surviving?.category !== undefined, 'kolom baru harus terisi');

  // Skema di meta harus ter-update
  const meta = getCollectionByName(db, 'habits');
  assert.equal(meta?.fields.length, 2);

  db.close();
});

test('D4: new optional bool uses the schema default when rebuilding existing records', () => {
  const db = freshDb();
  try {
    const meta = defineCollection(db, { name: 'habits', fields: [{ name: 'title', type: 'text' }] });
    const existing = createRecord(db, 'habits', { title: 'Olahraga' });

    rebuildCollection(db, 'habits', {
      expectedSchemaVersion: meta.schemaVersion,
      fields: [
        ...meta.fields,
        { name: 'paused', type: 'bool', required: false },
        { name: 'note', type: 'text' },
      ],
    });

    assert.deepEqual(getRecord(db, 'habits', existing.id), { ...existing, paused: false, note: null });
    const created = createRecord(db, 'habits', { title: 'Baca' });
    assert.strictEqual(created.paused, false);
  } finally {
    db.close();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// INDEX DIBUAT ULANG
// ════════════════════════════════════════════════════════════════════════════

test('D4: unique index dibuat ulang setelah rebuild', () => {
  const db = freshDb();

  defineCollection(db, {
    name: 'users',
    fields: [
      { name: 'email', type: 'email', unique: true },
      { name: 'name', type: 'text' },
    ],
  });

  createRecord(db, 'users', { email: 'a@x.com', name: 'A' });

  // Rebuild (tambah kolom)
  rebuildCollection(db, 'users', {
    expectedSchemaVersion: getSchemaVersion(db, 'users'),
    fields: [
      { name: 'email', type: 'email', unique: true },
      { name: 'name', type: 'text' },
      { name: 'age', type: 'number' },
    ],
  });

  // Unique index harus masih menegakkan keunikan setelah rebuild
  assert.throws(() => {
    createRecord(db, 'users', { email: 'a@x.com', name: 'Duplikat' });
  }, /unique|already used/i);

  console.log('\n   🛡️  Unique index tetap menegakkan setelah rebuild.');

  db.close();
});

// ════════════════════════════════════════════════════════════════════════════
// DATA SELAMAT SAAT REBUILD
// ════════════════════════════════════════════════════════════════════════════

test('D4: banyak data tetap utuh setelah rebuild (100 records)', () => {
  const db = freshDb();

  defineCollection(db, {
    name: 'habits',
    fields: [
      { name: 'title', type: 'text' },
      { name: 'streak', type: 'number' },
    ],
  });

  // Isi 100 records
  for (let i = 1; i <= 100; i++) {
    createRecord(db, 'habits', { title: `Habit ${i}`, streak: i });
  }

  // Rebuild: hapus streak, tambah note
  rebuildCollection(db, 'habits', {
    expectedSchemaVersion: getSchemaVersion(db, 'habits'),
    fields: [
      { name: 'title', type: 'text' },
      { name: 'note', type: 'text' },
    ],
  });

  const count = (db.prepare('SELECT COUNT(*) AS n FROM habits').get() as { n: number }).n;
  console.log(`\n   💯 Setelah rebuild, jumlah record: ${count} (harus 100)`);
  assert.equal(count, 100);

  // Spot check beberapa record
  const titles = db.prepare('SELECT title FROM habits ORDER BY title').all() as { title: string }[];
  assert.ok(titles.some((t) => t.title === 'Habit 50'));

  db.close();
});
