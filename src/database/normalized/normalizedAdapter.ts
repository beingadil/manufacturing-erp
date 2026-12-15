/**
 * Normalized persistence — storage adapter (Phase 1).
 *
 * Implements the zustand `StateStorage` interface. For the `erp-storage` key it
 * persists array collections as rows (via the row-diff engine) and scalar
 * config to the bounded blob. All other keys (and the non-Electron / test path)
 * delegate to the existing SQLiteStorageAdapter, so behavior is unchanged until
 * the normalized path is switched on.
 *
 * The store's persist config only changes its `storage` reference to this
 * adapter; the rehydration in main.tsx is unchanged because getItem returns the
 * same JSON shape the app already expects — just assembled from rows.
 */

import { dbService } from '../DatabaseService';
import {
  SQLiteStorageAdapter,
  isStorageWritesSuspended,
} from '../sqlite/SQLiteStorageAdapter';
import { diffState } from './rowDiff';
import { NORMALIZED_COLLECTIONS, SCALAR_KEYS, tableFor } from './schema';
import type { RowOp } from './types';

const ERP_KEY = 'erp-storage';

/** The last state written, used as the diff baseline. */
let lastErpState: Record<string, unknown> | null = null;

/** Extract the scalar subset from a blob value string (or null). */
function extractScalars(blobValue: string | null): Record<string, unknown> {
  if (!blobValue) return {};
  try {
    const parsed = JSON.parse(blobValue);
    const state = parsed && typeof parsed === 'object' && 'state' in parsed ? parsed.state : parsed;
    if (!state || typeof state !== 'object') return {};
    const out: Record<string, unknown> = {};
    for (const k of SCALAR_KEYS) {
      if (k in state) out[k] = state[k];
    }
    return out;
  } catch {
    return {};
  }
}

/** Read all array collections from their normalized tables. */
async function readArraysFromRows(): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  if (!dbService.isReady()) return out;
  const adapter = dbService.getAdapter();
  for (const collection of NORMALIZED_COLLECTIONS) {
    try {
      const rows = await adapter.query<{ data: string }>(`SELECT data FROM ${tableFor(collection)}`);
      out[collection] = rows.map(r => {
        try {
          return JSON.parse(r.data);
        } catch {
          return null;
        }
      }).filter(Boolean);
    } catch (e) {
      console.error(`[NormalizedAdapter] Failed to read ${collection}:`, (e as Error).message);
      out[collection] = [];
    }
  }
  return out;
}

/** Assemble the erp-storage value string from rows (arrays) + blob (scalars). */
async function getErpStorageValue(): Promise<string | null> {
  const blobValue = await SQLiteStorageAdapter.getItem(ERP_KEY);
  const arrays = await readArraysFromRows();
  const arraysEmpty = NORMALIZED_COLLECTIONS.every(c => (arrays[c] || []).length === 0);

  // Pre-migration fallback: if no rows exist yet, the blob holds the full
  // state — return it directly so hydration is unchanged before migration.
  if (arraysEmpty) {
    return blobValue;
  }

  const scalars = extractScalars(blobValue);
  return JSON.stringify({ state: { ...scalars, ...arrays } });
}

/** Write row ops as a single main-process transaction. */
async function writeRowOps(ops: RowOp[]): Promise<void> {
  if (ops.length === 0) return;
  const adapter = dbService.getAdapter();
  await adapter.transaction(async (tx) => {
    for (const op of ops) {
      await tx.execute(op.sql, op.params);
    }
  });
}

/** Persist the scalar subset to the bounded blob. */
async function writeScalars(scalars: Record<string, unknown>): Promise<void> {
  const scalarState: Record<string, unknown> = {};
  for (const k of SCALAR_KEYS) {
    if (k in scalars) scalarState[k] = scalars[k];
  }
  await SQLiteStorageAdapter.setItem(ERP_KEY, JSON.stringify({ state: scalarState }));
}

export const NormalizedStorageAdapter = {
  async getItem(name: string): Promise<string | null> {
    if (name !== ERP_KEY || !dbService.isReady()) {
      return SQLiteStorageAdapter.getItem(name);
    }
    return getErpStorageValue();
  },

  async setItem(name: string, value: string): Promise<void> {
    if (name !== ERP_KEY) {
      return SQLiteStorageAdapter.setItem(name, value);
    }
    // Non-Electron / DB not ready → fall back to full-blob behavior (mirror).
    if (!dbService.isReady()) {
      return SQLiteStorageAdapter.setItem(name, value);
    }
    if (isStorageWritesSuspended()) {
      console.warn('[NormalizedAdapter] setItem(erp-storage) skipped — writes are suspended');
      return;
    }

    let next: Record<string, unknown>;
    try {
      const parsed = JSON.parse(value);
      next = parsed && typeof parsed === 'object' && 'state' in parsed ? parsed.state : parsed;
    } catch (e) {
      console.error('[NormalizedAdapter] Failed to parse erp-storage value:', (e as Error).message);
      return;
    }

    // Establish the diff baseline from the current persisted state if needed.
    let baseline: Record<string, unknown>;
    if (lastErpState !== null) {
      baseline = lastErpState;
    } else {
      const cur = await getErpStorageValue();
      baseline = cur ? (JSON.parse(cur).state ?? JSON.parse(cur)) : {};
    }

    const diff = diffState(baseline, next);

    try {
      await writeRowOps(diff.rowOps);
    } catch (e) {
      console.error('[NormalizedAdapter] Row write failed:', (e as Error).message);
    }

    if (diff.scalars) {
      try {
        await writeScalars(diff.scalars);
      } catch (e) {
        console.error('[NormalizedAdapter] Scalar write failed:', (e as Error).message);
      }
    }

    lastErpState = next;
  },

  async removeItem(name: string): Promise<void> {
    // Removing erp-storage clears the blob; normalized rows are the live store
    // post-migration and are intentionally left intact.
    return SQLiteStorageAdapter.removeItem(name);
  },
};

/** Test/bootstrap helper: reset the diff baseline (used by tests). */
export function resetNormalizedBaseline(): void {
  lastErpState = null;
}
