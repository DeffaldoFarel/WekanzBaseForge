// ============================================================================
// Regresi tiga bug hasil review:
//  4. Rule OR + anonim: guard `rule.includes('@request')` menolak SELURUH
//     rule → record publik tidak terlihat oleh anonim.
//  5. Cron: day-of-month & day-of-week dibatasi keduanya → harus OR (Unix).
//  6. listRecords: page/perPage NaN → 400 "datatype mismatch".
// ============================================================================

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { initSchemaTable, defineCollection, updateCollectionRules } from '../src/core/schema.js';
import { createRecord, listRecords, getRecord } from '../src/core/records.js';
import { cronMatchesInTimezone, cronMatches } from '../src/core/cronParser.js';
import type { RequestContext } from '../src/core/query/sqlBuilder.js';

const anon: RequestContext = { auth: null };
const u1: RequestContext = { auth: { id: 'u1', email: 'u1@x.com' } };

function setup(rule: string): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initSchemaTable(db);
  defineCollection(db, {
    name: 'posts',
    fields: [
      { name: 'isPublic', type: 'bool' },
      { name: 'owner', type: 'text' },
      { name: 'score', type: 'number' },
    ],
  });
  createRecord(db, 'posts', { id: 'pub', isPublic: true, owner: 'u2', score: 1 });
  createRecord(db, 'posts', { id: 'mine', isPublic: false, owner: 'u1', score: 9 });
  createRecord(db, 'posts', { id: 'other', isPublic: false, owner: 'u2' }); // score NULL
  updateCollectionRules(db, 'posts', { listRule: rule, viewRule: rule });
  return db;
}

/** LIST (SQL) dan VIEW (in-memory) harus memberi keputusan yang sama. */
function visible(rule: string, ctx: RequestContext): string[] {
  const db = setup(rule);
  const listed = listRecords(db, 'posts', { reqCtx: ctx }).items.map((r) => String(r.id)).sort();
  const viewed = ['pub', 'mine', 'other'].filter((id) => getRecord(db, 'posts', id, ctx) !== null).sort();
  assert.deepEqual(listed, viewed, `LIST vs VIEW berbeda untuk rule: ${rule}`);
  return listed;
}

describe('bugfix: rule OR untuk pengunjung anonim', () => {
  const orRule = 'isPublic = true || owner = @request.auth.id';

  test('anonim melihat record publik lewat cabang OR', () => {
    assert.deepEqual(visible(orRule, anon), ['pub']);
  });

  test('user login tetap melihat record publik + miliknya', () => {
    assert.deepEqual(visible(orRule, u1), ['mine', 'pub']);
  });

  test('kondisi @request tetap 0 untuk anonim (tidak bisa jadi truthy)', () => {
    assert.deepEqual(visible('@request.auth.id != ""', anon), []);
    assert.deepEqual(visible('owner != @request.auth.id', anon), []);
    assert.deepEqual(visible('@request.auth.id = ""', anon), []);
  });

  test('anonim + AND dengan @request → tetap tertutup', () => {
    assert.deepEqual(visible('isPublic = true && owner = @request.auth.id', anon), []);
  });

  test('key @request.auth yang tidak ada → kondisi gagal di kedua jalur', () => {
    assert.deepEqual(visible('@request.auth.role != "admin"', u1), []);
    assert.deepEqual(visible('owner = @request.auth.role', u1), []);
  });

  test('literal boolean di rule bisa dipakai di jalur LIST', () => {
    assert.deepEqual(visible('isPublic = true', u1), ['pub']);
    assert.deepEqual(visible('isPublic = false', u1), ['mine', 'other']);
    assert.deepEqual(visible('isPublic != true', u1), ['mine', 'other']);
  });

  test('perbandingan angka dengan NULL konsisten (NULL < 5 = false)', () => {
    assert.deepEqual(visible('score < 5', u1), ['pub']);
    assert.deepEqual(visible('score > 5', u1), ['mine']);
  });
});

describe('bugfix: cron day-of-month OR day-of-week', () => {
  // Desember 2026: Sel 1, Rab 2, Sen 7
  const tue1 = new Date('2026-12-01T00:00:00Z');
  const wed2 = new Date('2026-12-02T00:00:00Z');
  const mon7 = new Date('2026-12-07T00:00:00Z');

  test('keduanya dibatasi → OR', () => {
    assert.equal(cronMatchesInTimezone('0 0 1 * 1', tue1, 'UTC'), true, 'tanggal 1');
    assert.equal(cronMatchesInTimezone('0 0 1 * 1', mon7, 'UTC'), true, 'hari Senin');
    assert.equal(cronMatchesInTimezone('0 0 1 * 1', wed2, 'UTC'), false);
  });

  test('salah satu `*` → AND (perilaku lama tetap)', () => {
    assert.equal(cronMatchesInTimezone('0 0 1 * *', tue1, 'UTC'), true);
    assert.equal(cronMatchesInTimezone('0 0 1 * *', mon7, 'UTC'), false);
    assert.equal(cronMatchesInTimezone('0 0 * * 1', mon7, 'UTC'), true);
    assert.equal(cronMatchesInTimezone('0 0 * * 1', tue1, 'UTC'), false);
    // `*/2` diawali `*` → dianggap tidak dibatasi (aturan Vixie) → AND:
    // tanggal 1 cocok */2, tetapi Selasa bukan Senin → tidak jalan.
    assert.equal(cronMatchesInTimezone('0 0 */2 * 1', tue1, 'UTC'), false);
  });

  test('jalur jam lokal (cronMatches) memakai aturan yang sama', () => {
    const localMon = new Date(2026, 11, 7, 0, 0);
    assert.equal(cronMatches('0 0 1 * 1', localMon), true);
  });
});

describe('bugfix: pagination tidak valid kembali ke default', () => {
  test('page/perPage NaN, pecahan, dan ≤0', () => {
    const db = setup('');
    const nan = listRecords(db, 'posts', { page: NaN, perPage: NaN });
    assert.equal(nan.page, 1);
    assert.equal(nan.perPage, 20);
    assert.equal(nan.items.length, 3);

    const frac = listRecords(db, 'posts', { page: 1.7, perPage: 2.9 });
    assert.equal(frac.page, 1);
    assert.equal(frac.perPage, 2);
    assert.equal(frac.items.length, 2);

    const neg = listRecords(db, 'posts', { page: -3, perPage: 0 });
    assert.equal(neg.page, 1);
    assert.equal(neg.perPage, 20);

    assert.equal(listRecords(db, 'posts', { perPage: 9999 }).perPage, 500);
  });
});
