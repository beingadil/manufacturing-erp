# DATABASE ARCHITECTURE
**Version:** 2.0.0
**Target Environment:** Electron + SQLite

## 1. Overview
The Manufacturing ERP runs on a **single-file SQLite database** managed in the
Electron main process. The database is a hybrid of two things:

1. **A working data store** — the application's live business data is kept as a
   single JSON blob in the `key_value_store` table (see §3).
2. **A schema contract** — a set of normalized, FK-shaped tables that define
   the database's on-disk shape and are used to validate backups (see §4).

> **Important:** do not assume business rows live in the normalized tables.
> All reads and writes of live data go through the JSON blob described below.

## 2. Process / Layer Model
1. **Presentation Layer:** React + Vite UI.
2. **State Layer:** `useERPStore` (zustand) holds the entire ERP state in memory
   and is the single source of truth the UI reads from.
3. **Business Workflow Engine:** operations orchestrate domain rules (stock
   deductions, double-entry posting, lot/FIFO consumption) before mutating the
   store. See `src/store/crudActions.ts` and `src/lib/business/*`.
4. **Persistence Adapter:** `SQLiteStorageAdapter` (`src/database/sqlite/`) is
   the only thing that touches SQLite. It serializes the store state to a JSON
   blob and reads it back on boot.
5. **Driver Layer:** `BetterSQLite3Adapter` in Electron bridges to the
   `better-sqlite3` driver in the **main process** via IPC. The main process
   (`electron/database.cjs`) owns the connection, pragmas, migrations, and
   backup/restore. `MockSQLiteAdapter` is the browser-mode fallback used in
   tests.

## 3. Zustand Persistence — the live data is one JSON blob
Instead of writing each entity to its own table, `useERPStore` is persisted as
**one serialized JSON document** stored under the `erp-storage` key in the
`key_value_store` table.

- **Reads:** on boot, `SQLiteStorageAdapter.getItem('erp-storage')` reads the
  blob, and `main.tsx` rehydrates the store with it (running `migrateERPState`
  to repair/upgrade older shapes).
- **Writes:** any `setState` on `useERPStore` triggers the persist middleware,
  which serializes the data keys and UPSERTs the blob back to `key_value_store`.
  A per-key write queue serializes concurrent writes so SQLite always holds the
  newest value.
- **Write suspension:** during boot rehydration and during a restore, writes are
  suspended so a stale in-memory blob can never overwrite the database (see
  `suspendStorageWrites` / `clearStorageMirrors`).

Because the blob is authoritative, **all business invariants are enforced in
JS** — by the store middleware (`src/store/databaseMiddleware.ts`) and the
accounting/business engines — not by the normalized tables' constraints.

The allowlist of keys that are persisted into the blob lives in
`ERP_STORAGE_DATA_KEYS` / `partializeERPState` in `src/store/useERPStore.ts`,
and is guarded by a round-trip test (`useERPStore.persist.test.ts`).

## 4. Normalized tables = the backup schema contract
`electron/database.cjs` (`createAllTables()`) also creates a full normalized set
of tables (`materials`, `purchases`, `vouchers`, `journalEntries`, `batches`,
`inventoryMovements`, `accounts`, …). These are **not** the live data store,
but they are the **schema contract for backups**:

- `BACKUP_TABLES` lists the tables a valid manufacturing-erp database must
  contain.
- `validateCandidateDatabase()` opens a backup candidate read-only and checks
  `integrity_check` **and** that every table in `BACKUP_TABLES` exists.
- `verifyRestoredDatabase()` re-checks integrity, table presence, and (when the
  manifest carries row counts) that row counts match the export manifest.

This is why the tables exist on every boot even though the blob holds the live
data: a restore is only allowed to replace the live file when the candidate
passes the contract.

## 5. Backup & Restore
Backups are self-contained `.merpbak` bundles:
`[8-byte magic "MERPBK01"][4-byte BE manifest length][manifest JSON][SQLite bytes]`.
The embedded SQLite is a `VACUUM INTO` snapshot (a consistent point-in-time copy
regardless of WAL state), validated before it becomes the bundle. Imports
verify the magic, manifest, format version, and a SHA-256 of the embedded
database, then swap the live file through a checkpointed, safety-copied,
verified, rollback-capable `swapLiveDatabase()`. See
`electron/database.cjs` and `docs/RELEASING.md`.

## 6. Security & Isolation
- **Process isolation:** the SQLite connection and the AI API key live in the
  Electron **main process**; the renderer never holds them directly. The
  renderer reaches the database only through the `electronDB` IPC bridge
  exposed by `electron/preload.cjs` (`contextIsolation: true`,
  `nodeIntegration: false`).
- **Raw SQL:** the renderer only ever writes to `key_value_store` through
  parameterized statements; business logic never emits raw SQL against the
  entity tables.
- **Key material:** the Groq API key is stored only in the main process
  (`ai-config.json`, mode 0600) and never returned to the renderer — only a
  `hasKey` flag is exposed.
