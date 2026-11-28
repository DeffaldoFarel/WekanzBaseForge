# Storage & Files

BaseForge menyediakan dua cara menyimpan file, dengan tujuan berbeda. Memilih yang tepat
menghindarkan kebingungan di kemudian hari.

| | **Record File** | **Bucket File** |
|---|---|---|
| Terikat pada | sebuah **record** (field type `file`) | tidak terikat apa pun (**decoupled**) |
| Dapatkan URL lewat | `getUrl(collection, recordId, filename)` | `getBucketUrl(fileId)` |
| Khas dipakai untuk | avatar record, lampiran per-baris | lampiran editor/notes, aset aplikasi |
| Dibuat lewat | upload saat create/update record | `POST /storage/upload` |

---

## 1. Record File (file ter-attach ke record)

Sudah didokumentasikan di
[REST API Reference — File](api-reference.md#4-file). Ringkasnya:

```bash
# Upload saat membuat record (multipart)
curl -X POST $BASE/api/p/:pid/collections/posts/records \
  -H "Authorization: Bearer $TOKEN" \
  -F "title=Halo" \
  -F "cover=@foto.jpg"

# URL view-nya
GET $BASE/api/files/:pid/posts/:recordId/foto.jpg
```

* Field harus bertipe `file`. Opsi field `maxSize` (byte) dan `mimeTypes` membatasi ukuran dan jenis file; batas mutlak server adalah 100 MB per file.
* Untuk file gambar, tambahkan `?thumb=100x100` untuk thumbnail (lihat [format thumbnail](api-reference.md#thumbnail-gambar-thumbwxh)).
* Akses URL file mengikuti `viewRule` collection.
* Saat record dihapus, file-nya ikut dihapus.

---

## 2. Bucket File (decoupled storage)

> Satu bucket per project, tidak perlu dibuat dulu. File punya `fileId` sendiri
> dan bisa dipakai di mana saja — inilah yang dipakai dashboard untuk lampiran notes.

### Upload

`POST /api/p/:pid/storage/upload` — **multipart/form-data**, field `file`
(opsional field `fileId` untuk ID deterministik, mis. saat migrasi).

```bash
curl -X POST $BASE/api/p/:pid/storage/upload \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@dokumen.pdf" \
  -F "fileId=opsional-custom-id"
```

Respons (201):

```json
{
  "fileId": "a1b2c3…",
  "filename": "dokumen.pdf",
  "contentType": "application/pdf",
  "size": 152300,
  "url": "https://baseforge.example.com/api/files/:pid/bucket/a1b2c3…"
}
```

### Mengakses file

```
GET /api/files/:pid/bucket/:fileId
```

URL ini yang disimpan di konten (mis. field `gambar` pada notes) — bukan URL bertoken,
jadi aman ditulis langsung ke record/HTML.

### List file milik user yang login

```
GET /api/p/:pid/storage/bucket
Authorization: Bearer <token user>
```

```json
{ "files": [ { "fileId": "…", "filename": "…", "contentType": "…", "size": 0, "uploadedAt": "…", "uploadedBy": "uid" } ] }
```

### Hapus

```
DELETE /api/p/:pid/storage/bucket/:fileId
```

End-user hanya dapat menghapus file miliknya sendiri. Admin dapat menghapus file mana pun lewat `DELETE /api/admin/projects/:pid/storage/bucket/:fileId`.

---

## Autentikasi dan Batasan

- **Upload, list, dan delete** bucket membutuhkan token end-user (Bearer) atau API key. Dengan token end-user, list hanya menampilkan file milik pengguna itu; dengan API key, list menampilkan hingga 100 file terbaru project.
- Upload ulang dengan `fileId` yang sama menimpa file tersebut, tetapi end-user tidak dapat menimpa file milik pengguna lain (`403`).
- **File record** (`/api/files/:pid/:collection/...`) mengikuti `viewRule` collection. **File bucket** dapat dibuka siapa pun yang mengetahui URL-nya — perlakukan URL bucket sebagai rahasia ringan, seperti link "siapa pun yang memiliki link".
- Batas mutlak 100 MB per file. Admin dapat menetapkan kuota storage per project:
  `GET`/`PUT /api/admin/projects/:pid/storage/quota` dengan body `{ "quotaBytes": 1073741824 }` (`0` = tanpa batas). Upload yang melampaui kuota ditolak.

## SDK

Kedua operasi tersedia di SDK:

```ts
// TypeScript
const res = await bf.files.uploadToBucket(file, "foto.jpg");
const url = bf.files.getBucketUrl(res.fileId);
```

```kotlin
// Kotlin (v0.3.0+)
val res = bf.files.uploadToBucket(bytes, "foto.jpg", "image/jpeg")
val url = bf.files.getBucketUrl(res.fileId) // serahkan ke Coil/Glide
```

---

## Migrasi dari Appwrite / Firebase

Field `fileId` pada upload memungkinkan **ID deterministik** sehingga URL lama bisa
dipetakan 1:1 tanpa mengubah konten yang sudah ada. Pola yang terbukti: pertahankan
`fileId` asal, lalu rewrite hanya host-nya. (Lihat jurnal
[learnings/m69-kotlin-sdk-files](learnings/m69-kotlin-sdk-files.md) untuk pelajaran
penting soal enkripsi storage Appwrite.)
