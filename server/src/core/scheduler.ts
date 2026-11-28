// ============================================================================
// M15c: SCHEDULER — loop 30 detik + anti double-fire
//
// Singleton di proses server:
//   setInterval(30s):
//     untuk tiap function enabled dengan schedule:
//       scheduleMatches(fn, now) && belum jalan di menit ini
//       → run sandbox dengan req = { scheduled: true, time }
//
// SEMANTIK (diakui jujur di jurnal):
// - At-most-once: satu menit = maksimal 1 run per function.
//   Restart di tengah menit TIDAK me-run ulang (miss = miss).
// - Interval 30s → tiap menit dicek 2x → tidak ada menit terlewat.
// ============================================================================

import { listFunctions, StoredFunction } from './functionsStore.js';
import { getSecretsForFunction } from './secretsStore.js';
import { cronMatchesInTimezone } from './cronParser.js';
import { runFunctionCode, FunctionRunResult } from './functionRunner.js';
import { fireTriggersSafe } from './triggerExecutor.js';
import { listProjects } from './platformDb.js';
import { getProjectDb } from './projectDbManager.js';
import { getCollectionByName } from './schema.js';
import { realtimeHub } from './realtime.js';
import type { DatabaseSync } from 'node:sqlite';

const CHECK_INTERVAL_MS = 30_000;

/**
 * Apakah schedule function cocok dengan `now`? Selalu dievaluasi di zona
 * function (default UTC). Dulu jalur default memakai cronMatches() yang
 * membaca jam LOKAL server — di host WIB jadwal "UTC" bergeser 7 jam.
 */
export function scheduleMatches(
  fn: Pick<StoredFunction, 'schedule' | 'timezone'>,
  now: Date
): boolean {
  if (!fn.schedule) return false;
  return cronMatchesInTimezone(fn.schedule, now, fn.timezone || 'UTC');
}

class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private lastRunMinute = new Map<string, string>(); // `${dbName}:${minuteKey}` -> run marker per function+menit
  private customProviders: (() => DatabaseSync)[] | null = null;
  // Log run terakhir per function (observability + test)
  public lastRuns = new Map<string, { time: string; ok: boolean; error?: string; durationMs: number }>();

  // Dipanggil dari index.ts (tanpa argumen) atau test (dengan custom providers)
  start(dbProviders?: (() => DatabaseSync)[]): void {
    if (this.timer) return; // sudah jalan
    this.customProviders = dbProviders && dbProviders.length > 0 ? dbProviders : null;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        console.error('[scheduler] tick error:', err);
      }
    }, CHECK_INTERVAL_MS);
    this.timer.unref?.(); // jangan tahan proses saat shutdown
    console.log('[scheduler] started (checking every 30s)');
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      console.log('[scheduler] stopped');
    }
    this.customProviders = null;
  }

  private minuteKey(d: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  private tick(): void {
    const now = new Date();
    const minuteKey = this.minuteKey(now);

    // M13-fix: bawa projectId bersama db — tulisan $db dari function cron
    // harus bisa di-broadcast ke subscriber SSE project yang benar.
    // Provider test (customProviders) tidak punya pid → realtime skip.
    const dbs: { db: DatabaseSync; projectId?: string }[] = [];
    if (this.customProviders) {
      for (const provider of this.customProviders) {
        try {
          dbs.push({ db: provider() });
        } catch {
          // DB belum siap
        }
      }
    } else {
      let projects;
      try {
        projects = listProjects();
      } catch {
        return; // Platform DB belum siap / belum ada tabel projects
      }
      for (const project of projects) {
        try {
          dbs.push({ db: getProjectDb(project.id), projectId: project.id });
        } catch {
          // DB project belum siap atau file belum ada
        }
      }
    }

    for (const providerDb of dbs) {
      let functions: StoredFunction[];
      try {
        functions = listFunctions(providerDb.db);
      } catch {
        continue; // DB project belum siap — coba menit depan
      }

      for (const fn of functions) {
        if (!fn.enabled || !fn.schedule) continue;

        // Anti double-fire: function+menit hanya sekali (lintas project aman
        // karena nama function unique per project dan provider diperulang)
        const runKey = `${fn.id}:${minuteKey}`;
        if (this.lastRunMinute.has(runKey)) continue;

        // M39: evaluasi cron dalam timezone function (default UTC)
        // fn.timezone = IANA name (e.g. "Asia/Jakarta") — Intl.DateTimeFormat
        // handle DST otomatis, tidak perlu hard-coded offset
        if (!scheduleMatches(fn, now)) continue;

        // Tandai SEBELUM run — kalau crash, tetap tidak diulang menit ini
        this.lastRunMinute.set(runKey, minuteKey);
        this.runScheduled(fn, now, providerDb.db, providerDb.projectId);

        // Cegah Map tumbuh tanpa batas: buang run key lama (> 2 menit)
        if (this.lastRunMinute.size > 1000) {
          for (const key of this.lastRunMinute.keys()) {
            if (!key.endsWith(minuteKey)) this.lastRunMinute.delete(key);
          }
        }
      }
    }
  }

  private runScheduled(fn: StoredFunction, now: Date, db?: DatabaseSync, projectId?: string): void {
    // M18a: isolated-vm runner ASYNC — run di-background (scheduler tidak
    // menunggu; anti double-fire sudah menandai SEBELUM run)
    void runFunctionCode(fn.code, {
      timeoutMs: fn.timeoutMs,
      memoryLimitMb: fn.memoryMb, // M44
      maxLogs: 50,
      httpAllow: fn.httpAllow, // M25
      // M41: $db in-process. depth 0 = cron adalah pemanggil terluar, jadi
      // tulisan $db BOLEH memicu trigger (perilaku yang diinginkan untuk
      // rollover harian yang harus menjalankan reaksi turunannya).
      projectDb: db,
      dbAccess: fn.dbAccess,
      depth: 0,
      // AUD-3-02: kontrak header modul — "depth 0 = cron adalah pemanggil
      // terluar, jadi tulisan $db BOLEH memicu trigger". Sebelumnya scheduler
      // tidak menyuntikkan onDbWrite, sehingga reaksi TIDAK PERNAH menyala
      // dari cron (probe: rollover → reactor diam). Semantik identik jalur
      // execute (functionRoutes): reaksi jalan di depth 1, tulisan milik
      // reaksi sendiri tersupresi — anti-rekursi utuh.
      onDbWrite: db
        ? (action, collection, record, previous) =>
            fireTriggersSafe(db, collection, action, record, previous, 1, projectId)
        : undefined,
      secrets: db ? getSecretsForFunction(db, fn.name) : {}, // M42
      modules: fn.modules, // M43
      executionLog: { functionName: fn.name, source: 'schedule' }, // M46
      scheduledContext: { time: now.toISOString() },
      // M13-fix: tulisan $db dari function cron di-broadcast ke subscriber
      // SSE project yang sama (best-effort — gagal publish tidak menggagalkan run).
      onDbRealtimeWrite: db && projectId
        ? (action, collection, record) => {
            try {
              const meta = getCollectionByName(db, collection);
              if (meta) realtimeHub.publish(db, meta, action, record, projectId);
            } catch (err) {
              console.error(
                `[schedule:${fn.name}] realtime publish ${collection}.${action} failed:`,
                err instanceof Error ? err.message : err
              );
            }
          }
        : undefined,
    })
      .then((result: FunctionRunResult) => {
        this.lastRuns.set(fn.name, {
          time: now.toISOString(),
          ok: result.ok,
          error: result.error,
          durationMs: result.durationMs,
        });

        if (!result.ok) {
          console.error(`[cron:${fn.name}] FAILED (${result.durationMs}ms): ${result.error}`);
        } else if (result.logs.length > 0) {
          console.log(`[cron:${fn.name}] (${result.durationMs}ms) ${result.logs.join(' | ')}`);
        } else {
          console.log(`[cron:${fn.name}] ok (${result.durationMs}ms)`);
        }
      })
      .catch((err) => {
        console.error(`[cron:${fn.name}] unexpected error:`, err);
      });
  }

  // Untuk test: paksa tick manual (bukan menunggu 30s)
  forceTick(): void {
    this.tick();
  }

  // Untuk test: reset anti double-fire
  resetRunHistory(): void {
    this.lastRunMinute.clear();
    this.lastRuns.clear();
  }
}

export const scheduler = new Scheduler();
