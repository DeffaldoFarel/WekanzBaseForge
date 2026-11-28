# WekanzBaseForge Documentation

**WekanzBaseForge** is a self-hosted, multi-project backend platform (BaaS). A single installation provides a relational SQL database, end-user authentication, file storage, realtime subscriptions, webhooks and serverless functions, all running in one Node.js process.

---

## Guides

| Guide | Contents |
|---|---|
| [Getting Started](./getting-started.md) | Prerequisites, installation, creating the first admin account, environment configuration and folder layout. |
| [REST API Reference](./api-reference.md) | Endpoints for client applications: auth (password, OAuth2, MFA/TOTP, email verification, password reset), records, filters, aggregates, vector search, files, webhooks, API keys and error format. |
| [Client SDK (TypeScript)](../packages/client/README.md) | The official `@wekanz/baseforge` SDK for browsers, React Native and Node.js. |
| [API Rules & Security](./api-rules.md) | Per-collection access rules (`listRule`, `viewRule`, `createRule`, `updateRule`, `deleteRule`) based on `@request.auth` expressions. |
| [Realtime (SSE)](./realtime.md) | Subscribing to live data changes over Server-Sent Events. |
| [Serverless Functions](./functions.md) | Functions in a V8 sandbox (`isolated-vm`): callable, database triggers and cron schedules; `$http`, `$db`, `$env` and `$lib`. |
| [Storage & Files](./storage.md) | Files attached to records and standalone bucket files. |
| [Admin API](./admin-api.md) | Request body shapes for admin endpoints, for provisioning from scripts. |
| [Backup & Restore](./backup-restore.md) | `VACUUM INTO` backups, automatic schedules and the restore procedure. |
| [Production Deployment](./deployment.md) | Deploying to a Linux VPS with systemd, Caddy (automatic HTTPS) and optional Redis. |
| [Comparison](../COMPARISON.md) | Feature comparison with PocketBase, Supabase and Appwrite. |

---

## Core Concepts

1. **Multiple projects in one installation.** Each project has its own SQLite database (`<DATA_DIR>/projects/<projectId>/data.db`), so data from different applications is fully isolated.
2. **Two kinds of users.**
   * **Admins** manage the platform through the Dashboard (port `7701`): projects, schemas, rules and functions. The first admin account is created on the `/signup` setup page.
   * **End users** are the users of your application. They register and sign in through each project's auth endpoints (`/api/p/:pid/auth/*`).
3. **Rules are enforced on the server.** Every end-user request is checked against the collection's API Rules. For lists, the rule is merged into the SQL query so disallowed rows are never read; for view, update and delete, the rule is evaluated against the target record. Clients cannot bypass these rules.
4. **Admins and API keys bypass rules.** Admin tokens and project API keys are service-level access (equivalent to `service_role`). Never embed them in a client application.
