/**
 * Normalized persistence — row-diff engine (Phase 1).
 *
 * Given the previous and next persisted state, compute the minimal set of row
 * operations (INSERT / UPSERT / DELETE) that moves the normalized tables from
 * `prev` to `next`. Only changed collections are diffed, and within a changed
 * collection only rows that differ (by reference, then by serialized content)
 * produce ops — so the write cost is proportional to the *change*, not the
 * total dataset.
 */

import type { SQLParams } from '../../electron/shared/databaseTypes';
import {
  NORMALIZED_COLLECTIONS,
  SCALAR_KEYS,
  dateFieldFor,
  isTransactional,
  tableFor,
} from './schema';
import type { CollectionDiff, RowOp, StateDiff } from './types';

type Row = Record<string, unknown> & { id: string };
type State = Record<string, unknown>;

/** Serialize a row for storage and for change comparison. */
function serialize(row: unknown): string {
  return JSON.stringify(row);
}

/** Build an id → row map from a collection array. */
function idMap(rows: unknown): Map<string, Row> {
  const map = new Map<string, Row>();
  if (!Array.isArray(rows)) return map;
  for (const row of rows) {
    if (row && typeof row === 'object' && typeof (row as Row).id === 'string') {
      map.set((row as Row).id, row as Row);
    }
  }
  return map;
}

/** Build a single row op for a collection. */
function rowOp(collection: RowOp['collection'], id: string, op: RowOp['op'], row?: Row): RowOp {
  const table = tableFor(collection);
  if (op === 'delete') {
    return { collection, id, op, sql: `DELETE FROM ${table} WHERE id = ?`, params: [id] };
  }
  const dateField = dateFieldFor(collection);
  const date = row && dateField ? (row[dateField] ?? null) : null;
  const data = row ? serialize(row) : null;
  // UPSERT is idempotent: re-applying a row that already exists is a no-op, so a
  // slightly-stale baseline only causes redundant writes, never data loss.
  const sql =
    op === 'upsert'
      ? `INSERT INTO ${table} (id, date, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET date = excluded.date, data = excluded.data`
      : `INSERT INTO ${table} (id, date, data) VALUES (?, ?, ?)`;
  const params: SQLParams = [id, date as string | null, data as string];
  return { collection, id, op, sql, params };
}

/**
 * Diff one collection into row ops.
 *
 * Change detection uses reference equality first (the store spreads arrays, so
 * unchanged rows keep their object identity), then serialized-content equality
 * for rows that differ by reference. This keeps the emitted ops proportional to
 * the actual change.
 */
function diffCollection(collection: RowOp['collection'], prev: unknown, next: unknown): RowOp[] {
  if (prev === next) return []; // unchanged reference — nothing to do
  const prevRows = Array.isArray(prev) ? prev : [];
  const nextRows = Array.isArray(next) ? next : [];
  if (prevRows.length === 0 && nextRows.length === 0) return [];

  const prevMap = idMap(prevRows);
  const nextMap = idMap(nextRows);
  const ops: RowOp[] = [];

  for (const row of nextRows) {
    if (!row || typeof row !== 'object') continue;
    const id = (row as Row).id;
    if (typeof id !== 'string') continue;
    const prevRow = prevMap.get(id);
    if (!prevRow) {
      ops.push(rowOp(collection, id, 'insert', row as Row));
    } else if (prevRow !== row && serialize(prevRow) !== serialize(row)) {
      ops.push(rowOp(collection, id, 'upsert', row as Row));
    }
  }

  // Deletions: rows present before but absent now.
  if (prevRows.length !== nextRows.length || prevMap.size !== nextMap.size) {
    for (const id of prevMap.keys()) {
      if (!nextMap.has(id)) {
        ops.push(rowOp(collection, id, 'delete'));
      }
    }
  }

  return ops;
}

/**
 * Compute the full state diff: row ops for every changed normalized collection
 * plus the scalar config keys that changed (written to the blob).
 */
export function diffState(prev: State, next: State): StateDiff {
  const rowOps: RowOp[] = [];
  const scalars: Record<string, unknown> = {};

  for (const collection of NORMALIZED_COLLECTIONS) {
    const ops = diffCollection(collection, prev[collection], next[collection]);
    if (ops.length > 0) rowOps.push(...ops);
  }

  for (const key of SCALAR_KEYS) {
    if (serialize(prev[key]) !== serialize(next[key])) {
      scalars[key] = next[key];
    }
  }

  const result: StateDiff = { rowOps };
  if (Object.keys(scalars).length > 0) result.scalars = scalars;
  return result;
}

/** Exposed for testing / inspection: which collections would be diffed. */
export function diffableCollections(): readonly string[] {
  return [...NORMALIZED_COLLECTIONS, ...SCALAR_KEYS];
}

/** True if a collection is transactional (used by archival). Re-exported for convenience. */
export { isTransactional };

/** Type guard helper used by tests. */
export function asCollectionDiff(ops: RowOp[], collection: RowOp['collection']): CollectionDiff {
  return { collection, ops: ops.filter(o => o.collection === collection) };
}
