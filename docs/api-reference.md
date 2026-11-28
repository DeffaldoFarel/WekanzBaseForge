# REST API Reference

Referensi endpoint HTTP BaseForge untuk aplikasi klien (web, mobile, atau backend). Endpoint admin untuk provisioning dibahas terpisah di [Admin API](./admin-api.md).

---

## Ringkasan

### Base URL

Semua endpoint aplikasi klien berada di bawah prefiks project:

```text
http://localhost:5100/api/p/<PROJECT_ID>/...
```

`<PROJECT_ID>` (ditulis `:pid` di dokumen ini) terlihat di halaman Overview project pada dashboard.

### Autentikasi

| Pemanggil | Header | API Rules |
|---|---|---|
| Anonim | — | Berlaku. Kondisi yang merujuk `@request.auth` selalu bernilai salah. |
| End-user | `Authorization: Bearer <accessToken>` | Berlaku. |
| API key project | `Authorization: Bearer bf_...` atau `X-API-Key: bf_...` | **Dilewati** (akses tingkat layanan). |
| Admin | `Authorization: Bearer <adminToken>` | **Dilewati**. |

Token yang tidak valid, kedaluwarsa, atau milik akun yang dinonaktifkan dibalas `401` — tidak diturunkan diam-diam menjadi anonim.

### API keys

API key per project dipakai untuk backend, cron, atau integrasi tanpa login end-user. Buat dari halaman Overview project di dashboard, atau lewat Admin API:

```bash
curl -X POST http://localhost:5100/api/admin/projects/:pid/api-keys \
  -H "Authorization: Bearer <adminToken>" \
  -H "Content-Type: application/json" \
  -d '{"name": "production-backend", "scope": "write"}'
```

* **Scope** `read` hanya mengizinkan request `GET` (list, view, aggregate, file). Scope `write` mengizinkan semua method pada records dan file.
* Nilai key penuh hanya ditampilkan sekali saat dibuat; server hanya menyimpan hash SHA-256.
* Rate limit: 300 request per menit per key.
* API key **tidak** berlaku untuk endpoint auth end-user (`/auth/*`).
* Kelola dengan `GET /api/admin/projects/:pid/api-keys` (daftar tersamar beserta penggunaan) dan `DELETE /api/admin/projects/:pid/api-keys/:keyId` (cabut).

---

## 1. Autentikasi End-User

BaseForge memakai access token JWT (HS256, berlaku 15 menit) dan refresh token yang disimpan di database. Password di-hash dengan scrypt.

### Register

`POST /api/p/:pid/auth/register` — mendaftarkan akun baru dan langsung menerbitkan token.

```json
{
  "email": "budi@example.com",
  "password": "PasswordKuat123!",
  "name": "Budi Santoso"
}
```

Respons `201 Created`:

```json
{
  "user": {
    "id": "7nd6z9x3wkbys22",
    "email": "budi@example.com",
    "name": "Budi Santoso",
    "verified": false,
    "created": "2026-09-12T16:56:24.312Z"
  },
  "accessToken": "eyJhbGciOiJIUzI1NiIs...",
  "refreshToken": "7a8b9c...",
  "expiresIn": 900
}
```

Rate limit: 10 percobaan per menit per IP. Bila SMTP aktif, email verifikasi dikirim otomatis.

### Login

`POST /api/p/:pid/auth/login`

```json
{ "email": "budi@example.com", "password": "PasswordKuat123!" }
```

* `200 OK` — bentuk respons sama dengan register.
* `200 OK` dengan `{ "mfaRequired": true, "mfaToken": "..." }` — akun memakai MFA; lanjutkan ke [MFA challenge](#mfa-totp).
* `401 INVALID_CREDENTIALS` — email tidak terdaftar atau password salah. Pesannya sengaja seragam agar endpoint tidak membocorkan keberadaan akun.
* `403 USER_DISABLED` — kredensial benar, tetapi akun dinonaktifkan admin. Password yang salah pada akun nonaktif tetap dibalas `401`.
* Rate limit: 10 percobaan per menit per IP.

### Refresh token

`POST /api/p/:pid/auth/refresh` — menukar refresh token dengan pasangan token baru. Refresh token lama tidak berlaku lagi setelah dipakai (rotasi).

```json
{ "refreshToken": "7a8b9c..." }
```

Respons `200 OK`:

```json
{ "accessToken": "eyJhbGciOiJIUzI1NiIs...", "refreshToken": "8b9c0d...", "expiresIn": 900 }
```

* `401 INVALID_REFRESH` — token tidak dikenal, sudah dipakai, sudah dicabut, atau kedaluwarsa.
* `403 USER_DISABLED` — akun dinonaktifkan.

### Profil pengguna (`/me`)

`GET /api/p/:pid/auth/me` dengan `Authorization: Bearer <accessToken>`:

```json
{
  "user": {
    "id": "7nd6z9x3wkbys22",
    "email": "budi@example.com",
    "name": "Budi Santoso",
    "verified": false,
    "created": "2026-09-12T16:56:24.312Z"
  }
}
```

`PATCH /api/p/:pid/auth/me` mengubah profil milik pengguna yang sedang login:

```json
{ "name": "Budi Santoso", "avatarUrl": "https://cdn.example.com/avatar.png" }
```

* Field yang tidak dikirim tidak berubah; nilai `null` mengosongkan field; body `{}` adalah no-op.
* `email`, `password`, `verified`, `disabled`, dan `id` ditolak dengan `400 BAD_REQUEST` — masing-masing punya alur terverifikasi sendiri.
* Batas: `name` maksimal 255 karakter, `avatarUrl` maksimal 2048 karakter.
* Respons `200 OK` berbentuk sama dengan `GET /me`.

### Logout

`POST /api/p/:pid/auth/logout` mencabut refresh token sehingga tidak dapat dipakai lagi.

```json
{ "refreshToken": "7a8b9c..." }
```

Respons `200 OK`: `{ "success": true }`.

### Custom profile fields

Admin dapat menambahkan field profil per project (mis. `bio`, `company`, `tier`). Field ini adalah kolom SQL asli di tabel `_auth_users` yang divalidasi, sehingga dapat diindeks dan dipakai di API Rules. Kelola dari dashboard (**Project → Auth → Profile Fields**) atau lewat [Admin API](./admin-api.md#custom-profile-field).

| Properti | Keterangan |
|---|---|
| `type` | `text`, `number`, `bool`, `email`, `url`, `date`, `select`, atau `json`. |
| `required` | Ditegakkan hanya saat register, sehingga pengguna lama tidak terkunci dari profilnya. |
| `userEditable` | `false` berarti hanya admin yang dapat mengubahnya (setara `app_metadata` di Supabase). |

Nilainya muncul di objek `profile` pada respons register, login, dan `/me`. Kunci `profile` tidak dikirim sama sekali bila project belum mendefinisikan field apa pun.

```json
// POST /auth/register  atau  PATCH /auth/me
{ "email": "…", "password": "…", "profile": { "bio": "halo dunia" } }
```

Mengubah field dengan `userEditable: false` lewat `PATCH /me` dibalas `403 FIELD_NOT_EDITABLE`.

### Menonaktifkan pengguna

Admin dapat menonaktifkan akun tanpa menghapusnya:

```text
POST /api/admin/projects/:pid/auth-users/:uid/disable     { "disabled": true }
```

Efeknya langsung:

1. Semua refresh token pengguna dicabut.
2. Login password, OAuth, dan penyelesaian MFA dibalas `403 USER_DISABLED`.
3. Access token yang sudah terbit ikut ditolak (`401`) pada request berikutnya — status akun diperiksa setiap request, bukan menunggu token kedaluwarsa.
4. Koneksi realtime milik pengguna ditutup.

Kirim `{ "disabled": false }` ke endpoint yang sama untuk mengaktifkan kembali. Token lama tidak dihidupkan kembali; pengguna perlu login ulang.

### OAuth2 social login

Alur **Authorization Code** dengan provider `google`, `github`, `microsoft`, `discord`, `gitlab`, atau `facebook`. Provider `apple` masih berupa stub dan belum dapat dipakai. Provider dikonfigurasi admin di dashboard (**Project → Auth → OAuth Providers**) atau lewat `PUT /api/admin/projects/:pid/auth/providers/:provider`.

```text
Browser  GET /api/p/:pid/auth/oauth/google/authorize?redirect_to=https://app.example.com/callback
         <- 302 ke halaman consent provider (dengan state anti-CSRF)
Browser  login dan consent di provider
Provider 302 ke /api/p/:pid/auth/oauth/google/callback?code=...&state=...
Server   tukar code, ambil profil, cari atau buat user
         <- 302 ke redirect_to#access_token=...&refresh_token=...&expires_in=...
            (atau JSON bila authorize dipanggil tanpa redirect_to)
```

**Mulai login** — `GET /api/p/:pid/auth/oauth/:provider/authorize`

* `redirect_to` (opsional): URL aplikasi Anda. Token dikirim di **URL fragment**, bukan query string, sehingga tidak tercatat di log server mana pun.
* Bila admin mengisi *allowed origins* pada provider, hanya origin terdaftar yang diterima.
* `404 PROVIDER_NOT_CONFIGURED` bila provider belum diatur atau nonaktif.

**Callback** — `GET /api/p/:pid/auth/oauth/:provider/callback` dipanggil oleh provider, bukan oleh aplikasi Anda. Tanpa `redirect_to`, respons berbentuk sama dengan login.

| Mekanisme | Perilaku |
|---|---|
| State anti-CSRF | 64 karakter hex, sekali pakai, berlaku 10 menit. Mismatch atau replay dibalas `400 BAD_STATE`. |
| Account linking | Email yang **terverifikasi** di provider dan cocok dengan user yang ada akan ditautkan otomatis. |
| Anti account takeover | Email cocok tetapi belum terverifikasi di provider dibalas `409 EMAIL_UNVERIFIED_CONFLICT`. |
| Client secret | Disimpan terenkripsi AES-256-GCM (kunci dari `OAUTH_SECRET`, atau `JWT_SECRET` bila kosong). |
| Rate limit | 30 request per menit per IP per provider, untuk authorize dan callback. |

Dengan SDK:

```ts
import { BaseForge } from '@wekanz/baseforge';
const bf = new BaseForge({ baseUrl, projectId });

// 1. Arahkan pengguna ke provider
bf.auth.loginWithOAuth('google', 'https://app.example.com/callback');

// 2. Di halaman /callback: baca token dari fragment
const result = await bf.auth.handleOAuthCallback();
if (result?.error) {
  // tampilkan pesan error
}
```

### Verifikasi email dan reset password

Tanpa SMTP (Admin API `/api/admin/settings/mail` atau variabel `SMTP_HOST`), email masuk ke **Dev Outbox** di halaman Settings dashboard; semua link tetap berfungsi.

**Minta email verifikasi** — `POST /api/p/:pid/auth/request-verification`

* Body `{ "email": "user@example.com" }`, atau body kosong dengan Bearer token untuk pengguna yang sedang login.
* Selalu `200` agar tidak membocorkan keberadaan akun. Rate limit 5 per 15 menit per IP.
* Link di email: `GET /api/p/:pid/auth/verify-email?token=...` menampilkan halaman sukses. SDK memakai `POST /api/p/:pid/auth/verify-email` dengan `{ "token": "..." }`.

**Minta reset password** — `POST /api/p/:pid/auth/request-password-reset`

* Body `{ "email": "user@example.com" }`. Selalu `200`. Rate limit 5 per 15 menit per IP.
* Link di email: `GET /api/p/:pid/auth/confirm-password-reset?token=...` menampilkan formulir bawaan. Dengan `?redirect_to=...`, server mengarahkan ke halaman Anda dengan `#reset_token=...`.

**Konfirmasi reset** — `POST /api/p/:pid/auth/confirm-password-reset`

```json
{ "token": "...", "password": "passwordBaru123" }
```

Password diganti dan **semua refresh token pengguna dicabut** (logout dari semua perangkat). Token reset sekali pakai dan berlaku 1 jam.

```ts
await bf.auth.requestVerification('user@example.com');
await bf.auth.requestPasswordReset('user@example.com');
await bf.auth.confirmPasswordReset(token, newPassword);
```

### MFA (TOTP)

Faktor kedua memakai aplikasi authenticator standar (`otpauth://`), ditambah 10 recovery code sekali pakai.

1. **Enroll** — `POST /api/p/:pid/auth/mfa/enroll` (Bearer). Respons `{ secret, otpauthUrl }`; pindai `otpauthUrl` dengan aplikasi authenticator. Login tetap normal sampai diverifikasi.
2. **Verifikasi** — `POST /api/p/:pid/auth/mfa/verify` (Bearer) dengan `{ "token": "123456" }`. Respons `{ mfaEnabled: true, recoveryCodes: [...] }`. Recovery code hanya ditampilkan sekali.
3. **Login** — setelah password benar, login membalas `{ mfaRequired: true, mfaToken }`. Selesaikan dengan `POST /api/p/:pid/auth/mfa/challenge` berisi `{ mfaToken, token }` atau `{ mfaToken, recoveryCode }`. Respons sukses sama dengan login biasa.
   * `mfaToken` berlaku 5 menit dan habis setelah satu kali sukses; percobaan salah tidak membatalkannya.
   * Rate limit 5 percobaan per 15 menit per `mfaToken`.
4. **Nonaktifkan** — `POST /api/p/:pid/auth/mfa/disable` (Bearer) dengan `{ token }` atau `{ recoveryCode }`. Bila pengguna terkunci, admin dapat memakai `POST /api/admin/projects/:pid/auth-users/:uid/mfa-reset`.

```ts
const enroll = await bf.auth.mfaEnroll();       // pindai enroll.otpauthUrl
await bf.auth.mfaVerify('123456');              // simpan recoveryCodes
const res = await bf.auth.login(email, password);
if (bf.auth.isMfaRequired(res)) {
  await bf.auth.mfaChallenge(res.mfaToken, code);
}
```

---

## 2. Records

Operasi CRUD generik untuk setiap collection. Untuk end-user dan anonim, setiap request dievaluasi terhadap [API Rules](./api-rules.md) collection.

### List

`GET /api/p/:pid/collections/:collection/records`

| Parameter | Keterangan |
|---|---|
| `page` | Nomor halaman, default `1`. |
| `perPage` | Item per halaman, default `20`, maksimal `500`. |
| `sort` | Field pengurutan; awali dengan `-` untuk descending. Contoh: `-created` atau `streak,-created`. |
| `filter` | Ekspresi filter (lihat [Sintaks filter](#3-sintaks-filter)). |
| `search` | Pencarian full-text (FTS5) pada field yang ditandai `fulltext`. |
| `expand` | Relasi yang ikut dimuat. Contoh: `user` atau `user,author.profile`. |

Respons `200 OK`:

```json
{
  "page": 1,
  "perPage": 20,
  "totalItems": 45,
  "totalPages": 3,
  "items": [
    {
      "id": "p4obybxwkje4bf7",
      "created": "2026-09-12T17:09:02.306Z",
      "updated": "2026-09-12T17:09:02.306Z",
      "title": "Belajar BaseForge",
      "user": "7nd6z9x3wkbys22",
      "expand": {
        "user": { "id": "7nd6z9x3wkbys22", "name": "Budi Santoso" }
      }
    }
  ]
}
```

Bila `listRule` bernilai `null` (khusus admin), end-user menerima daftar kosong, bukan error.

### View

`GET /api/p/:pid/collections/:collection/records/:id` — parameter opsional `expand`.

Respons `200 OK`: `{ "record": { "id": "...", ... } }`. Record yang tidak ada **atau** tidak lolos `viewRule` sama-sama dibalas `404`, sehingga keberadaan record tidak bocor.

### Create

`POST /api/p/:pid/collections/:collection/records` dengan body JSON, atau `multipart/form-data` bila menyertakan file.

```json
{ "title": "Catatan Hari Ini", "done": false, "tags": ["coding", "backend"] }
```

Respons `201 Created`: `{ "record": { "id": "...", "created": "...", "updated": "...", ... } }`.

* Sertakan `id` di body untuk memakai ID kustom. ID yang sudah dipakai dibalas `409 DOCUMENT_ID_TAKEN`.
* Tidak lolos `createRule` dibalas `403 FORBIDDEN`.

### Create banyak sekaligus

`POST /api/p/:pid/collections/:collection/records/batch`

```json
{ "records": [ { "title": "A" }, { "title": "B" } ] }
```

* Maksimal 100 record per request, dijalankan dalam **satu transaksi**: bila satu record gagal validasi atau `createRule`, tidak ada yang tersimpan.
* Respons `201 Created`: `{ "records": [...], "count": 2 }`.

### Update

`PATCH /api/p/:pid/collections/:collection/records/:id` dengan body JSON atau multipart berisi field yang diubah.

Respons `200 OK`: `{ "record": { ... } }`. Tidak lolos `updateRule` dibalas `403 FORBIDDEN`.

### Delete

`DELETE /api/p/:pid/collections/:collection/records/:id`

Respons `200 OK`: `{ "success": true }`. Tidak lolos `deleteRule` dibalas `403 FORBIDDEN`.

### Agregasi

`GET /api/p/:pid/collections/:collection/aggregate`

| Parameter | Keterangan |
|---|---|
| `function` | Wajib: `count`, `sum`, `avg`, `min`, atau `max`. |
| `field` | Wajib untuk semua fungsi kecuali `count`. |
| `filter` | Opsional, sintaks filter yang sama dengan list. |
| `groupBy` | Opsional, nama field pengelompokan. |

Respons: `{ "value": 1250 }`, atau `{ "groups": [ { "group": "active", "value": 12 } ] }` bila memakai `groupBy`. `listRule` tetap ditegakkan, sehingga agregat hanya menghitung baris yang boleh dilihat pemanggil.

---

## 3. Sintaks Filter

Parser query BaseForge mengubah ekspresi filter menjadi SQL dengan parameter terikat (aman dari SQL injection). Sintaks yang sama dipakai di parameter `filter`, API Rules, dan `$db` di functions.

### Operator perbandingan

| Operator | Arti |
|---|---|
| `=` / `!=` | Sama dengan / tidak sama dengan. |
| `>` `>=` `<` `<=` | Perbandingan numerik atau tanggal. |
| `~` | Mengandung substring, tanpa membedakan huruf besar-kecil (huruf ASCII). Karakter `%` dan `_` diperlakukan literal. |
| `!~` | Tidak mengandung substring. |

Literal yang didukung: string (`"teks"` atau `'teks'`), angka, `true`, `false`, dan `null`.

### Operator any-match (array dan multi-relation)

Untuk field array JSON atau relasi dengan `maxSelect > 1`, awali operator dengan `?`:

| Operator | Arti |
|---|---|
| `?=` | Setidaknya satu elemen sama dengan nilai. |
| `?!=` | Tidak ada satu pun elemen yang sama dengan nilai. |
| `?~` | Setidaknya satu elemen mengandung substring. |
| `?!~` | Tidak ada satu pun elemen yang mengandung substring. |
| `?>` `?>=` `?<` `?<=` | Setidaknya satu elemen memenuhi perbandingan. |

### Logika dan pengelompokan

`&&` (AND), `||` (OR), dan tanda kurung untuk prioritas.

```text
?filter=(status = "active" || status = "pending") && streak >= 5 && user = @request.auth.id
```

---

## 4. File

### Upload ke record

Kirim `multipart/form-data` ke endpoint create atau update record. Field bertipe `file` menerima file; field lain dikirim sebagai teks.

```bash
curl -X POST "http://localhost:5100/api/p/:pid/collections/photos/records" \
  -H "Authorization: Bearer <TOKEN>" \
  -F "title=Liburan" \
  -F "image=@pantai.jpg"
```

Bila request gagal (mis. ditolak rules), file yang sempat terunggah dibersihkan kembali. Untuk file yang tidak terikat record, lihat [Storage & Files](./storage.md).

### Mengakses file

```text
GET /api/files/:pid/:collection/:recordId/:filename
```

Akses file mengikuti `viewRule` collection.

### Thumbnail gambar (`?thumb=WxH`)

Untuk file gambar, tambahkan `?thumb` untuk thumbnail yang dibuat saat pertama diminta lalu di-cache di disk:

| Nilai | Hasil |
|---|---|
| `100x100` | Crop tengah 100×100 px. |
| `300x0` | Lebar 300 px, tinggi proporsional. |
| `0x200` | Tinggi 200 px, lebar proporsional. |
| `200x200f` | Muat di dalam kotak 200×200 px tanpa crop. |

---

## 5. Vector Search

Field bertipe `vector` menyimpan embedding sebagai array JSON:

```json
{ "name": "embedding", "type": "vector", "options": { "dimensions": 1536 } }
```

`dimensions` harus sama dengan model embedding Anda (mis. `text-embedding-3-small` = 1536, `all-MiniLM-L6-v2` = 384).

`POST /api/p/:pid/collections/:collection/vector-search`

```json
{
  "vector": [0.1, 0.2],
  "k": 10,
  "field": "embedding",
  "metric": "cosine",
  "minScore": 0.7,
  "filter": "category = 'published'"
}
```

| Parameter | Default | Keterangan |
|---|---|---|
| `vector` | wajib | Embedding query; dimensinya harus sama dengan field. |
| `k` | `10` | Jumlah hasil teratas (maksimal 100). |
| `field` | field vector pertama | Field yang dicari. |
| `metric` | `cosine` | `cosine` atau `l2` (skor `1 / (1 + jarak)`). |
| `minScore` | — | Ambang skor minimal (0–1). |
| `filter` | — | Filter tambahan sebelum pencarian. |

Respons:

```json
{
  "items": [ { "id": "...", "score": 0.95, "record": { } } ],
  "totalSearched": 500,
  "vectorField": "embedding",
  "metric": "cosine",
  "durationMs": 42
}
```

`listRule` ditegakkan. Pencarian dilakukan secara brute-force di proses server, cocok untuk koleksi berukuran kecil hingga menengah.

---

## 6. Webhooks

BaseForge mengirim `POST` ke URL Anda setiap kali record dibuat, diubah, atau dihapus. Setiap request ditandatangani HMAC-SHA256 dengan secret webhook.

**Payload**

```json
{
  "event": "posts.create",
  "action": "create",
  "collection": "posts",
  "record": { "id": "...", "title": "hello" },
  "previous": null,
  "timestamp": "2026-09-17T10:30:00.000Z"
}
```

**Header**

```text
X-BaseForge-Event: posts.create
X-BaseForge-Signature: sha256=<hex HMAC-SHA256(body, secret)>
```

**Verifikasi di penerima (Node.js)**

```javascript
const crypto = require('crypto');
const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
const valid = crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
```

Hitung signature dari body **mentah** yang diterima. Mem-parse lalu men-stringify ulang JSON akan menghasilkan byte berbeda dan signature tidak cocok.

**Pola event:** `posts.create` (satu event), `posts.*` (semua aksi pada `posts`), atau `*` (semua event).

**Pengiriman**

* Timeout 10 detik per percobaan.
* Hingga 3 percobaan untuk respons non-2xx atau error jaringan, dengan jeda 1 detik lalu 4 detik.
* URL yang mengarah ke alamat privat atau loopback ditolak, kecuali `WEBHOOK_ALLOW_PRIVATE=true`.
* Server menyimpan 100 log pengiriman terakhir per webhook.

**Admin API**

```text
POST   /api/admin/projects/:pid/webhooks               { name, url, events }  -> secret ditampilkan sekali
GET    /api/admin/projects/:pid/webhooks               daftar (secret tersamar)
GET    /api/admin/projects/:pid/webhooks/:id           detail termasuk secret
PATCH  /api/admin/projects/:pid/webhooks/:id           { name?, url?, events?, enabled? }
DELETE /api/admin/projects/:pid/webhooks/:id
POST   /api/admin/projects/:pid/webhooks/:id/test      kirim payload uji
GET    /api/admin/projects/:pid/webhooks/:id/deliveries?limit=20   log terbaru (default 20, maksimal 100)
```

---

## 7. Statistik Penggunaan (Admin)

`GET /api/admin/projects/:pid/stats` dengan token admin:

```json
{
  "today": { "date": "2026-09-16", "requests": 6, "bytesIn": 0, "bytesOut": 2576 },
  "days": [ { "date": "2026-09-03", "requests": 0, "bytesIn": 0, "bytesOut": 0 } ],
  "totals": { "requests": 6, "bytesIn": 0, "bytesOut": 2576 }
}
```

* `days` berisi 14 hari terakhir (UTC), terisi nol untuk hari tanpa trafik.
* Yang dihitung: semua request yang membawa project ID di path — `/api/p/:pid/...`, `/api/admin/projects/:pid/...`, dan `/api/files/:pid/...`. Endpoint `/stats` sendiri tidak dihitung.
* Ringkasan banyak project sekaligus: `GET /api/admin/stats/projects?ids=a,b,c` (maksimal 200 ID).

---

## 8. Storage Backend (Local Disk atau S3)

Secara default file disimpan di disk lokal (`STORAGE_DIR`). Backend S3-compatible dapat diaktifkan dari dashboard (**Settings**), lewat Admin API, atau lewat environment variable. Konfigurasi dari Admin API mengalahkan environment variable.

```text
GET    /api/admin/settings/storage        backend yang aktif
PUT    /api/admin/settings/storage        set konfigurasi (local atau s3)
POST   /api/admin/settings/storage/test   uji koneksi
DELETE /api/admin/settings/storage        kembali ke local disk
```

Contoh Cloudflare R2:

```bash
curl -X PUT http://localhost:5100/api/admin/settings/storage \
  -H "Authorization: Bearer <adminToken>" \
  -H "Content-Type: application/json" \
  -d '{
    "backend": "s3",
    "s3": {
      "endpoint": "https://<account_id>.r2.cloudflarestorage.com",
      "region": "auto",
      "bucket": "baseforge-files",
      "accessKeyId": "<access-key>",
      "secretAccessKey": "<secret-key>"
    }
  }'
```

| Provider | Endpoint | Region |
|---|---|---|
| AWS S3 | `https://s3.amazonaws.com` | `us-east-1` |
| Cloudflare R2 | `https://<account_id>.r2.cloudflarestorage.com` | `auto` |
| MinIO | `http://localhost:9000` | `us-east-1` |
| DigitalOcean Spaces | `https://<region>.digitaloceanspaces.com` | `<region>` |
| Backblaze B2 | `https://s3.<region>.backblazeb2.com` | `<region>` |

Objek disimpan sebagai `<bucket>/<S3_PREFIX>/<projectId>/<recordId>_<filename>` (prefix opsional).

---

## 9. Backup Terjadwal

Backup dibuat dengan `VACUUM INTO`: hasilnya file SQLite utuh yang dapat dibuka langsung. Prosedur restore ada di [Backup & Restore](./backup-restore.md).

```text
GET    /api/admin/projects/:pid/backup/config     { schedule, retention }
PUT    /api/admin/projects/:pid/backup/config     { schedule: "daily" | "weekly" | "off", retention: 1-30 }
DELETE /api/admin/projects/:pid/backup/config     kembali ke default (off, 7)
POST   /api/admin/projects/:pid/backup/run        backup manual sekarang
GET    /api/admin/projects/:pid/backup/list       daftar backup beserta metadata
GET    /api/admin/projects/:pid/backup/download/:filename   unduh file .db
```

```bash
curl -X PUT http://localhost:5100/api/admin/projects/:pid/backup/config \
  -H "Authorization: Bearer <adminToken>" \
  -H "Content-Type: application/json" \
  -d '{"schedule": "daily", "retention": 7}'
```

Struktur file di `BACKUP_DIR`:

```text
<BACKUP_DIR>/<projectId>/
  2026-09-17T10-30-00-000Z.db     file backup (SQLite)
  2026-09-17T10-30-00-000Z.json   metadata (ukuran, durasi, jumlah record)
```

---

## 10. CLI

```bash
cd server && npm run cli -- <command>
```

| Perintah | Keterangan |
|---|---|
| `login <email>` | Login admin (password diminta interaktif) dan simpan token. |
| `logout` | Hapus state tersimpan. |
| `whoami` | Tampilkan identitas dan project aktif. |
| `use <projectId>` | Set project aktif. |
| `projects [list\|create <name>\|delete <id>]` | Kelola project. |
| `collections [list\|schema <name>]` | Daftar collection atau skema satu collection. |
| `records list <collection> [--filter --page --perPage]` | Daftar record. |
| `records create <collection> '<json>'` | Buat record. |
| `records delete <collection> <id>` | Hapus record. |
| `functions [list\|run <name> [json]]` | Daftar atau jalankan function. |
| `users [list] [--page]` | Daftar end-user (status verifikasi dan MFA). |
| `webhooks [list]` | Daftar webhook. |
| `reset-admin-password --email <email> [--password <baru>]` | Reset password admin secara offline (butuh akses filesystem server). |

Opsi global: `--url <host>` (default `http://localhost:5100`, disimpan) dan `--pid <id>` (override project aktif). State disimpan di `~/.baseforge/cli.json`.

---

## 11. Format Error

Semua error memakai bentuk JSON yang sama:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Field 'email' is required"
  }
}
```

| Status | Kapan |
|---|---|
| `400 Bad Request` | Body atau parameter tidak valid, validasi skema gagal. |
| `401 Unauthorized` | Token tidak valid, kedaluwarsa, atau akun dinonaktifkan. |
| `403 Forbidden` | Ditolak API Rules pada create, update, atau delete; akun dinonaktifkan saat login. |
| `404 Not Found` | Project, collection, atau record tidak ada — termasuk record yang tidak lolos `viewRule`. |
| `409 Conflict` | Nilai unik sudah dipakai, atau ID kustom sudah ada. |
| `429 Too Many Requests` | Rate limit terlampaui. |

---

## Endpoint yang Sudah Dihapus

Login lewat auth collection dihapus pada konsolidasi auth (2026-09-19) dan kini dibalas `404`. Gunakan endpoint auth platform:

| Lama | Pengganti |
|---|---|
| `POST /api/p/:pid/collections/:name/auth-with-password` | `POST /api/p/:pid/auth/login` |
| `POST /api/p/:pid/collections/:name/auth-refresh` | `POST /api/p/:pid/auth/refresh` |
| `POST /api/p/:pid/collections/:name/auth-logout` | `POST /api/p/:pid/auth/logout` |
