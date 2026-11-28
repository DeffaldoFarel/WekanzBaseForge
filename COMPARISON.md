# Perbandingan Komprehensif BaaS Open-Source: BaseForge vs PocketBase vs Supabase vs Appwrite

> Analisis teknis, perbandingan fitur per modul, dan evaluasi operasional *self-hosted*.
>
> **Snapshot per 2026-09-20.** Angka dan status di dokumen ini mencerminkan kondisi pada tanggal tersebut dan tidak diperbarui otomatis. Pada saat itu: 656 test lulus (74 file test), 137 route HTTP terdaftar, 6 dependency produksi (`@fastify/busboy`, `ioredis`, `isolated-vm`, `jose`, `nodemailer`, `sharp`), dan RAM idle sekitar 105 MB di server Linux produksi dengan 3 project aktif. Pesaing dibandingkan pada versi open-source / self-hosted terbaru per tanggal yang sama: PocketBase v0.39.11, Supabase self-hosted 0.7.1 (Postgres 17 + Envoy), dan Appwrite 2.0.
>
> **Cara membaca dokumen ini:** setiap status **Ya** di kolom BaseForge didukung oleh test suite proyek ini dan diverifikasi ulang lewat pemeriksaan kode serta request HTTP nyata (lihat §6); ini bukan audit independen. Kolom pesaing bersumber dari dokumentasi dan changelog resmi masing-masing, bukan dari menjalankan produknya. Angka cakupan (§5) menghitung fitur yang *dipetakan*, bukan kedalaman implementasi.

---

## 1. Ringkasan Eksekutif

| Karakteristik | WekanzBaseForge | PocketBase | Supabase (Self-Hosted) | Appwrite (Self-Hosted) |
|---|---|---|---|---|
| **Bahasa / Bentuk** | TypeScript · 1 proses Node.js | Go · **1 binary tunggal** | Microservices (~12 container) | Microservices (~15+ container, kini **+ ClickHouse**) |
| **Database** | SQLite multi-file (1 project = 1 file) | SQLite tunggal | **PostgreSQL 17** (default sejak Jun 2026) | **PostgreSQL default** (sejak 2.0; MariaDB & MongoDB didukung) |
| **RAM Idle** | **~105 MB** (Linux prod, terukur) / ~181 MB (Windows dev `tsx`) | **~30–80 MB** | ~3–4.5 GB | ~2.5–3 GB (+ ClickHouse) |
| **VPS Min.** | 512 MB ($3/bln) | 256 MB ($2/bln) | 4–8 GB ($20–40/bln) | 4 GB ($15–25/bln) |
| **Konsol Admin** | Next.js terpisah (docs viewer, metrics, monitoring) | Admin UI **ter-embed** di binary | Studio (container tersendiri) | Console 2.0 (rebuild total) |
| **Fondasi Auth** | Password + **6 OAuth penuh + 1 stub** (Google, GitHub, Microsoft, Discord, GitLab, Facebook; Apple stub) + MFA/TOTP + email verify/reset + API keys + **disable ditegakkan (Ops-15)** + **custom profile field tervalidasi dgn pemisahan user/admin-editable (Ops-16)** | Password + **17 OAuth** + MFA/OTP + verify/reset + impersonate + auth collection custom field | Password + 20+ OAuth + MFA + SAML SSO + kunci `sb_` asimetris + `user_metadata`/`app_metadata` (JSON bebas) | Password + 30+ OAuth + MFA + SMS OTP + impersonate + `prefs`/`labels` (JSON bebas) |
| **Vector/AI** | Ya — Field type vector + cosine/L2 (brute-force) | Tidak | Ya — pgvector (native C) | Ya — VectorsDB (HNSW + embedding model bawaan — **Cloud GA; self-host OFF by default**, butuh engine MongoDB/PG ekstra) |
| **Webhooks** | Ya — HMAC-SHA256 + retry | Tidak (via hooks) | Terbatas — pg_net (rumit) | Ya |
| **CLI** | Ya — login/projects/records/functions/users/webhooks | Ya (serve, migrate, superuser) | Ya | Ya |
| **Sudut Unik** | Konsol multi-project + metrics + monitoring + vector + $http + webhooks + S3 zero-dep + CLI + dev outbox — **semua dalam 1 proses Node < 200 MB** | Binary super-ringan + auto-HTTPS + LiteFS | Postgres murni + pgvector + 20 OAuth + SAML | Push/SMS/Messaging + 13 runtimes + Sites + VectorsDB |

---

## 2. Matriks Fitur Lengkap (dengan status BaseForge)

> **Ya** = BaseForge sudah punya · **Tidak** = BaseForge belum punya · **Terbatas** = ada, tetapi terbatas

### A. Database & Kueri

| Fitur | BaseForge | PocketBase | Supabase | Appwrite | Status BF |
|---|---|---|---|---|---|
| CRUD + filter/sort/paginasi | Ya | Ya | Ya | Ya | **Ya** |
| Query parser (lexer/AST) | Ya | Ya | PostgREST | Ya | **Ya** |
| Relasi & nested expand | Ya | Ya | Ya | Ya | **Ya** |
| Agregasi (SUM/AVG/GROUP BY) | Ya | Ya | Ya | Tidak | **Ya** |
| Full-text search (FTS5) | Ya | Ya | Ya | Terbatas | **Ya** |
| SQL Views (read-only) | Ya | Tidak | Ya | Tidak | **Ya** |
| Any-match operator `?=` | Ya | Ya | Ya | Tidak | **Ya** |
| Schema evolution (Table Rebuild) | Ya | Ya | Ya | Ya | **Ya** |
| Import/Export JSON | Ya | Ya | Ya | Ya | **Ya** |
| **Vector search (embedding)** | Ya — M29 | Tidak | Ya — pgvector | Ya — VectorsDB (Cloud; self-host opt-in) | **Ya** |
| Schemaless/document DB | Tidak | Terbatas (JSON field) | Ya — JSONB | Ya — DocumentsDB (opt-in) | **Tidak** |
| Multi-tenancy bawaan (1 project = 1 file) | Ya | Terbatas | Terbatas | Ya | **Ya** |
| Backup manual (VACUUM INTO) | Ya | Ya | Ya | Ya | **Ya** |
| **Scheduled backup otomatis + retensi** | Ya — M32 | Ya — CLI | Ya | Ya — Console | **Ya** |
| Batch API transaksional — **create-many** (1 transaksi, rules per record, maks 100) | Ya — Ops-2 | Tidak | Ya | Tidak | **Ya** |
| Batch **mixed-op** (create+update+delete dalam 1 request) | Tidak | Tidak | Ya | Tidak | **Tidak** |
| Import CSV | Tidak | Ya | Ya | Ya | **Tidak** |
| GraphQL API | Tidak | Tidak | Ya (opt-in sejak 2026) | Ya | **Tidak** |
| Multi-node / replikasi HA | Tidak | Ya — LiteFS | Ya | Ya | **Tidak** |
| Stored procedures / RPC | Tidak | Tidak | Ya | Terbatas (operators) | **Tidak** |
| Generated/virtual fields | Tidak | Ya | Ya | Tidak | **Tidak** |
| Geo query lanjutan (radius, bbox) | Tidak | Tidak | Ya — PostGIS | Tidak | **Tidak** |

### B. Autentikasi & Akun

| Fitur | BaseForge | PocketBase | Supabase | Appwrite | Status BF |
|---|---|---|---|---|---|
| Email + password (scrypt) | Ya | Ya | Ya | Ya | **Ya** |
| JWT + refresh token + revoke | Ya | Ya | Ya | Ya | **Ya** |
| **OAuth2 provider** | Ya — ×7 | Ya — **17+** | Ya — **20+** | Ya — **30+** | **Terbatas (6 penuh + Apple stub)** |
| Account linking anti-takeover | Ya | Ya | Ya | Ya | **Ya** |
| **Email verification** | Ya — M23 | Ya | Ya | Ya | **Ya** |
| **Password reset (revoke semua sesi)** | Ya — M23 | Ya | Ya | Ya | **Ya** |
| **MFA / TOTP (RFC 6238)** | Ya — M27 | Ya | Ya | Ya | **Ya** |
| Recovery codes (10, sekali pakai) | Ya — M27 | Tidak | Ya | Ya | **Ya** |
| Admin MFA reset | Ya — M27 | Ya | Ya | Ya | **Ya** |
| Row-Level Security (API Rules) | Ya | Ya | Ya | Terbatas | **Ya** |
| Rate limiting (Redis+Lua) | Ya | Ya | Ya | Ya | **Ya** |
| **API Keys per project** | Ya — M26 | Terbatas | Ya (kunci `sb_` asimetris) | Ya | **Ya** |
| **Disable akun ditegakkan di SEMUA jalur** (login/refresh/OAuth/MFA + revoke sesi) | Ya — Ops-15 | Ya | Ya | Ya (ban) | **Ya** |
| **Custom profile field — tervalidasi & kolom SQL asli** (indexable, dipakai di API rules) | Ya — Ops-16 | Ya (auth collection) | Terbatas — JSON bebas tanpa validasi | Terbatas — `prefs` JSON bebas | **Ya** |
| **Pemisahan field user-editable vs admin-only** (padanan `app_metadata`) | Ya — Ops-16 | Tidak | Ya | Ya (`prefs` vs `labels`) | **Ya** |
| Magic link / passwordless | Tidak | Ya | Ya | Ya | **Tidak** |
| Anonymous auth | Tidak | Ya | Ya | Ya | **Tidak** |
| Phone/SMS OTP | Tidak | Tidak | Terbatas (via konfigurasi) | Ya | **Tidak** |
| SAML / SSO enterprise | Tidak | Tidak | Ya | Ya | **Tidak** |
| Impersonate user (admin debug) | Tidak | Ya | Tidak | Ya | **Tidak** |
| Session list per-user (revoke individual) | Tidak | Ya | Ya | Ya | **Tidak** |
| Email policies (block disposable/free domain) | Tidak | Tidak | Tidak | Ya — 2.2 | **Tidak** |

### C. Email Service

| Fitur | BaseForge | PocketBase | Supabase | Appwrite | Status BF |
|---|---|---|---|---|---|
| SMTP terintegrasi (nodemailer) | Ya — M23 | Ya | Terbatas — env | Ya | **Ya** |
| Konfigurasi runtime via dashboard | Ya — M23 | Ya | Tidak | Ya | **Ya** |
| **Dev Outbox (tanpa SMTP)** | Ya — M23 | Tidak | Tidak | Tidak | **Ya** |
| Send test email | Ya — M23 | Ya | Tidak | Ya | **Ya** |

### D. Functions & Automasi

| Fitur | BaseForge | PocketBase | Supabase | Appwrite | Status BF |
|---|---|---|---|---|---|
| Runtime | JS di **isolated-vm** | JS hooks di Goja | Deno (Edge) | **13+ bahasa** | **Ya (JS)** |
| Cold start | < 5 ms | < 5 ms | ~10–30 ms | ~100–500 ms | **Ya** |
| Memory limit per isolate | Ya — **16–256 MB per-function** (M44) | Tidak | Ya | Ya | **Ya** |
| Timeout per-function (plafon) | Ya — ≤120 s (M44) | Terbatas | Ya | Ya | **Ya** |
| **`$db` binding in-process** (tanpa HTTP/kredensial) | Ya — M41 | Ya | Ya | Tidak | **Ya** |
| **Secrets per function terenkripsi** (`$env`, AES-256-GCM) | Ya — M42 | Terbatas | Ya | Ya | **Ya** |
| **Shared modules** (`$lib`, TS di-strip) | Ya — M43 | Terbatas | Ya | Ya | **Ya** |
| **Trigger membawa before-state** | Ya — M15b | Ya | Ya | Tidak | **Ya** |
| DB triggers (CRUD events) | Ya | Ya | Ya | Ya | **Ya** |
| Cron scheduler (5-field) | Ya | Ya | Ya | Ya | **Ya** |
| **`$http` network access (terkurasi)** | Ya — M25 | Ya | Ya | Ya | **Ya** |
| Allowlist host (security) | Ya — M25 | Tidak | Tidak | Tidak | **Ya** |
| SSRF guard (anti metadata) | Ya — M25 | Tidak | Tidak | Tidak | **Ya** |
| **Multi-bahasa** (Python, Go, Rust…) | Tidak | Tidak | Terbatas | Ya (Rust sejak 1.9) | **Tidak** |
| npm packages dalam function | Tidak | Tidak | Ya | Ya | **Tidak** |
| Riwayat eksekusi + log persisten | Ya — M46 (`_function_logs`, retensi 200/function) | Terbatas (app logs) | Ya | Ya (ClickHouse sejak 2.0) | **Ya** |

### E. Storage & Files

| Fitur | BaseForge | PocketBase | Supabase | Appwrite | Status BF |
|---|---|---|---|---|---|
| Local disk per project | Ya | Ya | Ya | Ya | **Ya** |
| **S3/R2 backend (zero-dep SigV4)** | Ya — M30 | Terbatas — ext | Ya (RustFS opt) | Ya | **Ya** |
| Thumbnail on-the-fly (`?thumb=`) | Ya | Ya | Ya | Ya | **Ya** |
| Streaming multipart (memory-safe) | Ya | Ya | Ya | Ya | **Ya** |
| Protected files (auth-gated) | Ya | Ya | Ya | Ya | **Ya** |
| File token (signed URL expiring) | Tidak | Ya | Ya | Ya | **Tidak** |
| Chunked/parallel upload | Tidak | Tidak | Ya | Ya | **Tidak** |
| Virus scan (ClamAV) | Tidak | Tidak | Tidak | Ya | **Tidak** |
| Transformasi gambar lanjut (crop/rotate/blur) | Tidak | Tidak | Ya | Ya (AutoGravity 2026) | **Tidak** |

### F. Realtime

| Fitur | BaseForge | PocketBase | Supabase | Appwrite | Status BF |
|---|---|---|---|---|---|
| SSE per-collection | Ya | Ya | Ya (WebSocket) | Ya — WebSocket | **Ya** |
| Filter per-subscription (row-level) | Ya | Ya | Ya | Ya | **Ya** |
| WebSocket dua arah | Tidak | Tidak | Ya | Ya | **Tidak** |
| Presence (siapa online) | Tidak | Tidak | Ya | Ya (Presences API 1.9) | **Tidak** |
| Broadcast ephemeral | Tidak | Tidak | Ya (binary 2026) | Tidak | **Tidak** |
| Subscribe topik 1 record (`col/<recordId>`) | Ya — Ops-6 | Ya | Ya | Ya | **Ya** |
| Bulk sync subscription (`POST /realtime`, semantik REPLACE) | Ya — Ops-6 | Ya | Ya | Ya | **Ya** |
| Auth SSE late-binding (token via `?token=`/POST, 401 keras) | Ya — Ops-6 | Ya | Ya | Ya | **Ya** |

### G. Observability & Developer Experience

| Fitur | BaseForge | PocketBase | Supabase | Appwrite | Status BF |
|---|---|---|---|---|---|
| **Usage metrics per project** (req+bandwidth, 14 hari) | Ya — M24 | Tidak | Terbatas | Tidak | **Ya** |
| **Monitoring/alerting + notifikasi webhook** (threshold, firing/resolved) | Ya — M33 | Tidak | Terbatas (via Loki) | Terbatas | **Ya** |
| **Docs viewer in-product** (`/docs`) | Ya | Tidak | Tidak | Tidak | **Ya** |
| **CLI** (login/projects/records/functions/users/webhooks) | Ya — M28 | Ya | Ya | Ya | **Ya** |
| SDK TypeScript (zero-dep) | Ya | Ya | Ya | Ya | **Ya** |
| SDK mobile (Flutter/Swift/Kotlin) | Tidak | Ya | Ya | Ya | **Tidak** |
| Test suite | **656 test integrasi HTTP** (74 file, terverifikasi 2026-09-20) | mature | besar | besar | **Ya** |
| Halaman admin Auth Users (list/verify/disable/MFA reset) | Ya — M47 | Ya | Ya | Ya | **Ya** |
| Audit log (siapa/apa/kapan) | Tidak | Tidak | Ya | Ya | **Tidak** |
| Log streaming (Vector/Loki) | Tidak | Tidak | Ya | Ya | **Tidak** |

### H. Integrasi (Webhooks + API)

| Fitur | BaseForge | PocketBase | Supabase | Appwrite | Status BF |
|---|---|---|---|---|---|
| **Webhooks outbound (on CRUD)** | Ya — M28 | Tidak | Terbatas | Ya | **Ya** |
| HMAC-SHA256 signature | Ya — M28 | Tidak | Tidak | Terbatas | **Ya** |
| Retry dengan exponential backoff | Ya — M28 | Tidak | Tidak | Ya | **Ya** |
| Delivery log (100 terakhir) | Ya — M28 | Tidak | Tidak | Ya | **Ya** |
| Event matching (wildcard `*`, `col.*`) | Ya — M28 | Tidak | Tidak | Ya | **Ya** |
| Push notification (FCM/APNS) | Tidak | Tidak | Tidak | Ya | **Tidak** |
| Messaging (email/SMS/push via provider) | Terbatas (email saja, M23) | Tidak | Tidak | Ya | **Terbatas** |
| Teams/roles granular | Tidak | Tidak | Tidak | Ya | **Tidak** |

### I. Operasional

| Fitur | BaseForge | PocketBase | Supabase | Appwrite | Status BF |
|---|---|---|---|---|---|
| **Auto HTTPS (Let's Encrypt bawaan)** | Tidak (pakai Caddy) | Ya | Tidak | Tidak | **Tidak** |
| Single binary/proses | Ya | Ya | Tidak | Tidak | **Ya** |
| Tanpa Docker wajib | Ya | Ya | Tidak | Tidak | **Ya** |
| Restore terdokumentasi + test backup-bisa-dibuka | Ya — Ops-3 | Ya | Ya | Ya | **Ya** |
| `busy_timeout` lintas proses (SQLite) | Ya — Ops-1 (5 s) | Ya | n/a | n/a | **Ya** |
| Migrasi framework (file-based, VCS) | Tidak | Ya | Ya | Ya | **Tidak** |
| Soft delete + trash bin | Tidak | Tidak | Ya | Tidak | **Tidak** |

---

## 3. Scorecard — Fitur yang SUDAH vs BELUM

### BaseForge SUDAH PUNYA (53 fitur inti)

| # | Fitur | Milestone |
|---|---|---|
| 1 | SQL CRUD + filter/sort/paginasi (parser AST) | M04-M05 |
| 2 | Relasi & nested expand | M12/D6 |
| 3 | Agregasi server-side (SUM/AVG/GROUP BY) | D7/M19 |
| 4 | Full-text search (FTS5) | M17b |
| 5 | SQL Views (read-only) | M16a |
| 6 | Any-match operator `?=` | M17a |
| 7 | Schema evolution (Table Rebuild) | D4 |
| 8 | Unique constraints | D1 |
| 9 | Multi-relation | D2 |
| 10 | Cascade delete | D3 |
| 11 | Import/Export JSON | M16c |
| 12 | Backup manual (VACUUM INTO) | B2 |
| 13 | Multi-tenancy (1 project = 1 file SQLite) | M00 |
| 14 | **Vector search (cosine/L2, pre-filter)** | **M29** |
| 15 | Email + password (scrypt) | M08 |
| 16 | JWT + refresh token + revoke | M09 |
| 17 | **OAuth2 ×7** (Google, GitHub, Microsoft, Discord, GitLab, Facebook; Apple stub) | **M10+M31** |
| 18 | Account linking anti-takeover | M10 |
| 19 | **Email verification** | **M23** |
| 20 | **Password reset (revoke semua sesi)** | **M23** |
| 21 | **MFA/TOTP (RFC 6238, divalidasi vektor resmi)** | **M27** |
| 22 | Recovery codes (10, sekali pakai) | M27 |
| 23 | Admin MFA reset | M27 |
| 24 | Row-Level Security (API Rules AST) | M11 |
| 25 | Rate limiting (Redis+Lua / memory) | M18d |
| 26 | **API Keys per project (read/write scope)** | **M26** |
| 27 | SMTP email (nodemailer + dashboard config) | M23 |
| 28 | **Dev Outbox (tanpa SMTP)** | **M23** |
| 29 | Functions (isolated-vm, V8 isolate) | M15a/M18a |
| 30 | DB triggers (CRUD events) | M15b |
| 31 | Cron scheduler | M15c |
| 32 | **`$http.send` (network terkurati, SSRF guard)** | **M25** |
| 33 | Storage lokal + thumbnail (Sharp) | M14 |
| 34 | **S3/R2 backend (SigV4 zero-dep, path-style)** | **M30** |
| 35 | Realtime SSE per-collection + filter per-subscription | M13 |
| 36 | **Usage metrics (req+bandwidth, 14 hari)** | **M24** |
| 37 | **Webhooks (HMAC + retry + delivery log)** | **M28** |
| 38 | **CLI (login/projects/records/functions/users/webhooks)** | **M28** |
| 39 | **Scheduled backup + retensi otomatis** | **M32** |
| 40 | **Monitoring/alerting (threshold rules + webhook notifikasi)** | **M33** |
| 41 | SDK TypeScript + Docs viewer in-product | M00/M24 |
| 42 | Query lintas collection — join dinamis + N+1 solver | M12 |
| 43 | **`$db` binding in-process untuk functions** (opt-in, anti-rekursi, budget 200 panggilan) | **M41** |
| 44 | **Secrets per function** (`$env`, AES-256-GCM at-rest, nilai tak pernah keluar API) | **M42** |
| 45 | **Shared modules** (`$lib`, factory CJS, TS di-strip) | **M43** |
| 46 | **Function limits per-function** (memory 16–256 MB, timeout ≤120 s) | **M44** |
| 47 | **Riwayat eksekusi function + log persisten** | **M46** |
| 48 | **Halaman admin Auth Users** | **M47** |
| 49 | **Batch create transaksional untuk end user** (rules per record) | **Ops-2** |
| 50 | **Realtime: bulk sync + topik per-record + auth SSE late-binding + fail-safe delete** | **Ops-6** |
| 51 | **Satu auth surface** (`/auth/refresh` mengembalikan `user`; auth-collection login dihapus) | **Ops-9…13** |
| 52 | **Disable akun ditegakkan** (gerbang tunggal `issueTokens`, revoke sesi, 403 tanpa oracle) | **Ops-15** |
| 53 | **Custom profile field tervalidasi** (kolom SQL, `required` saat register, `userEditable`) | **Ops-16** |

### 15 gap → Roadmap M59–M73 (milestone ke depan)

> 15 gap yang tersisa dipetakan menjadi milestone lanjutan dengan konvensi repo (satu milestone per pass). Urutan di bawah adalah **usulan prioritas** — quick wins dulu (pola lama tinggal dipakai ulang), proyek besar belakangan. Tiap milestone standalone dan urutannya bebas diacak. Menutup 15/15 → cakupan peta kompetitif 62/62 (100%).
>
> **Renumber total (2026-09-20):** nomor roadmap lama M40, M42, M43, M44, M45, M47, M48, M49 **BENTROK** dengan milestone yang sudah terkirim (M41 `$db`, M42 `$env`, M43 `$lib`, M44 limits, M46 logs, M47 Auth Users). Agar tidak ada dua hal bernama sama, seluruh roadmap **direnumber ke M59–M73** (dimulai setelah M58 OIDC yang sudah ditetapkan). Dua gap **tertutup** sejak revisi sebelumnya: *riwayat eksekusi function* (M46) dan *custom profile field* (Ops-16 — sebelumnya tidak dipetakan sebagai gap, kini dihitung sebagai fitur ke-62). Setiap gap di bawah diverifikasi ulang `grep -rilE` di `server/src/` pada `1e386f3` → 0 file untuk `impersonat|presign|_audit|graphql|websocket|listSessions|otp|sms`; `magic`/`anonymous`/`csv` hanya muncul di komentar, bukan fitur.
>
> **Catatan penomoran (2026-09-18):** nomor **M41 dipakai oleh milestone terkirim `$db` binding** (akses database in-process untuk functions — bukan bagian peta 60-gap, melainkan prasyarat migrasi WekanzDashboard). Entry roadmap "Generic OAuth2/OIDC provider" yang semula M41 **dipindah ke M58**. Milestone number adalah namespace BERSAMA antara roadmap dan gelombang terkirim; saat gelombang memakai nomor yang roadmap reserve, roadmap-lah yang direnumber di pass yang sama.
>
> **Catatan penomoran (2026-09-17):** nomor **M34–M39 tidak dipakai di roadmap ini** — sudah terpakai dan **tuntas** untuk gelombang audit kesiapan backend WekanzDashboard (M34 Custom Document ID, M35 Bucket Storage, M36 SSE Auto-Reconnect, M37 401 Auto-Refresh, M38 Delete Event Full Payload, M39 Cron Timezone IANA — 6 fitur kesiapan-klien di luar peta 60-gap yang membuat BaseForge siap drop-in untuk aplikasi Appwrite-style). Roadmap kompetitif dilanjutkan dari M40. Ke-18 gap di bawah masih terbuka — tidak ada yang tertutup oleh gelombang audit tersebut.

**Tahap 1 — Quick wins paritas Auth** (menutup 3 gap prioritas tinggi + 2 gap prioritas menengah, effort kecil):

| Milestone | Judul | Dimiliki oleh | Prioritas | Effort | Reuse pola |
|---|---|---|---|---|---|
| **M59** | Magic link / passwordless login | PB, SB, AW | Tinggi | Kecil | Token aksi sekali-pakai (M23) + mailer/Dev Outbox |
| **M58** | Generic OAuth2/OIDC provider (Keycloak, Authentik — URL custom) | PB, SB | Tinggi | Kecil | Satu entry `OAUTH_PROVIDER_DEFS` (pola M31) |
| **M60** | Apple Sign-In penuh (ES256 JWT client secret dari private key) | PB, SB, AW | Tinggi | Menengah | Entry generic M58 + signing ES256 via `node:crypto` — stub-nya di `oauth.ts:145` |
| **M61** | Anonymous auth (record guest → merge saat signup) | PB, SB, AW | Menengah | Kecil | `_auth_users` + JWT (M09) + custom field Ops-16 utk flag `is_anonymous` |
| **M62** | Impersonate user + daftar sesi per-user (revoke individual) | PB, AW | Menengah | Kecil | `_auth_tokens` (M09) + `revokeAllUserTokens` (Ops-15) + user-admin routes |

**Tahap 2 — Paritas inti menengah:**

| Milestone | Judul | Dimiliki oleh | Prioritas | Effort | Reuse pola |
|---|---|---|---|---|---|
| **M63** | File token / signed URL expiring + presigned direct-upload S3 | PB, SB, AW | Menengah | Menengah | SigV4 (M30) + token kedaluwarsa (M23) |
| **M64** | Audit log platform (siapa/apa/kapan) | SB, AW | Opsional | Kecil | Instrumentasi router (M24) / trigger (M15b) |
| **M65** | Import CSV | PB, SB | Rendah | Kecil | `collectionJson` (M16c) |
| **M66** | Batch **mixed-op** (create+update+delete dalam satu request) | SB | Opsional | Menengah | Perluas batch create Ops-2 (transaksi + reqCtx sudah ada) |

**Tahap 3 — Ops & DX:**

| Milestone | Judul | Dimiliki oleh | Prioritas | Effort | Reuse pola |
|---|---|---|---|---|---|
| **M67** | Migrasi framework file-based (schema → file di VCS + replay) | PB, SB | Opsional | Menengah | Schema-as-data (M03): dump → replay |
| **M68** | Auto HTTPS — ACME bawaan atau standarisasi Caddy | PB | Opsional | Menengah | Docs deployment + pola systemd user service |
| **M69** | **SDK mobile Kotlin** (ExploreMaps hari ini hand-write `fetch` ke REST) | PB, SB, AW | **Menengah — dampak tertinggi untuk Wekanz** | Menengah per SDK | REST reference (`docs/api-reference.md`) + kontrak `packages/client` |
| **M70** | Phone/SMS OTP (Twilio) | AW | Niche | Kecil | `$http.send` (M25) + token (M23) |

**Tahap 4 — Proyek besar / strategis:**

| Milestone | Judul | Dimiliki oleh | Prioritas | Effort | Reuse pola |
|---|---|---|---|---|---|
| **M71** | Push notification (FCM/APNs) | AW | Niche | Besar | Baru — protokol FCM/APNs |
| **M72** | Presence + WebSocket dua arah | SB, AW | Opsional | Besar | Upgrade SSE hub (M13) ke WS |
| **M73** | Multi-node / replikasi HA (ala LiteFS) | PB, SB | Menengah | Besar | Baru — layer replikasi SQLite |
| **M57** | GraphQL API | SB, AW | Menengah | Besar | Query AST (M04) sebagai fondasi resolver |

> **Catatan urutan:** M58 → M60 berurutan paling efisien — setelah entry generic OIDC ada, Apple tinggal generator ES256. M59 berdiri sendiri. M63 menggabungkan dua fondasi yang sudah ada (SigV4 M30 + expiring token M23). M69 (SDK Kotlin) bukan gap "paritas" biasa — ia satu-satunya gap yang **setiap hari** menggigit aplikasi Wekanz sendiri.

---

## 4. Realita Operasional Self-Hosting

```
+---------------------------------------------------------------------------+
| JEJAK DEPLOY (idle)                                                       |
+---------------------------------------------------------------------------+
| PocketBase    : [ 1 binary Go ]                                    ~40 MB |
| BaseForge     : [ node server ] + [ next dashboard ]  ~105 MB Linux prod  |
| Appwrite 2.0  : ~15+ container + ClickHouse (executions)     ~2.5–3 GB    |
| Supabase      : ~12 container (Envoy + PG17 + GoTrue + …)    ~3.5–4.5 GB  |
+---------------------------------------------------------------------------+
```

Catatan tren pesaing 2026 (semua makin BERAT, bukan makin ringan):
- **Supabase** mengganti gateway Kong → Envoy, Postgres 15 → 17, dan menambah RustFS sebagai backend storage S3-compatible opsional. Log/Analytics kini opt-in.
- **Appwrite 2.0** (self-hosted sejak 7 Sep 2026; sebelumnya 1.9.5 Jun 2026) mengganti engine total: PostgreSQL jadi default (MariaDB & MongoDB tetap opsi di wizard), executions pindah ke **ClickHouse**, Console IV dibangun ulang. VectorsDB & DocumentsDB self-host **ship OFF** dan butuh engine DB ekstra.
- **PocketBase** tetap 1 binary SQLite — arah evolusinya konsisten ringan; kini juga punya cloud hosting resmi.

---

## 5. Panduan Keputusan (Update Ops-16, 2026-09-20)

```
Butuh Postgres murni / 20+ OAuth / SAML / Presence realtime / pgvector skala besar?
  → SUPABASE
Butuh mobile-first: Push (FCM/APNS), SMS OTP, functions multi-bahasa, Sites?
  → APPWRITE
Mau binary tunggal paling ringan + 17 OAuth + auto-HTTPS + LiteFS, siap produksi hari ini?
  → POCKETBASE
Mau BaaS lengkap (MFA + vector + webhooks + CLI + metrics + monitoring + S3 + $http
  + API keys + functions dgn $db/$env/$lib + custom profile field tervalidasi)
  dalam 1 proses Node ~105 MB, 6 dependency, kode TypeScript yang bisa dibaca 100%,
  dan 656 test integrasi HTTP yang bisa dijalankan siapa pun?
  → BASEFORGE
```

### Posisi Kompetitif Setelah Ops-16

**BaseForge adalah satu-satunya BaaS ringan (< 200 MB, tanpa Docker) yang punya SEMUA ini aktif out-of-the-box:**
- Vector search (PocketBase ; Appwrite VectorsDB self-host OFF by default & butuh engine ekstra; Supabase tapi stack 3–4.5 GB)
- Monitoring/alerting bawaan dengan notifikasi webhook
- Webhooks outbound dengan HMAC signature + retry + delivery log
- Usage metrics per project
- S3/R2 backend dengan ZERO dependency baru (SigV4 via node:crypto)
- `$http.send` terkurasi (allowlist + SSRF guard — tidak dimiliki siapa pun)
- Dev email outbox
- Per-project API keys + MFA/TOTP
- Custom profile field yang **tervalidasi tipe + kolom SQL + pemisahan user/admin-editable** — Supabase & Appwrite hanya JSON bebas, PocketBase punya kolom tapi tanpa pemisahan hak (Ops-16)
- Functions dengan `$db` in-process **dan** trigger yang membawa before-state — Appwrite tidak punya keduanya (akar bug duplicate-spawn WekanzDashboard dulu)

**Yang TIDAK boleh dibaca dari daftar di atas:** "lebih banyak Ya" ≠ "lebih matang". PocketBase dipakai ribuan proyek dan diaudit komunitas; Supabase/Appwrite punya tim keamanan penuh waktu. BaseForge dijaga 656 test yang ditulis oleh tim yang sama yang menulis kodenya — itu kuat untuk skala Wekanz (3 aplikasi, 1 VPS), tapi bukan pengganti audit eksternal. Bug Ops-15 (`disabled` tidak ditegakkan selama berbulan-bulan) adalah bukti bahwa di tabel bisa menyembunyikan lubang sampai seseorang benar-benar mengujinya secara adversarial.

**PocketBase masih unggul di:** binary tunggal 40 MB, 17 OAuth, auto-HTTPS Let's Encrypt bawaan, LiteFS multi-instance, migrasi framework file-based, SDK Go/Dart, impersonate + session list.

**Supabase masih unggul di:** Postgres 17 murni, pgvector native C (skala 100K+ vectors), 20+ OAuth, SAML SSO, kunci asimetris `sb_`, GraphQL, Presence/Broadcast, WebSocket, SDK multi-bahasa, read replica.

**Appwrite masih unggul di:** Messaging (email/SMS/push via provider), 13+ runtime functions (termasuk Rust), Sites (hosting statis), VectorsDB dengan embedding model bawaan (di Cloud), Presences, Teams/roles, 30+ OAuth.

**Cakupan fitur BaseForge: 47 dari 62 fitur kompetitif yang dipetakan (76%)** *(peta 62 = fitur yang dimiliki ≥ 1 pesaing dan relevan untuk BaaS self-hosted; matriks §2 memuat 106 baris termasuk fitur yang hanya BaseForge punya dan detail sub-fitur, jadi jangan membagi di §2 langsung)* — dari 43/60 (72%) versi M39. Peta diperluas jadi 62 karena dua fitur baru ikut dihitung (*custom profile field tervalidasi* dan *pemisahan user/admin-editable field*), dan 4 gap lama ditutup sejak revisi itu: riwayat eksekusi function (M46), topik realtime per-record (Ops-6), batch create transaksional (Ops-2), serta penegakan disable + custom field (Ops-15/16).

Menyelesaikan Tahap 1 roadmap (M58 → M60, M59, M61, M62) menutup 5 gap prioritas-tinggi → **52/62 (84%)**; seluruh M57–M73 tuntas → **62/62 (100%)**.

**Batas dari angka ini — baca sebelum mengutipnya.** Persentase menghitung *keberadaan* fitur pada peta yang kami susun sendiri, bukan kedalaman, skala, atau kematangannya. Contoh konkret di dokumen ini: vector search BaseForge (brute-force, wajar < 50K vektor) dan pgvector Supabase (HNSW, native C, jutaan vektor) sama-sama dihitung " 1 fitur". Begitu pula "OAuth " untuk 7 provider vs 30 provider. Peta ini berguna untuk memutuskan *milestone berikutnya*, bukan untuk mengklaim BaseForge "76% sebaik Supabase".

---

## 6. Metode Verifikasi

Semua klaim BaseForge di dokumen ini diverifikasi ulang pada commit **`1e386f3`** (2026-09-20).

| Klaim | Cara diverifikasi | Hasil |
|---|---|---|
| Test suite hijau | `npm test` penuh dijalankan ulang pada kode final | **656 pass / 0 fail** (74 file test) |
| 137 route HTTP | `grep -rhoE "router\.(get\|post\|patch\|put\|delete)\('" src/api/*.ts \| wc -l` | 137 |
| 6 dependency produksi | `node -e` pada `server/package.json` | `@fastify/busboy`, `ioredis`, `isolated-vm`, `jose`, `nodemailer`, `sharp` |
| RAM idle ~105 MB | proses produksi di server Linux (3 project aktif) | ~105 MB; ~181 MB di Windows dev (`tsx`, bukan angka produksi) |
| OAuth ×7, Apple masih stub | `grep` `OAUTH_PROVIDER_DEFS` + baca `oauth.ts:145` | 6 penuh; Apple melempar *"requires an ES256-signed client_secret JWT (not yet supported)"* → **stub, bukan fitur** |
| Ops-15 `disabled` ditegakkan | HTTP nyata ke **produksi** setelah deploy | `disable → 200 {revokedSessions:3}`; login → `403 USER_DISABLED`; password salah → `401 INVALID_CREDENTIALS` (bukan oracle) |
| Ops-16 custom field | HTTP nyata ke produksi + DOM dashboard | define → 201; register+profile → 201; user ubah field admin-only → `403 FIELD_NOT_EDITABLE`, state tidak berubah |
| Ops-16 tidak merusak klien lama | bandingkan **daftar kunci** respons auth di produksi | `[avatarUrl, created, email, id, mfaEnabled, name, verified]` — identik dengan pra-Ops-16, `profile` absen saat tak ada field |
| Vector brute-force + batasnya | Komentar desain `server/src/core/vectorSearch.ts` | scan penuh, OK < 50K vectors × 1536 dims (~50–200 ms) |
| Gap impersonate / signed URL / audit log / GraphQL / WebSocket / session-list / SMS | `grep -rilE` di `server/src/` | **0 file** → gap asli |
| Gap magic link / anonymous / CSV | `grep -rniE` lalu baca hasilnya | hanya muncul di **komentar kode**, bukan implementasi → gap asli |
| Batch Ops-2 = create-many, bukan mixed-op | baca `publicRoutes.ts:372-389` | body `{ records: [...] }` saja; tidak ada field operasi → mixed-op tetap gap |
| Versi pesaing | GitHub releases & changelog resmi (20 Sep 2026) | PocketBase **v0.39.11** stable (v0.40 pre-release) · Supabase docker 0.7.1 · Appwrite **2.0** self-hosted (7 Sep 2026; 1.9.5 = rilis Jun 2026) |

**Yang TIDAK diverifikasi:** kolom PocketBase/Supabase/Appwrite berasal dari dokumentasi & changelog resmi mereka — tidak ada satu pun dari ketiganya yang dijalankan dan diuji ulang untuk dokumen ini. Angka RAM pesaing adalah rentang yang dilaporkan komunitas/dokumentasi, bukan pengukuran kami.

---

*Diperbarui pada commit `1e386f3` (Ops-16) — 656 automated tests hijau (dijalankan ulang 2026-09-20). Sumber fitur pesaing: GitHub releases PocketBase (v0.39.11 stable), supabase/docker CHANGELOG (0.7.1, Postgres 17 + Envoy + RustFS), dan changelog resmi Appwrite (2.0 self-hosted, 2026-09-07). Angka cakupan §5 dihitung dari kolom "Status BF" pada matriks §2 — bila matriks berubah, hitung ulang; jangan edit angkanya lepas dari tabelnya.*
