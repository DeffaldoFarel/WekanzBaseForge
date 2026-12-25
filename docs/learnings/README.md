# Architecture Journal

Catatan pembelajaran yang ditulis selama BaseForge dibangun: satu file per milestone, berisi asumsi awal, temuan saat implementasi, dan pertanyaan yang masih terbuka.

Jurnal ini bersifat historis. Setiap catatan mencerminkan kondisi kode saat milestone tersebut selesai, sehingga sebagian detail (nama endpoint, perilaku default) mungkin sudah berubah. Untuk perilaku terkini, rujuk panduan di [dokumentasi utama](../README.md).

## Milestone Inti

| Catatan | Topik |
|---|---|
| [M00-platform-shell](./M00-platform-shell.md) | M00 — Platform Shell: Admin Auth & Project Registry |
| [M01-kv-store](./M01-kv-store.md) | M01 — KV Store Sederhana |
| [M02-raw-sqlite](./M02-raw-sqlite.md) | M02 — Raw SQLite: Menyentuh Mesinnya Langsung |
| [M03-meta-tables](./M03-meta-tables.md) | M03 — Meta-Tables: Database yang Mendeskripsikan Dirinya Sendiri |
| [M04-query-parser](./M04-query-parser.md) | M04 — Query Parser: Dari String Filter ke SQL |
| [M05-record-api](./M05-record-api.md) | M05 — Record API: CRUD Generik untuk Semua Collection |
| [M05u-dashboard-database](./M05u-dashboard-database.md) | M05u — Dashboard: Schema Builder + Data Browser |
| [M06-indexing](./M06-indexing.md) | M06 — Indexing: Daftar Isi untuk Database |
| [M07-transactions](./M07-transactions.md) | M07 — Transactions & WAL: Selamat dari Kematian Mendadak |
| [M08-password-hashing](./M08-password-hashing.md) | M08 — Password Hashing: Melindungi Kredensial |
| [M09-jwt-sessions](./M09-jwt-sessions.md) | M09 — JWT & Sessions: Token yang Bisa Dipercaya |
| [M09u-auth-api](./M09u-auth-api.md) | M09u — Auth API: HTTP Endpoints untuk End Users |
| [M10-oauth2](./M10-oauth2.md) | M10 — OAuth2 Login (Google & GitHub) |
| [M10u-dashboard-auth](./M10u-dashboard-auth.md) | M10u — Dashboard: User Management + Rules Editor |
| [M11-api-rules](./M11-api-rules.md) | M11 — API Rules: Row-Level Security |
| [M12-relations](./M12-relations.md) | M12 — Relations & Expand: Menghubungkan Data Antar Collection |
| [M13-realtime](./M13-realtime.md) | M13 — Realtime: Server-Sent Events (SSE) ala PocketBase |
| [M14-storage](./M14-storage.md) | M14 — Storage: File Upload ala PocketBase |
| [M14b-thumbnails](./M14b-thumbnails.md) | M14b — Thumbnails ala PocketBase (Lazy + Cache, pakai Sharp) |
| [M14u-dashboard-files](./M14u-dashboard-files.md) | M14u — Dashboard: File Browser & Upload UI |
| [M15a-functions](./M15a-functions.md) | M15a — Functions: VM Isolation + Callable Functions |
| [M15b-triggers](./M15b-triggers.md) | M15b — Database Triggers: Functions yang Berjalan Saat Data Berubah |
| [M15c-scheduler](./M15c-scheduler.md) | M15c — Scheduler: Cron untuk Functions |
| [M15u-dashboard-functions](./M15u-dashboard-functions.md) | M15u — Dashboard: Function Editor + Runner |
| [M16-database-gap](./M16-database-gap.md) | M16 — Menutup Gap SQL Database: Views, Field Types, Import/Export |
| [M17-100pct-database](./M17-100pct-database.md) | M17 — 100% Gap SQL Database: Any-Match Operator + FTS5 |
| [M18-production-hardening](./M18-production-hardening.md) | M18 — Production Hardening: Swap Library Security-Critical |
| [M19-wire-the-orphans](./M19-wire-the-orphans.md) | M19 — Wire the Orphans: Agregasi & Expand lewat REST |
| [M20-parity-check](./M20-parity-check.md) | M20 — Parity Check: BaseForge vs Kebutuhan Nyata Wekanz Dashboard |
| [M21-unblock-migration](./M21-unblock-migration.md) | M21 — Membuka Tiga Blocker Migrasi (B1, B2, B3) |
| [M22-design-system](./M22-design-system.md) | M22 — Redesign Sistem Desain Dashboard |
| [M23-email-service](./M23-email-service.md) | M23 — Email Service, Verifikasi Email & Reset Password |
| [M24-metrics](./M24-metrics.md) | M24 — Usage Metrics: Request & Bandwidth per Project |
| [M25-http-sandbox](./M25-http-sandbox.md) | M25 — $http di Sandbox Functions |
| [M26-api-keys](./M26-api-keys.md) | M26 — Per-Project API Keys |
| [M27-mfa-totp](./M27-mfa-totp.md) | M27 — MFA/TOTP (RFC 6238) |
| [M28-webhooks-cli](./M28-webhooks-cli.md) | M28 — Webhooks + CLI: Developer Tooling & Integration |
| [M29-vector-search](./M29-vector-search.md) | M29 — Vector Search: Embeddings & Similarity |
| [M30-s3-storage](./M30-s3-storage.md) | M30 — S3/R2 Storage Backend |
| [M31-oauth-providers](./M31-oauth-providers.md) | M31 — OAuth2 Multi-Provider: 7 Provider |
| [M32-backup](./M32-backup.md) | M32 — Scheduled Backup: VACUUM INTO + Retensi Otomatis |
| [M33-monitoring](./M33-monitoring.md) | M33 — Monitoring/Alerting: Threshold Rules + Webhook Notification |
| [M34-custom-id](./M34-custom-id.md) | M34 — Custom Document ID (kompatibilitas Appwrite/PocketBase) |
| [M35-bucket-storage](./M35-bucket-storage.md) | M35 — Bucket Storage: file decoupled dari record |
| [M36-sse-reconnect](./M36-sse-reconnect.md) | M36 — SSE Auto-Reconnect: bug yang paling licik sejauh ini |
| [M37-auto-refresh](./M37-auto-refresh.md) | M37 — 401 Auto-Refresh: session yang gak bunuh SPA diam-diam |
| [M38-delete-event](./M38-delete-event.md) | M38 — Delete Event Payload: {id} ternyata kurang |
| [M39-cron-timezone](./M39-cron-timezone.md) | M39 — Cron Timezone: Intl.DateTimeFormat > hard-coded offset |
| [M39u-initial-admin-setup](./M39u-initial-admin-setup.md) | M39u — First-Time Admin Setup & Hashed DB Credentials |
| [M41-db-binding](./M41-db-binding.md) | M41 — $db Binding: Akses Database In-Process untuk Functions |
| [M42-secrets-store](./M42-secrets-store.md) | M42 — Secrets Store: $env untuk Functions |
| [M43-module-registry](./M43-module-registry.md) | M43 — Module Registry: $lib untuk Functions |
| [M44-function-limits](./M44-function-limits.md) | M44 — Function Limits: Configurable + Measured |
| [M46-execution-history](./M46-execution-history.md) | M46 — Execution History: Riwayat Eksekusi Function + Log Persisten |
| [M47-auth-users-ui](./M47-auth-users-ui.md) | M47 — Halaman Auth Users di Dashboard BaseForge |

## Pendalaman Database

| Catatan | Topik |
|---|---|
| [B-batch-features](./B-batch-features.md) | Batch 1-3: Melengkapi Fitur Database Menuju ~90% PocketBase |
| [D-deepening-database](./D-deepening-database.md) | Deepening SQL Database — Menuju Production-Grade |
| [D1-unique-constraint](./D1-unique-constraint.md) | D1 — Unique Constraint: Mencegah Data Duplikat |
| [D2-multi-relation](./D2-multi-relation.md) | D2 — Multi-Relation: Satu Record, Banyak Rujukan |
| [D3-cascade-delete](./D3-cascade-delete.md) | D3 — Cascade Delete: Mencegah Data Yatim |
| [D4-table-rebuild](./D4-table-rebuild.md) | D4 — Table Rebuild: Mengubah Skema Tanpa Kehilangan Data |
| [D5-migration-history](./D5-migration-history.md) | D5 — Migration History: Melacak Evolusi Skema |
| [D6-nested-expand](./D6-nested-expand.md) | D6 — Nested Expand: Relasi Bertingkat |
| [D7-aggregates](./D7-aggregates.md) | D7 — Aggregates: Menjawab Pertanyaan Analitik |

## SDK Kotlin

| Catatan | Topik |
|---|---|
| [m69-kotlin-sdk-auth](./m69-kotlin-sdk-auth.md) | M69 — SDK Kotlin (@wekanz/baseforge-kotlin) v0.1.0: Auth |
| [m69-kotlin-sdk-files](./m69-kotlin-sdk-files.md) | M69 v0.3.0 — SDK Kotlin Files |
| [m69-kotlin-sdk-records](./m69-kotlin-sdk-records.md) | M69 v0.2.0 — SDK Kotlin Records |

## Operasional dan Hardening

| Catatan | Topik |
|---|---|
| [ops-1-2-3-operational-hardening](./ops-1-2-3-operational-hardening.md) | Ops-1/2/3 — Ketahanan Operasional: busy_timeout, Batch Write, Restore |
| [ops-4-schema-contract-hardening](./ops-4-schema-contract-hardening.md) | Ops-4 — Menutup tiga celah yang ditemukan real-test WekanzDashboard |
| [ops-5-admin-password-reset](./ops-5-admin-password-reset.md) | Ops-5 — Reset password admin platform (recovery saat terkunci) |
| [ops6-realtime-contract](./ops6-realtime-contract.md) | Ops-6: Realtime SDK↔Server Contract Fix (auth SSE + bulk sync + fail-safe delete) |
| [ops7-realtime-sdk-dispatch](./ops7-realtime-sdk-dispatch.md) | Ops-7: Realtime SDK dispatch fix — envelope {collection, action, record} |
| [ops8-scheduler-dynamic-projects](./ops8-scheduler-dynamic-projects.md) | Ops-8: Dynamic Project Resolution in Scheduler (fix snapshot saat boot) |
| [ops9-auth-me-patch](./ops9-auth-me-patch.md) | Ops-9 — PATCH /auth/me: menutup gap paritas sebelum konsolidasi auth |
| [ops11-auth-collection-deprecation](./ops11-auth-collection-deprecation.md) | Ops-11 (Tahap 3): deprecate auth-collection surface |
| [ops12-auth-collection-removal](./ops12-auth-collection-removal.md) | Ops-12 (Tahap 4): hapus auth-collection surface |
| [ops13-sdk-auth-surface-cleanup](./ops13-sdk-auth-surface-cleanup.md) | Ops-13 — Bersihkan SDK dari auth surface B |
| [ops14-dashboard-hide-auth-collection-type](./ops14-dashboard-hide-auth-collection-type.md) | Ops-14 — Hilangkan opsi collection type=auth dari dashboard admin |
| [ops15-disabled-enforcement](./ops15-disabled-enforcement.md) | Ops-15 — Tegakkan disabled di seluruh jalur auth |
| [ops16-auth-custom-fields](./ops16-auth-custom-fields.md) | Ops-16 — Custom profile field pada _auth_users (paritas Supabase, versi tervalidasi) |
| [ops17-ts-sdk-401-fix](./ops17-ts-sdk-401-fix.md) | Ops-17 — SDK TypeScript: 401 pada endpoint anonim disamarkan jadi SESSION_EXPIRED |
| [ops21-version-check](./ops21-version-check.md) | Ops-21 — Cek versi saat update (`If-Match`): mencegah lost update |
| [ops24-personal-keys](./ops24-personal-keys.md) | Ops-24 — Kunci API pribadi: akses atas nama satu user, rules tetap berlaku |
| [real-test-dashboard-provisioning](./real-test-dashboard-provisioning.md) | Temuan real-test BaseForge: provisioning WekanzDashboard (2026-09-18) |
