# Serverless Functions & Triggers

Function BaseForge berjalan di sandbox **V8 isolate (`isolated-vm`)**. Berbeda dengan `node:vm` yang berbagi heap dengan host, `isolated-vm` mengisolasi memori sepenuhnya: kode function tidak memiliki akses ke sistem operasi, filesystem, `process`, atau `require`, dan dibatasi kuota memori serta batas waktu eksekusi (lihat [Batas Eksekusi](#batas-eksekusi-timeoutms-dan-memorymb)).

---

## Tiga Cara Menjalankan Function

### 1. Callable (lewat HTTP)

`POST /api/p/:pid/functions/:name/execute`

```json
{
  "body": { "nilaiA": 10, "nilaiB": 25 },
  "query": { "mode": "preview" }
}
```

Di dalam function, nilai ini tersedia sebagai `req.body` dan `req.query`; `req.auth` berisi pengguna yang login (atau `null` untuk anonim).

Respons `200 OK`:

```json
{
  "result": { "total": 35 },
  "logs": ["[log] [\"menghitung:\", 10, 25]"]
}
```

* Function yang melempar error dibalas `400 FUNCTION_ERROR` beserta `logs`.
* Function nonaktif dibalas `403`.
* Rate limit: 30 pemanggilan per menit per IP per project.
* Function dengan akses database (`dbAccess: true`) **tidak dapat** dipanggil end-user kecuali ditandai `callable: true` secara eksplisit, karena `$db` berjalan tanpa API Rules.
* `logs` dikembalikan ke pemanggil. Jangan mencetak data sensitif dengan `console.log`.

Admin dapat menjalankan function lewat `POST /api/admin/projects/:pid/functions/:name/execute`; respons admin juga memuat `durationMs` dan `memoryMb`.

---

### 2. Database trigger

Function dijalankan otomatis setelah create, update, atau delete pada collection tertentu. Konteks di dalam function:

| Properti | Isi |
|---|---|
| `req.action` | `"create"`, `"update"`, atau `"delete"`. |
| `req.collection` | Nama collection. |
| `req.record` | Record setelah operasi. Untuk delete: snapshot lengkap sebelum dihapus. |
| `req.previous` | Record sebelum update; `null` untuk create dan delete. |

Trigger bersifat *fire-and-forget*: bila trigger gagal atau timeout, operasi database tetap tersimpan dan server tidak terganggu. Error dicatat di riwayat eksekusi.

---

### 3. Terjadwal (cron)

Function dijalankan berkala dengan sintaks cron 5 field:

```text
┌───────────── menit (0 - 59)
│ ┌───────────── jam (0 - 23)
│ │ ┌───────────── hari dalam bulan (1 - 31)
│ │ │ ┌───────────── bulan (1 - 12)
│ │ │ │ ┌───────────── hari dalam minggu (0 - 6, 0 = Minggu)
│ │ │ │ │
* * * * *
```

| Jadwal | Arti |
|---|---|
| `*/15 * * * *` | Setiap 15 menit. |
| `0 0 * * *` | Setiap tengah malam. |
| `0 9 * * 1-5` | Pukul 09:00 setiap hari kerja (Senin–Jumat). |

* **Zona waktu:** jadwal dievaluasi dalam zona waktu IANA milik function (field `timezone`, mis. `Asia/Jakarta`). Default-nya `UTC`.
* **Hari:** bila field hari-dalam-bulan **dan** hari-dalam-minggu sama-sama dibatasi, function berjalan bila **salah satunya** cocok (perilaku cron standar). Contoh: `0 0 1 * 1` berjalan setiap tanggal 1 dan setiap Senin.
* **Tanpa eksekusi ganda:** scheduler mencatat menit terakhir function dijalankan, sehingga function tidak berjalan dua kali dalam menit yang sama.
* Di dalam function, `req` berisi `{ scheduled: true, time: "<ISO timestamp>" }`.

---

## Menulis Kode Fungsi

Kode fungsi ditulis dalam sintaks JavaScript murni. Fungsi memiliki akses ke variabel global `req` dan dapat mengembalikan nilai apapun yang dapat di-serialize ke JSON:

### Contoh 1: Fungsi Validasi Diskon (Callable)
```javascript
const kode = req.body.kode;
const totalBelanja = req.body.total;

if (kode === "PROMOHEMAT" && totalBelanja >= 100000) {
  const diskon = totalBelanja * 0.1;
  console.log("Diskon diterapkan:", diskon);
  return {
    sukses: true,
    potongan: diskon,
    totalAkhir: totalBelanja - diskon
  };
}

return {
  sukses: false,
  potongan: 0,
  totalAkhir: totalBelanja
};
```

### Contoh 2: Notifikasi Pesanan Baru (Database Trigger)
Fungsi dipasang sebagai trigger pada koleksi `orders` untuk aksi `create`:

```javascript
console.log("Pesanan baru masuk dengan ID:", req.record.id);
console.log("Pembeli:", req.record.customer_name);
console.log("Total:", req.record.grand_total);

// Lakukan kalkulasi atau formatting data
return {
  status: "notified",
  orderId: req.record.id
};
```

---

## HTTP Keluar: `$http.send`

Function dapat memanggil API eksternal (Stripe, WhatsApp API, dll.) lewat
`$http.send` — **async, kembalian Promise, dan hanya aktif jika admin
mengisi Allowed HTTP Hosts pada function tersebut** (fail-safe: kosong =
tanpa jaringan).

```javascript
// async/await didukung penuh
const res = await $http.send({
  url: "https://api.stripe.com/v1/charges",
  method: "POST",
  headers: { "Authorization": "Bearer sk_live_..." },
  body: JSON.stringify({ amount: 1000, currency: "idr" }),
  timeout: 5000,            // opsional, default 10s (max 30s)
});

// res = { status, headers, body, truncated }
return {
  httpStatus: res.status,
  charge: res.json(),       // helper: parse body sebagai JSON
};
```

### Aturan Keamanan (4 lapis)

| Lapis | Perilaku |
|---|---|
| **Allowlist** | Host harus terdaftar di *Allowed HTTP Hosts* function. `api.stripe.com` = host itu saja; `*.github.com` = wildcard subdomain; `*` = semua host **publik**. |
| **SSRF guard** | Loopback/private/link-local IP (termasuk `169.254.169.254` metadata cloud) selalu diblok kecuali host tsb terdaftar **literal** di allowlist (opt-in eksplisit untuk host internal). DNS di-resolve dan semua IP dicek. |
| **Redirect** | Diikuti maksimal 3 hop, **setiap hop divalidasi ulang** (allowed-host → evil-host = blocked). |
| **Budget** | Timeout per-request (AbortController), response body dibatasi **1 MB** (flag `truncated`), request body 256 KB, metode terbatas GET/POST/PUT/PATCH/DELETE/HEAD. |

Total anggaran waktu function (timeoutMs) **termasuk** waktu menunggu `$http`
(wall-clock), jadi request lambat tidak bisa memperpanjang umur function.

---

## Akses Database: `$db`

`$db` memberi function akses **langsung ke database project — dalam proses yang
sama**, tanpa lewat jaringan. Server, SQLite, dan runtime function hidup di satu
proses, jadi tidak ada HTTP, tidak ada kredensial, dan tidak ada latensi jaringan.

> Ini keunggulan struktural BaseForge: Supabase Edge Function harus memperlakukan
> Postgres sebagai layanan remote ter-pool, dan Appwrite Function harus memanggil
> REST API-nya sendiri. Di BaseForge, panggilannya langsung.

`$db` **mati secara default**. Nyalakan dengan `dbAccess: true` pada function
(kolom `db_access`) — function lama tidak berubah perilaku.

```js
// Semua method mengembalikan Promise → pakai await
const res = await $db.collection('investments').list({
  filter: 'userId = "u1"',   // sintaks filter M04, sama dengan REST API
  sort: '-created',
  page: 1,
  perPage: 500,               // maksimum 500 per panggilan
});
// → { page, perPage, totalItems, totalPages, items: [...] }

const rec  = await $db.collection('investments').get(id);        // record | null
const made = await $db.collection('investments').create({ instrument: 'BTC' });
const upd  = await $db.collection('investments').update(id, { totalUnits: 42 });
const gone = await $db.collection('investments').delete(id);     // boolean
```

### `$db` berjalan sebagai admin — API rules TIDAK berlaku

Ini **disengaja**: tugas function justru menulis field yang rules larang ditulis
client (agregat yang dikelola backend). Konsekuensinya, kode di dalam function
adalah kode tepercaya — `$db` bisa membaca dan menulis collection yang ditolak
untuk end user. Karena itu aksesnya opt-in per function.

### Aturan Keamanan (4 gerbang)

| Gerbang | Perilaku |
|---|---|
| **Opt-in** | `$db` hanya hidup kalau `dbAccess: true`. Memanggilnya saat mati → error `$db is not enabled for this function`. |
| **Anti-rekursi** | Tulisan `$db` dari function yang **dipicu trigger** (depth ≥ 1) tidak memicu trigger lagi. Tanpa ini: trigger → function → tulis → trigger → tak hingga. Dipanggil dari HTTP/cron (depth 0), tulisan `$db` **tetap** memicu trigger. |
| **Budget** | Maksimum **200** panggilan `$db` per eksekusi (`maxDbCalls`). Proses tunggal: satu function tidak boleh memonopoli event loop. |
| **Collection sistem** | Nama berawalan `_` (`_auth_users`, `_functions`, `_collections`, …) selalu ditolak — mencegah eskalasi privilese dari sandbox. |

Anggaran `timeoutMs` function tetap berlaku penuh, jadi loop `$db` yang panjang
tetap dihentikan wall-clock.

---

## Secrets: `$env`

Function yang memanggil layanan luar (Stripe, Twilio, webhook pihak ketiga)
butuh credential. Menaruhnya **di dalam kode function** berarti credential
tersimpan plaintext di `_functions.code`, terekspos via Admin API, dan tidak
bisa di-rotate tanpa mengubah kode. `$env` memisahkan rahasia dari kode —
persis *project secrets* Supabase dan *environment variables* Appwrite.

```js
const key = $env.STRIPE_KEY;          // string, atau undefined jika belum diset
if (!$env.STRIPE_KEY) throw new Error('STRIPE_KEY belum diset');

const res = await $http.send({
  url: 'https://api.stripe.com/v1/charges',
  method: 'POST',
  headers: { authorization: 'Bearer ' + $env.STRIPE_KEY },
  body: payload,
});
```

Rahasia disimpan **per function**, **terenkripsi at-rest** (AES-256-GCM, skema
yang sama dengan mailer/MFA), dan didekripsi di host lalu disuntikkan sebagai
objek `$env`. Key yang tidak diset bernilai `undefined` — konvensi `process.env`.

### Mengelola secrets (Admin API)

```
PUT    /api/admin/projects/:pid/functions/:name/secrets          { key, value }
GET    /api/admin/projects/:pid/functions/:name/secrets          → [{ key, hasValue: true, updated }]
DELETE /api/admin/projects/:pid/functions/:name/secrets/:key
```

### Aturan

| Aturan | Perilaku |
|---|---|
| **Read-only** | Function **tidak bisa** menulis `$env` balik (write → error `$env is read-only`). Rotasi hanya lewat Admin API — satu function terkompromi tidak bisa mengubah rahasia function lain. |
| **Tidak pernah terekspos** | Admin API hanya mengembalikan **metadata** (`key`, `hasValue`, `updated`) — nilai tidak pernah keluar lewat response. |
| **Isolasi per function** | Secret milik function A tidak terlihat di `$env` function B. |
| **Batas** | Maks **50** secrets per function, key `[A-Z][A-Z0-9_]` (maks 64), nilai maks **8 KB**. |
| **Tanggung jawab pemilik** | Jangan `console.log($env.KEY)` — console bridge menangkap log function, jadi rahasia yang di-log akan masuk ke log. |

Rotasi = `PUT` ulang key yang sama dengan nilai baru; function yang sedang
berjalan langsung memakai nilai baru pada eksekusi berikutnya **tanpa mengubah
kode**.

---

## Module Registry: `$lib`

Function adalah satu string kode tanpa `import`/`require`. Logika domain yang
dipakai banyak function (mis. `shared/domain.ts` — di-import oleh beberapa
function) akan terpaksa disalin ke setiap function: satu perbaikan bug harus
disalin berkali-kali. `$lib` memisahkan kode bersama ke registry per project
dan menyuntikkannya ke sandbox.

```js
// Modul 'domain' di registry (boleh JS atau TypeScript — tipe di-strip):
//   export function calculateStreak(habit, logs) { ... }

// Di function, tautkan modulnya (modules: ['domain']) lalu pakai:
const streak = $lib.domain.calculateStreak(habit, logs);
const summary = $lib.billing.computeMonthlyBillSummary(bills);
```

Satu modul bisa dipakai **banyak function** — perbaikan bug di domain cukup
di satu tempat. Modul ditulis JS biasa (`exports.x = ...` atau
`module.exports = ...`) atau TypeScript (`export function` + `interface`);
kompiler TypeScript bawaan server men-strip tipe saat modul disimpan.

### Mengelola modul (Admin API)

```
PUT    /api/admin/projects/:pid/modules/:name     { code }
GET    /api/admin/projects/:pid/modules           → [{ name, sizeBytes, updated }]
GET    /api/admin/projects/:pid/modules/:name     → { name, code, updated }
DELETE /api/admin/projects/:pid/modules/:name
```

Function menautkan modul lewat `modules: string[]` saat POST/PATCH function.

### Aturan

| Aturan | Perilaku |
|---|---|
| **Urutan eval** | Modul dieval sesuai urutan array `modules`. Modul yang lebih dulu bisa dipakai modul berikutnya lewat `$lib` yang sudah terisi. |
| **Batas** | Maks **10** modul per function, maks **256 KB** per modul, nama `[a-z][a-z0-9_]`. |
| **Satu isolate** | Modul berjalan di sandbox yang sama dengan function — mewarisi batas memori/timeout-nya dan tanpa akses host. Modul bisa memakai `$db`/`$env`/`$http` milik function pemanggil. |
| **Validasi saat simpan** | Error sintaks modul ditolak saat `PUT`, bukan saat function dijalankan. |

---

## Batas Eksekusi: `timeoutMs` dan `memoryMb`

Setiap function punya dua plafon yang **bisa diubah per function**:

| Plafon | Default | Rentang | Artinya |
|---|---|---|---|
| `timeoutMs` | **2000 ms** | 100 – **120.000 ms** | Anggaran wall-clock total (termasuk menunggu `$http`). Melewatinya → `timedOut`. |
| `memoryMb` | **32 MB** | 16 – **256 MB** | Heap isolate. Melewatinya → `oom` ("exceeded the N MB memory limit"). |

Function **berat** (agregasi besar, laporan, impor) bisa dinaikkan eksplisit:

```jsonc
// POST /api/admin/projects/:pid/functions  atau  PATCH /api/admin/projects/:pid/functions/:name
{ "timeoutMs": 120000, "memoryMb": 256 }
```

Respons execute admin dan setiap entri riwayat eksekusi mencatat `durationMs` dan `memoryMb` yang benar-benar dipakai, sehingga plafon dapat dinaikkan berdasarkan pengukuran.

### Kenapa plafonnya lebih ketat dari Appwrite/Supabase

Appwrite memberi ~15 menit (container per invocation), Supabase 150–400 detik.
BaseForge memberi maks **120 detik** karena arsitekturnya berbeda: **satu
event loop**. Satu function yang macet 2 menit menahan semua request lain di
server, jadi plafon yang lebih ketat justru melindungi tenant lain. Function
yang butuh lebih lama harus dipecah (atau pakai schedule + chunking), bukan
diberi heap/waktu tanpa batas.

> Catatan keamanan: function yang kehabisan memori **tidak mematikan server** —
> isolate yang OOM dibersihkan dengan aman dan dilaporkan sebagai `oom`, bukan
> crash proses.

---

## Riwayat Eksekusi

Setiap eksekusi function dicatat ke `_function_logs` — dari mana pun pemicunya:
invoke admin (`callable`), invoke publik (`public`), database trigger
(`trigger`), dan cron (`schedule`). Tanpa ini, hasil function hanya ada di
stdout server dan hilang saat restart.

### Membaca riwayat (Admin API)

```
GET /api/admin/projects/:pid/functions/:name/logs?page&perPage   → satu function
GET /api/admin/projects/:pid/logs?page&perPage                   → semua function
```

Setiap entri membawa:

```jsonc
{
  "id": "…",
  "functionName": "daily-rollover",
  "source": "schedule",            // callable | public | trigger | schedule
  "ok": false,
  "error": "boom",
  "logs": ["[log] starting", "[warn] …"],
  "durationMs": 134,
  "memoryMb": 64,
  "created": "2026-09-18T13:22:10.123Z"
}
```

### Aturan

| Aturan | Perilaku |
|---|---|
| **Satu gerbang** | Pencatatan di `runFunctionCode`, bukan di call site — pemanggil mana pun (kini & nanti) otomatis tercatat. |
| **Tahan-gagal** | Kegagalan logging (DB locked, dll) **tidak pernah** menggagalkan eksekusi. Observability tidak lebih penting dari hasil. |
| **Retensi 200** | Hanya 200 eksekusi terbaru per function yang disimpan (≈3 bulan untuk cron harian) — cukup untuk debug tanpa membebani backup. |
| **Urutan** | Terbaru dulu (`created DESC`). Kolom `source` membedakan cron tengah malam dari admin yang sedang mengetes. |

Bersihkan riwayat satu function:

```
DELETE /api/admin/projects/:pid/functions/:name/logs
```

---

## Mengelola Function dari Dashboard

1. Buka project, lalu menu **Functions**.
2. Klik **New Function**.
3. Isi nama dan kode, lalu atur timeout, memori, dan status aktif.
4. Tambahkan trigger (collection dan aksi) atau jadwal cron beserta zona waktunya.
5. Gunakan **Run** untuk menjalankan function dengan payload JSON uji dan melihat hasil serta log-nya.
