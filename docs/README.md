# WekanzBaseForge Documentation

**WekanzBaseForge** adalah backend platform (BaaS) *self-hosted* multi-project. Satu instalasi menyediakan database SQL relasional, autentikasi end-user, file storage, realtime subscriptions, webhooks, dan serverless functions — semuanya berjalan dalam satu proses Node.js.

---

## Daftar Panduan

| Panduan | Isi |
|---|---|
| [Getting Started](./getting-started.md) | Prasyarat, instalasi, membuat akun admin pertama, konfigurasi environment, dan struktur folder. |
| [REST API Reference](./api-reference.md) | Endpoint untuk aplikasi klien: auth (password, OAuth2, MFA/TOTP, verifikasi email, reset password), records, filter, agregasi, vector search, file, webhooks, API keys, dan format error. |
| [Client SDK (TypeScript)](../packages/client/README.md) | SDK resmi `@wekanz/baseforge` untuk browser, React Native, dan Node.js. |
| [API Rules & Security](./api-rules.md) | Aturan akses per collection (`listRule`, `viewRule`, `createRule`, `updateRule`, `deleteRule`) berbasis ekspresi `@request.auth`. |
| [Realtime (SSE)](./realtime.md) | Berlangganan perubahan data secara live melalui Server-Sent Events. |
| [Serverless Functions](./functions.md) | Function di sandbox V8 (`isolated-vm`): callable, database trigger, dan jadwal cron; `$http`, `$db`, `$env`, dan `$lib`. |
| [Storage & Files](./storage.md) | File yang terikat ke record dan bucket file yang berdiri sendiri. |
| [Admin API](./admin-api.md) | Bentuk body endpoint admin untuk provisioning lewat script. |
| [Backup & Restore](./backup-restore.md) | Backup `VACUUM INTO`, jadwal otomatis, dan prosedur restore. |
| [Production Deployment](./deployment.md) | Deploy ke VPS Linux dengan systemd, Caddy (HTTPS otomatis), dan Redis opsional. |
| [Comparison](../COMPARISON.md) | Perbandingan fitur dengan PocketBase, Supabase, dan Appwrite. |
| [Architecture Journal](./learnings/README.md) | Catatan teknis per milestone pengembangan: keputusan desain dan alasannya. |

---

## Konsep Inti

1. **Multi-project dalam satu instalasi.** Setiap project memiliki database SQLite sendiri (`<DATA_DIR>/projects/<projectId>/data.db`), sehingga data antar-aplikasi terisolasi penuh.
2. **Dua jenis pengguna.**
   * **Admin** — pengelola platform yang masuk ke Dashboard (port `7701`) untuk mengelola project, skema, rules, dan functions. Akun admin pertama dibuat lewat halaman setup `/signup`.
   * **End-user** — pengguna aplikasi Anda, yang mendaftar dan login melalui endpoint auth per project (`/api/p/:pid/auth/*`).
3. **Rules ditegakkan di server.** Setiap request end-user dievaluasi terhadap API Rules collection. Untuk list, rule digabungkan ke query SQL sehingga baris yang tidak diizinkan tidak pernah terbaca; untuk view, update, dan delete, rule dievaluasi terhadap record yang dituju. Klien tidak dapat melewati aturan ini.
4. **Admin dan API key melewati rules.** Token admin dan API key project adalah akses tingkat layanan (setara `service_role`). Jangan pernah menyematkannya di aplikasi klien.
