import { describe, expect, it } from 'vitest';
import { diffState } from './rowDiff';

/**
 * Tests for the row-diff engine (Phase 1). The diff must produce INSERT /
 * UPSERT / DELETE ops proportional to the change, and never touch unchanged
 * collections or unchanged rows.
 */

function row(id: string, extra: Record<string, unknown> = {}) {
  return { id, date: '2026-12-15', ...extra };
}

describe('diffState — row operations', () => {
  it('emits INSERT for new rows only', () => {
    const prev = { vouchers: [row('v1')] };
    const next = { vouchers: [row('v1'), row('v2')] };
    const diff = diffState(prev, next);

    expect(diff.rowOps).toHaveLength(1);
    expect(diff.rowOps[0]).toMatchObject({ collection: 'vouchers', id: 'v2', op: 'insert' });
    expect(diff.rowOps[0].sql).toContain('INSERT INTO norm_vouchers');
    expect(diff.rowOps[0].params).toEqual(['v2', '2026-12-15', JSON.stringify(next.vouchers[1])]);
  });

  it('emits DELETE for removed rows only', () => {
    const prev = { vouchers: [row('v1'), row('v2')] };
    const next = { vouchers: [row('v1')] };
    const diff = diffState(prev, next);

    expect(diff.rowOps).toHaveLength(1);
    expect(diff.rowOps[0]).toMatchObject({ collection: 'vouchers', id: 'v2', op: 'delete' });
    expect(diff.rowOps[0].sql).toBe('DELETE FROM norm_vouchers WHERE id = ?');
  });

  it('emits UPSERT for changed rows, leaves unchanged rows alone', () => {
    const prev = { vouchers: [row('v1', { narration: 'old' }), row('v2')] };
    const next = { vouchers: [row('v1', { narration: 'new' }), row('v2')] };
    const diff = diffState(prev, next);

    expect(diff.rowOps).toHaveLength(1);
    expect(diff.rowOps[0]).toMatchObject({ id: 'v1', op: 'upsert' });
    expect(diff.rowOps[0].sql).toContain('ON CONFLICT(id) DO UPDATE');
  });

  it('does not emit ops when a collection is unchanged (same reference)', () => {
    const vouchers = [row('v1')];
    const prev = { vouchers };
    const next = { vouchers }; // same reference
    const diff = diffState(prev, next);
    expect(diff.rowOps).toHaveLength(0);
  });

  it('diffs multiple collections independently', () => {
    const prev = { vouchers: [row('v1')], sales: [row('s1')] };
    const next = { vouchers: [row('v1'), row('v2')], sales: [row('s1'), row('s2')] };
    const diff = diffState(prev, next);

    expect(diff.rowOps).toHaveLength(2);
    const collections = diff.rowOps.map(o => o.collection).sort();
    expect(collections).toEqual(['sales', 'vouchers']);
  });

  it('captures scalar config changes separately from row ops', () => {
    const prev = { vouchers: [], inventoryThreshold: 10 };
    const next = { vouchers: [], inventoryThreshold: 25 };
    const diff = diffState(prev, next);

    expect(diff.rowOps).toHaveLength(0);
    expect(diff.scalars).toEqual({ inventoryThreshold: 25 });
  });

  it('handles journalEntries (no date column) with null date', () => {
    const prev = { journalEntries: [] };
    const next = { journalEntries: [{ id: 'je1', voucherId: 'v1', accountId: 'a1', debit: 100, credit: 0 }] };
    const diff = diffState(prev, next);

    expect(diff.rowOps).toHaveLength(1);
    expect(diff.rowOps[0].params[1]).toBeNull(); // date is null for journalEntries
  });

  it('is a no-op when nothing changed', () => {
    const prev = { vouchers: [row('v1')], sales: [] };
    const next = { vouchers: [row('v1')], sales: [] };
    // Same content but different references for the unchanged row object.
    next.vouchers = [{ id: 'v1', date: '2026-12-15' }];
    const diff = diffState(prev, next);
    // v1 has identical serialized content → no upsert.
    expect(diff.rowOps).toHaveLength(0);
  });
});
