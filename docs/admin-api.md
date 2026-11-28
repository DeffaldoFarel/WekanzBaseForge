# Admin API

Reference for admin endpoint request bodies, for provisioning projects from scripts.
Every endpoint below requires the `Authorization: Bearer <adminToken>` header.

Get an admin token from `POST /api/admin/auth/login` with the body
`{ "email": "...", "password": "..." }`. Tokens last 24 hours and are kept in
server memory, so restarting the server requires signing in again. Admin tokens
**bypass API Rules**; never embed them in a client application.

---

## Collections

### `POST /api/admin/projects/:pid/collections`

Creates a collection.

```json
{
  "name": "quick_notes",
  "type": "base",
  "fields": [
    { "name": "userId", "type": "text", "required": true, "options": { "max": 36 } },
    { "name": "title",  "type": "text" }
  ],
  "indexes": [
    { "name": "idx_quick_notes_userId", "fields": ["userId"], "unique": false }
  ],
  "rules": {
    "listRule":   "userId = @request.auth.id",
    "viewRule":   "userId = @request.auth.id",
    "createRule": "@request.auth.id != \"\"",
    "updateRule": "userId = @request.auth.id",
    "deleteRule": "userId = @request.auth.id"
  }
}
```

Allowed top-level keys: **`name`, `type`, `fields`, `indexes`, `rules`,
`viewQuery`**. Anything else returns `400 BAD_REQUEST`.

> **`rules` must be nested.** Sending a rule at the top level
> (`{ "name": ..., "listRule": ... }`) returns **400** with the message
> `unknown field 'listRule' at top level — did you mean rules.listRule?`

**Rule values** (details in [API Rules](./api-rules.md)):

| Value | Meaning |
|---|---|
| `null` (or omitted) | admin only; no outside access |
| `""` | public, including anonymous callers |
| `"expression"` | evaluated as a filter, supports `@request.auth.*` |

**Automatic indexes:** columns referenced by a rule automatically get an
`idx_<collection>_<field>_rule` index, because an ownership rule becomes
`WHERE <field> = ?` on every read. Columns that already have a user-defined or
`unique` index are skipped.

Response: `201` with `{ "collection": { ... } }`.

### `PUT /api/admin/projects/:pid/collections/:name`

Full schema edit that **rebuilds the table** (change types, drop columns,
replace indexes).

```json
{
  "fields":  [ /* REQUIRED: the COMPLETE list of desired fields */ ],
  "indexes": [ /* optional */ ],
  "rules":   { /* optional, merged with the existing rules */ }
}
```

- `fields` is **required** (`400` if it is not an array). The rebuild only copies
  data for columns that are still in the new list, so send the complete list.
- `indexes` omitted: existing indexes are **kept**.
- `rules` omitted: existing rules are kept.
- Top-level keys are validated the same way as in `POST`.

### `PATCH /api/admin/projects/:pid/collections/:name`

Adds fields only (`ALTER TABLE ADD COLUMN`).

```json
{ "fields": [ /* COMPLETE list: existing fields + new ones */ ] }
```

- `fields` must include **every** existing field; a missing field counts as
  deleted, and deletions are rejected (use `PUT` for that).
- **`rules` are NOT accepted here**: the response is `400` with a message pointing to
  `PATCH /collections/:name/rules` or `PUT /collections/:name`.

### `PATCH /api/admin/projects/:pid/collections/:name/rules`

The right place to change only the rules. Rule fields that are not sent keep
their current values.

```json
{ "listRule": "userId = @request.auth.id", "createRule": "@request.auth.id != \"\"" }
```

The response includes `rules`, `previousSchemaVersion` and `schemaVersion` from the same write.

### `GET /api/admin/projects/:pid/collections`

Response: `{ "collections": [ { name, type, viewQuery, fields, indexes, rules, recordCount, created } ] }`.

> Verify provisioning from this response, not from the `201` status. Check
> that `rules.listRule` really is non-null.

### `DELETE /api/admin/projects/:pid/collections/:name`

---

## Auth users

| Method | Path |
|---|---|
| `GET` | `/api/admin/projects/:pid/auth-users?page=1&perPage=50` |
| `POST` | `/api/admin/projects/:pid/auth-users` with body `{ email, password, name? }` |
| `PATCH` | `/api/admin/projects/:pid/auth-users/:uid` with body `{ password }` (sets a new password) |
| `GET` | `/api/admin/projects/:pid/auth-users/:uid` |
| `DELETE` | `/api/admin/projects/:pid/auth-users/:uid` |
| `POST` | `/api/admin/projects/:pid/auth-users/:uid/verify` |
| `POST` | `/api/admin/projects/:pid/auth-users/:uid/disable` with body `{ "disabled": true \| false }` (default `true`) |
| `POST` | `/api/admin/projects/:pid/auth-users/:uid/mfa-reset` |

> Note the hyphen in `auth-users`. The `auth/users` form returns `404`.

### Custom profile fields

| Method | Path |
|---|---|
| `GET` | `/api/admin/projects/:pid/auth-fields` |
| `POST` | `/api/admin/projects/:pid/auth-fields` with body `{ name, type, required?, userEditable?, options? }` |
| `DELETE` | `/api/admin/projects/:pid/auth-fields/:name` |

Adding a field creates a **real SQL column** in `_auth_users` (not a JSON blob),
so it can be indexed and used in API rules. Supported types: `text`, `number`,
`bool`, `email`, `url`, `date`, `select` and `json`, validated by the same
`fieldTypes` engine as regular collections.

- **`required`** is enforced **only at registration**, not on `PATCH /auth/me`.
  Adding a required field to a project that already has users does not lock
  them out of their own profile (their existing value is `NULL`).
- **`userEditable: false`** is the equivalent of Supabase's `app_metadata`: users get
  **403 `FIELD_NOT_EDITABLE`** if they try to change it through `PATCH /auth/me`;
  only the Admin API can. Use it for `role`, `tier` or `quota`.
- Names that clash with system columns (`id`, `email`, `password_hash`, `name`,
  `avatar_url`, `verified`, `disabled`, `created`, `updated`) are rejected
  **case-insensitively**, because SQLite treats `Email` and `email` as the same column.
- `DELETE` removes the definition **and** the physical column, so old values do
  not linger on disk out of reach of the API.

**Disabling an account (`/disable`)** is *enforced*, not just a flag:
(1) all of the user's refresh tokens are **revoked immediately**, (2) password
sign-in, OAuth and MFA completion respond with **403 `USER_DISABLED`**,
(3) refresh is rejected, (4) access tokens already issued are **also rejected (401)**
on every request, because account status is checked per request instead of waiting
for the TTL, and (5) the user's realtime streams are **closed**. Deleting a user also
closes their realtime streams. `{ "disabled": false }` restores sign-in with no
further steps; old tokens are not revived.

List response: **`{ "items": [...], "page", "perPage", "totalItems", "totalPages" }`**.
The key is **`items`**, not `users`. Reading the wrong key makes a script believe
there are no accounts even though `totalItems > 0`.

---

## Projects

| Method | Path | Body |
|---|---|---|
| `POST` | `/api/admin/projects` | `{ "name": "my-app" }` |
| `GET` | `/api/admin/projects?page=1&perPage=24&search=&sort=newest` | — |
| `GET` | `/api/admin/projects/:pid` | — |
| `PATCH` | `/api/admin/projects/:pid` | `{ "name"?, "services"?: { database, auth, storage, functions } }` |
| `DELETE` | `/api/admin/projects/:pid` | — |

All services (database, auth, storage, functions) are enabled by default; there
is no activation step.

**Storage** needs no bucket-creation step: every project has one bucket, and the
`<STORAGE_DIR>/<pid>/` folder is created automatically on the first upload.

---

## Recommended pattern for provisioning scripts

1. Sign in as admin and keep the token.
2. `POST /projects` and keep `project.id`.
3. For each collection: `POST /collections` with `fields`, `indexes` and
   nested `rules`.
4. **Read back** `GET /collections` and verify the number of collections, the number
   of fields and that `rules.listRule` is non-null.
5. To fix the rules of an existing collection: `PUT` with exactly the same
   `fields` plus `rules`, then verify the number of fields did not change.
