// ============================================================================
// M11: PUBLIC RECORD API + RULES ADMIN
//
// Dua kelompok route:
// 1. /api/p/:pid/collections/:name/records  → END USERS (JWT Bearer)
//    Rules dievaluasi per record/list; admin token juga diterima (bypass).
// 2. /api/admin/projects/:pid/collections/:name/rules → admin atur rules
// ============================================================================

import { Router, acceptsMultipart, type ForgeRequest } from '../core/router.js';
import { getProjectDb } from '../core/projectDbManager.js';
import { requireAdmin, validateToken } from '../platform/adminAuth.js';
import { verifyProjectUserToken } from '../auth/projectUserToken.js';
import { updateCollectionRules, getCollectionByName, createViewCollection } from '../core/schema.js';
import { exportCollection, importCollection } from '../core/collectionJson.js';
import {
  listRecords,
  getRecord,
  createRecordAsync,
  createMultipartRecord,
  createRecordsBatchAsync,
  updateRecordAsync,
  deleteRecord,
  ViewWriteError,
  DuplicateIdError,
  DuplicateEmailError,
  updateMultipartRecord,
  cleanupReplacedFiles,
  cleanupAllRecordFiles,
  checkUpdateAccess, // AUD-4-01: pre-flight gate PATCH multipart
} from '../core/records.js';
import { VersionConflictError, parseIfMatch, assertRecordVersion } from '../core/records.js'; // Ops-21
import { parseBatch, runBatch, type BatchChange } from '../core/batch.js'; // Ops-23
import { StorageQuotaExceededError } from '../core/storageQuota.js'; // AUD-4-04
import { RequestContext } from '../core/query/sqlBuilder.js';
import { ForbiddenError } from '../core/rules.js';
import type { DatabaseSync } from 'node:sqlite';
import { realtimeHub } from '../core/realtime.js';
import { checkSearchRateLimit } from '../core/searchGuard.js'; // M18e
import { checkRateLimit } from '../auth/rateLimiter.js';
import { clientIpFromRequest } from '../auth/clientIp.js';
import { extractApiKey, resolveApiKey, ApiKeyError } from '../auth/apiKeys.js'; // M26
import { extractPersonalKey, resolvePersonalKey } from '../auth/personalKeys.js'; // Ops-24
// M19: agregasi lewat REST publik — WAJIB meneruskan reqCtx supaya listRule
// ikut membatasi baris yang dihitung (COUNT saja sudah membocorkan data).
import { aggregate, AggregateFunction } from '../core/aggregates.js';
import { fireTriggersSafe } from '../core/triggerExecutor.js';
import { fireWebhooks } from '../core/webhooks.js'; // M28
import { vectorSearch, VectorSearchOptions } from '../core/vectorSearch.js'; // M29

// ─── Helper: identitas pemanggil (admin ATAU end user) ──────────────────────
// - Bearer JWT admin (login admin) → bypass rules (undefined ctx)
// - Bearer JWT end user (M09u)     → reqCtx = { auth: {...} }
// - Anonymous                      → reqCtx = { auth: null } (rules tetap jalan)

type MultipartRequest = ForgeRequest & { isMultipart?: boolean; rawBody?: Buffer };


// Admin token = token sesi admin. Kita bedakan dengan cek session store.
function isAdminToken(token: string): boolean {
  return validateToken(token) !== null;
}

function extractBearer(header: string | null | undefined): string | null {
  return header?.startsWith('Bearer ') ? header.slice(7).trim() || null : null;
}

export class UnauthorizedError extends Error {
  code: string;
  constructor(message = 'Invalid or expired token', code = 'UNAUTHORIZED') {
    super(message);
    this.name = 'UnauthorizedError';
    this.code = code;
  }
}

function handleErrorPublic(res: {
  status: (code: number) => { json: (body: unknown) => void };
}, err: unknown): void {
  if (err instanceof ApiKeyError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
    return;
  }
  if (err instanceof UnauthorizedError) {
    res.status(401).json({ error: { code: err.code, message: err.message } });
    return;
  }
  if (err instanceof ForbiddenError) {
    res.status(403).json({ error: { code: 'FORBIDDEN', message: err.message } });
    return;
  }
  if (err instanceof ViewWriteError) {
    res.status(400).json({ error: { code: 'VIEW_READ_ONLY', message: err.message } });
    return;
  }
  if (err instanceof DuplicateIdError) {
    res.status(409).json({ error: { code: 'DOCUMENT_ID_TAKEN', message: err.message } });
    return;
  }
  // M40: email duplikat di auth collection → 409 EMAIL_TAKEN
  if (err instanceof DuplicateEmailError) {
    res.status(409).json({ error: { code: 'EMAIL_TAKEN', message: err.message } });
    return;
  }
  // Ops-21: If-Match tidak cocok → record sudah diubah penulis lain
  if (err instanceof VersionConflictError) {
    res.status(412).json({ error: { code: 'VERSION_CONFLICT', message: err.message } });
    return;
  }
  // AUD-4-04: kuota storage terlampaui → 413 (dari multipartToRecordData)
  if (err instanceof StorageQuotaExceededError) {
    res.status(413).json({ error: { code: 'QUOTA_EXCEEDED', message: err.message } });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal error';
  const status = /not found/i.test(message) ? 404 : 400;
  res.status(status).json({ error: { code: status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message } });
}

export function createPublicRouter(): Router {
  const router = new Router();

  // ═══════════════════════════════════════════════════════════════════════
  // ADMIN: atur rules collection
  // ═══════════════════════════════════════════════════════════════════════

  // PATCH /api/admin/projects/:pid/collections/:name/rules
  router.patch('/api/admin/projects/:pid/collections/:name/rules', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const body = (req.body ?? {}) as Record<string, unknown>;
      // Hanya 5 key yang dikenal; nilainya string | null
      const allowed = ['listRule', 'viewRule', 'createRule', 'updateRule', 'deleteRule'] as const;
      const rules: Record<string, string | null> = {};
      for (const key of allowed) {
        if (key in body) {
          const v = body[key];
          if (v !== null && typeof v !== 'string') {
            res.status(400).json({ error: { code: 'BAD_REQUEST', message: `${key} must be a string or null` } });
            return;
          }
          rules[key] = v as string | null;
        }
      }
      const meta = updateCollectionRules(db, req.params.name, rules);
      res.json({
        rules: meta.rules,
        previousSchemaVersion: meta.previousSchemaVersion,
        schemaVersion: meta.schemaVersion,
      });
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // ADMIN: create VIEW collection (M16a)
  // ═══════════════════════════════════════════════════════════════════════

  router.post('/api/admin/projects/:pid/views', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const body = (req.body ?? {}) as {
        name?: string;
        viewQuery?: string;
        rules?: Record<string, string | null>;
      };
      if (!body.name || !body.viewQuery) {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: 'name and viewQuery are required (viewQuery must be a SELECT ...)' },
        });
        return;
      }
      const meta = createViewCollection(db, {
        name: body.name,
        viewQuery: body.viewQuery,
        rules: body.rules,
      });
      res.status(201).json({ collection: meta });
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // ADMIN: IMPORT/EXPORT JSON (M16c)
  // ═══════════════════════════════════════════════════════════════════════

  // GET export → JSON file download
  router.get('/api/admin/projects/:pid/collections/:name/export', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const json = exportCollection(db, req.params.name);
      res.raw.setHeader('Content-Type', 'application/json');
      res.raw.setHeader(
        'Content-Disposition',
        `attachment; filename="${req.params.name}-export.json"`
      );
      res.raw.end(json);
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // POST import ← JSON body (data + mode)
  router.post('/api/admin/projects/:pid/collections/import', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const body = (req.body ?? {}) as { data?: string | object; mode?: 'create' | 'replace' | 'merge' };
      if (!body.data) {
        res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'data (JSON export) is required' } });
        return;
      }
      const json = typeof body.data === 'string' ? body.data : JSON.stringify(body.data);
      const result = importCollection(db, json, { mode: body.mode });
      res.status(201).json(result);
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // PUBLIC: records untuk END USERS (rules aktif)
  // ═══════════════════════════════════════════════════════════════════════

  // GET list
  // M18e: rate limit KHUSUS request dengan ?search= (FTS scan mahal, anti
  // dictionary-abuse). List biasa tanpa search tidak terbatas.
  router.get('/api/p/:pid/collections/:name/records', async (req, res) => {
    try {
      const searchQ = req.query.get('search') ?? undefined; // M17b
      if (searchQ) {
        // TRUST_PROXY-aware (AUD-1-01) — IP socket mentah di belakang Caddy =
        // IP proxy → semua user berbagi satu jatah search per project.
        const ip = clientIpFromRequest(req);
        const allowed = await checkSearchRateLimit(req.params.pid, ip);
        if (!allowed) {
          res.status(429).json({
            error: { code: 'RATE_LIMITED', message: 'Too many search requests. Please try again shortly.' },
          });
          return;
        }
      }
      const db = getProjectDb(req.params.pid);
      const reqCtx = await resolveEndUserCtx(req, db, { pid: req.params.pid }); // admin/apikey → undefined (bypass)
      const result = listRecords(db, req.params.name, {
        filter: req.query.get('filter') ?? undefined,
        sort: req.query.get('sort') ?? undefined,
        fields: req.query.get('fields') ?? undefined,
        expand: req.query.get('expand') ?? undefined, // M19
        page: req.query.get('page') ? parseInt(req.query.get('page')!, 10) : 1,
        perPage: req.query.get('perPage') ? parseInt(req.query.get('perPage')!, 10) : 20,
        reqCtx,
        search: searchQ,
      });
      res.json(result);
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // M19: GET /api/p/:pid/collections/:name/aggregate
  //   ?function=count|sum|avg|min|max&field=&filter=&groupBy=
  // Berbeda dari jalur admin: reqCtx DITERUSKAN, sehingga listRule membatasi
  // baris yang ikut dihitung. Tanpa ini, end user bisa meng-COUNT baris milik
  // user lain meski tidak satu pun record bisa dibaca.
  router.get('/api/p/:pid/collections/:name/aggregate', async (req, res) => {
    try {
      const fn = req.query.get('function');
      if (!fn) {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: "Query param 'function' is required (count|sum|avg|min|max)" },
        });
        return;
      }
      if (!['count', 'sum', 'avg', 'min', 'max'].includes(fn)) {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: `Unknown aggregate function: '${fn}'` },
        });
        return;
      }
      const db = getProjectDb(req.params.pid);
      const reqCtx = await resolveEndUserCtx(req, db, { pid: req.params.pid });
      const field = req.query.get('field') ?? undefined;
      if (fn !== 'count' && !field) {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: `Aggregate '${fn}' membutuhkan query param 'field'` },
        });
        return;
      }
      const result = aggregate(db, req.params.name, {
        function: fn as AggregateFunction,
        field,
        filter: req.query.get('filter') ?? undefined,
        groupBy: req.query.get('groupBy') ?? undefined,
        reqCtx,
      });
      res.json(result);
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // M29: POST /api/p/:pid/collections/:name/vector-search
  //   Body: { vector: [0.1, ...], k?, field?, metric?, minScore?, filter? }
  //   → { items: [{id, score, record}], totalSearched, vectorField, metric, durationMs }
  //   listRule ditegakkan (sama seperti aggregate M19 — similarity bocor data).
  router.post('/api/p/:pid/collections/:name/vector-search', async (req, res) => {
    try {
      // AUD-2-05: vector-search = full-scan + parse semua vector per request.
      // Batasi 30/menit per (project, IP) — sejajar semangat searchGuard M18e
      // (sebelumnya TIDAK ADA limit → permukaan DoS di collection publik).
      const vsIp = clientIpFromRequest(req);
      if (!(await checkRateLimit(`vector-search:${req.params.pid}:${vsIp}`, 30, 60_000))) {
        res.status(429).json({
          error: { code: 'RATE_LIMITED', message: 'Too many vector search requests. Please try again shortly.' },
        });
        return;
      }

      const db = getProjectDb(req.params.pid);
      const body = (req.body ?? {}) as {
        vector?: number[]; k?: number; field?: string;
        metric?: string; minScore?: number; filter?: string;
      };
      if (!Array.isArray(body.vector) || body.vector.length === 0) {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: 'vector (array of numbers) is required' },
        });
        return;
      }
      const metric = body.metric === 'l2' ? 'l2' as const : 'cosine' as const;
      const reqCtx = await resolveEndUserCtx(req, db, { pid: req.params.pid });
      const result = vectorSearch(db, req.params.name, {
        vector: body.vector,
        k: body.k,
        field: body.field,
        metric,
        minScore: body.minScore,
        filter: body.filter,
        reqCtx,
      });
      res.json(result);
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // GET satu record (view)
  router.get('/api/p/:pid/collections/:name/records/:id', async (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const reqCtx = await resolveEndUserCtx(req, db, { pid: req.params.pid });
      const record = getRecord(db, req.params.name, req.params.id, reqCtx, {
        expand: req.query.get('expand') ?? undefined, // M19
      });
      if (!record) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Record not found' } });
        return;
      }
      res.json({ record });
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // POST create
  router.post('/api/p/:pid/collections/:name/records', acceptsMultipart, async (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const reqCtx = await resolveEndUserCtx(req, db, { pid: req.params.pid, write: true });

      const meta = getCollectionByName(db, req.params.name);
      if (!meta) throw new Error(`Collection '${req.params.name}' not found`);
      const { isMultipart, rawBody } = req as MultipartRequest;
      const record = isMultipart && rawBody
        ? await createMultipartRecord(db, req.params.pid, meta, rawBody, req.headers['content-type'] ?? '', reqCtx)
        : await createRecordAsync(db, req.params.name, (req.body ?? {}) as Record<string, unknown>, reqCtx);
      // M13: broadcast ke realtime subscribers (setelah DB sukses)
      realtimeHub.publish(db, meta, 'create', record as Record<string, unknown>, req.params.pid);
      // M15b: jalankan functions yang ter-trigger (setelah realtime)
      // M28: webhook outbound (fire-and-forget)
      fireWebhooks(db, {
        projectId: req.params.pid,
        action: 'create',
        collection: req.params.name,
        record: record as Record<string, unknown>,
      });
      fireTriggersSafe(db, req.params.name, 'create', record as Record<string, unknown>, undefined, 0, req.params.pid);
      res.status(201).json({ record });
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // Ops-2: POST /api/p/:pid/collections/:name/records/batch — batch transaksional
  // untuk END USER. Semua record dalam SATU transaksi (semua sukses / semua
  // rollback). Rules dievaluasi per record terhadap reqCtx — batch TIDAK
  // melewati keamanan. Maks 100 record per batch.
  router.post('/api/p/:pid/collections/:name/records/batch', async (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const reqCtx = await resolveEndUserCtx(req, db, { pid: req.params.pid, write: true });

      const meta = getCollectionByName(db, req.params.name);
      if (!meta) throw new Error(`Collection '${req.params.name}' not found`);

      const body = (req.body ?? {}) as { records?: Record<string, unknown>[] };
      if (!Array.isArray(body.records) || body.records.length === 0) {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: 'records must be a non-empty array' },
        });
        return;
      }
      if (body.records.length > 100) {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: 'a batch may hold at most 100 records' },
        });
        return;
      }

      const created = await createRecordsBatchAsync(db, req.params.name, body.records, reqCtx);

      // Side effects SETELAH commit (pola yang sama dengan single create)
      for (const record of created) {
        realtimeHub.publish(db, meta, 'create', record as Record<string, unknown>, req.params.pid);
        fireWebhooks(db, {
          projectId: req.params.pid,
          action: 'create',
          collection: req.params.name,
          record: record as Record<string, unknown>,
        });
        fireTriggersSafe(db, req.params.name, 'create', record as Record<string, unknown>, undefined, 0, req.params.pid);
      }
      res.status(201).json({ records: created, count: created.length });
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // PATCH update
  router.patch('/api/p/:pid/collections/:name/records/:id', acceptsMultipart, async (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const reqCtx = await resolveEndUserCtx(req, db, { pid: req.params.pid, write: true });
      const meta = getCollectionByName(db, req.params.name);
      if (!meta) throw new Error(`Collection '${req.params.name}' not found`);

      // AUD-4-01: multipart PATCH MENULIS FILE ke disk (updateMultipartRecord) —
      // validasi eksistensi record + updateRule SEBELUM parsing multipart.
      // Sebelumnya rid hasil decode %2F ('../..') menulis file DI LUAR storage
      // root (dan caller tanpa izin meninggalkan orphan) sebelum updateRecord
      // sempat menjawab 404/403.
      const access = checkUpdateAccess(db, req.params.name, req.params.id, reqCtx);
      if (!access.allowed) {
        const notFound = access.reason === 'not_found';
        res.status(notFound ? 404 : 403).json({
          error: {
            code: notFound ? 'NOT_FOUND' : 'FORBIDDEN',
            message: notFound ? 'Record not found' : 'You do not have permission to update this record',
          },
        });
        return;
      }

      // Ops-21: tolak versi lama SEBELUM file multipart ditulis ke disk.
      // Pengecekan yang menentukan diulang di updateRecord, di dalam write lock.
      const expectedUpdated = parseIfMatch(req.headers['if-match']);
      assertRecordVersion(access.existing, expectedUpdated);

      // M14: snapshot file lama SEBELUM update (untuk cleanup yang diganti)
      const oldRecord = access.existing;
      // Multipart: updateMultipartRecord menghapus file yang baru ditulis bila
      // update gagal (dulu tertinggal sebagai orphan pemakan kuota).
      const { isMultipart, rawBody } = req as MultipartRequest;
      let body: Record<string, unknown>;
      let record;
      if (isMultipart && rawBody) {
        ({ record, data: body } = await updateMultipartRecord(
          db, req.params.pid, meta, req.params.id, rawBody, req.headers['content-type'] ?? '', reqCtx, expectedUpdated
        ));
      } else {
        body = (req.body ?? {}) as Record<string, unknown>;
        record = await updateRecordAsync(db, req.params.name, req.params.id, body, reqCtx, expectedUpdated);
      }
      if (!record) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Record not found' } });
        return;
      }

      // M14: hapus file lama yang diganti (setelah UPDATE sukses)
      if (oldRecord) {
        await cleanupReplacedFiles(req.params.pid, meta, req.params.id, oldRecord, body);
      }

      // M13: broadcast ke realtime subscribers
      realtimeHub.publish(db, meta, 'update', record as Record<string, unknown>, req.params.pid);
      // M28: webhook outbound (fire-and-forget, dengan previous)
      fireWebhooks(db, {
        projectId: req.params.pid,
        action: 'update',
        collection: req.params.name,
        record: record as Record<string, unknown>,
        previous: (oldRecord ?? null) as Record<string, unknown> | null,
      });
      // M15b: jalankan trigger dengan previous = snapshot sebelum update
      fireTriggersSafe(
        db,
        req.params.name,
        'update',
        record as Record<string, unknown>,
        oldRecord ?? undefined,
        0,
        req.params.pid
      );

      res.json({ record });
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // DELETE
  router.delete('/api/p/:pid/collections/:name/records/:id', async (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const reqCtx = await resolveEndUserCtx(req, db, { pid: req.params.pid, write: true });
      const meta = getCollectionByName(db, req.params.name);

      // M38: snapshot record SEBELUM delete (untuk realtime/webhook/trigger payload)
      // Tanpa ini, SSE delete event hanya berisi {id} — subscriber yang
      // filter by userId tidak bisa match (userId tidak ada di payload).
      const snapshot = meta ? getRecord(db, req.params.name, req.params.id) : null;

      // AUD-6-03: collector anak ter-cascade — dipakai untuk fan-out event +
      // file cleanup (dulu anak ter-cascade hilang diam-diam tanpa event dan
      // filenya jadi orphan).
      const cascaded: { collection: string; record: Record<string, unknown> }[] = [];
      const ok = deleteRecord(db, req.params.name, req.params.id, reqCtx, cascaded);
      if (!ok) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Record not found' } });
        return;
      }
      // M14: hapus file fisik (setelah DB sukses)
      if (meta) {
        // M38: broadcast delete dengan FULL record snapshot (bukan hanya {id})
        // → subscriber bisa filter by userId, webhook punya context lengkap
        const deletePayload = (snapshot ?? { id: req.params.id }) as Record<string, unknown>;
        realtimeHub.publish(db, meta, 'delete', deletePayload, req.params.pid);
        // M28: webhook outbound (dengan full snapshot)
        fireWebhooks(db, {
          projectId: req.params.pid,
          action: 'delete',
          collection: req.params.name,
          record: deletePayload,
        });
        // M15b: trigger delete (dengan full snapshot)
        fireTriggersSafe(db, req.params.name, 'delete', deletePayload, undefined, 0, req.params.pid);
        if (snapshot) await cleanupAllRecordFiles(db, req.params.pid, meta, snapshot);
        // AUD-6-03: anak yang ikut ter-cascade → event + trigger + file juga
        for (const c of cascaded) {
          const cMeta = getCollectionByName(db, c.collection);
          if (cMeta) realtimeHub.publish(db, cMeta, 'delete', c.record, req.params.pid);
          fireWebhooks(db, {
            projectId: req.params.pid,
            action: 'delete',
            collection: c.collection,
            record: c.record,
          });
          fireTriggersSafe(db, c.collection, 'delete', c.record, undefined, 0, req.params.pid);
          if (cMeta) await cleanupAllRecordFiles(db, req.params.pid, cMeta, c.record);
        }
      }
      res.json({ success: true });
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // Ops-23: batch lintas koleksi (create/update/delete) dalam satu transaksi.
  router.post('/api/p/:pid/batch', async (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const reqCtx = await resolveEndUserCtx(req, db, { pid: req.params.pid, write: true });
      const { results, changes } = await runBatch(db, parseBatch(req.body), reqCtx);
      await afterBatch(db, req.params.pid, changes);
      res.json({ results });
    } catch (err) {
      handleErrorPublic(res, err);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // AUTH COLLECTION AUTHENTICATION — DIHAPUS (Tahap 4, 2026-09-19)
  //
  // Endpoint `auth-with-password`, `auth-refresh`, dan `auth-logout` dihapus
  // setelah masa deprecation Ops-11 berlalu tanpa pemanggil tersisa.
  // Autentikasi end-user kini HANYA lewat platform auth `/api/p/:pid/auth/*`
  // (`_auth_users`) di `api/authRoutes.ts`.
  //
  // Collection `type='auth'` sendiri TIDAK dihapus: CRUD record-nya tetap
  // berjalan normal. Yang hilang hanya jalur login lewat collection.
  // ═══════════════════════════════════════════════════════════════════════

    return router;
  }

// ─── Ops-23: efek samping batch, dijalankan setelah commit ───────────────────

async function afterBatch(db: DatabaseSync, projectId: string, changes: BatchChange[]): Promise<void> {
  // File yang diganti dibandingkan antara isi SEBELUM batch dan isi terakhir,
  // supaya dua update pada record yang sama tidak menghapus file yang masih dipakai.
  const replaced = new Map<string, { collection: string; before: Record<string, unknown>; after: Record<string, unknown> }>();

  for (const { action, collection, record, previous } of changes) {
    const meta = getCollectionByName(db, collection);
    if (meta) realtimeHub.publish(db, meta, action, record, projectId);
    fireWebhooks(db, { projectId, action, collection, record, ...(previous ? { previous } : {}) });
    fireTriggersSafe(db, collection, action, record, previous, 0, projectId);

    if (action === 'update' && previous) {
      const key = `${collection}:${record.id}`;
      replaced.set(key, { collection, before: replaced.get(key)?.before ?? previous, after: record });
    }
  }

  for (const { collection, before, after } of replaced.values()) {
    const meta = getCollectionByName(db, collection);
    if (meta) await cleanupReplacedFiles(projectId, meta, String(after.id), before, after);
  }
  for (const { action, collection, record } of changes) {
    const meta = action === 'delete' ? getCollectionByName(db, collection) : null;
    if (meta) await cleanupAllRecordFiles(db, projectId, meta, record);
  }
}

// ─── M14: ambil record utk snapshot file lama (API layer) ────────────────────

function getRecordRawPublic(
  db: DatabaseSync,
  collection: string,
  id: string
): Record<string, unknown> | null {
  // Pakai getRecord tanpa ctx (admin view — bypass rules)
  const rec = getRecord(db, collection, id);
  return rec as unknown as Record<string, unknown> | null;
}

// ─── Helper: resolve JWT → RequestContext (untuk end user) ──────────────────
// M18b: verifyToken ASYNC (jose) — helper jadi async
// M26: API key (Bearer bf_... / X-API-Key) → service access:
//      - scope divalidasi (write untuk route mutasi)
//      - valid → undefined ctx (bypass rules, seperti admin)
//      - invalid → ApiKeyError (401/403/429) — dipetakan handleErrorPublic

async function resolveEndUserCtx(
  req: { headers: { authorization?: string; 'x-api-key'?: string } },
  db: DatabaseSync | null = null,
  opts: { write?: boolean; pid?: string } = {}
): Promise<RequestContext> {
  // M26: jalur API key (hanya jika route mengizinkan — db diteruskan)
  const apiKey = extractApiKey(req.headers as Record<string, unknown>);
  if (apiKey && db && opts.pid) {
    await resolveApiKey(db, apiKey, { write: opts.write, pid: opts.pid });
    return undefined as unknown as RequestContext; // service → bypass rules
  }

  // Ops-24: kunci pribadi bertindak sebagai pemiliknya — rules TETAP berlaku
  const personalKey = extractPersonalKey(req.headers as Record<string, unknown>);
  if (personalKey && db && opts.pid) {
    return { auth: await resolvePersonalKey(db, personalKey, { write: opts.write, pid: opts.pid }) };
  }

  const bearer = extractBearer(req.headers.authorization ?? null);
  if (bearer) {
    if (isAdminToken(bearer)) {
      return undefined as unknown as RequestContext; // admin → bypass (jangan dipakai)
    }
    const result = await verifyProjectUserToken(bearer, opts.pid ?? '');
    if (result.valid && result.payload) {
      return {
        auth: {
          id: String(result.payload.sub ?? ''),
          email: String(result.payload.email ?? ''),
        },
      };
    }
    const reason = result.reason === 'expired' ? 'Token kedaluwarsa' : 'Invalid token';
    throw new UnauthorizedError(reason);
  }
  return { auth: null }; // anonymous — rules tetap dievaluasi (rule "" tetap boleh)
}

// ─── M40: helper auth-collection (refresh/logout via refresh token) ─────────
