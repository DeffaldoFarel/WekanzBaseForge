# API Rules (Row-Level Security)

API Rules adalah kontrol akses per collection. Setiap request dari end-user atau anonim dievaluasi terhadap rule collection di server; aplikasi klien tidak dapat melewatinya. Token admin dan API key project **melewati** rules.

---

## Lima Rule per Collection

| Rule | Operasi | Dievaluasi terhadap |
|---|---|---|
| `listRule` | `GET .../records`, agregasi, vector search, event realtime | Setiap baris; digabungkan ke query SQL sebagai kondisi `WHERE`. |
| `viewRule` | `GET .../records/:id`, akses file record | Record yang diminta. |
| `createRule` | `POST .../records` (termasuk batch) | **Data yang dikirim** di body request. |
| `updateRule` | `PATCH .../records/:id` | Record yang **sudah ada** (sebelum diubah). |
| `deleteRule` | `DELETE .../records/:id` | Record yang akan dihapus. |

---

## Tiga Bentuk Nilai Rule

### `null` — khusus admin

Hanya admin dan API key yang dapat mengakses. Ini nilai default saat collection dibuat. Untuk end-user dan anonim:

* list mengembalikan daftar kosong;
* view dibalas `404`;
* create, update, dan delete dibalas `403 FORBIDDEN`.

### `""` (string kosong) — publik

Siapa pun, termasuk pemanggil anonim, diizinkan. Cocok untuk `listRule` dan `viewRule` pada konten publik seperti artikel atau katalog produk.

### Ekspresi — bersyarat

Operasi diizinkan bila ekspresi bernilai benar. Ekspresi memakai [sintaks filter](./api-reference.md#3-sintaks-filter) yang sama dengan parameter `filter`, ditambah variabel `@request.auth.*`.

---

## Variabel Konteks

| Variabel | Nilai |
|---|---|
| `@request.auth.id` | ID pengguna yang login (klaim `sub` pada access token). |
| `@request.auth.email` | Email pengguna yang login. |

Aturan penting:

* **Pemanggil anonim:** setiap kondisi yang merujuk `@request.auth.*` bernilai **salah**. Karena itu `@request.auth.id != ""` adalah cara yang benar untuk mewajibkan login, dan `status = "published" || user = @request.auth.id` tetap meloloskan record publik bagi anonim.
* **Nama field tanpa prefiks** merujuk ke record (atau, pada `createRule`, ke data yang dikirim). Tidak ada variabel `@request.data.*`; referensi `@request` lain selain `@request.auth.*` selalu bernilai salah.

---

## Contoh

### Catatan pribadi (hanya pemilik)

Collection `notes` memiliki field `user` yang menyimpan ID pemilik.

| Rule | Ekspresi |
|---|---|
| `listRule` | `user = @request.auth.id` |
| `viewRule` | `user = @request.auth.id` |
| `createRule` | `@request.auth.id != "" && user = @request.auth.id` |
| `updateRule` | `user = @request.auth.id` |
| `deleteRule` | `user = @request.auth.id` |

`createRule` di atas memastikan pengguna hanya dapat membuat catatan atas namanya sendiri.

### Forum atau komentar

| Rule | Ekspresi |
|---|---|
| `listRule`, `viewRule` | `""` (semua orang dapat membaca) |
| `createRule` | `@request.auth.id != ""` (wajib login) |
| `updateRule`, `deleteRule` | `author = @request.auth.id` (hanya penulis) |

### Draft dan published

```text
listRule: status = "published" || author = @request.auth.id
```

Pengunjung hanya melihat artikel yang sudah terbit, sedangkan penulis tetap melihat draft miliknya.

---

## Batasan yang Perlu Diketahui

* **`updateRule` memeriksa record lama, bukan nilai baru.** Dengan `updateRule: user = @request.auth.id`, pemilik dapat mengubah field `user` menjadi ID orang lain. Bila field kepemilikan tidak boleh berubah, jangan izinkan update langsung oleh klien untuk field tersebut — misalnya lakukan perubahan lewat function dengan `$db`, atau pisahkan data kepemilikan ke collection lain.
* **Realtime** memakai `listRule` saat event dipublikasikan, sehingga pelanggan hanya menerima event untuk record yang boleh mereka lihat.
* **Index otomatis:** kolom yang dirujuk rule mendapat index `idx_<collection>_<field>_rule`, karena rule kepemilikan menjadi `WHERE <field> = ?` pada setiap pembacaan.

---

## Mengatur Rules

### Dari dashboard

1. Buka project, lalu menu **Database**.
2. Pilih collection, lalu tab **API Rules**.
3. Untuk setiap rule, ketik ekspresinya, atau gunakan tombol **Lock (null)** untuk khusus admin dan **Public ("")** untuk publik. Label status menunjukkan mode aktif: *Admin Only*, *Public*, atau *Custom Rule*.

### Dari Admin API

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

Rule yang tidak dikirim tetap seperti semula. Lihat [Admin API](./admin-api.md) untuk aturan body saat membuat collection.
