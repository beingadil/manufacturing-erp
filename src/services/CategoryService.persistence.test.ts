import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * End-to-end persistence test for the Category edit path.
 *
 * Proves the full production chain the InlineEditInput fix depends on:
 *
 *   CategoryService.update(id, data)
 *     → useERPStore.updateCategory() → set()
 *     → zustand persist middleware (name: 'erp-storage', skipHydration)
 *     → NormalizedStorageAdapter.setItem()
 *       → row-diff engine → row ops (INSERT/UPSERT/DELETE) for collections
 *       → BetterSQLite3Adapter.transaction() → window.electronDB
 *       → scalar config → key_value_store UPSERT
 *
 * Then simulates an app restart the same way main.tsx bootstrap() does:
 * read the persisted state back and useERPStore.setState(parsed.state || parsed).
 *
 * The real SQLite is replaced with an in-memory store behind a mock
 * window.electronDB that faithfully executes BOTH the normalized row tables
 * and the key_value_store blob, so no native module is needed under vitest/jsdom.
 */

// In-memory stand-in for the SQLite database: collection tables + key_value_store.
const tables = new Map<string, Map<string, { date: string | null; data: string }>>();
const kvTable = new Map<string, { value: string; updated_at: string }>();

function collectionMap(name: string): Map<string, { date: string | null; data: string }> {
  if (!tables.has(name)) tables.set(name, new Map());
  return tables.get(name)!;
}

/** Execute one SQL statement against the in-memory store (best-effort parser). */
function applySql(sql: string, params: any[]) {
  const s = sql.trim();
  // key_value_store upsert
  if (s.includes("key_value_store") && (s.includes("INSERT") || s.includes("ON CONFLICT"))) {
    const [key, value] = params;
    kvTable.set(key, { value, updated_at: new Date().toISOString().slice(0, 19).replace("T", " ") });
    return;
  }
  if (s.includes("key_value_store") && s.includes("DELETE")) {
    kvTable.delete(params[0]);
    return;
  }
  // normalized collection upsert: INSERT INTO <t> (id, date, data) VALUES (?, ?, ?) [ON CONFLICT...]
  const ins = s.match(/INSERT\s+INTO\s+(\w+)\s+\(id,\s*date,\s*data\)/i);
  if (ins) {
    const [id, date, data] = params;
    collectionMap(ins[1]).set(id, { date, data });
    return;
  }
  // normalized collection delete: DELETE FROM <t> WHERE id = ?
  const del = s.match(/DELETE\s+FROM\s+(\w+)\s+WHERE\s+id\s*=\s*\?/i);
  if (del) {
    collectionMap(del[1]).delete(params[0]);
    return;
  }
}

function makeMockElectronDB() {
  return {
    initialize: vi.fn().mockResolvedValue({ success: true }),
    query: vi.fn(async (req: any) => {
      const sql: string = req.sql || "";
      const m = sql.match(/SELECT\s+data\s+FROM\s+(\w+)/i);
      if (m) {
        const rows = [...collectionMap(m[1]).values()].map(r => ({ data: r.data }));
        return { success: true, data: rows };
      }
      return { success: true, data: [] };
    }),
    queryOne: vi.fn(async (req: any) => {
      const sql: string = req.sql || "";
      if (sql.includes("key_value_store") && sql.includes("WHERE key")) {
        const row = kvTable.get(req.params?.[0]);
        return { success: true, data: row ? { ...row } : null };
      }
      return { success: true, data: null };
    }),
    execute: vi.fn(async (req: any) => {
      applySql(req.sql || "", req.params || []);
      return { success: true, data: { changes: 1, lastInsertRowid: 1 } };
    }),
    transaction: vi.fn(async (req: any) => {
      for (const op of req.operations || []) {
        applySql(op.sql, op.params || []);
      }
      return { success: true, data: [] };
    }),
    close: vi.fn().mockResolvedValue({ success: true }),
  };
}

describe("CategoryService persistence (end-to-end)", () => {
  beforeAll(() => {
    // Must be set BEFORE importing DatabaseService — its constructor picks
    // BetterSQLite3Adapter only when window.electronDB exists at construction.
    (window as any).electronDB = makeMockElectronDB();
  });

  afterEach(() => {
    kvTable.clear();
    tables.clear();
  });

  it("persists a category edit through normalized rows and survives a simulated restart", async () => {
    // ---- Session 1: create + edit (fresh module registry = fresh process) ----
    vi.resetModules();
    const { dbService } = await import("../database/DatabaseService");
    await dbService.initialize();

    const { useERPStore } = await import("../store/useERPStore");
    const { CategoryService } = await import("./CategoryService");

    const id = CategoryService.create({
      name: "Steel",
      description: "raw sheet steel",
      status: "Active",
      type: "material",
    });

    // The UI fix this guards: inline edit → CategoryService.update
    CategoryService.update(id, { name: "Steel Edited" });

    // Live store reflects the edit immediately.
    expect(useERPStore.getState().categories.find((c) => c.id === id)?.name).toBe("Steel Edited");

    // Wait for the async persist write to land in the normalized categories table
    // with the EDITED value (the first create row is superseded by the update).
    await vi.waitFor(() => {
      const row = collectionMap("norm_categories").get(id);
      expect(row).toBeDefined();
      const parsed = JSON.parse(row!.data);
      expect(parsed.name).toBe("Steel Edited");
    });

    // ---- Session 2: simulated restart, rehydrated exactly like main.tsx ----
    vi.resetModules();
    const { dbService: freshDb } = await import("../database/DatabaseService");
    await freshDb.initialize();

    const { NormalizedStorageAdapter } = await import("../database/normalized/normalizedAdapter");
    const { useERPStore: freshStore } = await import("../store/useERPStore");

    // Fresh store boots with empty state (skipHydration: true — nothing auto-reads).
    expect(freshStore.getState().categories).toEqual([]);

    // main.tsx bootstrap() rehydration sequence: getItem assembles scalars (blob)
    // + arrays (rows) into the same JSON shape the app expects.
    const erpValue = await NormalizedStorageAdapter.getItem("erp-storage");
    expect(erpValue).toBeTruthy();
    const parsed = JSON.parse(erpValue!);
    const persistedState = parsed.state || parsed;
    freshStore.setState(persistedState);

    // The edited value survived the restart.
    const restored = freshStore.getState().categories.find((c: any) => c.id === id);
    expect(restored?.name).toBe("Steel Edited");
    expect(restored?.description).toBe("raw sheet steel");
    expect(restored?.status).toBe("Active");
  });
});
