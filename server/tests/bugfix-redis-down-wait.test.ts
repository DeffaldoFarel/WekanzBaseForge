// ============================================================================
// Regresi bug hasil review #8: REDIS_URL diset tetapi Redis tidak bisa
// dihubungi → dulu SETIAP checkRateLimit menunggu ~2s sebelum fallback memory.
// Kini hanya jendela koneksi awal yang ditunggu (sekali, dibagi bersama).
//
// File terpisah: REDIS_URL dibaca sekali per proses (state modul rateLimiter),
// jadi tidak boleh bocor ke test lain.
// ============================================================================

import { test, after } from 'node:test';
import assert from 'node:assert/strict';

// Port 1 di loopback: koneksi ditolak seketika → Redis "mati"
process.env.REDIS_URL = 'redis://127.0.0.1:1';
const { checkRateLimit, closeRateLimiter } = await import('../src/auth/rateLimiter.js');

after(async () => {
  await closeRateLimiter();
});

test('Redis mati: hanya jendela awal yang ditunggu, sesudahnya fallback seketika', async () => {
  // Panggilan pertama (bersamaan) berbagi satu jendela tunggu awal
  const t0 = Date.now();
  const first = await Promise.all([
    checkRateLimit('redis-down:a', 5, 60_000),
    checkRateLimit('redis-down:b', 5, 60_000),
  ]);
  const firstMs = Date.now() - t0;
  assert.deepEqual(first, [true, true]);
  assert.ok(firstMs < 3_000, `jendela awal dibagi bersama, bukan 2s per panggilan (${firstMs}ms)`);

  // Sesudahnya: 20 panggilan harus jauh di bawah 2s total (dulu ~2s EACH)
  const t1 = Date.now();
  for (let i = 0; i < 20; i++) await checkRateLimit('redis-down:c', 100, 60_000);
  const laterMs = Date.now() - t1;
  assert.ok(laterMs < 500, `fallback memory harus seketika, dapat ${laterMs}ms untuk 20 panggilan`);

  // Fallback memory tetap menegakkan batas
  for (let i = 0; i < 5; i++) await checkRateLimit('redis-down:d', 5, 60_000);
  assert.equal(await checkRateLimit('redis-down:d', 5, 60_000), false);
});
