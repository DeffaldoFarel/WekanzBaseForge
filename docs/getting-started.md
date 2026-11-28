# Getting Started

Panduan ini membawa Anda dari instalasi hingga menjalankan backend dan dashboard BaseForge di mesin lokal.

---

## Prasyarat

BaseForge tidak membutuhkan database eksternal. Karena memakai modul bawaan `node:sqlite`, versi Node.js harus memenuhi syarat berikut:

* **Node.js** `>= 22.5.0` ([nodejs.org](https://nodejs.org))
* **npm** `>= 10` (terpasang bersama Node.js)
* **OS** Linux, macOS, atau Windows 10/11 (x64 / ARM64)

```bash
node -v   # v22.5.0 atau lebih baru
npm -v    # v10.x atau lebih baru
```

---

## 1. Clone dan Instalasi

Repositori memakai **npm workspaces**, sehingga satu perintah memasang dependensi server, dashboard, dan SDK sekaligus:

```bash
git clone https://github.com/DeffaldoFarel/WekanzBaseForge.git
cd WekanzBaseForge
npm install
```

---

## 2. Menjalankan Service

Jalankan server dan dashboard di dua terminal terpisah.

**Terminal 1 — API server**

```bash
npm run dev:server
```

* API aktif di `http://localhost:5100`.
* Cek kesehatan: `http://localhost:5100/api/health`.
* Pada start pertama, server membuat folder data dan database platform secara otomatis.

**Terminal 2 — Dashboard (Next.js)**

```bash
npm run dev:dashboard
```

* Dashboard aktif di `http://localhost:7701`.

---

## 3. Membuat Akun Admin Pertama

Tidak ada kredensial admin bawaan. Pada instalasi baru:

1. Buka `http://localhost:7701`. Dashboard otomatis mengarahkan ke halaman setup `/signup`.
2. Isi email dan password, lalu buat akun admin.
3. Setelah admin pertama dibuat, endpoint setup terkunci permanen (`403 SETUP_COMPLETED`). Login berikutnya melalui `/login`.

Password admin disimpan sebagai hash scrypt di `platform.db`. Bila lupa password, reset secara offline dengan CLI (butuh akses ke filesystem server):

```bash
cd server
npm run cli -- reset-admin-password --email admin@example.com
```

Sesi admin disimpan di memori server dan berlaku 24 jam; restart server mengharuskan login ulang.

---

## 4. Konfigurasi Environment

BaseForge siap berjalan tanpa konfigurasi tambahan. Untuk mengubah port, lokasi data, atau mengaktifkan layanan opsional, gunakan environment variable.

> **Penting:** server membaca konfigurasi dari environment variable proses. File `server/.env` **tidak dimuat otomatis** (tidak ada dotenv). Set variabel di shell sebelum menjalankan server, atau gunakan `EnvironmentFile=` pada unit systemd di produksi (lihat [Production Deployment](./deployment.md)). `server/.env.example` adalah daftar referensi lengkap.

Contoh di shell:

```bash
# bash / zsh
export JWT_SECRET="string-acak-yang-panjang"
npm run dev:server
```

```powershell
# PowerShell
$env:JWT_SECRET = "string-acak-yang-panjang"
npm run dev:server
```

### Variabel server

| Variabel | Default | Keterangan |
|---|---|---|
| `PORT` | `5100` | Port API server. |
| `NODE_ENV` | — | `production` mengaktifkan pemeriksaan keamanan: server **menolak start** tanpa `JWT_SECRET`, dan CORS hanya mengizinkan origin di `CORS_ALLOWED_ORIGINS`. |
| `JWT_SECRET` | dev constant | Kunci tanda tangan access token end-user. **Wajib** di produksi. |
| `OAUTH_SECRET` | turunan `JWT_SECRET` | Kunci enkripsi client secret OAuth, secret MFA, dan kredensial SMTP. Disarankan diisi terpisah di produksi. |
| `DATA_DIR` | `../data` | Folder akar seluruh data: `platform.db`, database per project, file upload, dan backup. Relatif terhadap working directory server. |
| `STORAGE_DIR` | `<DATA_DIR>/storage` | Lokasi file upload (backend local disk). Set hanya bila file upload harus berada di luar `DATA_DIR`. |
| `BACKUP_DIR` | `<DATA_DIR>/backups` | Lokasi file backup. Set hanya bila backup harus berada di luar `DATA_DIR`. |
| `REDIS_URL` | — | Redis untuk rate limiter persisten. Tanpa ini, rate limiter memakai memori. |
| `CORS_ALLOWED_ORIGINS` | `*` di luar produksi | Daftar origin (dipisah koma) yang boleh mengakses API dari browser. |
| `TRUST_PROXY` | `false` | Set `true` hanya bila semua request melewati reverse proxy tepercaya yang menulis `X-Forwarded-For`. |
| `PUBLIC_BASE_URL` | — | Origin publik server, dipakai untuk link email dan callback OAuth. |
| `AUTH_REDIRECT_ORIGINS` | — | Daftar origin yang boleh menjadi tujuan `redirect_to` (email dan OAuth). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE`, `MAIL_FROM` | — | SMTP untuk email verifikasi dan reset password. Bisa juga diatur dari dashboard. |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_PREFIX` | — | Backend storage S3-compatible. Bisa juga diatur dari dashboard. |
| `WEBHOOK_ALLOW_PRIVATE` | `false` | Izinkan webhook ke alamat privat/loopback. Hanya untuk development. |

> **Catatan lokasi data:** tanpa `STORAGE_DIR` dan `BACKUP_DIR`, seluruh state berada di bawah `DATA_DIR`. Saat server dijalankan dari folder `server/`, itu adalah `data/` di root repo. Di produksi, cukup set `DATA_DIR` ke path absolut.
>
> **Instalasi lama:** versi sebelumnya menyimpan file upload dan backup di `server/data/storage` dan `server/data/backups` (relatif terhadap working directory server). Bila folder lama itu masih berisi file dan variabel terkait tidak diset, server menulis peringatan `[data]` saat start dan **tidak** memindahkan file secara otomatis. Hentikan server, pindahkan isi folder tersebut ke `<DATA_DIR>/storage` dan `<DATA_DIR>/backups`, lalu start lagi. Alternatifnya, set `STORAGE_DIR` dan `BACKUP_DIR` ke folder lama.

### Variabel dashboard

Bila API berjalan di alamat lain, buat `dashboard/.env.local` (Next.js membaca file ini otomatis):

```bash
NEXT_PUBLIC_BASEFORGE_API=http://localhost:5100
```

Nilai ini dibundel ke JavaScript client saat build, jadi set sebelum `npm run build:dashboard`.

---

## 5. Fitur Opsional

### OAuth2 social login

Provider yang didukung: Google, GitHub, Microsoft, Discord, GitLab, dan Facebook. Apple tersedia sebagai stub dan belum dapat dipakai.

1. Buat OAuth app di konsol developer provider.
2. Di dashboard, buka **Project → Auth → OAuth Providers**, salin **Redirect URI** provider tersebut, dan daftarkan di konsol provider.
3. Isi Client ID dan Client Secret, lalu aktifkan provider.
4. Arahkan pengguna ke `/api/p/:pid/auth/oauth/:provider/authorize`. Detail alur ada di [REST API Reference](./api-reference.md).

### Email (verifikasi dan reset password)

1. Buka **Settings** (ikon gear di navbar dashboard).
2. Isi host, port, user, dan password SMTP — atau set variabel `SMTP_*`.
3. Klik **Send Test** untuk memverifikasi koneksi.

Tanpa SMTP, semua email masuk ke **Dev Outbox** di halaman yang sama; link verifikasi dan reset tetap dapat dipakai untuk development.

### Statistik penggunaan

Aktif otomatis. Halaman **Overview** project menampilkan jumlah request dan bandwidth 14 hari terakhir. Endpoint: `GET /api/admin/projects/:pid/stats`.

---

## 6. Struktur Folder

```text
WekanzBaseForge/
├── package.json          Root (npm workspaces)
├── server/               API server (Node.js + TypeScript)
│   ├── src/
│   │   ├── api/          Route handler HTTP (admin, public, auth, storage, realtime, ...)
│   │   ├── auth/         Password (scrypt), JWT (jose), OAuth, MFA, rate limiter
│   │   ├── core/         Engine database, query parser, rules, storage, functions, scheduler
│   │   ├── platform/     Platform database, autentikasi admin
│   │   └── cli/          CLI `baseforge`
│   └── tests/            Test otomatis (node:test)
├── dashboard/            Admin console (Next.js 15, React 19, Tailwind)
├── packages/client/      SDK TypeScript @wekanz/baseforge
├── docs/                 Dokumentasi dan jurnal arsitektur
└── data/                 DATA_DIR default (diabaikan git)
    ├── platform.db       Registry project dan akun admin
    ├── projects/
    │   └── <projectId>/
    │       └── data.db   Database SQLite project
    ├── storage/          File upload (STORAGE_DIR default)
    └── backups/          File backup (BACKUP_DIR default)
```

---

## 7. Menjalankan Test

```bash
npm test            # test server
npm run test:client # test SDK
npm run test:all    # keduanya
```

Test memakai runner bawaan Node (`node:test`) tanpa framework tambahan, dan mencakup keamanan query, isolasi data antar project, transaksi, rate limit, sandbox function, alur OAuth, token email, dan metrik.
