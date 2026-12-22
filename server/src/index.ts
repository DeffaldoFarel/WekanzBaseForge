// ============================================================================
// WekanzBaseForge — Entry Point
//
// M00: Platform Shell
//  - HTTP server dari node:http (tanpa framework!)
//  - Router buatan sendiri
//  - Admin auth sederhana (env var + in-memory token)
//  - Project registry di platform.db
// ============================================================================

import http from 'node:http';
import { initPlatformDb } from './core/platformDb.js';
import { warnAboutLegacyDataDirs } from './core/dataPaths.js';
import { createAdminRouter } from './api/adminRoutes.js';
import { createDatabaseRouter } from './api/databaseRoutes.js';
import { createProjectAuthRouter } from './api/authRoutes.js';
import { createPublicRouter } from './api/publicRoutes.js';
import { createUserAdminRouter } from './api/userAdminRoutes.js';
import { createStorageRouter } from './api/storageRoutes.js';
import { createRealtimeRouter } from './api/realtimeRoutes.js';
import { createFunctionRouter } from './api/functionRoutes.js';
import { createOAuthRouter } from './api/oauthRoutes.js';
import { createEmailRouter } from './api/emailRoutes.js';
import { createStatsRouter } from './api/statsRoutes.js';
import { createApiKeyRouter } from './api/apiKeyRoutes.js';
import { createMfaRouter } from './api/mfaRoutes.js';
import { createWebhookRouter } from './api/webhookRoutes.js';
import { createStorageAdminRouter } from './api/storageAdminRoutes.js';
import { createBackupRouter } from './api/backupRoutes.js';
import { createMonitorRouter } from './api/monitorRoutes.js';
import { createBucketRouter } from './api/bucketRoutes.js';
import { backupScheduler } from './core/backupScheduler.js';
import { monitorScheduler } from './core/monitor.js';
import { startMetricsFlusher } from './core/metrics.js';
import { flushApiKeyUsage } from './auth/apiKeys.js';
import { scheduler } from './core/scheduler.js';
import { getProjectDb } from './core/projectDbManager.js';
import { tokenCleanupScheduler } from './core/tokenCleanup.js';
import { registerShutdownHandlers } from './core/lifecycle.js';
import { productionSecretGate } from './platform/prodSecrets.js';
import { corsMiddleware } from './core/serverMiddleware.js'; // AUD-8-O1/O2
import { Router, type Middleware } from './core/router.js';
import { signingSecret, instanceSecretPath } from './platform/instanceSecret.js';

const PORT = parseInt(process.env.PORT ?? '5100', 10);

// ─── Middleware logger sederhana ─────────────────────────────────────────────
// Mencatat setiap request yang masuk + berapa lama diproses.
const loggerMiddleware: Middleware = (req, res) => {
  const start = Date.now();
  res.raw.on('finish', () => {
    const duration = Date.now() - start;
    console.log(`${req.method} ${req.path} → ${res.raw.statusCode} (${duration}ms)`);
  });
  return true;
};

// ─── Middleware CORS (agar dashboard di port lain bisa mengakses) ────────────
// AUD-8-O1/O2: implementasi pindah ke core/serverMiddleware.ts (dapat diuji):
// allowlist CORS_ALLOWED_ORIGINS, production wajib eksplisit, X-API-Key di
// Allow-Headers, dan nosniff global. Komentar lama di sini ("dev only!")
// sebenarnya benar — kini kode-nya yang akhirnya mengikutinya.

async function main(): Promise<void> {
  // AUD-1-06: fail-loud — produksi tanpa JWT_SECRET jangan pernah menyala
  // dengan fallback senyap (dulu: ditandatangani password admin/dev-constant).
  const gate = productionSecretGate();
  if (gate.fatal) {
    console.error('');
    console.error(`🛑 FATAL: ${gate.fatal}`);
    console.error('');
    process.exit(1);
  }
  if (gate.warn) {
    console.warn(`[security] ${gate.warn}`);
  }

  // Inisialisasi database platform
  initPlatformDb();
  console.log('📦 Platform DB ready');

  if (!process.env.JWT_SECRET && !process.env.ADMIN_PASSWORD) {
    signingSecret(); // buat file secret sekarang, bukan saat request pertama
    console.warn(
      `[security] JWT_SECRET is not set — using the random secret in ${instanceSecretPath()}. ` +
        'Keep that file together with your data.'
    );
  }

  // STORAGE_DIR/BACKUP_DIR dulu default ke <cwd>/data/...; sekarang ke
  // <DATA_DIR>/storage dan <DATA_DIR>/backups. Ingatkan instalasi lama yang
  // masih punya file di lokasi lama (tidak dipindahkan otomatis).
  warnAboutLegacyDataDirs();

  // Susun router: gabungkan routes platform (M00) + database admin (M05u)
  // + project auth (M09u) + public records + rules admin (M11)
  const router = new Router();
  router.use(loggerMiddleware);
  router.use(corsMiddleware);
  router.merge(createAdminRouter());
  router.merge(createDatabaseRouter());
  router.merge(createProjectAuthRouter());
  router.merge(createPublicRouter());
  router.merge(createUserAdminRouter()); // M10u: user management + rules
  router.merge(createStorageRouter()); // M14: file serving
  router.merge(createRealtimeRouter()); // M13: SSE realtime
  router.merge(createFunctionRouter()); // M15a: callable functions
  router.merge(createOAuthRouter()); // M10: OAuth2 login (Google/GitHub)
  router.merge(createEmailRouter()); // M23: email verification + password reset
  router.merge(createStatsRouter()); // M24: request & bandwidth stats
  router.merge(createApiKeyRouter()); // M26: per-project API keys (admin CRUD)
  router.merge(createMfaRouter()); // M27: MFA/TOTP (enroll, challenge, admin reset)
  router.merge(createWebhookRouter()); // M28: webhooks (CRUD + test + deliveries)
  router.merge(createStorageAdminRouter()); // M30: storage backend config (local/S3)
  router.merge(createBackupRouter()); // M32: backup config + trigger + list + download
  router.merge(createMonitorRouter()); // M33: monitoring/alerting (config + alerts + test)
  router.merge(createBucketRouter()); // M35: bucket storage (decoupled upload)

  // Buat HTTP server. Perhatikan betapa tipisnya lapisan ini:
  // server = terima koneksi → serahkan ke router → router memanggil handler.
  // Express pada dasarnya hanya ini + kenyamanan tambahan!
  const server = http.createServer((req, res) => {
    router.handle(req, res);
  });

  server.listen(PORT, () => {
    // M15c: scheduler cron — mulai setelah server listen (DB sudah siap).
    // dbProvider: scheduler membaca DB project pertama? TIDAK — function
    // milik tiap project. Untuk M15c v1: scheduler cek SEMUA project via
    // listProjectDbs. (Lihat scheduler.start menerima array provider.)
    console.log('');
    console.log('🛠️  WekanzBaseForge server running');
    console.log(`   → http://localhost:${PORT}`);
    console.log(`   → Health: http://localhost:${PORT}/api/health`);
    console.log('');
    // Ops-8: scheduler cek semua project secara dinamis di setiap tick
    scheduler.start();

    // M24: flush metrics buffer ke platform.db tiap 30 detik
    // M26: flush API key usage counter ke DB project masing-masing
    const metricsTimer = startMetricsFlusher(30_000);
    const apiKeyTimer = setInterval(() => {
      try {
        flushApiKeyUsage((pid) => {
          try {
            return getProjectDb(pid);
          } catch {
            return null;
          }
        });
      } catch (err) {
        console.error('[api-keys] usage flush failed:', err);
      }
    }, 30_000);
    apiKeyTimer.unref?.();

    // M32: backup scheduler — cek tiap 30 detik, backup sesuai config per project
    backupScheduler.start();

    // M33: monitor scheduler — cek threshold tiap 30 detik, alert via webhook
    monitorScheduler.start();

    // Token cleanup scheduler — bersihkan token expired & revoked tiap 1 jam
    tokenCleanupScheduler.start();

    // Graceful shutdown — tangani SIGTERM & SIGINT (systemd restart & ctrl+c)
    registerShutdownHandlers(server, {
      schedulers: [scheduler, backupScheduler, monitorScheduler, tokenCleanupScheduler],
      timers: [metricsTimer, apiKeyTimer],
    });
  });
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
