# Storage & Files

BaseForge offers two ways to store files, each for a different purpose. Picking the right one up front avoids confusion later.

| | **Record File** | **Bucket File** |
|---|---|---|
| Attached to | a **record** (field of type `file`) | nothing (**decoupled**) |
| Get the URL with | `getUrl(collection, recordId, filename)` | `getBucketUrl(fileId)` |
| Typical use | record avatars, per-row attachments | editor or note attachments, app assets |
| Created by | uploading on record create/update | `POST /storage/upload` |

---

## 1. Record Files (attached to a record)

Documented in the [REST API Reference: Files](api-reference.md#4-files). In short:

```bash
# Upload while creating a record (multipart)
curl -X POST $BASE/api/p/:pid/collections/posts/records \
  -H "Authorization: Bearer $TOKEN" \
  -F "title=Hello" \
  -F "cover=@photo.jpg"

# Its view URL
GET $BASE/api/files/:pid/posts/:recordId/photo.jpg
```

* The field must be of type `file`. The `maxSize` (bytes) and `mimeTypes` field options limit file size and type; the server's hard limit is 100 MB per file.
* For images, add `?thumb=100x100` to get a thumbnail (see the [thumbnail format](api-reference.md#image-thumbnails-thumbwxh)).
* Access to the file URL follows the collection's `viewRule`.
* When a record is deleted, its files are deleted too.

---

## 2. Bucket Files (decoupled storage)

> One bucket per project, with nothing to create first. Each file has its own `fileId`
> and can be used anywhere; this is what the dashboard uses for note attachments.

### Upload

`POST /api/p/:pid/storage/upload` with **multipart/form-data**, field `file`
(optional `fileId` field for a deterministic ID, for example during a migration).

```bash
curl -X POST $BASE/api/p/:pid/storage/upload \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@document.pdf" \
  -F "fileId=optional-custom-id"
```

Response (201):

```json
{
  "fileId": "a1b2c3…",
  "filename": "document.pdf",
  "contentType": "application/pdf",
  "size": 152300,
  "url": "https://baseforge.example.com/api/files/:pid/bucket/a1b2c3…"
}
```

### Accessing a file

```
GET /api/files/:pid/bucket/:fileId
```

This is the URL you store in content (for example an image field in a note). It carries no token,
so it is safe to write directly into a record or HTML.

### Listing the signed-in user's files

```
GET /api/p/:pid/storage/bucket
Authorization: Bearer <user token>
```

```json
{ "files": [ { "fileId": "…", "filename": "…", "contentType": "…", "size": 0, "uploadedAt": "…", "uploadedBy": "uid" } ] }
```

### Delete

```
DELETE /api/p/:pid/storage/bucket/:fileId
```

End users can only delete their own files. Admins can delete any file with `DELETE /api/admin/projects/:pid/storage/bucket/:fileId`.

---

## Authentication and Limits

- **Upload, list and delete** on the bucket require an end-user token (Bearer) or an API key. With an end-user token, the list only shows that user's files; with an API key, it shows up to the 100 most recent files in the project.
- Uploading again with the same `fileId` overwrites that file, but an end user cannot overwrite another user's file (`403`).
- **Record files** (`/api/files/:pid/:collection/...`) follow the collection's `viewRule`. **Bucket files** can be opened by anyone who knows the URL, so treat bucket URLs as lightly secret, like "anyone with the link" sharing.
- Hard limit of 100 MB per file. Admins can set a per-project storage quota:
  `GET`/`PUT /api/admin/projects/:pid/storage/quota` with the body `{ "quotaBytes": 1073741824 }` (`0` = unlimited). Uploads that would exceed the quota are rejected.

## SDK

Both operations are available in the SDKs:

```ts
// TypeScript
const res = await bf.files.uploadToBucket(file, "photo.jpg");
const url = bf.files.getBucketUrl(res.fileId);
```

```kotlin
// Kotlin (v0.3.0+)
val res = bf.files.uploadToBucket(bytes, "photo.jpg", "image/jpeg")
val url = bf.files.getBucketUrl(res.fileId) // hand it to Coil/Glide
```

---

## Migrating from Appwrite / Firebase

The `fileId` field on upload allows **deterministic IDs**, so old URLs can be mapped
one-to-one without changing existing content: keep the original `fileId` when re-uploading
each file, then replace only the host part of the stored URLs.
