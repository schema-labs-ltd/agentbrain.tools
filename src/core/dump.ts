import type { Row, Sql } from "./sql.js";

/**
 * A portable, exact copy of an instance's SQLite database, used to move an
 * instance between hosts. Each line of the dump is one JSON record:
 *
 *   {"kind":"header","format":"agentbrain-dump/1","schema":[...], ...meta}
 *   {"kind":"rows","table":"brains","columns":["rowid","id",...],"rows":[["1","'abc'",...]]}
 *   {"kind":"end","counts":{"brains":12,...}}
 *
 * Values are SQLite literals from quote(), so integers, text, BLOBs and NULLs
 * keep their exact storage class, and the rowid of every row is kept.
 */
export const DUMP_FORMAT = "agentbrain-dump/1";

export interface SchemaEntry {
  type: "table" | "index" | "trigger" | "view";
  name: string;
  tbl_name: string;
  sql: string;
}

export interface DumpHeader {
  kind: "header";
  format: string;
  schema: SchemaEntry[];
  [key: string]: unknown;
}

export interface DumpRows {
  kind: "rows";
  table: string;
  columns: string[];
  rows: string[][];
}

export interface DumpEnd {
  kind: "end";
  counts: Record<string, number>;
}

export type DumpRecord = DumpHeader | DumpRows | DumpEnd;

const TYPE_ORDER: Record<SchemaEntry["type"], number> = { table: 0, view: 1, index: 2, trigger: 3 };

/** Double-quote an SQL identifier. */
export function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Tables and indexes the application created: SQLite's own and a host's internal ones (prefixed _cf_) are left out. */
export function readSchema(sql: Sql): SchemaEntry[] {
  return sql
    .all<SchemaEntry & Row>(
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'`,
    )
    .filter((e) => e.type in TYPE_ORDER)
    .sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.name.localeCompare(b.name));
}

export function tableColumns(sql: Sql, table: string): { name: string; type: string }[] {
  return sql.all<{ name: string; type: string } & Row>(`PRAGMA table_info(${ident(table)})`).map((c) => ({ name: c.name, type: String(c.type) }));
}

/** Every row of one table as SQLite literals, in rowid order, read in small batches. */
export function* tableRows(sql: Sql, table: string, columns: string[], batch = 50): Generator<string[][]> {
  const select = ["quote(rowid)", ...columns.map((c) => `quote(${ident(c)})`)].map((expr, i) => `${expr} AS c${i}`).join(", ");
  let after: number | null = null;
  for (;;) {
    const rows: Row[] = after === null
      ? sql.all(`SELECT rowid AS r, ${select} FROM ${ident(table)} ORDER BY rowid LIMIT ?`, batch)
      : sql.all(`SELECT rowid AS r, ${select} FROM ${ident(table)} WHERE rowid > ? ORDER BY rowid LIMIT ?`, after, batch);
    if (rows.length === 0) return;
    yield rows.map((row) => [String(row.c0), ...columns.map((_, i) => String(row[`c${i + 1}`]))]);
    after = Number(rows[rows.length - 1]!.r);
    if (rows.length < batch) return;
  }
}

/** The dump of a whole database, one JSON line at a time (each line ends with a newline). */
export function* dumpLines(sql: Sql, meta: Record<string, unknown> = {}): Generator<string> {
  const schema = readSchema(sql);
  const header: DumpHeader = { kind: "header", format: DUMP_FORMAT, exported_at: new Date().toISOString(), ...meta, schema };
  yield JSON.stringify(header) + "\n";
  const counts: Record<string, number> = {};
  for (const table of schema.filter((e) => e.type === "table").map((e) => e.name)) {
    const info = tableColumns(sql, table);
    const columns = info.map((c) => c.name);
    // BLOB rows can be up to 1 MB (2 MB as a hex literal): send those one at a time.
    const batch = info.some((c) => /BLOB/i.test(c.type)) ? 1 : 100;
    counts[table] = 0;
    for (const rows of tableRows(sql, table, columns, batch)) {
      counts[table] += rows.length;
      const record: DumpRows = { kind: "rows", table, columns: ["rowid", ...columns], rows };
      yield JSON.stringify(record) + "\n";
    }
  }
  const end: DumpEnd = { kind: "end", counts };
  yield JSON.stringify(end) + "\n";
}
