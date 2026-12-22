# Production Deployment

This guide deploys BaseForge to a Linux (Ubuntu) VPS using **systemd user services**, **Caddy** as a reverse proxy with automatic HTTPS, and optional **Redis** for a persistent rate limiter.

The examples use the `ubuntu` user, an installation in `/home/ubuntu/WekanzBaseForge` and the domain `baseforge.example.com`. Adjust them to your server.

---

## 1. Prepare the Server

### Node.js 22.5 or newer

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # v22.5.0 or newer
```

> **Note:** `isolated-vm` may print an `EBADENGINE` warning during installation on Node 22. The warning is safe to ignore; the native module still builds and the function sandbox works normally.

### Caddy

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy
```

### Redis (optional)

Without Redis, the rate limiter is kept in memory: it works, but its counters reset on restart. Install Redis if you need persistent rate limits:

```bash
sudo apt install -y redis-server
sudo systemctl enable --now redis-server
```

---

## 2. Clone, Install and Build

```bash
cd /home/ubuntu
git clone https://github.com/DeffaldoFarel/WekanzBaseForge.git
cd WekanzBaseForge
npm install --workspace=server --workspace=dashboard --no-audit --no-fund
```

### Linux binary for `sharp`

If the lockfile was generated on another operating system, npm may skip the Linux binary for `sharp`, and the server then fails to start with `Could not load the "sharp" module using the linux-x64 runtime`. Install the binary explicitly (without changing `package.json`):

```bash
cd server
npm install --no-save --no-audit --no-fund @img/sharp-linux-x64
node -e "require('sharp'); console.log('sharp OK')"
cd ..
```

Repeat this step after every clean install.

### Build

```bash
# API server (TypeScript -> dist/)
npm run build:server

# Dashboard: the public API URL is bundled into the client JavaScript, so set it before building
echo "NEXT_PUBLIC_BASEFORGE_API=https://baseforge.example.com" > dashboard/.env.production
npm run build:dashboard
```

---

## 3. Environment Configuration

The server does **not** read a `.env` file by itself. Put the variables in a file and reference it from the systemd unit with `EnvironmentFile=` (step 4).

```bash
mkdir -p /home/ubuntu/baseforge-data
cat > server/.env <<'EOF'
PORT=5100
NODE_ENV=production
JWT_SECRET=<random string, at least 32 characters>
OAUTH_SECRET=<another random string, at least 32 characters>

# All state (databases, uploaded files, backups) lives in this folder.
# STORAGE_DIR and BACKUP_DIR default to <DATA_DIR>/storage and <DATA_DIR>/backups.
DATA_DIR=/home/ubuntu/baseforge-data

# Behind Caddy: trust X-Forwarded-For and use the public origin for links
TRUST_PROXY=true
PUBLIC_BASE_URL=https://baseforge.example.com

REDIS_URL=redis://127.0.0.1:6379

# SMTP (without it, emails go to the Dev Outbox in the dashboard)
# SMTP_HOST=smtp.example.com
# SMTP_PORT=587
# SMTP_USER=no-reply@example.com
# SMTP_PASS=<password>
# SMTP_SECURE=false
# MAIL_FROM=BaseForge <no-reply@example.com>
EOF
chmod 600 server/.env
```

* With `NODE_ENV=production`, the server **refuses to start** if `JWT_SECRET` is empty.
* If your client application runs on another domain and calls the API directly from the browser, set `CORS_ALLOWED_ORIGINS` (comma-separated). In production, without this variable the server sends no CORS headers at all.
* If email or OAuth `redirect_to` targets point to another domain, list them in `AUTH_REDIRECT_ORIGINS`.
* The complete variable list is in [Getting Started](./getting-started.md#4-environment-configuration).

### First admin

The admin account is not created from environment variables. After deploying:

1. Open `https://baseforge.example.com/signup`.
2. Enter the admin email and password.
3. The setup endpoint is then locked permanently (`403 SETUP_COMPLETED`).

The password is stored as an scrypt hash in `platform.db`. If you forget it, run `npm run cli -- reset-admin-password --email <email>` from the `server/` folder.

---

## 4. Systemd User Services

```bash
mkdir -p ~/.config/systemd/user
```

**API server:** `~/.config/systemd/user/baseforge-server.service`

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

**Dashboard:** `~/.config/systemd/user/baseforge-dashboard.service`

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

**Enable**

```bash
systemctl --user daemon-reload
systemctl --user enable --now baseforge-server baseforge-dashboard
sudo loginctl enable-linger $USER   # keep the services running after SSH logout

curl -s http://localhost:5100/api/health
```

Day-to-day commands:

```bash
systemctl --user status baseforge-server
journalctl --user -u baseforge-server -f
systemctl --user restart baseforge-server
```

---

## 5. Caddy: One Domain for Dashboard and API

With a single domain, `/api/*` requests go to the API server and everything else goes to the dashboard. This setup needs neither two DNS records nor any CORS configuration.

Point the domain's DNS `A` record at the server's IP, then:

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

curl -s https://baseforge.example.com/api/health    # JSON from the API server
curl -sI https://baseforge.example.com/login         # 200 from the dashboard
```

Caddy issues a Let's Encrypt certificate automatically once DNS points at the server. Ports `5100` and `7701` do not need to be open in the firewall; all public traffic enters through Caddy on port 443.

---

## 6. Backups and Server Migration

With the configuration from step 3, all state lives in one folder (`/home/ubuntu/baseforge-data`): `platform.db`, the per-project databases, uploaded files (`storage/`) and scheduled backups (`backups/`). If the server ever ran without `JWT_SECRET`, the folder also holds `.instance-secret`; keep it with the data. If you point `STORAGE_DIR` or `BACKUP_DIR` elsewhere, back those folders up as well.

```bash
mkdir -p ~/backups
systemctl --user stop baseforge-server      # consistent snapshot
tar -czf ~/backups/baseforge_$(date +%Y%m%d_%H%M).tar.gz -C /home/ubuntu baseforge-data
systemctl --user start baseforge-server
```

Each project can also use the built-in scheduled backups (see [Backup & Restore](./backup-restore.md)).

**Moving to a new server:**

1. Prepare the new server (steps 1–2, including the `sharp` binary).
2. Copy the archive of the data folder and extract it to the same path.
3. Copy `server/.env`, then repeat steps 4–5. All projects, admins, end users and files are available immediately.

---

## 7. Post-Deployment Checks

```bash
# Server health
curl -s https://baseforge.example.com/api/health

# true on a fresh installation, false once an admin exists
curl -s https://baseforge.example.com/api/admin/setup-state

# Admin sign-in (after creating the admin through /signup)
curl -s -X POST https://baseforge.example.com/api/admin/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@example.com","password":"<password>"}'
```

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Could not load the "sharp" module using the linux-x64 runtime` | The Linux binary for `sharp` is not installed. | Run `npm install --no-save @img/sharp-linux-x64` in the `server/` folder. |
| The server exits on start with `JWT_SECRET is required` | `NODE_ENV=production` without `JWT_SECRET`. | Set `JWT_SECRET` in the environment file. |
| Variables in `server/.env` have no effect | The server does not load `.env` by itself. | Make sure the systemd unit uses `EnvironmentFile=`, then run `daemon-reload` and restart. |
| `403 SETUP_COMPLETED` when opening `/signup` | An admin already exists. | Expected. Use `/login`. |
| Caddy cannot issue a certificate | The DNS record does not point at the server yet. | Check with `dig +short <domain>`, then reload Caddy once DNS is correct (avoid repeated attempts that trigger ACME rate limits). |
| The dashboard loads, but every API request returns `401` | The server restarted; admin sessions are kept in memory. | Sign in to the dashboard again. |
| All users hit the rate limit at the same time | `TRUST_PROXY` is off behind Caddy, so every request appears to come from the same IP. | Set `TRUST_PROXY=true`. |
| `403 Forbidden` when creating a record through the public API | New collections default to admin-only rules (`null`). | Set the rules in the dashboard (**Database → collection → API Rules**) or through the Admin API. |
