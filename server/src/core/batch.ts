// ============================================================================
// Ops-23: batch umum — buat, ubah, dan hapus record lintas koleksi dalam SATU
// transaksi: semua tersimpan atau tidak ada sama sekali. Rules, ownership, dan
// cascade tetap dievaluasi per operasi oleh fungsi record yang sama dengan
// endpoint tunggal. Efek samping (realtime, webhook, trigger, file) dijalankan
// pemanggil SETELAH commit dari daftar `changes`.
// ============================================================================

import type { DatabaseSync } from 'node:sqlite';
import { withCashflowWriteLock } from './cashflowIntegrity.js';
import {
  createRecord,
  updateRecord,
  deleteRecord,
  getRecord,
  parseIfMatch,
  prepareCreateHashes,
  prepareUpdateHashes,
  type ForgeRecord,
} from './records.js';
import type { RequestContext } from './query/sqlBuilder.js';

export const MAX_BATCH_OPERATIONS = 200;

export type BatchOperation =
  | { action: 'create'; collection: string; data: Record<string, unknown> }
  | { action: 'update'; collection: string; id: string; data: Record<string, unknown>; expectedUpdated?: string }
  | { action: 'delete'; collection: string; id: string };

export type BatchResult = { record: ForgeRecord } | { success: true };

export interface BatchChange {
  action: 'create' | 'update' | 'delete';
  collection: string;
  record: Record<string, unknown>;
  /** Isi record sebelum operasi ini (hanya update). */
  previous?: Record<string, unknown>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Tambahkan nomor operasi ke pesan error tanpa mengubah jenisnya (status HTTP tetap). */
function at<T>(index: number, work: () => T): T {
  try {
    return work();
  } catch (err) {
    if (err instanceof Error) err.message = `requests[${index}]: ${err.message}`;
    throw err;
  }
}

/** Periksa bentuk body `{ requests: [...] }`; melempar Error dengan pesan untuk klien. */
export function parseBatch(body: unknown): BatchOperation[] {
  const requests = isObject(body) ? body.requests : undefined;
  if (!Array.isArray(requests) || requests.length === 0) {
    throw new Error('requests must be a non-empty array');
  }
  if (requests.length > MAX_BATCH_OPERATIONS) {
    throw new Error(`a batch may hold at most ${MAX_BATCH_OPERATIONS} requests`);
  }
  return requests.map((item, index) => at(index, (): BatchOperation => {
    if (!isObject(item)) throw new Error('must be an object');
    const { action, collection, id, data, expectedUpdated } = item;
    if (action !== 'create' && action !== 'update' && action !== 'delete') {
      throw new Error("action must be 'create', 'update' or 'delete'");
    }
    if (typeof collection !== 'string' || !collection) throw new Error('collection is required');
    if (action !== 'create' && (typeof id !== 'string' || !id)) throw new Error('id is required');
    if (action !== 'delete' && !isObject(data)) throw new Error('data must be an object');

    if (action === 'delete') return { action, collection, id: id as string };
    const fields = data as Record<string, unknown>;
    if (action === 'create') {
      return { action, collection, data: id === undefined ? { ...fields } : { ...fields, id } };
    }
    return {
      action,
      collection,
      id: id as string,
      data: fields,
      expectedUpdated: expectedUpdated === undefined ? undefined : parseIfMatch(String(expectedUpdated)),
    };
  }));
}

export async function runBatch(
  db: DatabaseSync,
  operations: BatchOperation[],
  reqCtx?: RequestContext
): Promise<{ results: BatchResult[]; changes: BatchChange[] }> {
  // Hash password di luar transaksi (scrypt async), sama seperti jalur tunggal.
  const hashes: (Awaited<ReturnType<typeof prepareCreateHashes>> | undefined)[] = [];
  for (const op of operations) {
    hashes.push(
      op.action === 'create' ? await prepareCreateHashes(db, op.collection, op.data, reqCtx)
      : op.action === 'update' ? await prepareUpdateHashes(db, op.collection, op.id, op.data, reqCtx)
      : undefined
    );
  }

  return withCashflowWriteLock(db, () => {
    const changes: BatchChange[] = [];
    // Record yang sudah hilang oleh operasi sebelumnya (langsung atau cascade):
    // menghapusnya lagi dalam batch yang sama bukan kesalahan.
    const removed = new Set<string>();

    const results = operations.map((op, index) => at(index, (): BatchResult => {
      const { collection } = op;
      if (op.action === 'create') {
        const record = createRecord(db, collection, { ...op.data }, reqCtx, undefined, hashes[index]);
        removed.delete(`${collection}:${record.id}`);
        changes.push({ action: 'create', collection, record });
        return { record };
      }
      if (op.action === 'update') {
        const previous = getRecord(db, collection, op.id);
        const record = updateRecord(db, collection, op.id, op.data, reqCtx, hashes[index], op.expectedUpdated);
        if (!previous || !record) throw new Error('Record not found');
        changes.push({ action: 'update', collection, record, previous });
        return { record };
      }
      if (removed.has(`${collection}:${op.id}`)) return { success: true };
      const snapshot = getRecord(db, collection, op.id);
      const cascaded: { collection: string; record: Record<string, unknown> }[] = [];
      if (!snapshot || !deleteRecord(db, collection, op.id, reqCtx, cascaded)) {
        throw new Error('Record not found');
      }
      for (const gone of [{ collection, record: snapshot as Record<string, unknown> }, ...cascaded]) {
        removed.add(`${gone.collection}:${gone.record.id}`);
        changes.push({ action: 'delete', ...gone });
      }
      return { success: true };
    }));

    return { results, changes };
  });
}
