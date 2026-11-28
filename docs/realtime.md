# Realtime Subscriptions (SSE)

BaseForge mengirim perubahan data secara live melalui **Server-Sent Events (SSE)**. SSE berjalan di atas HTTP biasa, didukung semua browser lewat `EventSource`, ramah proxy, dan reconnect otomatis saat koneksi terputus.

---

## Cara Kerja

1. Klien membuka stream `GET /api/p/:pid/realtime`.
2. Server mengirim event `PB_CONNECT` berisi `clientId`.
3. Klien mendaftarkan topik lewat `POST /api/p/:pid/realtime`.
4. Setiap create, update, atau delete pada collection yang dipantau dikirim ke klien sebagai event.

**Keamanan:** server mengevaluasi `listRule` collection **saat event dipublikasikan**. Pelanggan hanya menerima event untuk record yang boleh mereka lihat — termasuk event delete, yang dievaluasi terhadap snapshot record sebelum dihapus.

---

## Endpoint

### Membuka stream

`GET /api/p/:pid/realtime`

* Token opsional, lewat header `Authorization: Bearer <accessToken>` atau query `?token=<accessToken>` (API `EventSource` di browser tidak dapat mengirim header).
* Tanpa token, koneksi bersifat anonim dan hanya menerima event dari collection yang rule-nya mengizinkan anonim.
* Token tidak valid, kedaluwarsa, atau milik akun nonaktif dibalas `401`.
* Saat access token kedaluwarsa, server menutup stream. Klien perlu refresh token lalu menyambung ulang (SDK melakukannya otomatis).
* Server mengirim komentar `: ping` setiap 30 detik agar koneksi tidak diputus proxy.

### Mengatur langganan

`POST /api/p/:pid/realtime`

```json
{
  "clientId": "cl_xyz123",
  "subscriptions": ["posts/*", "chats/rec_456"]
}
```

* **Semantik replace:** seluruh langganan klien diganti dengan daftar yang dikirim. Aman dipanggil ulang setelah reconnect; array kosong berarti berhenti berlangganan semuanya.
* Header `Authorization` opsional. Bila disertakan dan valid, autentikasi koneksi SSE ditingkatkan ke pengguna tersebut; token tidak valid dibalas `401`.
* Maksimal 100 topik. `clientId` yang belum terhubung dibalas `404`.

Format topik:

| Topik | Arti |
|---|---|
| `<collection>` atau `<collection>/*` | Semua perubahan pada collection. |
| `<collection>/<recordId>` | Hanya perubahan pada satu record. |

### Endpoint tambahan

| Endpoint | Keterangan |
|---|---|
| `POST /api/p/:pid/realtime/subscribe` | Menambah satu langganan secara bertahap: `{ clientId, collection, filter? }`. Mengembalikan `subId` dan memicu event `PB_SUBSCRIBE`. |
| `POST /api/p/:pid/realtime/unsubscribe` | Menghapus satu langganan: `{ clientId, subId }`. |
| `GET /api/p/:pid/realtime/stats` | Statistik koneksi project. Butuh token admin. |

---

## Event

| Event | Data |
|---|---|
| `PB_CONNECT` | `{ "clientId": "cl_..." }` |
| `PB_SUBSCRIBE` | `{ "tokenId": "...", "collection": "..." }` — hanya untuk endpoint `/subscribe`. |
| `PB_CREATE` | `{ "collection": "posts", "action": "create", "record": { ... } }` |
| `PB_UPDATE` | `{ "collection": "posts", "action": "update", "record": { ... } }` |
| `PB_DELETE` | `{ "collection": "posts", "action": "delete", "record": { ... } }` — `record` berisi snapshot lengkap sebelum dihapus. |

---

## Contoh (JavaScript, tanpa SDK)

```javascript
const PID = 'q9tylwaruigffwr';
const BASE_URL = 'http://localhost:5100';

// Token dikirim lewat query karena EventSource tidak mendukung header.
const sse = new EventSource(`${BASE_URL}/api/p/${PID}/realtime?token=${accessToken}`);

sse.addEventListener('PB_CONNECT', async (e) => {
  const { clientId } = JSON.parse(e.data);

  await fetch(`${BASE_URL}/api/p/${PID}/realtime`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + accessToken,
    },
    body: JSON.stringify({ clientId, subscriptions: ['messages/*'] }),
  });
});

for (const type of ['PB_CREATE', 'PB_UPDATE', 'PB_DELETE']) {
  sse.addEventListener(type, (e) => {
    const { collection, action, record } = JSON.parse(e.data);
    console.log(collection, action, record.id);
  });
}

sse.onerror = () => {
  // EventSource menyambung ulang otomatis. Setelah tersambung, PB_CONNECT
  // dikirim lagi dengan clientId baru, dan handler di atas mendaftarkan ulang topik.
};
```

Dengan SDK, reconnect, pendaftaran ulang topik, dan refresh token ditangani otomatis:

```ts
const unsubscribe = await bf.realtime.subscribe('messages/*', (event) => {
  console.log(event.action, event.record);
});
```
