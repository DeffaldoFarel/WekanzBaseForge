# Ops-24 — Kunci API pribadi: akses atas nama satu user

**Tanggal:** 2026-12-25

## Masalah

Skrip dan agen AI yang bekerja atas nama seseorang hanya punya dua pilihan:
memegang sesi login (umur 15 menit, refresh token sekali pakai), atau memakai
API key project (M26) yang melewati semua API Rules. Dengan pilihan kedua, satu
kesalahan filter di integrasi membuka data semua user.

## Solusi

User membuat kunci `bfp_…` untuk dirinya sendiri. Request dengan kunci itu
diperlakukan sama seperti user yang login, jadi API Rules tetap dievaluasi.

## Keputusan desain

- **Tabel terpisah dengan awalan sendiri.** Kode versi lama mengenali semua isi
  `_api_keys` sebagai kunci service. Bila kunci pribadi disimpan di sana lalu
  server di-rollback, kunci itu berubah menjadi kunci penuh. Dengan tabel dan
  awalan sendiri, versi lama hanya menjawab `401`.
- **Didaftarkan per route, bukan di `verifyProjectUserToken`.** Fungsi itu juga
  dipakai ganti password, MFA, function, dan realtime, yang tidak mengenal scope.
- **Butuh password saat dibuat.** Access token curian berumur 15 menit; kunci tidak.
- **Semua kunci dicabut saat password berubah**, supaya orang yang pernah tahu
  password lama tidak menyisakan pintu belakang.

## Belum dicakup

- Akun OAuth tanpa password belum bisa membuat kunci (sama seperti Ops-22).
- Kunci tidak berlaku di function dan realtime, dan belum punya tanggal kedaluwarsa.
- SDK Kotlin dan dashboard admin belum menampilkannya.
