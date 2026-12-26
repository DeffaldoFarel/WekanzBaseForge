# REST API Reference

Reference for the BaseForge HTTP endpoints used by client applications (web, mobile or backend). Admin endpoints for provisioning are covered separately in the [Admin API](./admin-api.md).

---

## Overview

### Base URL

Every client endpoint lives under the project prefix:

```text
http://localhost:5100/api/p/<PROJECT_ID>/...
```

`<PROJECT_ID>` (written `:pid` in this document) is shown on the project's Overview page in the dashboard.

### Authentication

| Caller | Header | API Rules |
|---|---|---|
| Anonymous | — | Applied. Conditions that reference `@request.auth` always evaluate to false. |
| End user | `Authorization: Bearer <accessToken>` | Applied. |
| Personal API key | `Authorization: Bearer bfp_...` or `X-API-Key: bfp_...` | Enforced, as the user who owns the key. |
| Project API key | `Authorization: Bearer bf_...` or `X-API-Key: bf_...` | **Bypassed** (service-level access). |
| Admin | `Authorization: Bearer <adminToken>` | **Bypassed**. |

A token that is invalid, expired or belongs to a disabled account is rejected with `401`; it is never silently downgraded to anonymous.

### API keys

Per-project API keys are for backends, cron jobs or integrations without an end-user sign-in. Create them on the project's Overview page in the dashboard, or through the Admin API:

```bash
curl -X POST http://localhost:5100/api/admin/projects/:pid/api-keys \
  -H "Authorization: Bearer <adminToken>" \
  -H "Content-Type: application/json" \
  -d '{"name": "production-backend", "scope": "write"}'
```

* The `read` **scope** only allows `GET` requests (list, view, aggregate, files). The `write` scope allows every method on records and files.
* The full key is shown only once, at creation; the server stores only its SHA-256 hash.
* Rate limit: 300 requests per minute per key.
* API keys do **not** work on the end-user auth endpoints (`/auth/*`).
* Manage keys with `GET /api/admin/projects/:pid/api-keys` (masked list with usage) and `DELETE /api/admin/projects/:pid/api-keys/:keyId` (revoke).

---

## 1. End-User Authentication

BaseForge uses JWT access tokens (HS256, valid for 15 minutes) and refresh tokens stored in the database. Passwords are hashed with scrypt.

### Register

`POST /api/p/:pid/auth/register` creates a new account and issues tokens immediately.
The optional `redirectTo` is added to the automatic verification email, so its link returns to your app.

```json
{
  "email": "jane@example.com",
  "password": "StrongPassword123!",
  "name": "Jane Doe"
}
```

`201 Created` response:

```json
{
  "user": {
    "id": "7nd6z9x3wkbys22",
    "email": "jane@example.com",
    "name": "Jane Doe",
    "verified": false,
    "created": "2026-09-12T16:56:24.312Z"
  },
  "accessToken": "eyJhbGciOiJIUzI1NiIs...",
  "refreshToken": "7a8b9c...",
  "expiresIn": 900
}
```

Rate limit: 10 attempts per minute per IP. When SMTP is configured, a verification email is sent automatically.

### Sign in

`POST /api/p/:pid/auth/login`

```json
{ "email": "jane@example.com", "password": "StrongPassword123!" }
```

* `200 OK`: same response shape as register.
* `200 OK` with `{ "mfaRequired": true, "mfaToken": "..." }`: the account uses MFA; continue with the [MFA challenge](#mfa-totp).
* `401 INVALID_CREDENTIALS`: unknown email or wrong password. The message is deliberately the same in both cases so the endpoint does not reveal whether an account exists.
* `403 USER_DISABLED`: correct credentials, but an admin has disabled the account. A wrong password on a disabled account still returns `401`.
* Rate limit: 10 attempts per minute per IP.

### Refresh token

`POST /api/p/:pid/auth/refresh` exchanges a refresh token for a new token pair. The old refresh token stops working once used (rotation).

```json
{ "refreshToken": "7a8b9c..." }
```

`200 OK` response:

```json
{ "accessToken": "eyJhbGciOiJIUzI1NiIs...", "refreshToken": "8b9c0d...", "expiresIn": 900 }
```

* `401 INVALID_REFRESH`: the token is unknown, already used, revoked or expired.
* `403 USER_DISABLED`: the account is disabled.

### User profile (`/me`)

`GET /api/p/:pid/auth/me` with `Authorization: Bearer <accessToken>`:

```json
{
  "user": {
    "id": "7nd6z9x3wkbys22",
    "email": "jane@example.com",
    "name": "Jane Doe",
    "verified": false,
    "created": "2026-09-12T16:56:24.312Z"
  }
}
```

`PATCH /api/p/:pid/auth/me` updates the signed-in user's own profile:

```json
{ "name": "Jane Doe", "avatarUrl": "https://cdn.example.com/avatar.png" }
```

* Fields that are not sent stay unchanged; `null` clears a field; an empty body `{}` is a no-op.
* `email`, `password`, `verified`, `disabled` and `id` are rejected with `400 BAD_REQUEST`; each has its own verified flow.
* Limits: `name` up to 255 characters, `avatarUrl` up to 2048 characters.
* The `200 OK` response has the same shape as `GET /me`.

### Change password

`POST /api/p/:pid/auth/change-password` with `Authorization: Bearer <accessToken>`:

```json
{ "currentPassword": "StrongPassword123!", "newPassword": "EvenStronger456!" }
```

* `200 OK`: same response shape as sign-in. **All previous sessions are revoked**, including this one; store the new tokens.
* `400 INVALID_PASSWORD`: the current password is wrong. Accounts created through OAuth have no password and always get this error; use the password reset flow to set one.
* `400 WEAK_PASSWORD`: the new password does not meet the policy.
* Rate limit: 10 attempts per minute per account, shared with account deletion.

### Personal API keys

A personal key acts as the user who created it, and API Rules still apply. Use one when a script, an integration or an AI agent works on behalf of a person, instead of a project API key, which can read everyone's data.

| Request | Result |
|---|---|
| `POST /api/p/:pid/auth/api-keys` with `{ "name", "scope", "password" }` | `201` with `{ "apiKey", "key" }`. The full key is shown only once. |
| `GET /api/p/:pid/auth/api-keys` | `{ "keys": [...] }`, with usage but without the keys themselves. |
| `DELETE /api/p/:pid/auth/api-keys/:keyId` | Revokes the key immediately. |
| `GET /api/p/:pid/auth/api-keys/current` | `{ "apiKey" }`: the key that makes the request. |
| `DELETE /api/p/:pid/auth/api-keys/current` | The key revokes itself. |

* The first three endpoints need a signed-in session. A key cannot create or list keys, or revoke other keys. The `current` endpoints are called with the key itself.
* `scope` is `read` (default) or `write`. Creating a key requires the account's current password.
* Keys work on records, batches, files and `GET /auth/me`. Apart from `current` above, they do **not** work on other `/auth/*` endpoints, functions or realtime.
* All of a user's keys are revoked when their password is changed or reset. Keys of a disabled account stop working.
* Limits: 20 keys per account, 300 requests per minute per key.

### Delete account

`POST /api/p/:pid/auth/delete-account` with `Authorization: Bearer <accessToken>` permanently deletes the signed-in user's account:

```json
{ "password": "StrongPassword123!" }
```

* `200 OK` response: `{ "success": true }`. Tokens already issued stop working immediately.
* `400 INVALID_PASSWORD`: the password is wrong.
* Records the user owns are **not** deleted. Delete them from your app first, while the user is still signed in.

```ts
await bf.auth.changePassword(currentPassword, newPassword);
await bf.auth.deleteAccount(password);
```

### Sign out

`POST /api/p/:pid/auth/logout` revokes the refresh token so it cannot be used again.

```json
{ "refreshToken": "7a8b9c..." }
```

`200 OK` response: `{ "success": true }`.

### Custom profile fields

Admins can add per-project profile fields (for example `bio`, `company` or `tier`). These are real, validated SQL columns in the `_auth_users` table, so they can be indexed and used in API Rules. Manage them from the dashboard (**Project → Auth → Profile Fields**) or through the [Admin API](./admin-api.md#custom-profile-fields).

| Property | Description |
|---|---|
| `type` | `text`, `number`, `bool`, `email`, `url`, `date`, `select` or `json`. |
| `required` | Enforced only at registration, so existing users are not locked out of their profile. |
| `userEditable` | `false` means only admins can change it (equivalent to Supabase's `app_metadata`). |

Values appear in the `profile` object of the register, sign-in and `/me` responses. The `profile` key is omitted entirely when the project has not defined any fields.

```json
// POST /auth/register  or  PATCH /auth/me
{ "email": "…", "password": "…", "profile": { "bio": "hello world" } }
```

Changing a field with `userEditable: false` through `PATCH /me` returns `403 FIELD_NOT_EDITABLE`.

### Disabling users

Admins can disable an account without deleting it:

```text
POST /api/admin/projects/:pid/auth-users/:uid/disable     { "disabled": true }
```

The effect is immediate:

1. All of the user's refresh tokens are revoked.
2. Password sign-in, OAuth and MFA completion return `403 USER_DISABLED`.
3. Access tokens already issued are rejected (`401`) on the next request; account status is checked on every request instead of waiting for the token to expire.
4. The user's realtime connections are closed.

Send `{ "disabled": false }` to the same endpoint to re-enable the account. Old tokens are not revived; the user must sign in again.

### OAuth2 social login

The **Authorization Code** flow with the `google`, `github`, `microsoft`, `discord`, `gitlab` or `facebook` provider. The `apple` provider is still a stub and cannot be used. Admins configure providers in the dashboard (**Project → Auth → OAuth Providers**) or with `PUT /api/admin/projects/:pid/auth/providers/:provider`.

```text
Browser  GET /api/p/:pid/auth/oauth/google/authorize?redirect_to=https://app.example.com/callback
         <- 302 to the provider's consent page (with an anti-CSRF state)
Browser  signs in and consents at the provider
Provider 302 to /api/p/:pid/auth/oauth/google/callback?code=...&state=...
Server   exchanges the code, fetches the profile, finds or creates the user
         <- 302 to redirect_to#access_token=...&refresh_token=...&expires_in=...
            (or JSON when authorize was called without redirect_to)
```

**Start sign-in:** `GET /api/p/:pid/auth/oauth/:provider/authorize`

* `redirect_to` (optional): your application's URL. Tokens are sent in the **URL fragment**, not the query string, so they never appear in any server log.
* If the admin has set *allowed origins* on the provider, only listed origins are accepted.
* `404 PROVIDER_NOT_CONFIGURED` if the provider is not configured or is disabled.

**Callback:** `GET /api/p/:pid/auth/oauth/:provider/callback` is called by the provider, not by your application. Without `redirect_to`, the response has the same shape as sign-in.

| Mechanism | Behavior |
|---|---|
| Anti-CSRF state | 64 hex characters, single use, valid for 10 minutes. A mismatch or replay returns `400 BAD_STATE`. |
| Account linking | An email that is **verified** at the provider and matches an existing user is linked automatically. |
| Account takeover protection | A matching email that is not verified at the provider returns `409 EMAIL_UNVERIFIED_CONFLICT`. |
| Client secret | Stored encrypted with AES-256-GCM (key from `OAUTH_SECRET`, or `JWT_SECRET` when empty). |
| Rate limit | 30 requests per minute per IP per provider, for both authorize and callback. |

With the SDK:

```ts
import { BaseForge } from '@wekanz/baseforge';
const bf = new BaseForge({ baseUrl, projectId });

// 1. Send the user to the provider
bf.auth.loginWithOAuth('google', 'https://app.example.com/callback');

// 2. On the /callback page: read the tokens from the fragment
const result = await bf.auth.handleOAuthCallback();
if (result?.error) {
  // show an error message
}
```

### Email verification and password reset

Without SMTP (Admin API `/api/admin/settings/mail` or the `SMTP_HOST` variable), emails go to the **Dev Outbox** on the dashboard's Settings page; all links still work.

**Request a verification email:** `POST /api/p/:pid/auth/request-verification`

* Body `{ "email": "user@example.com" }`, or an empty body with a Bearer token for the signed-in user.
* Optional `redirectTo`: after the link is clicked, the server redirects there with `?verified=true`. Only the server's own origin and those in `AUTH_REDIRECT_ORIGINS` are accepted; others are ignored. The same applies to password reset.
* Always returns `200` so it does not reveal whether an account exists. Rate limit: 5 per 15 minutes per IP.
* The email link, `GET /api/p/:pid/auth/verify-email?token=...`, shows a success page. The SDK uses `POST /api/p/:pid/auth/verify-email` with `{ "token": "..." }`.

**Request a password reset:** `POST /api/p/:pid/auth/request-password-reset`

* Body `{ "email": "user@example.com" }`. Always returns `200`. Rate limit: 5 per 15 minutes per IP.
* The email link, `GET /api/p/:pid/auth/confirm-password-reset?token=...`, shows a built-in form. With `?redirect_to=...`, the server redirects to your page with `#reset_token=...`.

**Confirm the reset:** `POST /api/p/:pid/auth/confirm-password-reset`

```json
{ "token": "...", "password": "newPassword123" }
```

The password is replaced and **all of the user's refresh tokens are revoked** (signed out on every device). Reset tokens are single use and valid for 1 hour.

```ts
await bf.auth.requestVerification('user@example.com');
await bf.auth.requestPasswordReset('user@example.com');
await bf.auth.confirmPasswordReset(token, newPassword);
```

### MFA (TOTP)

The second factor uses any standard authenticator app (`otpauth://`), plus 10 single-use recovery codes.

1. **Enroll:** `POST /api/p/:pid/auth/mfa/enroll` (Bearer). The response is `{ secret, otpauthUrl }`; scan `otpauthUrl` with an authenticator app. Sign-in stays unchanged until verification.
2. **Verify:** `POST /api/p/:pid/auth/mfa/verify` (Bearer) with `{ "token": "123456" }`. The response is `{ mfaEnabled: true, recoveryCodes: [...] }`. Recovery codes are shown only once.
3. **Sign in:** after a correct password, sign-in returns `{ mfaRequired: true, mfaToken }`. Complete it with `POST /api/p/:pid/auth/mfa/challenge` containing `{ mfaToken, token }` or `{ mfaToken, recoveryCode }`. A successful response is the same as a normal sign-in.
   * The `mfaToken` is valid for 5 minutes and is consumed after one success; wrong attempts do not invalidate it.
   * Rate limit: 5 attempts per 15 minutes per `mfaToken`.
4. **Disable:** `POST /api/p/:pid/auth/mfa/disable` (Bearer) with `{ token }` or `{ recoveryCode }`. If a user is locked out, an admin can use `POST /api/admin/projects/:pid/auth-users/:uid/mfa-reset`.

```ts
const enroll = await bf.auth.mfaEnroll();       // scan enroll.otpauthUrl
await bf.auth.mfaVerify('123456');              // store the recoveryCodes
const res = await bf.auth.login(email, password);
if (bf.auth.isMfaRequired(res)) {
  await bf.auth.mfaChallenge(res.mfaToken, code);
}
```

---

## 2. Records

Generic CRUD operations for every collection. For end users and anonymous callers, every request is checked against the collection's [API Rules](./api-rules.md).

### List

`GET /api/p/:pid/collections/:collection/records`

| Parameter | Description |
|---|---|
| `page` | Page number, default `1`. |
| `perPage` | Items per page, default `20`, maximum `500`. |
| `sort` | Sort fields; prefix with `-` for descending. Examples: `-created` or `streak,-created`. |
| `filter` | Filter expression (see [Filter syntax](#3-filter-syntax)). |
| `search` | Full-text search (FTS5) on fields marked `fulltext`. |
| `expand` | Relations to load along with the records. Examples: `user` or `user,author.profile`. |
| `fields` | Only return these fields, for example `title,updated`. `id` and an expanded relation are always included. An unknown field returns `400`. Default: all fields. |

`200 OK` response:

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
      "title": "Learning BaseForge",
      "user": "7nd6z9x3wkbys22",
      "expand": {
        "user": { "id": "7nd6z9x3wkbys22", "name": "Jane Doe" }
      }
    }
  ]
}
```

When `listRule` is `null` (admin only), end users receive an empty list, not an error.

### View

`GET /api/p/:pid/collections/:collection/records/:id`, with the optional `expand` parameter.

`200 OK` response: `{ "record": { "id": "...", ... } }`. A record that does not exist **and** a record that fails `viewRule` both return `404`, so the existence of a record is not revealed.

### Create

`POST /api/p/:pid/collections/:collection/records` with a JSON body, or `multipart/form-data` when including files.

```json
{ "title": "Today's note", "done": false, "tags": ["coding", "backend"] }
```

`201 Created` response: `{ "record": { "id": "...", "created": "...", "updated": "...", ... } }`.

* Include `id` in the body to use a custom ID. An ID that is already taken returns `409 DOCUMENT_ID_TAKEN`.
* Failing `createRule` returns `403 FORBIDDEN`.

### Batch create

`POST /api/p/:pid/collections/:collection/records/batch`

```json
{ "records": [ { "title": "A" }, { "title": "B" } ] }
```

* Up to 100 records per request, run in **a single transaction**: if one record fails validation or `createRule`, nothing is saved.
* `201 Created` response: `{ "records": [...], "count": 2 }`.

### Update

`PATCH /api/p/:pid/collections/:collection/records/:id` with a JSON or multipart body containing the changed fields.

`200 OK` response: `{ "record": { ... } }`. Failing `updateRule` returns `403 FORBIDDEN`.

**Preventing lost updates:** by default the last write wins. To avoid overwriting a change made in another tab or on another device, send the `updated` value you last read in the `If-Match` header:

```text
PATCH /api/p/:pid/collections/pages/records/:id
If-Match: "2026-09-12T17:09:02.306Z"
```

* If the record has not changed, it is saved. Use the `updated` value from the response for the next save.
* If it has changed, nothing is written and the response is `412 VERSION_CONFLICT`. Load the record again, then decide which version to keep.
* A value that is not an `updated` timestamp returns `400`. Without the header, or with `If-Match: *`, no check is made.
* `updated` always changes on every update, even for two updates within the same millisecond.
* Servers older than this feature ignore the header, so upgrade the server before relying on it.

### Delete

`DELETE /api/p/:pid/collections/:collection/records/:id`

`200 OK` response: `{ "success": true }`. Failing `deleteRule` returns `403 FORBIDDEN`.

### Batch across collections

`POST /api/p/:pid/batch`

```json
{
  "requests": [
    { "action": "create", "collection": "folders", "id": "plans", "data": { "userId": "...", "title": "Plans" } },
    { "action": "update", "collection": "notes", "id": "n1", "data": { "folder": "plans" }, "expectedUpdated": "2026-09-12T17:09:02.306Z" },
    { "action": "delete", "collection": "notes", "id": "n2" }
  ]
}
```

* All requests run **in one transaction**, in order. If one fails, nothing is saved; the error message starts with `requests[<index>]:` and the status is the same as for the single request (`403`, `404`, `409`, `412`, ...).
* A later request can use a record created earlier in the batch (for example as a relation).
* Rules apply to each request. Deleting a record already removed earlier in the same batch (for example by a cascade) succeeds.
* At most 200 requests. JSON only; upload files separately.
* `200 OK` response: `{ "results": [ { "record": { ... } }, { "record": { ... } }, { "success": true } ] }`.
* Realtime events, webhooks and triggers run after the transaction is committed.

### Aggregates

`GET /api/p/:pid/collections/:collection/aggregate`

| Parameter | Description |
|---|---|
| `function` | Required: `count`, `sum`, `avg`, `min` or `max`. |
| `field` | Required for every function except `count`. |
| `filter` | Optional, same filter syntax as list. |
| `groupBy` | Optional, the field to group by. |

Response: `{ "value": 1250 }`, or `{ "groups": [ { "group": "active", "value": 12 } ] }` when using `groupBy`. `listRule` is still enforced, so aggregates only count rows the caller is allowed to see.

---

## 3. Filter Syntax

The BaseForge query parser turns filter expressions into SQL with bound parameters (safe from SQL injection). The same syntax is used by the `filter` parameter, API Rules and `$db` in functions.

### Comparison operators

| Operator | Meaning |
|---|---|
| `=` / `!=` | Equal / not equal. |
| `>` `>=` `<` `<=` | Numeric or date comparison. |
| `~` | Contains a substring, case-insensitive (ASCII letters). The `%` and `_` characters are treated literally. |
| `!~` | Does not contain a substring. |

Supported literals: strings (`"text"` or `'text'`), numbers, `true`, `false` and `null`.

### Any-match operators (arrays and multi-relations)

For JSON array fields or relations with `maxSelect > 1`, prefix the operator with `?`:

| Operator | Meaning |
|---|---|
| `?=` | At least one element equals the value. |
| `?!=` | No element equals the value. |
| `?~` | At least one element contains the substring. |
| `?!~` | No element contains the substring. |
| `?>` `?>=` `?<` `?<=` | At least one element satisfies the comparison. |

### Logic and grouping

`&&` (AND), `||` (OR), and parentheses for precedence.

```text
?filter=(status = "active" || status = "pending") && streak >= 5 && user = @request.auth.id
```

---

## 4. Files

### Uploading to a record

Send `multipart/form-data` to the record create or update endpoint. Fields of type `file` accept files; other fields are sent as text.

```bash
curl -X POST "http://localhost:5100/api/p/:pid/collections/photos/records" \
  -H "Authorization: Bearer <TOKEN>" \
  -F "title=Holiday" \
  -F "image=@beach.jpg"
```

If the request fails (for example, rejected by the rules), any files already uploaded are cleaned up. For files that are not attached to a record, see [Storage & Files](./storage.md).

### Accessing files

```text
GET /api/files/:pid/:collection/:recordId/:filename
```

File access follows the collection's `viewRule`.

### Image thumbnails (`?thumb=WxH`)

For image files, add `?thumb` to get a thumbnail that is generated on first request and cached on disk:

| Value | Result |
|---|---|
| `100x100` | Center crop to 100×100 px. |
| `300x0` | 300 px wide, proportional height. |
| `0x200` | 200 px tall, proportional width. |
| `200x200f` | Fit inside a 200×200 px box without cropping. |

Photos are turned upright using their EXIF orientation. JPEG images stay JPEG and other types become PNG. Add `&format=jpeg` to get a JPEG for any type, which is much smaller for photos and screenshots.

---

## 5. Vector Search

Fields of type `vector` store embeddings as JSON arrays:

```json
{ "name": "embedding", "type": "vector", "options": { "dimensions": 1536 } }
```

`dimensions` must match your embedding model (for example `text-embedding-3-small` = 1536, `all-MiniLM-L6-v2` = 384).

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

| Parameter | Default | Description |
|---|---|---|
| `vector` | required | The query embedding; its dimensions must match the field. |
| `k` | `10` | Number of top results (maximum 100). |
| `field` | first vector field | The field to search. |
| `metric` | `cosine` | `cosine` or `l2` (score `1 / (1 + distance)`). |
| `minScore` | — | Minimum score threshold (0–1). |
| `filter` | — | Additional filter applied before the search. |

Response:

```json
{
  "items": [ { "id": "...", "score": 0.95, "record": { } } ],
  "totalSearched": 500,
  "vectorField": "embedding",
  "metric": "cosine",
  "durationMs": 42
}
```

`listRule` is enforced. The search is a brute-force scan inside the server process, suitable for small to medium collections.

---

## 6. Webhooks

BaseForge sends a `POST` to your URL whenever a record is created, updated or deleted. Every request is signed with HMAC-SHA256 using the webhook's secret.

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

**Headers**

```text
X-BaseForge-Event: posts.create
X-BaseForge-Signature: sha256=<hex HMAC-SHA256(body, secret)>
```

**Verifying on the receiver (Node.js)**

```javascript
const crypto = require('crypto');
const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
const valid = crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
```

Compute the signature from the **raw** body you received. Parsing and re-stringifying the JSON produces different bytes, and the signature will not match.

**Event patterns:** `posts.create` (one event), `posts.*` (every action on `posts`) or `*` (every event).

**Delivery**

* 10-second timeout per attempt.
* Up to 3 attempts for non-2xx responses or network errors, waiting 1 second and then 4 seconds between them.
* URLs that point to private or loopback addresses are rejected unless `WEBHOOK_ALLOW_PRIVATE=true`.
* The server keeps the last 100 delivery logs per webhook.

**Admin API**

```text
POST   /api/admin/projects/:pid/webhooks               { name, url, events }  -> secret shown once
GET    /api/admin/projects/:pid/webhooks               list (secrets masked)
GET    /api/admin/projects/:pid/webhooks/:id           details including the secret
PATCH  /api/admin/projects/:pid/webhooks/:id           { name?, url?, events?, enabled? }
DELETE /api/admin/projects/:pid/webhooks/:id
POST   /api/admin/projects/:pid/webhooks/:id/test      send a test payload
GET    /api/admin/projects/:pid/webhooks/:id/deliveries?limit=20   recent logs (default 20, maximum 100)
```

---

## 7. Usage Statistics (Admin)

`GET /api/admin/projects/:pid/stats` with an admin token:

```json
{
  "today": { "date": "2026-09-16", "requests": 6, "bytesIn": 0, "bytesOut": 2576 },
  "days": [ { "date": "2026-09-03", "requests": 0, "bytesIn": 0, "bytesOut": 0 } ],
  "totals": { "requests": 6, "bytesIn": 0, "bytesOut": 2576 }
}
```

* `days` covers the last 14 days (UTC), with zeros for days without traffic.
* Counted: every request that carries the project ID in its path: `/api/p/:pid/...`, `/api/admin/projects/:pid/...` and `/api/files/:pid/...`. The `/stats` endpoint itself is not counted.
* Summary for several projects at once: `GET /api/admin/stats/projects?ids=a,b,c` (up to 200 IDs).

---

## 8. Storage Backend (Local Disk or S3)

By default, files are stored on local disk (`STORAGE_DIR`). An S3-compatible backend can be enabled from the dashboard (**Settings**), through the Admin API or with environment variables. Configuration set through the Admin API takes precedence over environment variables.

```text
GET    /api/admin/settings/storage        active backend
PUT    /api/admin/settings/storage        set the configuration (local or s3)
POST   /api/admin/settings/storage/test   test the connection
DELETE /api/admin/settings/storage        revert to local disk
```

Cloudflare R2 example:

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

Objects are stored as `<bucket>/<S3_PREFIX>/<projectId>/<recordId>_<filename>` (the prefix is optional).

---

## 9. Scheduled Backups

Backups are created with `VACUUM INTO`: the result is a complete SQLite file you can open directly. The restore procedure is in [Backup & Restore](./backup-restore.md).

```text
GET    /api/admin/projects/:pid/backup/config     { schedule, retention }
PUT    /api/admin/projects/:pid/backup/config     { schedule: "daily" | "weekly" | "off", retention: 1-30 }
DELETE /api/admin/projects/:pid/backup/config     revert to the default (off, 7)
POST   /api/admin/projects/:pid/backup/run        run a manual backup now
GET    /api/admin/projects/:pid/backup/list       list backups with metadata
GET    /api/admin/projects/:pid/backup/download/:filename   download a .db file
```

```bash
curl -X PUT http://localhost:5100/api/admin/projects/:pid/backup/config \
  -H "Authorization: Bearer <adminToken>" \
  -H "Content-Type: application/json" \
  -d '{"schedule": "daily", "retention": 7}'
```

File layout in `BACKUP_DIR`:

```text
<BACKUP_DIR>/<projectId>/
  2026-09-17T10-30-00-000Z.db     backup file (SQLite)
  2026-09-17T10-30-00-000Z.json   metadata (size, duration, record counts)
```

---

## 10. CLI

```bash
cd server && npm run cli -- <command>
```

| Command | Description |
|---|---|
| `login <email>` | Sign in as admin (the password is prompted interactively) and store the token. |
| `logout` | Clear the stored state. |
| `whoami` | Show the identity and the active project. |
| `use <projectId>` | Set the active project. |
| `projects [list\|create <name>\|delete <id>]` | Manage projects. |
| `collections [list\|schema <name>]` | List collections or show one collection's schema. |
| `records list <collection> [--filter --page --perPage]` | List records. |
| `records create <collection> '<json>'` | Create a record. |
| `records delete <collection> <id>` | Delete a record. |
| `functions [list\|run <name> [json]]` | List or run functions. |
| `users [list] [--page]` | List end users (verification and MFA status). |
| `webhooks [list]` | List webhooks. |
| `reset-admin-password --email <email> [--password <new>]` | Reset an admin password offline (requires access to the server's filesystem). |

Global options: `--url <host>` (default `http://localhost:5100`, remembered) and `--pid <id>` (overrides the active project). State is stored in `~/.baseforge/cli.json`.

---

## 11. Error Format

Every error uses the same JSON shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Field 'email' is required"
  }
}
```

| Status | When |
|---|---|
| `400 Bad Request` | Invalid body or parameters, failed schema validation. |
| `401 Unauthorized` | Invalid or expired token, or a disabled account. |
| `403 Forbidden` | Rejected by API Rules on create, update or delete; disabled account at sign-in. |
| `404 Not Found` | Project, collection or record does not exist, including records that fail `viewRule`. |
| `409 Conflict` | A unique value is already taken, or a custom ID already exists. |
| `412 Precondition Failed` | The record changed since the version sent in `If-Match` (`VERSION_CONFLICT`). |
| `429 Too Many Requests` | Rate limit exceeded. |

---

## Removed Endpoints

Sign-in through auth collections was removed in the auth consolidation (2026-09-19) and now returns `404`. Use the platform auth endpoints instead:

| Old | Replacement |
|---|---|
| `POST /api/p/:pid/collections/:name/auth-with-password` | `POST /api/p/:pid/auth/login` |
| `POST /api/p/:pid/collections/:name/auth-refresh` | `POST /api/p/:pid/auth/refresh` |
| `POST /api/p/:pid/collections/:name/auth-logout` | `POST /api/p/:pid/auth/logout` |
