/**
 * A minimal synchronous SQL interface over better-sqlite3, so the core store
 * keeps every multi-statement write inside a real transaction and can be
 * tested against an in-memory database.
 */
/** Uint8Array binds as a BLOB. BLOBs read back as Uint8Array (or ArrayBuffer): use toBytes(). */
export type SqlValue = string | number | null | Uint8Array | ArrayBuffer;
export type Row = Record<string, SqlValue>;

export interface Sql {
  /** Run a statement and return all rows (empty for statements without results). */
  all<T extends Row = Row>(sql: string, ...params: SqlValue[]): T[];
  /** Run a statement that changes data and return the number of changed rows. */
  run(sql: string, ...params: SqlValue[]): number;
  /** Run fn atomically. A thrown error rolls back every change made inside it. */
  transaction<T>(fn: () => T): T;
}

export function one<T extends Row = Row>(sql: Sql, query: string, ...params: SqlValue[]): T | undefined {
  return sql.all<T>(query, ...params)[0];
}

/** Normalise a BLOB column value to a Uint8Array on either runtime. */
export function toBytes(value: SqlValue | undefined): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error("Expected a BLOB value.");
}
