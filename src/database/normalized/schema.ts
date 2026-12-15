/**
 * Normalized persistence — schema contract (Phase 0).
 *
 * Each array collection in ERP_STORAGE_DATA_KEYS is persisted as rows in its
 * own table shaped as: (id TEXT PRIMARY KEY, date TEXT, data TEXT NOT NULL).
 * The full row is stored as JSON in `data` so every in-memory field (nested
 * lotAllocations, stageAvailableBySource, versionHistory, derived amounts, …)
 * is preserved faithfully — no per-field column map to drift.
 *
 * Scalar config keys stay in the bounded `erp-storage` blob.
 */

/** Array collections persisted as normalized rows. Table name = collection name. */
export const NORMALIZED_COLLECTIONS = [
  'accountSubtypes',
  'accounts',
  'batches',
  'categories',
  'customers',
  'finishedGoodsLots',
  'inventoryMovements',
  'journalEntries',
  'manufacturingOrders',
  'materials',
  'processorBills',
  'processingLosses',
  'processingReceipts',
  'processingSends',
  'processingStages',
  'processors',
  'products',
  'purchases',
  'sales',
  'suppliers',
  'vouchers',
] as const;

export type NormalizedCollection = (typeof NORMALIZED_COLLECTIONS)[number];

/**
 * Scalar config keys that stay in the bounded `erp-storage` blob. These never
 * grow, so keeping them as JSON in key_value_store is safe.
 */
export const SCALAR_KEYS = [
  'companySettings',
  'documentSettings',
  'currentUser',
  'inventoryThreshold',
  'stateSchemaVersion',
  'trailVersion',
  'narrationCopyFixVersion',
] as const;

export type ScalarKey = (typeof SCALAR_KEYS)[number];

/**
 * Transactional collections that grow without bound and are eligible for
 * archival. These all carry a `date`. Master/bounded collections are excluded.
 */
export const TRANSACTIONAL_COLLECTIONS = [
  'batches',
  'finishedGoodsLots',
  'inventoryMovements',
  'journalEntries',
  'manufacturingOrders',
  'processorBills',
  'processingLosses',
  'processingReceipts',
  'processingSends',
  'purchases',
  'sales',
  'vouchers',
] as const;

export type TransactionalCollection = (typeof TRANSACTIONAL_COLLECTIONS)[number];

/**
 * The field on each collection's row used for the indexed `date` column and for
 * archival filtering. Collections without a date column get null (master data).
 */
const DATE_FIELD: Partial<Record<NormalizedCollection, string | null>> = {
  batches: 'date',
  finishedGoodsLots: 'date',
  inventoryMovements: 'date',
  journalEntries: null, // dated via the parent voucher
  manufacturingOrders: 'date',
  processorBills: 'date',
  processingLosses: 'date',
  processingReceipts: 'date',
  processingSends: 'date',
  purchases: 'date',
  sales: 'date',
  vouchers: 'date',
};

/** The date field to read from a row for the `date` column (or null). */
export function dateFieldFor(collection: NormalizedCollection): string | null {
  return DATE_FIELD[collection] ?? null;
}

/**
 * Table name for a collection. Prefix `norm_` avoids colliding with the legacy
 * `createAllTables()` schema tables (categories, materials, vouchers, …) which
 * share the collection names but have a different (id, date, data) shape — the
 * legacy schema would otherwise win under CREATE TABLE IF NOT EXISTS.
 */
export function tableFor(collection: NormalizedCollection): string {
  return `norm_${collection}`;
}

/** Archive table name for a transactional collection. */
export function archiveTableFor(collection: TransactionalCollection): string {
  return `norm_${collection}_archive`;
}

/** True if a collection is transactional (archivable). */
export function isTransactional(collection: NormalizedCollection): collection is TransactionalCollection {
  return (TRANSACTIONAL_COLLECTIONS as readonly string[]).includes(collection);
}
