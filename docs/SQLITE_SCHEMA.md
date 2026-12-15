# SQLITE_SCHEMA
**Application:** Manufacturing ERP
**Database Engine:** SQLite (Native Desktop, managed in the Electron main process)

## 1. Core Architecture
The database is a single SQLite file (`manufacturing-erp.sqlite` in the
Electron `userData` directory). It combines two distinct roles:

- **Live data** is stored as a **single JSON blob** in the `key_value_store`
  table (the `erp-storage` key). All business entities live inside that blob;
  see `docs/DATABASE_ARCHITECTURE.md` §3.
- **Normalized tables** (below) are the **schema contract for backups**. They
  are created on every boot and are used to validate that a backup candidate is
  a genuine ERP database before it can replace the live file. They do not hold
  the live working data.

> If you are looking for where a given record (a purchase, a voucher, a batch)
> is actually stored at runtime, it is inside the `erp-storage` blob, not in
> its own table.

## 2. The live store: `key_value_store`
| column | type | role |
| --- | --- | --- |
| `key` | TEXT PRIMARY KEY | persisted store key (e.g. `erp-storage`, `erp-access-storage`, `erp-settings`, `erp-system-logs`) |
| `value` | TEXT NOT NULL | the serialized JSON value for that key |
| `updated_at` | DATETIME | millisecond-precision write timestamp (`strftime('%Y-%m-%d %H:%M:%f','now')`) |

Writes use an upsert:
```sql
INSERT INTO key_value_store (key, value, updated_at)
VALUES (?, ?, strftime('%Y-%m-%d %H:%M:%f','now'))
ON CONFLICT(key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at;
```

## 3. Normalized tables (the backup schema contract)
These tables define the on-disk shape the backup validators rely on. They are
created by `createAllTables()` in `electron/database.cjs`. `BACKUP_TABLES` is
the subset required for a backup to be considered valid.

### 3.1 Master Data
- `categories`: groups materials and products.
- `materials`: raw-material definitions and stock counters.
- `products`: finished-goods definitions and pricing.

### 3.2 Business Partners
- `customers`: customer ledgers and balances.
- `suppliers`: vendor ledgers and balances.
- `processors`: outsourced-work hubs and ledgers.

### 3.3 Operations & Inventory
- `purchases`: inbound raw-material receipts.
- `sales`: outbound finished-goods dispatch.
- `processingSends` / `processingReceipts` / `processorBills`: job-work, loss,
  and billing tracking.
- `batches`: lot-level piece/weight tracking.
- `inventoryMovements`: the movement ledger.

### 3.4 Accounting
- `accountSubtypes`, `accounts`: the chart of accounts.
- `vouchers`: double-entry headers.
- `journalEntries`: line items (linked to vouchers via `ON DELETE CASCADE`).

### 3.5 System
- `schemaMigrations`: recorded applied migrations (forward-only).

## 4. Constraints & Validation
- **Foreign keys** are declared (`RESTRICT` for master-data references,
  `CASCADE` for journal entries) and enforced by the schema contract. Note that
  because live data lives in the blob, these constraints validate the backup
  format rather than guarding live writes — live invariants are enforced in the
  business layer (`src/store/databaseMiddleware.ts`, accounting engine).
- **Uniqueness**: document numbers (`voucherNo`, `purchaseNo`, `invoiceNo`,
  `dispatchNo`, …) are declared `UNIQUE` in the contract.
- **Backup validation**: a candidate must pass `integrity_check` and contain
  every table in `BACKUP_TABLES` (`validateCandidateDatabase`), and a restored
  database must match the export manifest's row counts
  (`verifyRestoredDatabase`).

## 5. Migration Engine
- **Table:** `schemaMigrations` (`version`, `name`, `appliedAt`, `statements`).
- **Behavior:** migrations run forward-only at startup; applied versions are
  recorded so re-runs are skipped. Each migration runs against a pre-migration
  snapshot (`backups/`).
- **Rollback:** forward-only by design; restore from a `.merpbak` backup via
  Settings → System Maintenance → Restore from file.
