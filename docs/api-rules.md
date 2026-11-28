# API Rules (Row-Level Security)

API Rules are per-collection access controls. Every request from an end user or an anonymous caller is checked against the collection's rules on the server; client applications cannot bypass them. Admin tokens and project API keys **bypass** the rules.

---

## Five Rules per Collection

| Rule | Operations | Evaluated against |
|---|---|---|
| `listRule` | `GET .../records`, aggregates, vector search, realtime events | Every row; merged into the SQL query as a `WHERE` condition. |
| `viewRule` | `GET .../records/:id`, record file access | The requested record. |
| `createRule` | `POST .../records` (including batch) | The **submitted data** in the request body. |
| `updateRule` | `PATCH .../records/:id` | The **existing** record (before the change). |
| `deleteRule` | `DELETE .../records/:id` | The record being deleted. |

---

## Three Kinds of Rule Values

### `null`: admin only

Only admins and API keys have access. This is the default when a collection is created. For end users and anonymous callers:

* list returns an empty list;
* view returns `404`;
* create, update and delete return `403 FORBIDDEN`.

### `""` (empty string): public

Everyone is allowed, including anonymous callers. Suitable for the `listRule` and `viewRule` of public content such as articles or a product catalog.

### Expression: conditional

The operation is allowed when the expression evaluates to true. Expressions use the same [filter syntax](./api-reference.md#3-filter-syntax) as the `filter` parameter, plus the `@request.auth.*` variables.

---

## Context Variables

| Variable | Value |
|---|---|
| `@request.auth.id` | ID of the signed-in user (the `sub` claim of the access token). |
| `@request.auth.email` | Email of the signed-in user. |

Important rules:

* **Anonymous callers:** every condition that references `@request.auth.*` evaluates to **false**. That is why `@request.auth.id != ""` is the correct way to require sign-in, and why `status = "published" || user = @request.auth.id` still lets anonymous callers see published records.
* **Unprefixed field names** refer to the record (or, in `createRule`, to the submitted data). There is no `@request.data.*` variable; any `@request` reference other than `@request.auth.*` always evaluates to false.

---

## Examples

### Private notes (owner only)

The `notes` collection has a `user` field holding the owner's ID.

| Rule | Expression |
|---|---|
| `listRule` | `user = @request.auth.id` |
| `viewRule` | `user = @request.auth.id` |
| `createRule` | `@request.auth.id != "" && user = @request.auth.id` |
| `updateRule` | `user = @request.auth.id` |
| `deleteRule` | `user = @request.auth.id` |

The `createRule` above ensures users can only create notes in their own name.

### Forum or comments

| Rule | Expression |
|---|---|
| `listRule`, `viewRule` | `""` (anyone can read) |
| `createRule` | `@request.auth.id != ""` (sign-in required) |
| `updateRule`, `deleteRule` | `author = @request.auth.id` (author only) |

### Drafts and published content

```text
listRule: status = "published" || author = @request.auth.id
```

Visitors only see published articles, while authors still see their own drafts.

---

## Limitations to Be Aware Of

* **`updateRule` checks the existing record, not the new values.** With `updateRule: user = @request.auth.id`, an owner can change the `user` field to someone else's ID. If ownership must not change, do not let clients update that field directly; for example, make the change through a function using `$db`, or keep ownership data in a separate collection.
* **Realtime** applies `listRule` when an event is published, so subscribers only receive events for records they are allowed to see.
* **Automatic indexes:** columns referenced by a rule get an `idx_<collection>_<field>_rule` index, because an ownership rule becomes `WHERE <field> = ?` on every read.

---

## Managing Rules

### From the dashboard

1. Open the project, then **Database**.
2. Select the collection, then the **API Rules** tab.
3. For each rule, type the expression, or use **Lock (null)** for admin only and **Public ("")** for public access. The status label shows the active mode: *Admin Only*, *Public* or *Custom Rule*.

### From the Admin API

```bash
curl -X PATCH "http://localhost:5100/api/admin/projects/:pid/collections/notes/rules" \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "listRule": "user = @request.auth.id",
    "viewRule": "user = @request.auth.id",
    "createRule": "@request.auth.id != \"\" && user = @request.auth.id",
    "updateRule": "user = @request.auth.id",
    "deleteRule": "user = @request.auth.id"
  }'
```

Rules that are not sent keep their current values. See [Admin API](./admin-api.md) for the body rules when creating a collection.
