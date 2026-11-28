# Serverless Functions & Triggers

BaseForge functions run in a **V8 isolate (`isolated-vm`)** sandbox. Unlike `node:vm`, which shares its heap with the host, `isolated-vm` fully isolates memory: function code has no access to the operating system, the filesystem, `process` or `require`, and is bounded by a memory quota and an execution time limit (see [Execution Limits](#execution-limits-timeoutms-and-memorymb)).

---

## Three Ways to Run a Function

### 1. Callable (over HTTP)

`POST /api/p/:pid/functions/:name/execute`

```json
{
  "body": { "valueA": 10, "valueB": 25 },
  "query": { "mode": "preview" }
}
```

Inside the function, these values are available as `req.body` and `req.query`; `req.auth` holds the signed-in user (or `null` for anonymous callers).

`200 OK` response:

```json
{
  "result": { "total": 35 },
  "logs": ["[log] [\"computing:\", 10, 25]"]
}
```

* A function that throws returns `400 FUNCTION_ERROR` together with its `logs`.
* A disabled function returns `403`.
* Rate limit: 30 calls per minute per IP per project.
* A function with database access (`dbAccess: true`) **cannot** be called by end users unless it is explicitly marked `callable: true`, because `$db` runs without API Rules.
* `logs` are returned to the caller. Do not print sensitive data with `console.log`.

Admins can run a function with `POST /api/admin/projects/:pid/functions/:name/execute`; the admin response also includes `durationMs` and `memoryMb`.

---

### 2. Database trigger

The function runs automatically after a create, update or delete on a given collection. Context inside the function:

| Property | Contents |
|---|---|
| `req.action` | `"create"`, `"update"` or `"delete"`. |
| `req.collection` | Collection name. |
| `req.record` | The record after the operation. For delete: the full snapshot before deletion. |
| `req.previous` | The record before an update; `null` for create and delete. |

Triggers are *fire-and-forget*: if a trigger fails or times out, the database operation is still saved and the server is unaffected. Errors are recorded in the execution history.

---

### 3. Scheduled (cron)

The function runs periodically using 5-field cron syntax:

```text
┌───────────── minute (0 - 59)
│ ┌───────────── hour (0 - 23)
│ │ ┌───────────── day of month (1 - 31)
│ │ │ ┌───────────── month (1 - 12)
│ │ │ │ ┌───────────── day of week (0 - 6, 0 = Sunday)
│ │ │ │ │
* * * * *
```

| Schedule | Meaning |
|---|---|
| `*/15 * * * *` | Every 15 minutes. |
| `0 0 * * *` | Every day at midnight. |
| `0 9 * * 1-5` | 09:00 every weekday (Monday–Friday). |

* **Time zone:** the schedule is evaluated in the function's IANA time zone (the `timezone` field, for example `Asia/Jakarta`). The default is `UTC`.
* **Days:** when both day-of-month **and** day-of-week are restricted, the function runs when **either** matches (standard cron behavior). For example, `0 0 1 * 1` runs on the 1st of every month and on every Monday.
* **No double runs:** the scheduler records the last minute each function ran, so a function never runs twice in the same minute.
* Inside the function, `req` is `{ scheduled: true, time: "<ISO timestamp>" }`.

---

## Writing Function Code

Function code is plain JavaScript. It has access to the global `req` variable and can return any JSON-serializable value.

### Example 1: Discount validation (callable)

```javascript
const code = req.body.code;
const cartTotal = req.body.total;

if (code === "SAVE10" && cartTotal >= 100000) {
  const discount = cartTotal * 0.1;
  console.log("Discount applied:", discount);
  return {
    success: true,
    discount,
    finalTotal: cartTotal - discount
  };
}

return {
  success: false,
  discount: 0,
  finalTotal: cartTotal
};
```

### Example 2: New order notification (database trigger)

The function is attached as a trigger on the `orders` collection for the `create` action:

```javascript
console.log("New order received with ID:", req.record.id);
console.log("Customer:", req.record.customer_name);
console.log("Total:", req.record.grand_total);

// Compute or format data here
return {
  status: "notified",
  orderId: req.record.id
};
```

---

## Outbound HTTP: `$http.send`

Functions can call external APIs (Stripe, messaging APIs and so on) through
`$http.send`. It is **async, returns a Promise, and only works when an admin has
filled in the function's Allowed HTTP Hosts** (fail-safe: empty means
no network access).

```javascript
// async/await is fully supported
const res = await $http.send({
  url: "https://api.stripe.com/v1/charges",
  method: "POST",
  headers: { "Authorization": "Bearer " + $env.STRIPE_KEY },
  body: JSON.stringify({ amount: 1000, currency: "usd" }),
  timeout: 5000,            // optional, default 10s (max 30s)
});

// res = { status, headers, body, truncated }
return {
  httpStatus: res.status,
  charge: res.json(),       // helper: parse the body as JSON
};
```

### Security rules (4 layers)

| Layer | Behavior |
|---|---|
| **Allowlist** | The host must be listed in the function's *Allowed HTTP Hosts*. `api.stripe.com` matches only that host; `*.github.com` is a subdomain wildcard; `*` allows every **public** host. |
| **SSRF guard** | Loopback, private and link-local IPs (including the `169.254.169.254` cloud metadata address) are always blocked unless that host is listed **literally** in the allowlist (an explicit opt-in for internal hosts). DNS is resolved and every IP is checked. |
| **Redirects** | Followed for at most 3 hops, and **every hop is validated again** (allowed host → disallowed host = blocked). |
| **Budget** | Per-request timeout (AbortController), response body capped at **1 MB** (`truncated` flag), request body capped at 256 KB, methods limited to GET/POST/PUT/PATCH/DELETE/HEAD. |

The function's total time budget (`timeoutMs`) **includes** time spent waiting on `$http`
(wall clock), so a slow request cannot extend the function's lifetime.

---

## Database Access: `$db`

`$db` gives a function **direct, in-process access to the project database**,
without going over the network. The server, SQLite and the function runtime share one
process, so there is no HTTP, no credentials and no network latency.

> By comparison, Supabase Edge Functions treat Postgres as a pooled remote service,
> and Appwrite Functions call Appwrite's own REST API. In BaseForge the call is direct.

`$db` is **off by default**. Turn it on with `dbAccess: true` on the function
(the `db_access` column); existing functions keep their behavior.

```js
// Every method returns a Promise, so use await
const res = await $db.collection('investments').list({
  filter: 'userId = "u1"',   // same filter syntax as the REST API
  sort: '-created',
  page: 1,
  perPage: 500,               // at most 500 per call
});
// → { page, perPage, totalItems, totalPages, items: [...] }

const rec  = await $db.collection('investments').get(id);        // record | null
const made = await $db.collection('investments').create({ instrument: 'BTC' });
const upd  = await $db.collection('investments').update(id, { totalUnits: 42 });
const gone = await $db.collection('investments').delete(id);     // boolean
```

The filter syntax is described in the [REST API Reference](./api-reference.md#3-filter-syntax).

### `$db` runs as admin: API rules do NOT apply

This is **intentional**: a function's job is often to write fields that the rules forbid
clients from writing (aggregates maintained by the backend). As a consequence, code inside a
function is trusted code: `$db` can read and write collections that end users are denied.
That is why access is opt-in per function.

### Security rules (4 gates)

| Gate | Behavior |
|---|---|
| **Opt-in** | `$db` exists only when `dbAccess: true`. Calling it while disabled throws `$db is not enabled for this function`. |
| **No recursion** | `$db` writes from a function **started by a trigger** (depth ≥ 1) do not fire triggers again. Without this: trigger → function → write → trigger → forever. When called from HTTP or cron (depth 0), `$db` writes **do** fire triggers. |
| **Budget** | At most **200** `$db` calls per execution (`maxDbCalls`). The server is a single process, so one function must not monopolize the event loop. |
| **System collections** | Names starting with `_` (`_auth_users`, `_functions`, `_collections`, …) are always rejected, which prevents privilege escalation from the sandbox. |

The function's `timeoutMs` budget still applies in full, so a long `$db` loop
is still stopped by the wall clock.

---

## Secrets: `$env`

Functions that call outside services (Stripe, Twilio, third-party webhooks)
need credentials. Putting them **inside the function code** means they are
stored in plaintext in `_functions.code`, exposed through the Admin API, and cannot
be rotated without changing the code. `$env` separates secrets from code,
like Supabase *project secrets* and Appwrite *environment variables*.

```js
const key = $env.STRIPE_KEY;          // a string, or undefined if not set
if (!$env.STRIPE_KEY) throw new Error('STRIPE_KEY is not set');

const res = await $http.send({
  url: 'https://api.stripe.com/v1/charges',
  method: 'POST',
  headers: { authorization: 'Bearer ' + $env.STRIPE_KEY },
  body: payload,
});
```

Secrets are stored **per function**, **encrypted at rest** (AES-256-GCM, the same scheme
used for the mailer and MFA), decrypted on the host and injected as the
`$env` object. Keys that are not set are `undefined`, following the `process.env` convention.

### Managing secrets (Admin API)

```
PUT    /api/admin/projects/:pid/functions/:name/secrets          { key, value }
GET    /api/admin/projects/:pid/functions/:name/secrets          → [{ key, hasValue: true, updated }]
DELETE /api/admin/projects/:pid/functions/:name/secrets/:key
```

### Rules

| Rule | Behavior |
|---|---|
| **Read-only** | A function **cannot** write back to `$env` (writing throws `$env is read-only`). Rotation only happens through the Admin API, so a compromised function cannot change another function's secrets. |
| **Never exposed** | The Admin API only returns **metadata** (`key`, `hasValue`, `updated`); values never leave through a response. |
| **Per-function isolation** | Function A's secrets are not visible in function B's `$env`. |
| **Limits** | At most **50** secrets per function, keys matching `[A-Z][A-Z0-9_]` (up to 64 characters), values up to **8 KB**. |
| **Owner's responsibility** | Do not `console.log($env.KEY)`: the console bridge captures function logs, so a logged secret ends up in the logs. |

To rotate, `PUT` the same key again with the new value; the function uses the new
value on its next execution **without any code change**.

---

## Module Registry: `$lib`

A function is a single string of code with no `import` or `require`. Domain logic
shared by several functions would otherwise have to be copied into each of them, so
every bug fix would need to be copied several times too. `$lib` moves shared code into
a per-project registry and injects it into the sandbox.

```js
// Module 'domain' in the registry (JavaScript or TypeScript; types are stripped):
//   export function calculateStreak(habit, logs) { ... }

// In the function, link the module (modules: ['domain']) and use it:
const streak = $lib.domain.calculateStreak(habit, logs);
const summary = $lib.billing.computeMonthlyBillSummary(bills);
```

One module can be used by **many functions**, so a domain bug fix happens in
one place. Modules are plain JavaScript (`exports.x = ...` or
`module.exports = ...`) or TypeScript (`export function` + `interface`);
the server's built-in TypeScript compiler strips the types when the module is saved.

### Managing modules (Admin API)

```
PUT    /api/admin/projects/:pid/modules/:name     { code }
GET    /api/admin/projects/:pid/modules           → [{ name, sizeBytes, updated }]
GET    /api/admin/projects/:pid/modules/:name     → { name, code, updated }
DELETE /api/admin/projects/:pid/modules/:name
```

A function links modules through `modules: string[]` when the function is created or updated (POST/PATCH).

### Rules

| Rule | Behavior |
|---|---|
| **Evaluation order** | Modules are evaluated in the order of the `modules` array. Earlier modules can be used by later ones through the already-populated `$lib`. |
| **Limits** | At most **10** modules per function, at most **256 KB** per module, names matching `[a-z][a-z0-9_]`. |
| **One isolate** | Modules run in the same sandbox as the function: they inherit its memory and timeout limits and have no host access. A module can use the calling function's `$db`, `$env` and `$http`. |
| **Validated on save** | Module syntax errors are rejected on `PUT`, not when the function runs. |

---

## Execution Limits: `timeoutMs` and `memoryMb`

Every function has two ceilings that **can be changed per function**:

| Ceiling | Default | Range | Meaning |
|---|---|---|---|
| `timeoutMs` | **2000 ms** | 100 – **120,000 ms** | Total wall-clock budget (including waiting on `$http`). Exceeding it → `timedOut`. |
| `memoryMb` | **32 MB** | 16 – **256 MB** | Isolate heap. Exceeding it → `oom` ("exceeded the N MB memory limit"). |

**Heavy** functions (large aggregations, reports, imports) can be raised explicitly:

```jsonc
// POST /api/admin/projects/:pid/functions  or  PATCH /api/admin/projects/:pid/functions/:name
{ "timeoutMs": 120000, "memoryMb": 256 }
```

The admin execute response and every execution-history entry record the `durationMs` and `memoryMb` actually used, so you can raise the ceilings based on measurements.

### Why the ceilings are tighter than Appwrite or Supabase

Appwrite allows around 15 minutes (a container per invocation) and Supabase 150–400 seconds.
BaseForge allows at most **120 seconds** because its architecture is different: **a single
event loop**. One function stuck for 2 minutes holds up every other request on the
server, so a tighter ceiling protects the other tenants. Functions that need longer
should be split up (or use a schedule with chunking) rather than be given unlimited heap or time.

> Safety note: a function that runs out of memory **does not take the server down**.
> The OOM isolate is disposed of safely and reported as `oom`, not as a
> process crash.

---

## Execution History

Every function execution is recorded in `_function_logs`, whatever started it:
admin invocation (`callable`), public invocation (`public`), database trigger
(`trigger`) and cron (`schedule`). Without this, function results would only exist in
the server's stdout and would be lost on restart.

### Reading the history (Admin API)

```
GET /api/admin/projects/:pid/functions/:name/logs?page&perPage   → one function
GET /api/admin/projects/:pid/logs?page&perPage                   → all functions
```

Each entry contains:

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

### Rules

| Rule | Behavior |
|---|---|
| **Single gate** | Recording happens in `runFunctionCode`, not at each call site, so every caller (current and future) is recorded automatically. |
| **Failure-tolerant** | A logging failure (database locked and so on) **never** fails the execution. Observability does not take priority over the result. |
| **Retention of 200** | Only the 200 most recent executions per function are kept (about 3 months for a daily cron), enough for debugging without bloating backups. |
| **Order** | Newest first (`created DESC`). The `source` column tells a midnight cron run apart from an admin who is testing. |

Clear one function's history:

```
DELETE /api/admin/projects/:pid/functions/:name/logs
```

---

## Managing Functions from the Dashboard

1. Open the project, then **Functions**.
2. Click **New Function**.
3. Enter the name and code, then set the timeout, memory and enabled state.
4. Add a trigger (collection and action) or a cron schedule with its time zone.
5. Use **Run** to execute the function with a test JSON payload and see its result and logs.
