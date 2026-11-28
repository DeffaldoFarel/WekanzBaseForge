// ============================================================================
// M15a: FUNCTION ROUTES — CRUD (admin) + EXECUTE (admin & public)
//
// Admin endpoints (kelola function):
//   POST   /api/admin/projects/:pid/functions            → buat
//   GET    /api/admin/projects/:pid/functions            → list
//   PATCH  /api/admin/projects/:pid/functions/:name      → ubah code/enabled
//   DELETE /api/admin/projects/:pid/functions/:name      → hapus
//   POST   /api/admin/projects/:pid/functions/:name/execute → jalankan + log
//
// Public endpoint (END USERS — hanya function yang enabled):
//   POST   /api/p/:pid/functions/:name/execute → { body } → hasil sandbox
//
// Response execute selalu berisi logs — transparansi penting untuk debug,
// dan ini juga MELATIH pola M15b (triggers) yang akan memakai log sama.
// ============================================================================

import { Router } from '../core/router.js';
import { requireAdmin } from '../platform/adminAuth.js';
import { getProjectDb } from '../core/projectDbManager.js';
import { listCollections, getCollectionByName } from '../core/schema.js';
import {
  initFunctionsTable,
  createFunction,
  listFunctions,
  getFunctionByName,
  updateFunction,
  deleteFunction,
} from '../core/functionsStore.js';
import { runFunctionCode } from '../core/functionRunner.js';
import { fireTriggersSafe } from '../core/triggerExecutor.js';
import { realtimeHub } from '../core/realtime.js';
import { setSecret, listSecrets, deleteSecret, getSecretsForFunction } from '../core/secretsStore.js';
import { setModule, listModules, getModule, deleteModule } from '../core/moduleRegistry.js';
import { listExecutions, clearExecutions } from '../core/executionLog.js';
import { checkRateLimit } from '../auth/rateLimiter.js';
import { clientIpFromRequest } from '../auth/clientIp.js';
import type { RequestContext } from '../core/query/sqlBuilder.js';
import { verifyProjectUserToken } from '../auth/projectUserToken.js';
import { validateToken } from '../platform/adminAuth.js';

// Helper: auth end user dari Bearer JWT (anonymous → auth: null)
// M18b: verifyToken ASYNC (jose) — helper jadi async juga
async function resolveUserAuth(req: { headers: { authorization?: string }; params: Record<string, string> }): Promise<RequestContext['auth']> {
  const auth = req.headers.authorization;
  const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!bearer || validateToken(bearer)) return null; // admin token → tidak dipakai sebagai user
  const result = await verifyProjectUserToken(bearer, req.params.pid);
  if (result.valid && result.payload) {
    return { id: String(result.payload.sub ?? ''), email: String(result.payload.email ?? '') };
  }
  return null;
}

export function createFunctionRouter(): Router {
  const router = new Router();

  // ═════════════════════════════════════════════════════════════════════
  // ADMIN: CRUD
  // ═════════════════════════════════════════════════════════════════════

  router.post('/api/admin/projects/:pid/functions', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const body = (req.body ?? {}) as {
        name?: string;
        code?: string;
        enabled?: boolean;
        timeoutMs?: number;
        triggers?: { collection: string; actions: string[] }[];
        schedule?: string | null;
        httpAllow?: string[];
        timezone?: string;
        dbAccess?: boolean;
        callable?: boolean;
        modules?: string[];
        memoryMb?: number;
      };
      if (!body.name || !body.code) {
        res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'name and code are required' } });
        return;
      }
      // Validasi trigger collection terhadap skema project
      let triggers;
      if (Array.isArray(body.triggers)) {
        const existing = listCollections(db).map((c) => c.name);
        triggers = body.triggers.map((t) => ({
          collection: t.collection,
          actions: t.actions as ('create' | 'update' | 'delete')[],
        }));
        for (const t of triggers) {
          if (!existing.includes(t.collection)) {
            res.status(400).json({
              error: { code: 'BAD_REQUEST', message: `Trigger collection '${t.collection}' does not exist in this project` },
            });
            return;
          }
        }
      }
      const fn = createFunction(db, {
        name: body.name,
        code: body.code,
        enabled: body.enabled,
        timeoutMs: body.timeoutMs,
        triggers,
        schedule: body.schedule,
        httpAllow: body.httpAllow, // M25
        timezone: body.timezone, // M39
        dbAccess: body.dbAccess, // M41
        callable: body.callable, // Audit F-01
        modules: body.modules, // M43
        memoryMb: body.memoryMb, // M44
      });
      res.status(201).json({ function: fn });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      const status = /already exists/i.test(message) ? 409 : 400;
      res.status(status).json({ error: { code: status === 409 ? 'CONFLICT' : 'BAD_REQUEST', message } });
    }
  });

  router.get('/api/admin/projects/:pid/functions', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      res.json({ functions: listFunctions(db) });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  router.get('/api/admin/projects/:pid/functions/:name', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const fn = getFunctionByName(db, req.params.name);
      if (!fn) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Function not found' } });
        return;
      }
      res.json({ function: fn });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  router.patch('/api/admin/projects/:pid/functions/:name', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const body = (req.body ?? {}) as {
        code?: string;
        enabled?: boolean;
        timeoutMs?: number;
        triggers?: { collection: string; actions: string[] }[];
        schedule?: string | null;
        httpAllow?: string[];
        timezone?: string;
        dbAccess?: boolean;
        callable?: boolean;
        modules?: string[];
        memoryMb?: number;
      };
      // Validasi trigger collection terhadap skema project
      let triggers;
      if (Array.isArray(body.triggers)) {
        const existing = listCollections(db).map((c) => c.name);
        for (const t of body.triggers) {
          if (!existing.includes(t.collection)) {
            res.status(400).json({
              error: { code: 'BAD_REQUEST', message: `Trigger collection '${t.collection}' does not exist in this project` },
            });
            return;
          }
        }
        triggers = body.triggers.map((t) => ({
          collection: t.collection,
          actions: t.actions as ('create' | 'update' | 'delete')[],
        }));
      }
      const fn = updateFunction(db, req.params.name, {
        code: body.code,
        enabled: body.enabled,
        timeoutMs: body.timeoutMs,
        triggers,
        schedule: body.schedule,
        httpAllow: body.httpAllow, // M25: undefined = tidak disentuh
        timezone: body.timezone, // M39: undefined = tidak disentuh
        dbAccess: body.dbAccess, // M41: undefined = tidak disentuh
        callable: body.callable, // Audit F-01: undefined = tidak disentuh
        modules: body.modules, // M43: undefined = tidak disentuh
        memoryMb: body.memoryMb, // M44: undefined = tidak disentuh
      });
      if (!fn) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Function not found' } });
        return;
      }
      res.json({ function: fn });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  router.delete('/api/admin/projects/:pid/functions/:name', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const ok = deleteFunction(db, req.params.name);
      if (!ok) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Function not found' } });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // ═════════════════════════════════════════════════════════════════════
  // SECRETS — M42 (admin-only; nilai TIDAK pernah dikembalikan)
  // ═════════════════════════════════════════════════════════════════════

  // PUT /api/admin/projects/:pid/functions/:name/secrets  { key, value }
  router.put('/api/admin/projects/:pid/functions/:name/secrets', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const fn = getFunctionByName(db, req.params.name);
      if (!fn) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Function not found' } });
        return;
      }
      const body = (req.body ?? {}) as { key?: string; value?: string };
      if (!body.key || body.value === undefined) {
        res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'key and value are required' } });
        return;
      }
      setSecret(db, req.params.name, body.key, body.value);
      res.json({ success: true, key: body.key });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // GET /api/admin/projects/:pid/functions/:name/secrets → metadata (TANPA nilai)
  router.get('/api/admin/projects/:pid/functions/:name/secrets', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const fn = getFunctionByName(db, req.params.name);
      if (!fn) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Function not found' } });
        return;
      }
      res.json({ secrets: listSecrets(db, req.params.name) });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // DELETE /api/admin/projects/:pid/functions/:name/secrets/:key
  router.delete('/api/admin/projects/:pid/functions/:name/secrets/:key', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const fn = getFunctionByName(db, req.params.name);
      if (!fn) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Function not found' } });
        return;
      }
      const ok = deleteSecret(db, req.params.name, req.params.key);
      if (!ok) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Secret not found' } });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // ═════════════════════════════════════════════════════════════════════
  // EXECUTION LOGS — M46 (admin-only; riwayat eksekusi function)
  // ═════════════════════════════════════════════════════════════════════

  // GET /api/admin/projects/:pid/functions/:name/logs?page&perPage
  router.get('/api/admin/projects/:pid/functions/:name/logs', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const fn = getFunctionByName(db, req.params.name);
      if (!fn) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Function not found' } });
        return;
      }
      const result = listExecutions(db, {
        functionName: req.params.name,
        page: req.query.get('page') ? parseInt(req.query.get('page')!, 10) : 1,
        perPage: req.query.get('perPage') ? parseInt(req.query.get('perPage')!, 10) : 20,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // GET /api/admin/projects/:pid/logs?page&perPage — riwayat SEMUA function
  router.get('/api/admin/projects/:pid/logs', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const result = listExecutions(db, {
        page: req.query.get('page') ? parseInt(req.query.get('page')!, 10) : 1,
        perPage: req.query.get('perPage') ? parseInt(req.query.get('perPage')!, 10) : 20,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // DELETE /api/admin/projects/:pid/functions/:name/logs — bersihkan riwayat
  router.delete('/api/admin/projects/:pid/functions/:name/logs', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const fn = getFunctionByName(db, req.params.name);
      if (!fn) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Function not found' } });
        return;
      }
      const cleared = clearExecutions(db, req.params.name);
      res.json({ success: true, cleared });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // ═════════════════════════════════════════════════════════════════════
  // MODULES — M43 (admin-only; kode bersama yang di-load sebagai $lib)
  // ═════════════════════════════════════════════════════════════════════

  // PUT /api/admin/projects/:pid/modules/:name  { code }
  router.put('/api/admin/projects/:pid/modules/:name', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const body = (req.body ?? {}) as { code?: string };
      if (!body.code) {
        res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'code is required' } });
        return;
      }
      setModule(db, req.params.name, body.code);
      res.json({ success: true, name: req.params.name });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // GET /api/admin/projects/:pid/modules → metadata semua modul
  router.get('/api/admin/projects/:pid/modules', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      res.json({ modules: listModules(db) });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // GET /api/admin/projects/:pid/modules/:name → satu modul (dengan kode)
  router.get('/api/admin/projects/:pid/modules/:name', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const mod = getModule(db, req.params.name);
      if (!mod) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Module not found' } });
        return;
      }
      res.json({ module: mod });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // DELETE /api/admin/projects/:pid/modules/:name
  router.delete('/api/admin/projects/:pid/modules/:name', requireAdmin, (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const ok = deleteModule(db, req.params.name);
      if (!ok) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Module not found' } });
        return;
      }
      res.json({ success: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
  });

  // ═════════════════════════════════════════════════════════════════════
  // EXECUTE — admin (selalu, + logs detail)
  // ═════════════════════════════════════════════════════════════════════

  router.post('/api/admin/projects/:pid/functions/:name/execute', requireAdmin, async (req, res) => {
    try {
      const db = getProjectDb(req.params.pid);
      const fn = getFunctionByName(db, req.params.name);
      if (!fn) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Function not found' } });
        return;
      }

      const body = (req.body ?? {}) as { body?: unknown; query?: Record<string, string> };
      const result = await runFunctionCode(fn.code, {
        body: body.body ?? {},
        query: body.query ?? {},
        auth: null,
        timeoutMs: fn.timeoutMs,
        memoryLimitMb: fn.memoryMb, // M44
        httpAllow: fn.httpAllow, // M25: allowlist $http per function
        // M41: $db in-process. depth 0 = invoke langsung → tulisan $db
        // boleh memicu trigger; onDbWrite disuntik agar reaksi tetap jalan.
        projectDb: db,
        dbAccess: fn.dbAccess,
        depth: 0,
        secrets: getSecretsForFunction(db, fn.name), // M42
        modules: fn.modules, // M43
        executionLog: { functionName: fn.name, source: 'callable' }, // M46
        onDbWrite: (action, collection, record, previous) =>
          fireTriggersSafe(db, collection, action, record, previous, 1, req.params.pid),
        // M13-fix: tulisan $db dari function callable juga di-broadcast SSE.
        onDbRealtimeWrite: (action, collection, record) => {
          try {
            const meta = getCollectionByName(db, collection);
            if (meta) realtimeHub.publish(db, meta, action, record, req.params.pid);
          } catch (err) {
            console.error(
              `[function:${fn.name}] realtime publish ${collection}.${action} failed:`,
              err instanceof Error ? err.message : err
            );
          }
        },
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(500).json({ error: { code: 'INTERNAL', message } });
    }
  });

  // ═════════════════════════════════════════════════════════════════════
  // EXECUTE — public (END USERS; hanya function enabled)
  // ═════════════════════════════════════════════════════════════════════

  router.post('/api/p/:pid/functions/:name/execute', async (req, res) => {
    try {
      // AUD-3-01: tiap panggilan membuat isolate V8 BARU (hingga 256MB heap /
      // 120s sesuai konfigurasi function) — jalur anonim tanpa batas berarti
      // banjir request = ribuan isolate hidup bersamaan (probe: 60 paralel
      // → 60×200 dalam 212ms). Dibatasi 30/menit per (project, IP), sejajar
      // semangat vector-search (AUD-2-05); cek dilakukan PALING AWAL agar
      // penyerang tidak sempat menyentuh getProjectDb sekalipun.
      const execIp = clientIpFromRequest(req);
      if (!(await checkRateLimit(`fn-exec:${req.params.pid}:${execIp}`, 30, 60_000))) {
        res.status(429).json({
          error: { code: 'RATE_LIMITED', message: 'Too many function invocations. Please try again shortly.' },
        });
        return;
      }

      const db = getProjectDb(req.params.pid);
      const fn = getFunctionByName(db, req.params.name);
      if (!fn) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Function not found' } });
        return;
      }
      if (!fn.enabled) {
        res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Function is disabled' } });
        return;
      }
      // Audit F-01 (SEC-01): $db runs as a privileged context (dbSandbox calls
      // records.ts without reqCtx — API rules are bypassed by design). A
      // function with dbAccess=true must therefore NEVER be invocable by end
      // users or anonymous callers through the public route: it could read or
      // write ANY user's rows using a body-supplied userId. Only the admin
      // route may execute it. Explicit callable=true is the deliberate
      // opt-in for genuinely public functions (documented in the manifest).
      if (fn.dbAccess && !fn.callable) {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN',
            message:
              'This function has database access and is not callable by end users (set callable: true to expose it explicitly)',
          },
        });
        return;
      }

      const body = (req.body ?? {}) as { body?: unknown; query?: Record<string, string> };
      const result = await runFunctionCode(fn.code, {
        body: body.body ?? {},
        query: body.query ?? {},
        auth: await resolveUserAuth(req),
        timeoutMs: fn.timeoutMs,
        memoryLimitMb: fn.memoryMb, // M44
        httpAllow: fn.httpAllow, // M25: allowlist $http per function
        // M41: $db in-process (lihat catatan IDENTITAS di dbSandbox.ts —
        // $db berjalan sebagai admin, TIDAK dibatasi API rules, walaupun
        // pemanggilnya end user; itulah gunanya opt-in db_access).
        projectDb: db,
        dbAccess: fn.dbAccess,
        depth: 0,
        secrets: getSecretsForFunction(db, fn.name), // M42
        modules: fn.modules, // M43
        executionLog: { functionName: fn.name, source: 'public' }, // M46
        onDbWrite: (action, collection, record, previous) =>
          fireTriggersSafe(db, collection, action, record, previous, 1, req.params.pid),
        // M13-fix: tulisan $db dari function callable juga di-broadcast SSE.
        onDbRealtimeWrite: (action, collection, record) => {
          try {
            const meta = getCollectionByName(db, collection);
            if (meta) realtimeHub.publish(db, meta, action, record, req.params.pid);
          } catch (err) {
            console.error(
              `[function:${fn.name}] realtime publish ${collection}.${action} failed:`,
              err instanceof Error ? err.message : err
            );
          }
        },
      });

      if (!result.ok) {
        res.status(400).json({ error: { code: 'FUNCTION_ERROR', message: result.error, logs: result.logs } });
        return;
      }
      res.json({ result: result.result, logs: result.logs });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      res.status(500).json({ error: { code: 'INTERNAL', message } });
    }
  });

  return router;
}
