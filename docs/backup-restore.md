# Backup & Restore

BaseForge membuat backup dengan **`VACUUM INTO`**: hasilnya adalah file SQLite utuh yang dapat dibuka langsung, bukan dump teks. Restore berarti mengganti file `data.db` project dengan file backup, bukan menjalankan ulang SQL.

---

## Membuat Backup

* **Manual:** tombol **Backup Now** pada kartu **Backups** di halaman Overview project, atau `POST /api/admin/projects/:pid/backup/run`.
* **Terjadwal:** pilih **Daily** atau **Weekly** beserta jumlah retensi (1–30) di kartu yang sama, atau lewat `PUT /api/admin/projects/:pid/backup/config`. Backup terlama dihapus otomatis saat retensi terlampaui.

File backup tersimpan di `<BACKUP_DIR>/<projectId>/<timestamp>.db`, disertai file metadata `.json`. Default `BACKUP_DIR` adalah `./data/backups` relatif terhadap working directory server. Gunakan `GET .../backup/list` dan `GET .../backup/download/:filename` untuk melihat dan mengunduhnya. Daftar endpoint lengkap ada di [REST API Reference](./api-reference.md#9-backup-terjadwal).

Backup per project hanya mencakup database project. File upload (`STORAGE_DIR`) dan `platform.db` (akun admin dan daftar project) perlu dicadangkan terpisah — lihat [Production Deployment](./deployment.md#6-backup-dan-pindah-server).

> **Prinsip:** backup yang belum pernah dicoba dipulihkan belum dapat dianggap backup. Lakukan latihan restore (di bawah) secara berkala.

---

## Prosedur Restore

Restore **mengganti seluruh database project**; data yang ditulis setelah backup dibuat akan hilang. Contoh di bawah memakai service systemd `baseforge-server` dan path instalasi `~/WekanzBaseForge` dari panduan deployment — sesuaikan dengan instalasi Anda.

1. **Hentikan server** — file SQLite tidak boleh ditulis saat diganti:

   ```bash
   systemctl --user stop baseforge-server
   ```

2. **Simpan salinan database saat ini**, untuk berjaga-jaga bila restore keliru:

   ```bash
   cp ~/WekanzBaseForge/data/projects/<projectId>/data.db \
      ~/WekanzBaseForge/data/projects/<projectId>/data.db.before-restore
   ```

3. **Salin file backup menggantikan `data.db`:**

   ```bash
   cp <BACKUP_DIR>/<projectId>/<timestamp>.db \
      ~/WekanzBaseForge/data/projects/<projectId>/data.db
   ```

4. **Hapus file WAL dan SHM** yang tersisa, agar tidak ada state transaksi lama:

   ```bash
   rm -f ~/WekanzBaseForge/data/projects/<projectId>/data.db-wal \
         ~/WekanzBaseForge/data/projects/<projectId>/data.db-shm
   ```

5. **Jalankan server dan verifikasi:**

   ```bash
   systemctl --user start baseforge-server
   curl https://<domain-anda>/api/health
   ```

   Lalu login ke dashboard dan periksa jumlah record pada collection utama.

6. Bila semuanya benar, hapus `data.db.before-restore`. Bila keliru, kembalikan file tersebut dengan langkah yang sama.

---

## Latihan Restore

Uji restore secara berkala, jangan menunggu sampai benar-benar dibutuhkan:

1. Buat backup (`POST .../backup/run`).
2. Salin file backup ke lokasi sementara, buka dengan SQLite (mis. `sqlite3` CLI atau DB Browser for SQLite), lalu baca jumlah record dan satu record penanda.
3. Bandingkan dengan database aktif.

Langkah 2 juga diuji otomatis oleh `server/tests/ops-1-2-3-hardening.test.ts` (backup, pulihkan ke database baru, data utuh). Bila latihan ini gagal, perbaiki proses backup sebelum benar-benar dibutuhkan.
