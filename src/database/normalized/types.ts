/**
 * Normalized persistence — row operation types (Phase 0).
 *
 * A row operation is a single SQL statement plus its bound parameters, to be
 * executed inside one main-process transaction. The renderer builds these from
 * the row-diff; the main process runs them atomically.
 */

import type { SQLParams } from '../../electron/shared/databaseTypes';

/** Which collection a row operation targets. */
export type RowOpCollection =
  | 'accountSubtypes'
  | 'batches'
  | 'categories'
  | 'customers'
  | 'finishedGoodsLots'
  | 'inventoryMovements'
  | 'journalEntries'
  | 'manufacturingOrders'
  | 'materials'
  | 'processorBills'
  | 'processingLosses'
  | 'processingReceipts'
  | 'processingSends'
  | 'processingStages'
  | 'processors'
  | 'products'
  | 'purchases'
  | 'sales'
  | 'suppliers'
  | 'vouchers';

/**
 * A single row write/delete. `sql` is a fully-formed statement with `?`
 * placeholders; `params` are the bound values. The renderer owns the SQL so the
 * main process stays a generic executor (it already supports this shape via
 * `db.transaction`'s `execute` operations).
 */
export interface RowOp {
  /** Target collection (informational; the SQL already targets the table). */
  collection: RowOpCollection;
  /** The row id this op affects (for logging/verification). */
  id: string;
  /** The operation kind. */
  op: 'insert' | 'upsert' | 'delete';
  sql: string;
  params: SQLParams;
}

/**
 * Result of diffing one collection: the row ops needed to move the persisted
 * rows from `prev` to `next`.
 */
export interface CollectionDiff {
  collection: RowOpCollection;
  ops: RowOp[];
}

/** Aggregate diff across all changed collections. */
export interface StateDiff {
  /** Row ops across all collections, grouped for a single transaction. */
  rowOps: RowOp[];
  /** Scalar config to persist to the blob (if any changed). */
  scalars?: Record<string, unknown>;
}
