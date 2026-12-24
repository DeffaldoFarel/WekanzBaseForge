# Ops-21 — Cek versi saat update (`If-Match`): mencegah lost update

**Tanggal:** 2026-12-24

## Masalah

`PATCH` record selalu menimpa: satu halaman terbuka di dua tab, tab lama
menyimpan belakangan, dan tulisan dari tab pertama hilang tanpa pesan apa pun.

## Solusi

Klien mengirim nilai `updated` yang terakhir dibaca di header `If-Match`.
Kalau record sudah berubah, server menjawab `412 VERSION_CONFLICT` dan tidak
menulis apa pun. Tanpa header, perilaku lama tidak berubah.

## Keputusan desain

- **Pakai `updated`, bukan kolom versi baru.** Semua collection sudah punya, jadi
  tidak perlu migrasi. Syaratnya `updated` harus selalu berubah: dua update dalam
  milidetik yang sama dulu menghasilkan nilai kembar, sekarang nilainya dinaikkan 1 ms.
- **Pengecekan di dalam write lock**, menyatu dengan `UPDATE`. Pengecekan di route
  hanya untuk menolak lebih awal sebelum file multipart ditulis ke disk.
- **Izin dicek lebih dulu**, sehingga bukan pemilik tetap mendapat `403`.
- **Header yang tidak valid ditolak `400`.** Mengabaikannya membuat klien mengira
  terlindungi padahal tidak.

## Belum dicakup

- `$db.update()` di functions dan SDK Kotlin belum punya opsi ini.
- Server versi lama mengabaikan header ini: perbarui server sebelum klien.
