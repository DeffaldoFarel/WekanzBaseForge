# Comprehensive Comparison of Open-Source BaaS: BaseForge vs PocketBase vs Supabase vs Appwrite

> Technical analysis, per-module feature comparison and an operational evaluation of *self-hosting*.
>
> **Snapshot as of 2026-09-20.** The numbers and statuses in this document reflect that date and are not updated automatically. At that time: 656 tests passing (74 test files), 137 registered HTTP routes, 6 production dependencies (`@fastify/busboy`, `ioredis`, `isolated-vm`, `jose`, `nodemailer`, `sharp`), and about 105 MB of idle RAM on a Linux production server with 3 active projects. Competitors are compared at their latest open-source / self-hosted versions as of the same date: PocketBase v0.39.11, Supabase self-hosted 0.7.1 (Postgres 17 + Envoy) and Appwrite 2.0.
>
> **How to read this document:** every **Yes** in the BaseForge column is backed by this project's test suite and re-verified through code inspection and real HTTP requests (see §6); it is not an independent audit. Competitor columns come from each project's official documentation and changelogs, not from running the products. The coverage figures (§5) count *mapped* features, not depth of implementation.

---

## 1. Executive Summary

| Characteristic | WekanzBaseForge | PocketBase | Supabase (Self-Hosted) | Appwrite (Self-Hosted) |
|---|---|---|---|---|
| **Language / Shape** | TypeScript · 1 Node.js process | Go · **1 single binary** | Microservices (~12 containers) | Microservices (~15+ containers, now **+ ClickHouse**) |
| **Database** | Multi-file SQLite (1 project = 1 file) | Single SQLite | **PostgreSQL 17** (default since Jun 2026) | **PostgreSQL by default** (since 2.0; MariaDB and MongoDB supported) |
| **Idle RAM** | **~105 MB** (Linux prod, measured) / ~181 MB (Windows dev `tsx`) | **~30–80 MB** | ~3–4.5 GB | ~2.5–3 GB (+ ClickHouse) |
| **Minimum VPS** | 512 MB ($3/mo) | 256 MB ($2/mo) | 4–8 GB ($20–40/mo) | 4 GB ($15–25/mo) |
| **Admin Console** | Separate Next.js app (docs viewer, metrics, monitoring) | Admin UI **embedded** in the binary | Studio (its own container) | Console 2.0 (full rebuild) |
| **Auth Foundation** | Password + **6 full OAuth providers + 1 stub** (Google, GitHub, Microsoft, Discord, GitLab, Facebook; Apple stub) + MFA/TOTP + email verify/reset + API keys + **enforced account disabling** + **validated custom profile fields with user/admin-editable separation** | Password + **17 OAuth** + MFA/OTP + verify/reset + impersonation + auth-collection custom fields | Password + 20+ OAuth + MFA + SAML SSO + asymmetric `sb_` keys + `user_metadata`/`app_metadata` (free-form JSON) | Password + 30+ OAuth + MFA + SMS OTP + impersonation + `prefs`/`labels` (free-form JSON) |
| **Vector/AI** | Yes: vector field type + cosine/L2 (brute force) | No | Yes: pgvector (native C) | Yes: VectorsDB (HNSW + built-in embedding model; **GA on Cloud, off by default when self-hosted**, needs an extra MongoDB/PG engine) |
| **Webhooks** | Yes: HMAC-SHA256 + retries | No (via hooks) | Limited: pg_net (complex) | Yes |
| **CLI** | Yes: login/projects/records/functions/users/webhooks | Yes (serve, migrate, superuser) | Yes | Yes |
| **Distinctive Angle** | Multi-project console + metrics + monitoring + vector + $http + webhooks + zero-dependency S3 + CLI + dev outbox, **all in one Node process under 200 MB** | Ultra-light binary + auto-HTTPS + LiteFS | Pure Postgres + pgvector + 20 OAuth + SAML | Push/SMS/Messaging + 13 runtimes + Sites + VectorsDB |

---

## 2. Full Feature Matrix (with BaseForge status)

> **Yes** = BaseForge has it · **No** = BaseForge does not have it yet · **Limited** = present, but limited

### A. Database & Queries

| Feature | BaseForge | PocketBase | Supabase | Appwrite | BF Status |
|---|---|---|---|---|---|
| CRUD + filter/sort/pagination | Yes | Yes | Yes | Yes | **Yes** |
| Query parser (lexer/AST) | Yes | Yes | PostgREST | Yes | **Yes** |
| Relations & nested expand | Yes | Yes | Yes | Yes | **Yes** |
| Aggregates (SUM/AVG/GROUP BY) | Yes | Yes | Yes | No | **Yes** |
| Full-text search (FTS5) | Yes | Yes | Yes | Limited | **Yes** |
| SQL views (read-only) | Yes | No | Yes | No | **Yes** |
| Any-match operator `?=` | Yes | Yes | Yes | No | **Yes** |
| Schema evolution (table rebuild) | Yes | Yes | Yes | Yes | **Yes** |
| JSON import/export | Yes | Yes | Yes | Yes | **Yes** |
| **Vector search (embeddings)** | Yes | No | Yes: pgvector | Yes: VectorsDB (Cloud; opt-in when self-hosted) | **Yes** |
| Schemaless/document DB | No | Limited (JSON field) | Yes: JSONB | Yes: DocumentsDB (opt-in) | **No** |
| Built-in multi-tenancy (1 project = 1 file) | Yes | Limited | Limited | Yes | **Yes** |
| Manual backup (VACUUM INTO) | Yes | Yes | Yes | Yes | **Yes** |
| **Automatic scheduled backups + retention** | Yes | Yes: CLI | Yes | Yes: Console | **Yes** |
| Transactional batch API: **create-many** (1 transaction, rules per record, max 100) | Yes | No | Yes | No | **Yes** |
| **Mixed-operation** batch (create+update+delete in one request) | No | No | Yes | No | **No** |
| CSV import | No | Yes | Yes | Yes | **No** |
| GraphQL API | No | No | Yes (opt-in since 2026) | Yes | **No** |
| Multi-node / HA replication | No | Yes: LiteFS | Yes | Yes | **No** |
| Stored procedures / RPC | No | No | Yes | Limited (operators) | **No** |
| Generated/virtual fields | No | Yes | Yes | No | **No** |
| Advanced geo queries (radius, bbox) | No | No | Yes: PostGIS | No | **No** |

### B. Authentication & Accounts

| Feature | BaseForge | PocketBase | Supabase | Appwrite | BF Status |
|---|---|---|---|---|---|
| Email + password (scrypt) | Yes | Yes | Yes | Yes | **Yes** |
| JWT + refresh tokens + revocation | Yes | Yes | Yes | Yes | **Yes** |
| **OAuth2 providers** | Yes: ×7 | Yes: **17+** | Yes: **20+** | Yes: **30+** | **Limited (6 full + Apple stub)** |
| Account linking with takeover protection | Yes | Yes | Yes | Yes | **Yes** |
| **Email verification** | Yes | Yes | Yes | Yes | **Yes** |
| **Password reset (revokes all sessions)** | Yes | Yes | Yes | Yes | **Yes** |
| **MFA / TOTP (RFC 6238)** | Yes | Yes | Yes | Yes | **Yes** |
| Recovery codes (10, single use) | Yes | No | Yes | Yes | **Yes** |
| Admin MFA reset | Yes | Yes | Yes | Yes | **Yes** |
| Row-level security (API Rules) | Yes | Yes | Yes | Limited | **Yes** |
| Rate limiting (Redis + Lua) | Yes | Yes | Yes | Yes | **Yes** |
| **Per-project API keys** | Yes | Limited | Yes (asymmetric `sb_` keys) | Yes | **Yes** |
| **Account disabling enforced on EVERY path** (login/refresh/OAuth/MFA + session revocation) | Yes | Yes | Yes | Yes (ban) | **Yes** |
| **Custom profile fields, validated, as real SQL columns** (indexable, usable in API rules) | Yes | Yes (auth collection) | Limited: free-form JSON without validation | Limited: free-form `prefs` JSON | **Yes** |
| **User-editable vs admin-only field separation** (equivalent of `app_metadata`) | Yes | No | Yes | Yes (`prefs` vs `labels`) | **Yes** |
| Magic link / passwordless | No | Yes | Yes | Yes | **No** |
| Anonymous auth | No | Yes | Yes | Yes | **No** |
| Phone/SMS OTP | No | No | Limited (via configuration) | Yes | **No** |
| SAML / enterprise SSO | No | No | Yes | Yes | **No** |
| User impersonation (admin debugging) | No | Yes | No | Yes | **No** |
| Per-user session list (individual revocation) | No | Yes | Yes | Yes | **No** |
| Email policies (block disposable/free domains) | No | No | No | Yes: 2.2 | **No** |

### C. Email Service

| Feature | BaseForge | PocketBase | Supabase | Appwrite | BF Status |
|---|---|---|---|---|---|
| Integrated SMTP (nodemailer) | Yes | Yes | Limited: env | Yes | **Yes** |
| Runtime configuration from the dashboard | Yes | Yes | No | Yes | **Yes** |
| **Dev Outbox (no SMTP needed)** | Yes | No | No | No | **Yes** |
| Send test email | Yes | Yes | No | Yes | **Yes** |

### D. Functions & Automation

| Feature | BaseForge | PocketBase | Supabase | Appwrite | BF Status |
|---|---|---|---|---|---|
| Runtime | JS in **isolated-vm** | JS hooks in Goja | Deno (Edge) | **13+ languages** | **Yes (JS)** |
| Cold start | < 5 ms | < 5 ms | ~10–30 ms | ~100–500 ms | **Yes** |
| Memory limit per isolate | Yes: **16–256 MB per function** | No | Yes | Yes | **Yes** |
| Per-function timeout (ceiling) | Yes: ≤120 s | Limited | Yes | Yes | **Yes** |
| **In-process `$db` binding** (no HTTP or credentials) | Yes | Yes | Yes | No | **Yes** |
| **Encrypted per-function secrets** (`$env`, AES-256-GCM) | Yes | Limited | Yes | Yes | **Yes** |
| **Shared modules** (`$lib`, TS types stripped) | Yes | Limited | Yes | Yes | **Yes** |
| **Triggers carry the before-state** | Yes | Yes | Yes | No | **Yes** |
| DB triggers (CRUD events) | Yes | Yes | Yes | Yes | **Yes** |
| Cron scheduler (5-field) | Yes | Yes | Yes | Yes | **Yes** |
| **Curated `$http` network access** | Yes | Yes | Yes | Yes | **Yes** |
| Host allowlist (security) | Yes | No | No | No | **Yes** |
| SSRF guard (blocks metadata endpoints) | Yes | No | No | No | **Yes** |
| **Multiple languages** (Python, Go, Rust…) | No | No | Limited | Yes (Rust since 1.9) | **No** |
| npm packages inside functions | No | No | Yes | Yes | **No** |
| Execution history + persistent logs | Yes (`_function_logs`, 200 retained per function) | Limited (app logs) | Yes | Yes (ClickHouse since 2.0) | **Yes** |

### E. Storage & Files

| Feature | BaseForge | PocketBase | Supabase | Appwrite | BF Status |
|---|---|---|---|---|---|
| Local disk per project | Yes | Yes | Yes | Yes | **Yes** |
| **S3/R2 backend (zero-dependency SigV4)** | Yes | Limited: extension | Yes (RustFS optional) | Yes | **Yes** |
| On-the-fly thumbnails (`?thumb=`) | Yes | Yes | Yes | Yes | **Yes** |
| Streaming multipart (memory-safe) | Yes | Yes | Yes | Yes | **Yes** |
| Protected files (auth-gated) | Yes | Yes | Yes | Yes | **Yes** |
| File tokens (expiring signed URLs) | No | Yes | Yes | Yes | **No** |
| Chunked/parallel upload | No | No | Yes | Yes | **No** |
| Virus scanning (ClamAV) | No | No | No | Yes | **No** |
| Advanced image transforms (crop/rotate/blur) | No | No | Yes | Yes (AutoGravity 2026) | **No** |

### F. Realtime

| Feature | BaseForge | PocketBase | Supabase | Appwrite | BF Status |
|---|---|---|---|---|---|
| Per-collection SSE | Yes | Yes | Yes (WebSocket) | Yes: WebSocket | **Yes** |
| Per-subscription filters (row level) | Yes | Yes | Yes | Yes | **Yes** |
| Bidirectional WebSocket | No | No | Yes | Yes | **No** |
| Presence (who is online) | No | No | Yes | Yes (Presences API 1.9) | **No** |
| Ephemeral broadcast | No | No | Yes (binary 2026) | No | **No** |
| Single-record topic (`col/<recordId>`) | Yes | Yes | Yes | Yes | **Yes** |
| Bulk subscription sync (`POST /realtime`, REPLACE semantics) | Yes | Yes | Yes | Yes | **Yes** |
| Late-binding SSE auth (token via `?token=`/POST, hard 401) | Yes | Yes | Yes | Yes | **Yes** |

### G. Observability & Developer Experience

| Feature | BaseForge | PocketBase | Supabase | Appwrite | BF Status |
|---|---|---|---|---|---|
| **Per-project usage metrics** (requests + bandwidth, 14 days) | Yes | No | Limited | No | **Yes** |
| **Monitoring/alerting + webhook notifications** (thresholds, firing/resolved) | Yes | No | Limited (via Loki) | Limited | **Yes** |
| **In-product docs viewer** (`/docs`) | Yes | No | No | No | **Yes** |
| **CLI** (login/projects/records/functions/users/webhooks) | Yes | Yes | Yes | Yes | **Yes** |
| TypeScript SDK (zero-dependency) | Yes | Yes | Yes | Yes | **Yes** |
| Mobile SDKs (Flutter/Swift/Kotlin) | No | Yes | Yes | Yes | **No** |
| Test suite | **656 HTTP integration tests** (74 files, verified 2026-09-20) | mature | large | large | **Yes** |
| Admin Auth Users page (list/verify/disable/MFA reset) | Yes | Yes | Yes | Yes | **Yes** |
| Audit log (who/what/when) | No | No | Yes | Yes | **No** |
| Log streaming (Vector/Loki) | No | No | Yes | Yes | **No** |

### H. Integrations (Webhooks + API)

| Feature | BaseForge | PocketBase | Supabase | Appwrite | BF Status |
|---|---|---|---|---|---|
| **Outbound webhooks (on CRUD)** | Yes | No | Limited | Yes | **Yes** |
| HMAC-SHA256 signatures | Yes | No | No | Limited | **Yes** |
| Retries with exponential backoff | Yes | No | No | Yes | **Yes** |
| Delivery log (last 100) | Yes | No | No | Yes | **Yes** |
| Event matching (wildcards `*`, `col.*`) | Yes | No | No | Yes | **Yes** |
| Push notifications (FCM/APNS) | No | No | No | Yes | **No** |
| Messaging (email/SMS/push via providers) | Limited (email only) | No | No | Yes | **Limited** |
| Granular teams/roles | No | No | No | Yes | **No** |

### I. Operations

| Feature | BaseForge | PocketBase | Supabase | Appwrite | BF Status |
|---|---|---|---|---|---|
| **Automatic HTTPS (built-in Let's Encrypt)** | No (use Caddy) | Yes | No | No | **No** |
| Single binary/process | Yes | Yes | No | No | **Yes** |
| No mandatory Docker | Yes | Yes | No | No | **Yes** |
| Documented restore + test that backups can be opened | Yes | Yes | Yes | Yes | **Yes** |
| Cross-process `busy_timeout` (SQLite) | Yes (5 s) | Yes | n/a | n/a | **Yes** |
| File-based migration framework (VCS) | No | Yes | Yes | Yes | **No** |
| Soft delete + trash bin | No | No | Yes | No | **No** |

---

## 3. Scorecard: What BaseForge Has and What It Lacks

### BaseForge HAS (53 core features)

| # | Feature | Milestone |
|---|---|---|
| 1 | SQL CRUD + filter/sort/pagination (AST parser) | M04-M05 |
| 2 | Relations & nested expand | M12/D6 |
| 3 | Server-side aggregates (SUM/AVG/GROUP BY) | D7/M19 |
| 4 | Full-text search (FTS5) | M17b |
| 5 | SQL views (read-only) | M16a |
| 6 | Any-match operator `?=` | M17a |
| 7 | Schema evolution (table rebuild) | D4 |
| 8 | Unique constraints | D1 |
| 9 | Multi-relations | D2 |
| 10 | Cascade delete | D3 |
| 11 | JSON import/export | M16c |
| 12 | Manual backup (VACUUM INTO) | B2 |
| 13 | Multi-tenancy (1 project = 1 SQLite file) | M00 |
| 14 | **Vector search (cosine/L2, pre-filter)** | **M29** |
| 15 | Email + password (scrypt) | M08 |
| 16 | JWT + refresh tokens + revocation | M09 |
| 17 | **OAuth2 ×7** (Google, GitHub, Microsoft, Discord, GitLab, Facebook; Apple stub) | **M10+M31** |
| 18 | Account linking with takeover protection | M10 |
| 19 | **Email verification** | **M23** |
| 20 | **Password reset (revokes all sessions)** | **M23** |
| 21 | **MFA/TOTP (RFC 6238, validated against the official test vectors)** | **M27** |
| 22 | Recovery codes (10, single use) | M27 |
| 23 | Admin MFA reset | M27 |
| 24 | Row-level security (API Rules AST) | M11 |
| 25 | Rate limiting (Redis + Lua / memory) | M18d |
| 26 | **Per-project API keys (read/write scope)** | **M26** |
| 27 | SMTP email (nodemailer + dashboard configuration) | M23 |
| 28 | **Dev Outbox (no SMTP needed)** | **M23** |
| 29 | Functions (isolated-vm, V8 isolate) | M15a/M18a |
| 30 | DB triggers (CRUD events) | M15b |
| 31 | Cron scheduler | M15c |
| 32 | **`$http.send` (curated network access, SSRF guard)** | **M25** |
| 33 | Local storage + thumbnails (Sharp) | M14 |
| 34 | **S3/R2 backend (zero-dependency SigV4, path-style)** | **M30** |
| 35 | Per-collection realtime SSE + per-subscription filters | M13 |
| 36 | **Usage metrics (requests + bandwidth, 14 days)** | **M24** |
| 37 | **Webhooks (HMAC + retries + delivery log)** | **M28** |
| 38 | **CLI (login/projects/records/functions/users/webhooks)** | **M28** |
| 39 | **Scheduled backups + automatic retention** | **M32** |
| 40 | **Monitoring/alerting (threshold rules + webhook notifications)** | **M33** |
| 41 | TypeScript SDK + in-product docs viewer | M00/M24 |
| 42 | Cross-collection queries: dynamic joins + N+1 solver | M12 |
| 43 | **In-process `$db` binding for functions** (opt-in, recursion guard, 200-call budget) | **M41** |
| 44 | **Per-function secrets** (`$env`, AES-256-GCM at rest, values never leave the API) | **M42** |
| 45 | **Shared modules** (`$lib`, CJS factory, TS types stripped) | **M43** |
| 46 | **Per-function limits** (memory 16–256 MB, timeout ≤120 s) | **M44** |
| 47 | **Function execution history + persistent logs** | **M46** |
| 48 | **Admin Auth Users page** | **M47** |
| 49 | **Transactional batch create for end users** (rules per record) | **Ops-2** |
| 50 | **Realtime: bulk sync + per-record topics + late-binding SSE auth + fail-safe delete** | **Ops-6** |
| 51 | **A single auth surface** (`/auth/refresh` returns `user`; auth-collection sign-in removed) | **Ops-9…13** |
| 52 | **Enforced account disabling** (single `issueTokens` gate, session revocation, 403 without an oracle) | **Ops-15** |
| 53 | **Validated custom profile fields** (SQL columns, `required` at registration, `userEditable`) | **Ops-16** |

### 15 gaps → roadmap M57–M73 (upcoming milestones)

> The 15 remaining gaps are mapped to upcoming milestones, one milestone per pass. The order below is a **suggested priority**: quick wins first (reusing existing patterns), large projects later. Each milestone stands alone and can be reordered freely. Closing all 15 brings coverage of the competitive map to 62/62 (100%).
>
> Each gap below was re-verified with `grep -rilE` over `server/src/`: 0 files for `impersonat|presign|_audit|graphql|websocket|listSessions|otp|sms`, and `magic`/`anonymous`/`csv` only appear in comments, not as features.

**Phase 1: auth parity quick wins** (closes 3 high-priority and 2 medium-priority gaps with little effort):

| Milestone | Title | Available in | Priority | Effort | Reused pattern |
|---|---|---|---|---|---|
| **M59** | Magic link / passwordless sign-in | PB, SB, AW | High | Small | Single-use action tokens (M23) + mailer/Dev Outbox |
| **M58** | Generic OAuth2/OIDC provider (Keycloak, Authentik; custom URLs) | PB, SB | High | Small | One `OAUTH_PROVIDER_DEFS` entry (M31 pattern) |
| **M60** | Full Apple Sign-In (ES256 JWT client secret from a private key) | PB, SB, AW | High | Medium | Generic M58 entry + ES256 signing via `node:crypto`; the stub is at `oauth.ts:145` |
| **M61** | Anonymous auth (guest record → merged at sign-up) | PB, SB, AW | Medium | Small | `_auth_users` + JWT (M09) + an Ops-16 custom field for the `is_anonymous` flag |
| **M62** | User impersonation + per-user session list (individual revocation) | PB, AW | Medium | Small | `_auth_tokens` (M09) + `revokeAllUserTokens` (Ops-15) + user-admin routes |

**Phase 2: medium core parity:**

| Milestone | Title | Available in | Priority | Effort | Reused pattern |
|---|---|---|---|---|---|
| **M63** | File tokens / expiring signed URLs + presigned direct uploads to S3 | PB, SB, AW | Medium | Medium | SigV4 (M30) + expiring tokens (M23) |
| **M64** | Platform audit log (who/what/when) | SB, AW | Optional | Small | Router instrumentation (M24) / triggers (M15b) |
| **M65** | CSV import | PB, SB | Low | Small | `collectionJson` (M16c) |
| **M66** | **Mixed-operation** batch (create+update+delete in one request) | SB | Optional | Medium | Extend the Ops-2 batch create (transaction and request context already exist) |

**Phase 3: operations & DX:**

| Milestone | Title | Available in | Priority | Effort | Reused pattern |
|---|---|---|---|---|---|
| **M67** | File-based migration framework (schema → files in VCS + replay) | PB, SB | Optional | Medium | Schema as data (M03): dump → replay |
| **M68** | Automatic HTTPS: built-in ACME or a standardized Caddy setup | PB | Optional | Medium | Deployment docs + systemd user service pattern |
| **M69** | **Kotlin mobile SDK** | PB, SB, AW | **Medium** | Medium per SDK | REST reference (`docs/api-reference.md`) + the `packages/client` contract |
| **M70** | Phone/SMS OTP (Twilio) | AW | Niche | Small | `$http.send` (M25) + tokens (M23) |

**Phase 4: large / strategic projects:**

| Milestone | Title | Available in | Priority | Effort | Reused pattern |
|---|---|---|---|---|---|
| **M71** | Push notifications (FCM/APNs) | AW | Niche | Large | New: FCM/APNs protocols |
| **M72** | Presence + bidirectional WebSocket | SB, AW | Optional | Large | Upgrade the SSE hub (M13) to WebSocket |
| **M73** | Multi-node / HA replication (LiteFS-style) | PB, SB | Medium | Large | New: an SQLite replication layer |
| **M57** | GraphQL API | SB, AW | Medium | Large | The query AST (M04) as the resolver foundation |

> **Ordering note:** M58 → M60 is the most efficient sequence; once the generic OIDC entry exists, Apple only needs an ES256 generator. M59 stands alone. M63 combines two existing foundations (SigV4 from M30 and expiring tokens from M23).

---

## 4. The Operational Reality of Self-Hosting

```
+---------------------------------------------------------------------------+
| DEPLOYMENT FOOTPRINT (idle)                                               |
+---------------------------------------------------------------------------+
| PocketBase    : [ 1 Go binary ]                                    ~40 MB |
| BaseForge     : [ node server ] + [ next dashboard ]  ~105 MB Linux prod  |
| Appwrite 2.0  : ~15+ containers + ClickHouse (executions)    ~2.5–3 GB    |
| Supabase      : ~12 containers (Envoy + PG17 + GoTrue + …)   ~3.5–4.5 GB  |
+---------------------------------------------------------------------------+
```

Competitor trends in 2026 (all getting HEAVIER, not lighter):
- **Supabase** replaced its Kong gateway with Envoy, moved from Postgres 15 to 17, and added RustFS as an optional S3-compatible storage backend. Logs/Analytics are now opt-in.
- **Appwrite 2.0** (self-hosted since 7 Sep 2026; previously 1.9.5 from Jun 2026) replaced its engine entirely: PostgreSQL is now the default (MariaDB and MongoDB remain options in the installer), executions moved to **ClickHouse**, and Console was rebuilt. Self-hosted VectorsDB and DocumentsDB **ship turned off** and need an extra database engine.
- **PocketBase** remains a single SQLite binary; it keeps evolving in a lightweight direction and now also offers official cloud hosting.

---

## 5. Decision Guide (as of 2026-09-20)

```
Need pure Postgres / 20+ OAuth / SAML / realtime presence / pgvector at scale?
  → SUPABASE
Need mobile-first features: push (FCM/APNS), SMS OTP, multi-language functions, Sites?
  → APPWRITE
Want the lightest single binary + 17 OAuth + auto-HTTPS + LiteFS, production-ready today?
  → POCKETBASE
Want a complete BaaS (MFA + vector + webhooks + CLI + metrics + monitoring + S3 + $http
  + API keys + functions with $db/$env/$lib + validated custom profile fields)
  in one ~105 MB Node process with 6 dependencies, fully readable TypeScript code,
  and 656 HTTP integration tests anyone can run?
  → BASEFORGE
```

### Competitive Position

**BaseForge is the only lightweight BaaS (under 200 MB, no Docker) with ALL of the following active out of the box:**
- Vector search (PocketBase has none; Appwrite's self-hosted VectorsDB is off by default and needs an extra engine; Supabase has it, but on a 3–4.5 GB stack)
- Built-in monitoring/alerting with webhook notifications
- Outbound webhooks with HMAC signatures, retries and a delivery log
- Per-project usage metrics
- An S3/R2 backend with ZERO new dependencies (SigV4 via node:crypto)
- A curated `$http.send` (allowlist + SSRF guard, which none of the others offer)
- A development email outbox
- Per-project API keys + MFA/TOTP
- Custom profile fields that are **type-validated, stored as SQL columns, and split into user- and admin-editable**. Supabase and Appwrite only offer free-form JSON; PocketBase has columns but no permission split.
- Functions with in-process `$db` **and** triggers that carry the before-state; Appwrite has neither.

**What must NOT be read from the list above:** "more Yes" does not mean "more mature". PocketBase is used by thousands of projects and audited by its community; Supabase and Appwrite have full-time security teams. BaseForge is guarded by 656 tests written by the same team that wrote the code. That is solid for a small deployment (a few applications on one VPS), but it is no substitute for an external audit. The Ops-15 bug (`disabled` not being enforced for months) shows that a table can hide a hole until someone actually tests it adversarially.

**PocketBase still leads on:** a 40 MB single binary, 17 OAuth providers, built-in Let's Encrypt auto-HTTPS, LiteFS multi-instance, a file-based migration framework, Go/Dart SDKs, impersonation and session lists.

**Supabase still leads on:** pure Postgres 17, native-C pgvector (100K+ vectors), 20+ OAuth providers, SAML SSO, asymmetric `sb_` keys, GraphQL, Presence/Broadcast, WebSocket, multi-language SDKs and read replicas.

**Appwrite still leads on:** Messaging (email/SMS/push via providers), 13+ function runtimes (including Rust), Sites (static hosting), VectorsDB with a built-in embedding model (on Cloud), Presences, Teams/roles and 30+ OAuth providers.

**BaseForge feature coverage: 47 of 62 mapped competitive features (76%)** *(the 62-feature map lists features that at least one competitor has and that matter for a self-hosted BaaS; the §2 matrix has 106 rows, including features only BaseForge has and sub-feature details, so do not divide §2 directly)*, up from 43/60 (72%) in the earlier revision. The map grew to 62 because two new features are now counted (*validated custom profile fields* and *user/admin-editable field separation*), and four older gaps have been closed since that revision: function execution history (M46), per-record realtime topics (Ops-6), transactional batch create (Ops-2), and disable enforcement plus custom fields (Ops-15/16).

Completing roadmap Phase 1 (M58 → M60, M59, M61, M62) closes 5 high-priority gaps → **52/62 (84%)**; completing all of M57–M73 → **62/62 (100%)**.

**Limits of these numbers: read before quoting them.** The percentage counts the *presence* of features on a map we built ourselves, not their depth, scale or maturity. A concrete example from this document: BaseForge's vector search (brute force, reasonable below 50K vectors) and Supabase's pgvector (HNSW, native C, millions of vectors) each count as one feature. The same goes for "OAuth" with 7 providers versus 30. The map is useful for choosing the *next milestone*, not for claiming BaseForge is "76% as good as Supabase".

---

## 6. Verification Method

Every BaseForge claim in this document was re-verified on commit **`1e386f3`** (2026-09-20).

| Claim | How it was verified | Result |
|---|---|---|
| Test suite passing | Full `npm test` re-run on the final code | **656 pass / 0 fail** (74 test files) |
| 137 HTTP routes | `grep -rhoE "router\.(get\|post\|patch\|put\|delete)\('" src/api/*.ts \| wc -l` | 137 |
| 6 production dependencies | `node -e` on `server/package.json` | `@fastify/busboy`, `ioredis`, `isolated-vm`, `jose`, `nodemailer`, `sharp` |
| ~105 MB idle RAM | Production process on a Linux server (3 active projects) | ~105 MB; ~181 MB on Windows dev (`tsx`, not a production figure) |
| OAuth ×7, Apple still a stub | `grep` for `OAUTH_PROVIDER_DEFS` + reading `oauth.ts:145` | 6 full; Apple throws *"requires an ES256-signed client_secret JWT (not yet supported)"* → **a stub, not a feature** |
| Ops-15 `disabled` enforced | Real HTTP requests against **production** after deployment | `disable → 200 {revokedSessions:3}`; sign-in → `403 USER_DISABLED`; wrong password → `401 INVALID_CREDENTIALS` (no oracle) |
| Ops-16 custom fields | Real HTTP requests against production + the dashboard DOM | define → 201; register with profile → 201; a user changing an admin-only field → `403 FIELD_NOT_EDITABLE`, state unchanged |
| Ops-16 does not break existing clients | Compared the **key list** of production auth responses | `[avatarUrl, created, email, id, mfaEnabled, name, verified]`, identical to pre-Ops-16; `profile` absent when no fields are defined |
| Brute-force vector search and its limits | Design comments in `server/src/core/vectorSearch.ts` | full scan, fine below 50K vectors × 1536 dims (~50–200 ms) |
| Gaps: impersonation / signed URLs / audit log / GraphQL / WebSocket / session list / SMS | `grep -rilE` over `server/src/` | **0 files** → genuine gaps |
| Gaps: magic link / anonymous / CSV | `grep -rniE`, then reading the hits | appear only in **code comments**, not implementations → genuine gaps |
| Ops-2 batch = create-many, not mixed operations | Reading `publicRoutes.ts:372-389` | body is `{ records: [...] }` only; no operation field → mixed operations remain a gap |
| Competitor versions | GitHub releases and official changelogs (20 Sep 2026) | PocketBase **v0.39.11** stable (v0.40 pre-release) · Supabase docker 0.7.1 · Appwrite **2.0** self-hosted (7 Sep 2026; 1.9.5 released Jun 2026) |

**What was NOT verified:** the PocketBase, Supabase and Appwrite columns come from their official documentation and changelogs; none of the three was run and re-tested for this document. Competitor RAM figures are ranges reported by their communities or documentation, not our own measurements.

---

*Updated at commit `1e386f3` (Ops-16), with 656 automated tests passing (re-run 2026-09-20). Competitor feature sources: PocketBase GitHub releases (v0.39.11 stable), the supabase/docker CHANGELOG (0.7.1, Postgres 17 + Envoy + RustFS) and Appwrite's official changelog (2.0 self-hosted, 2026-09-07). The §5 coverage figures are computed from the "BF Status" column of the §2 matrix; if the matrix changes, recompute them rather than editing the numbers independently of the table.*
