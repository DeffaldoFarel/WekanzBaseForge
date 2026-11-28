# Production Deployment

Panduan deploy BaseForge ke VPS Linux (Ubuntu) dengan **systemd user service**, **Caddy** sebagai reverse proxy dengan HTTPS otomatis, dan **Redis** opsional untuk rate limiter persisten.

Contoh di bawah memakai user `ubuntu`, instalasi di `/home/ubuntu/WekanzBaseForge`, dan domain `baseforge.example.com`. Sesuaikan dengan server Anda.

---

## 1. Persiapan Server

### Node.js 22.5 atau lebih baru

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # v22.5.0 atau lebih baru
```

> **Catatan:** `isolated-vm` dapat menampilkan peringatan `EBADENGINE` saat instalasi di Node 22. Peringatan ini aman diabaikan; modul native tetap ter-build dan sandbox function berjalan normal.

### Caddy

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy
```

### Redis (opsional)

Tanpa Redis, rate limiter memakai memori: tetap berfungsi, tetapi hitungannya hilang saat restart. Pasang Redis bila butuh rate limit yang persisten:

```bash
sudo apt install -y redis-server
sudo systemctl enable --now redis-server
```

---

## 2. Clone, Install, dan Build

```bash
cd /home/ubuntu
git clone https://github.com/DeffaldoFarel/WekanzBaseForge.git
cd WekanzBaseForge
npm install --workspace=server --workspace=dashboard --no-audit --no-fund
```

### Binary `sharp` untuk Linux

Bila lockfile dibuat di sistem operasi lain, npm dapat melewatkan binary `sharp` untuk Linux, dan server gagal start dengan pesan `Could not load the "sharp" module using the linux-x64 runtime`. Pasang binary-nya secara eksplisit (tanpa mengubah `package.json`):

```bash
cd server
npm install --no-save --no-audit --no-fund @img/sharp-linux-x64
node -e "require('sharp'); console.log('sharp OK')"
cd ..
```

Ulangi langkah ini setiap kali setelah instalasi bersih.

### Build

```bash
# API server (TypeScript -> dist/)
npm run build:server

# Dashboard: URL API publik dibundel ke JavaScript client, jadi set sebelum build
echo "NEXT_PUBLIC_BASEFORGE_API=https://baseforge.example.com" > dashboard/.env.production
npm run build:dashboard
```

---

## 3. Konfigurasi Environment

Server **tidak** membaca file `.env` sendiri. Simpan variabel di sebuah file, lalu rujuk dari unit systemd lewat `EnvironmentFile=` (langkah 4).

```bash
mkdir -p /home/ubuntu/baseforge-data
cat > server/.env <<'EOF'
PORT=5100
NODE_ENV=production
JWT_SECRET=<string acak, minimal 32 karakter>
OAUTH_SECRET=<string acak lain, minimal 32 karakter>

# Seluruh state (database, file upload, backup) berada di folder ini.
# STORAGE_DIR dan BACKUP_DIR default ke <DATA_DIR>/storage dan <DATA_DIR>/backups.
DATA_DIR=/home/ubuntu/baseforge-data

# Di belakang Caddy: percayai X-Forwarded-For dan pakai origin publik untuk link
TRUST_PROXY=true
PUBLIC_BASE_URL=https://baseforge.example.com

REDIS_URL=redis://127.0.0.1:6379

# SMTP (tanpa ini, email masuk Dev Outbox di dashboard)
# SMTP_HOST=smtp.example.com
# SMTP_PORT=587
# SMTP_USER=no-reply@example.com
# SMTP_PASS=<password>
# SMTP_SECURE=false
# MAIL_FROM=BaseForge <no-reply@example.com>
EOF
chmod 600 server/.env
```

* Dengan `NODE_ENV=production`, server **menolak start** bila `JWT_SECRET` kosong.
* Bila aplikasi klien Anda berjalan di domain lain dan memanggil API langsung dari browser, isi `CORS_ALLOWED_ORIGINS` (dipisah koma). Di produksi, tanpa variabel ini server tidak mengirim header CORS sama sekali.
* Bila `redirect_to` email atau OAuth mengarah ke domain lain, daftarkan di `AUTH_REDIRECT_ORIGINS`.
* Daftar lengkap variabel ada di [Getting Started](./getting-started.md#4-konfigurasi-environment).

### Admin pertama

Akun admin tidak dibuat dari environment variable. Setelah deploy:

1. Buka `https://baseforge.example.com/signup`.
2. Isi email dan password admin.
3. Endpoint setup terkunci permanen setelahnya (`403 SETUP_COMPLETED`).

Password disimpan sebagai hash scrypt di `platform.db`. Bila lupa, gunakan `npm run cli -- reset-admin-password --email <email>` dari folder `server/`.

---

## 4. Systemd User Services

```bash
mkdir -p ~/.config/systemd/user
```

**API server** — `~/.config/systemd/user/baseforge-server.service`

```ini
[Unit]
Description=BaseForge API server (port 5100)
After=network.target

[Service]
Type=simple
WorkingDirectory=/home/ubuntu/WekanzBaseForge/server
ExecStart=/usr/bin/node dist/index.js
EnvironmentFile=/home/ubuntu/WekanzBaseForge/server/.env
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

**Dashboard** — `~/.config/systemd/user/baseforge-dashboard.service`

```ini
[Unit]
Description=BaseForge dashboard (port 7701)
After=network.target

[Service]
Type=simple
WorkingDirectory=/home/ubuntu/WekanzBaseForge/dashboard
ExecStart=/usr/bin/npx next start -p 7701
Environment=NODE_ENV=production
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

**Aktifkan**

```bash
systemctl --user daemon-reload
systemctl --user enable --now baseforge-server baseforge-dashboard
sudo loginctl enable-linger $USER   # service tetap berjalan setelah logout SSH

curl -s http://localhost:5100/api/health
```

Perintah sehari-hari:

```bash
systemctl --user status baseforge-server
journalctl --user -u baseforge-server -f
systemctl --user restart baseforge-server
```

---

## 5. Caddy: Satu Domain untuk Dashboard dan API

Dengan satu domain, request `/api/*` diteruskan ke API server dan sisanya ke dashboard. Pola ini tidak membutuhkan dua record DNS maupun konfigurasi CORS.

Arahkan record DNS `A` untuk domain ke IP server, lalu:

```caddy
# /etc/caddy/Caddyfile
baseforge.example.com {
	@api path /api /api/*
	handle @api {
		reverse_proxy localhost:5100
	}
	handle {
		reverse_proxy localhost:7701
	}
}
```

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy

curl -s https://baseforge.example.com/api/health    # JSON dari API server
curl -sI https://baseforge.example.com/login         # 200 dari dashboard
```

Caddy menerbitkan sertifikat Let's Encrypt otomatis setelah DNS mengarah ke server. Port `5100` dan `7701` tidak perlu dibuka di firewall; semua trafik publik masuk lewat Caddy di port 443.

---

## 6. Backup dan Pindah Server

Dengan konfigurasi di langkah 3, seluruh state berada di satu folder (`/home/ubuntu/baseforge-data`): `platform.db`, database per project, file upload (`storage/`), dan backup terjadwal (`backups/`). Bila Anda men-set `STORAGE_DIR` atau `BACKUP_DIR` ke tempat lain, cadangkan folder itu juga.

```bash
mkdir -p ~/backups
systemctl --user stop baseforge-server      # snapshot yang konsisten
tar -czf ~/backups/baseforge_$(date +%Y%m%d_%H%M).tar.gz -C /home/ubuntu baseforge-data
systemctl --user start baseforge-server
```

Selain itu, setiap project dapat memakai backup terjadwal bawaan (lihat [Backup & Restore](./backup-restore.md)).

**Pindah server:**

1. Siapkan server baru (langkah 1–2, termasuk binary `sharp`).
2. Salin dan ekstrak arsip folder data ke path yang sama.
3. Salin `server/.env`, lalu ulangi langkah 4–5. Semua project, admin, end-user, dan file langsung tersedia.

---

## 7. Pemeriksaan Setelah Deploy

```bash
# Kesehatan server
curl -s https://baseforge.example.com/api/health

# true pada instalasi baru, false setelah admin dibuat
curl -s https://baseforge.example.com/api/admin/setup-state

# Login admin (setelah membuat admin lewat /signup)
curl -s -X POST https://baseforge.example.com/api/admin/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@example.com","password":"<password>"}'
```

---

## Troubleshooting

| Gejala | Penyebab | Solusi |
|---|---|---|
| `Could not load the "sharp" module using the linux-x64 runtime` | Binary `sharp` untuk Linux tidak terpasang. | Jalankan `npm install --no-save @img/sharp-linux-x64` di folder `server/`. |
| Server berhenti saat start dengan pesan `JWT_SECRET is required` | `NODE_ENV=production` tanpa `JWT_SECRET`. | Isi `JWT_SECRET` di file environment. |
| Variabel di `server/.env` tidak berpengaruh | Server tidak memuat `.env` sendiri. | Pastikan unit systemd memakai `EnvironmentFile=`, lalu `daemon-reload` dan restart. |
| `403 SETUP_COMPLETED` saat membuka `/signup` | Admin sudah dibuat. | Normal. Gunakan `/login`. |
| Caddy gagal menerbitkan sertifikat | Record DNS belum mengarah ke server. | Periksa dengan `dig +short <domain>`, lalu reload Caddy setelah DNS benar (hindari percobaan berulang yang memicu rate limit ACME). |
| Dashboard terbuka, tetapi semua request API dibalas `401` | Server di-restart; sesi admin disimpan di memori. | Login ulang di dashboard. |
| Semua pengguna terkena rate limit bersamaan | `TRUST_PROXY` tidak aktif di belakang Caddy, sehingga semua request terlihat dari IP yang sama. | Set `TRUST_PROXY=true`. |
| `403 Forbidden` saat membuat record lewat API publik | Rule collection baru default-nya khusus admin (`null`). | Atur rule di dashboard (**Database → collection → API Rules**) atau lewat Admin API. |
