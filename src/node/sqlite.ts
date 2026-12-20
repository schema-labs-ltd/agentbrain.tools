import Database from "better-sqlite3";
import type { Row, Sql, SqlValue } from "../core/sql.js";

const MAX_STATEMENTS = 128;
const MAX_STATEMENT_LENGTH = 4096;

/** The better-sqlite3 13 binary can crash the process on older Node-API versions. */
export function openDatabase(path: string): Database.Database {
  if (!(Number(process.versions.napi) >= 10)) {
    throw new Error(`SQLite requires Node-API 10. Upgrade Node.js ${process.version} to 22.14 or a newer LTS release.`);
  }
  return new Database(path);
}

/** better-sqlite3 binds BLOBs from Buffer only. */
function bindable(params: SqlValue[]): unknown[] {
  return params.map((p) =>
    p instanceof Uint8Array ? Buffer.from(p.buffer, p.byteOffset, p.byteLength) : p instanceof ArrayBuffer ? Buffer.from(p) : p,
  );
}

/** Sql adapter over better-sqlite3. Nested transactions join the outer one. */
export function openSqlite(path: string): Sql & { close(): void } {
  const db = openDatabase(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  // Reuse compiled SQL only on this connection. Each synchronous all/run
  // supplies its own bindings and finishes before the statement is reused.
  const statements = new Map<string, Database.Statement>();
  function prepare(sql: string, params: SqlValue[]): Database.Statement {
    if (!params.length || sql.length > MAX_STATEMENT_LENGTH || !/^\s*(?:SELECT|INSERT|UPDATE|DELETE)\b/i.test(sql)) {
      return db.prepare(sql);
    }
    const cached = statements.get(sql);
    const statement = cached ?? db.prepare(sql);
    // Maintain recency even when many different list lengths or filters appear.
    if (cached) statements.delete(sql);
    else if (statements.size >= MAX_STATEMENTS) statements.delete(statements.keys().next().value!);
    statements.set(sql, statement);
    return statement;
  }
  return {
    all<T extends Row = Row>(sql: string, ...params: SqlValue[]): T[] {
      const stmt = prepare(sql, params);
      if (stmt.reader) return stmt.all(...bindable(params)) as T[];
      stmt.run(...bindable(params));
      return [];
    },
    run(sql: string, ...params: SqlValue[]): number {
      return prepare(sql, params).run(...bindable(params)).changes;
    },
    close() {
      db.close();
      statements.clear();
    },
    transaction<T>(fn: () => T): T {
      if (db.inTransaction) return fn();
      return db.transaction(fn).immediate();
    },
  };
}
