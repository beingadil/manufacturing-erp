/**
 * A single value that can be bound to a SQLite statement parameter. better-sqlite3
 * accepts these natively; anything else must be serialized before binding.
 */
export type SQLParam = number | string | bigint | Uint8Array | boolean | null;

/** The parameter list for a prepared statement. */
export type SQLParams = SQLParam[];

export interface DBRequest {
  id: string; // Unique message ID
  sql: string;
  params?: SQLParams;
}

export interface DBResponse<T = any> {
  id: string;
  success: boolean;
  data?: T;
  error?: {
    message: string;
    code?: string;
  };
}

export interface TransactionRequest {
  id: string;
  operations: {
    type: 'query' | 'execute';
    sql: string;
    params?: SQLParams;
  }[];
}

export interface ExecuteResult {
  changes: number;
  lastInsertRowid: number | string;
}
