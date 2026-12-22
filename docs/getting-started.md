# Getting Started

This guide takes you from installation to running the BaseForge backend and dashboard on your local machine.

---

## Prerequisites

BaseForge needs no external database. Because it uses the built-in `node:sqlite` module, your Node.js version must meet these requirements:

* **Node.js** `>= 22.5.0` ([nodejs.org](https://nodejs.org))
* **npm** `>= 10` (installed with Node.js)
* **OS** Linux, macOS or Windows 10/11 (x64 / ARM64)

```bash
node -v   # v22.5.0 or newer
npm -v    # v10.x or newer
```

---

## 1. Clone and Install

The repository uses **npm workspaces**, so a single command installs the dependencies for the server, the dashboard and the SDK:

```bash
git clone https://github.com/DeffaldoFarel/WekanzBaseForge.git
cd WekanzBaseForge
npm install
```

---

## 2. Run the Services

Run the server and the dashboard in two separate terminals.

**Terminal 1: API server**

```bash
npm run dev:server
```

* The API listens on `http://localhost:5100`.
* Health check: `http://localhost:5100/api/health`.
* On first start, the server creates the data folder and the platform database automatically.

**Terminal 2: Dashboard (Next.js)**

```bash
npm run dev:dashboard
```

* The dashboard listens on `http://localhost:7701`.

---

## 3. Create the First Admin Account

There are no default admin credentials. On a fresh installation:

1. Open `http://localhost:7701`. The dashboard redirects to the `/signup` setup page.
2. Enter an email and a password, then create the admin account.
3. Once the first admin exists, the setup endpoint is locked permanently (`403 SETUP_COMPLETED`). Later sign-ins go through `/login`.

Admin passwords are stored as scrypt hashes in `platform.db`. If you forget the password, reset it offline with the CLI (requires access to the server's filesystem):

```bash
cd server
npm run cli -- reset-admin-password --email admin@example.com
```

Admin sessions are kept in server memory and last 24 hours; restarting the server requires signing in again.

---

## 4. Environment Configuration

BaseForge runs without any extra configuration. Use environment variables to change the port or the data location, or to enable optional services.

> **Important:** the server reads its configuration from the process environment. The `server/.env` file is **not loaded automatically** (there is no dotenv). Set the variables in your shell before starting the server, or use `EnvironmentFile=` in the systemd unit in production (see [Production Deployment](./deployment.md)). `server/.env.example` is the complete reference list.

Shell examples:

```bash
# bash / zsh
export JWT_SECRET="a-long-random-string"
npm run dev:server
```

```powershell
# PowerShell
$env:JWT_SECRET = "a-long-random-string"
npm run dev:server
```

### Server variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `5100` | API server port. |
| `NODE_ENV` | — | `production` enables safety checks: the server **refuses to start** without `JWT_SECRET`, and CORS only allows the origins in `CORS_ALLOWED_ORIGINS`. |
| `JWT_SECRET` | `ADMIN_PASSWORD`, else a random secret in `<DATA_DIR>/.instance-secret` | Signing key for end-user access tokens. **Required** in production. |
| `OAUTH_SECRET` | derived from `JWT_SECRET` | Encryption key for OAuth client secrets, MFA secrets and SMTP credentials. Set it separately in production. |
| `DATA_DIR` | `../data` | Root folder for all data: `platform.db`, per-project databases, uploaded files and backups. Relative to the server's working directory. |
| `STORAGE_DIR` | `<DATA_DIR>/storage` | Location of uploaded files (local disk backend). Set it only if uploads must live outside `DATA_DIR`. |
| `BACKUP_DIR` | `<DATA_DIR>/backups` | Location of backup files. Set it only if backups must live outside `DATA_DIR`. |
| `REDIS_URL` | — | Redis for a persistent rate limiter. Without it, the rate limiter is in memory. |
| `CORS_ALLOWED_ORIGINS` | `*` outside production | Comma-separated origins allowed to call the API from a browser. |
| `TRUST_PROXY` | `false` | Set to `true` only when every request passes through a trusted reverse proxy that writes `X-Forwarded-For`. |
| `PUBLIC_BASE_URL` | — | Public origin of the server, used for email links and OAuth callbacks. |
| `AUTH_REDIRECT_ORIGINS` | — | Origins allowed as `redirect_to` targets (email and OAuth). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE`, `MAIL_FROM` | — | SMTP for verification and password-reset emails. Can also be set from the dashboard. |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_PREFIX` | — | S3-compatible storage backend. Can also be set from the dashboard. |
| `WEBHOOK_ALLOW_PRIVATE` | `false` | Allow webhooks to private or loopback addresses. Development only. |

> **Data location:** without `STORAGE_DIR` and `BACKUP_DIR`, all state lives under `DATA_DIR`. When the server runs from the `server/` folder, that is `data/` at the repository root. In production, setting `DATA_DIR` to an absolute path is enough.
>
> **Older installations:** earlier versions stored uploads and backups in `server/data/storage` and `server/data/backups` (relative to the server's working directory). If those folders still contain files and the matching variables are not set, the server logs a `[data]` warning at startup and does **not** move the files. Stop the server, move the contents to `<DATA_DIR>/storage` and `<DATA_DIR>/backups`, then start it again. Alternatively, point `STORAGE_DIR` and `BACKUP_DIR` at the old folders.

### Dashboard variables

If the API runs at a different address, create `dashboard/.env.local` (Next.js loads this file automatically):

```bash
NEXT_PUBLIC_BASEFORGE_API=http://localhost:5100
```

This value is bundled into the client JavaScript at build time, so set it before `npm run build:dashboard`.

---

## 5. Optional Features

### OAuth2 social login

Supported providers: Google, GitHub, Microsoft, Discord, GitLab and Facebook. Apple exists as a stub and cannot be used yet.

1. Create an OAuth app in the provider's developer console.
2. In the dashboard, open **Project → Auth → OAuth Providers**, copy the provider's **Redirect URI** and register it in the provider's console.
3. Enter the Client ID and Client Secret, then enable the provider.
4. Send users to `/api/p/:pid/auth/oauth/:provider/authorize`. The full flow is described in the [REST API Reference](./api-reference.md).

### Email (verification and password reset)

1. Open **Settings** (the gear icon in the dashboard navbar).
2. Enter the SMTP host, port, user and password, or set the `SMTP_*` variables.
3. Click **Send Test** to verify the connection.

Without SMTP, every email lands in the **Dev Outbox** on the same page; verification and reset links still work for development.

### Usage statistics

Enabled automatically. A project's **Overview** page shows request counts and bandwidth for the last 14 days. Endpoint: `GET /api/admin/projects/:pid/stats`.

---

## 6. Folder Layout

```text
WekanzBaseForge/
├── package.json          Root (npm workspaces)
├── server/               API server (Node.js + TypeScript)
│   ├── src/
│   │   ├── api/          HTTP route handlers (admin, public, auth, storage, realtime, ...)
│   │   ├── auth/         Passwords (scrypt), JWT (jose), OAuth, MFA, rate limiter
│   │   ├── core/         Database engine, query parser, rules, storage, functions, scheduler
│   │   ├── platform/     Platform database, admin authentication
│   │   └── cli/          `baseforge` CLI
│   └── tests/            Automated tests (node:test)
├── dashboard/            Admin console (Next.js 15, React 19, Tailwind)
├── packages/client/      TypeScript SDK @wekanz/baseforge
├── docs/                 Documentation and development notes
└── data/                 Default DATA_DIR (ignored by git)
    ├── platform.db       Project registry and admin accounts
    ├── projects/
    │   └── <projectId>/
    │       └── data.db   Project SQLite database
    ├── storage/          Uploaded files (default STORAGE_DIR)
    └── backups/          Backup files (default BACKUP_DIR)
```

---

## 7. Running the Tests

```bash
npm test            # server tests
npm run test:client # SDK tests
npm run test:all    # both
```

The tests use Node's built-in runner (`node:test`) with no extra framework, and cover query safety, data isolation between projects, transactions, rate limits, the function sandbox, OAuth flows, email tokens and metrics.
