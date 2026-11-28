# Backup & Restore

BaseForge creates backups with **`VACUUM INTO`**: the result is a complete SQLite file you can open directly, not a text dump. Restoring means replacing a project's `data.db` file with the backup file, not replaying SQL.

---

## Creating Backups

* **Manual:** the **Backup Now** button on the **Backups** card of a project's Overview page, or `POST /api/admin/projects/:pid/backup/run`.
* **Scheduled:** choose **Daily** or **Weekly** and a retention count (1–30) on the same card, or use `PUT /api/admin/projects/:pid/backup/config`. The oldest backups are deleted automatically once the retention count is exceeded.

Backup files are written to `<BACKUP_DIR>/<projectId>/<timestamp>.db`, together with a `.json` metadata file. `BACKUP_DIR` defaults to `<DATA_DIR>/backups`. Use `GET .../backup/list` and `GET .../backup/download/:filename` to list and download them. The full endpoint list is in the [REST API Reference](./api-reference.md#9-scheduled-backups).

A project backup only covers the project database. Uploaded files (`STORAGE_DIR`, default `<DATA_DIR>/storage`) and `platform.db` (admin accounts and the project list) must be backed up separately; see [Production Deployment](./deployment.md#6-backups-and-server-migration).

> **Principle:** a backup that has never been restored cannot be trusted yet. Run the restore drill below regularly.

---

## Restore Procedure

A restore **replaces the entire project database**; anything written after the backup was taken is lost. The examples use the `baseforge-server` systemd service from the deployment guide, and `<DATA_DIR>` stands for your data folder (for example `/home/ubuntu/baseforge-data`). Adjust them to your installation.

1. **Stop the server**, because the SQLite file must not be written while it is replaced:

   ```bash
   systemctl --user stop baseforge-server
   ```

2. **Keep a copy of the current database**, in case the restore goes wrong:

   ```bash
   cp <DATA_DIR>/projects/<projectId>/data.db \
      <DATA_DIR>/projects/<projectId>/data.db.before-restore
   ```

3. **Copy the backup file over `data.db`:**

   ```bash
   cp <BACKUP_DIR>/<projectId>/<timestamp>.db \
      <DATA_DIR>/projects/<projectId>/data.db
   ```

4. **Delete any leftover WAL and SHM files**, so no stale transaction state remains:

   ```bash
   rm -f <DATA_DIR>/projects/<projectId>/data.db-wal \
         <DATA_DIR>/projects/<projectId>/data.db-shm
   ```

5. **Start the server and verify:**

   ```bash
   systemctl --user start baseforge-server
   curl https://<your-domain>/api/health
   ```

   Then sign in to the dashboard and check the record counts of your main collections.

6. If everything is correct, delete `data.db.before-restore`. If not, put that file back using the same steps.

---

## Restore Drill

Test restores regularly instead of waiting until you need one:

1. Create a backup (`POST .../backup/run`).
2. Copy the backup file to a temporary location, open it with SQLite (for example the `sqlite3` CLI or DB Browser for SQLite), and read the record count and one known record.
3. Compare the results with the live database.

Step 2 is also covered by an automated test, `server/tests/ops-1-2-3-hardening.test.ts` (back up, restore into a new database, data intact). If the drill fails, fix the backup process before you actually need it.
