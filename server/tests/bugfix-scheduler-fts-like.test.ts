// ============================================================================
// Regresi tiga bug hasil review:
//  1. Scheduler: jadwal default "UTC" dulu dievaluasi pada jam LOKAL server.
//  2. FTS: ?search= + filter/rule/sort pada field fulltext → "ambiguous column".
//  3. Operator `~`: LIST (SQL LIKE) dan VIEW (JS) berbeda soal `%`/`_`.
// ============================================================================

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { initSchemaTable, defineCollection, updateCollectionRules } from '../src/core/schema.js';
import { createRecord, listRecords, getRecord } from '../src/core/records.js';
import { scheduleMatches } from '../src/core/scheduler.js';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  initSchemaTable(db);
  return db;
}

describe('bugfix: scheduler default timezone', () => {
  test('timezone UTC dievaluasi di UTC, bukan jam lokal server', () => {
    // Pakai dua jam berbeda sehingga minimal satu gagal di host non-UTC
    // (mis. WIB) bila jalur jam lokal kembali dipakai.
    for (const iso of ['2026-11-29T00:00:00Z', '2026-11-29T13:00:00Z']) {
      const now = new Date(iso);
      const hour = now.getUTCHours();
      assert.equal(scheduleMatches({ schedule: `0 ${hour} * * *`, timezone: 'UTC' }, now), true, iso);
      assert.equal(
        scheduleMatches({ schedule: `0 ${(hour + 7) % 24} * * *`, timezone: 'UTC' }, now),
        false,
        `${iso}: jam lokal WIB tidak boleh dipakai`
      );
    }
  });

  test('timezone kosong diperlakukan sebagai UTC', () => {
    const now = new Date('2026-11-29T00:00:00Z');
    assert.equal(scheduleMatches({ schedule: '0 0 * * *', timezone: '' }, now), true);
  });

  test('timezone IANA tetap dihormati', () => {
    // 00:00 WIB = 17:00Z hari sebelumnya
    const now = new Date('2026-11-28T17:00:00Z');
    assert.equal(scheduleMatches({ schedule: '0 0 * * *', timezone: 'Asia/Jakarta' }, now), true);
    assert.equal(scheduleMatches({ schedule: '0 0 * * *', timezone: 'UTC' }, now), false);
  });
});

describe('bugfix: FTS search tanpa kolom ambigu', () => {
  function setup(): DatabaseSync {
    const db = freshDb();
    defineCollection(db, {
      name: 'books',
      fields: [
        { name: 'title', type: 'text', options: { fulltext: true } },
        { name: 'owner', type: 'text' },
      ],
    });
    createRecord(db, 'books', { title: 'bumi manusia', owner: 'u1' });
    createRecord(db, 'books', { title: 'bumi cinta', owner: 'u2' });
    createRecord(db, 'books', { title: 'laskar pelangi', owner: 'u1' });
    return db;
  }

  test('search + filter pada field fulltext', () => {
    const db = setup();
    const res = listRecords(db, 'books', { search: 'bumi', filter: 'title ~ "manusia"' });
    assert.equal(res.totalItems, 1);
    assert.equal(res.items[0].title, 'bumi manusia');
  });

  test('search + sort pada field fulltext', () => {
    const db = setup();
    const res = listRecords(db, 'books', { search: 'bumi', sort: '-title' });
    assert.deepEqual(res.items.map((r) => r.title), ['bumi manusia', 'bumi cinta']);
  });

  test('search + listRule yang menyebut field fulltext (end user)', () => {
    const db = setup();
    updateCollectionRules(db, 'books', { listRule: 'owner = @request.auth.id && title != ""' });
    const res = listRecords(db, 'books', {
      search: 'bumi',
      reqCtx: { auth: { id: 'u1', email: 'u1@x.com' } },
    });
    assert.equal(res.totalItems, 1);
    assert.equal(res.items[0].title, 'bumi manusia');
  });
});

describe('bugfix: `~` konsisten antara LIST dan VIEW', () => {
  function setup(rule: string): DatabaseSync {
    const db = freshDb();
    defineCollection(db, {
      name: 'notes',
      fields: [
        { name: 'title', type: 'text' },
        { name: 'tags', type: 'json' },
      ],
    });
    createRecord(db, 'notes', { id: 'wild', title: 'axb', tags: ['axb'] });
    createRecord(db, 'notes', { id: 'literal', title: 'A_B', tags: ['a_b', 'zzz'] });
    createRecord(db, 'notes', { id: 'pct', title: '100% done', tags: ['zzz'] });
    updateCollectionRules(db, 'notes', { listRule: rule, viewRule: rule });
    return db;
  }

  const user = { auth: { id: 'u1', email: 'u1@x.com' } };

  function assertConsistent(rule: string, expected: string[]): void {
    const db = setup(rule);
    const listed = listRecords(db, 'notes', { reqCtx: user }).items.map((r) => r.id).sort();
    assert.deepEqual(listed, [...expected].sort(), `LIST untuk rule ${rule}`);
    for (const id of ['wild', 'literal', 'pct']) {
      const viewed = getRecord(db, 'notes', id, user) !== null;
      assert.equal(viewed, expected.includes(id), `VIEW ${id} untuk rule ${rule}`);
    }
  }

  test('`_` adalah karakter literal, bukan wildcard (case-insensitive ASCII)', () => {
    assertConsistent('title ~ "a_b"', ['literal']);
  });

  test('`%` adalah karakter literal', () => {
    assertConsistent('title ~ "0%"', ['pct']);
  });

  test('`!~` konsisten', () => {
    assertConsistent('title !~ "a_b"', ['wild', 'pct']);
  });

  test('any-match `?~` dan `?!~` konsisten', () => {
    assertConsistent('tags ?~ "a_b"', ['literal']);
    assertConsistent('tags ?!~ "zz"', ['wild']);
  });

  test('filter user `~` juga literal', () => {
    const db = setup('');
    const res = listRecords(db, 'notes', { filter: 'title ~ "a_b"' });
    assert.deepEqual(res.items.map((r) => r.id), ['literal']);
  });
});
