/**
 * Load a database dump (see src/core/dump.ts) into a new SQLite file, then
 * check the copy table by table: row counts against the source's own counts,
 * and a SHA-256 of every row read back from the new file against the dump.
 *
 *   node dist/node/import.js <dump.ndjson> <agentbrain.db> [--replace]
 *
 * An existing database is kept as <file>.before-import-<time> with --replace,
 * and the command refuses to run without it. Prints a JSON report and exits
 * non-zero, leaving any previous database in place, if anything differs.
 */
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, renameSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { DUMP_FORMAT, dumpLines, ident, type DumpEnd, type DumpHeader, type DumpRecord, type SchemaEntry } from "../core/dump.js";
import type { Row, Sql, SqlValue } from "../core/sql.js";
import { openDatabase } from "./sqlite.js";

/** A read-only Sql view of a database file, closed by the caller. */
function readOnly(db: Database.Database): Sql {
  return {
    all: <T extends Row = Row>(query: string, ...params: SqlValue[]) => db.prepare(query).all(...params) as T[],
    run: () => {
      throw new Error("read-only");
    },
    transaction: <T>(fn: () => T) => fn(),
  };
}

export interface ImportReport {
  ok: boolean;
  exported_at?: unknown;
  tables: Record<string, { source: number; imported: number; sha256: string; match: boolean }>;
  problems: string[];
}

function hasher() {
  const h = createHash("sha256");
  return {
    add: (row: string[]) => h.update(row.join("\u001f") + "\u001e"),
    hex: () => h.digest("hex"),
  };
}

async function* records(path: string): AsyncGenerator<DumpRecord> {
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) if (line.trim()) yield JSON.parse(line) as DumpRecord;
}

/** Import a dump into a new database file at target, which must not exist. */
export async function importDump(dumpPath: string, target: string): Promise<ImportReport> {
  const problems: string[] = [];
  const db = openDatabase(target);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = OFF");
  let header: DumpHeader | undefined;
  let end: DumpEnd | undefined;
  const dumped = new Map<string, ReturnType<typeof hasher>>();
  const received = new Map<string, number>();
  let later: SchemaEntry[] = [];

  db.exec("BEGIN");
  try {
    for await (const record of records(dumpPath)) {
      if (record.kind === "header") {
        if (record.format !== DUMP_FORMAT) throw new Error(`Unknown dump format ${String(record.format)}.`);
        header = record;
        for (const entry of record.schema.filter((e) => e.type === "table")) {
          db.exec(entry.sql);
          dumped.set(entry.name, hasher());
          received.set(entry.name, 0);
        }
        later = record.schema.filter((e) => e.type !== "table");
      } else if (record.kind === "rows") {
        if (!header || !dumped.has(record.table)) throw new Error(`Rows for unknown table ${record.table}.`);
        const columns = record.columns.map(ident).join(", ");
        for (const row of record.rows) {
          if (row.length !== record.columns.length) throw new Error(`Row width mismatch in ${record.table}.`);
          // Trusted database transfers contain SQLite expressions, including text cast from BLOBs.
          db.exec(`INSERT INTO ${ident(record.table)} (${columns}) VALUES (${row.join(", ")})`);
          dumped.get(record.table)!.add(row);
        }
        received.set(record.table, received.get(record.table)! + record.rows.length);
      } else if (record.kind === "end") {
        end = record;
      }
    }
    if (!header) throw new Error("The dump has no header.");
    if (!end) throw new Error("The dump is incomplete: it has no end record.");
    for (const entry of later) db.exec(entry.sql);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    db.close();
    throw e;
  }

  const fk = db.prepare("PRAGMA foreign_key_check").all();
  if (fk.length) problems.push(`${fk.length} foreign key violations.`);
  const integrity = db.pragma("integrity_check", { simple: true });
  if (integrity !== "ok") problems.push(`integrity_check: ${String(integrity)}`);
  db.close();

  // Read the new file back through the same code that wrote the dump.
  const copy = new Map<string, ReturnType<typeof hasher>>();
  const copyCounts = new Map<string, number>();
  const check = openDatabase(target);
  for (const line of dumpLines(readOnly(check))) {
    const record = JSON.parse(line) as DumpRecord;
    if (record.kind !== "rows") continue;
    if (!copy.has(record.table)) copy.set(record.table, hasher());
    for (const row of record.rows) copy.get(record.table)!.add(row);
    copyCounts.set(record.table, (copyCounts.get(record.table) ?? 0) + record.rows.length);
  }
  check.close();

  const tables: ImportReport["tables"] = {};
  for (const [table, h] of dumped) {
    const source = end.counts[table] ?? -1;
    const imported = copyCounts.get(table) ?? 0;
    const sha = h.hex();
    const copySha = (copy.get(table) ?? hasher()).hex();
    const match = source === received.get(table) && source === imported && sha === copySha;
    if (!match) problems.push(`${table}: source ${source}, received ${received.get(table)}, imported ${imported}, checksum ${sha === copySha ? "equal" : "different"}.`);
    tables[table] = { source, imported, sha256: sha, match };
  }
  for (const table of Object.keys(end.counts)) if (!dumped.has(table)) problems.push(`${table}: counted by the source but missing from the schema.`);
  return { ok: problems.length === 0, exported_at: header.exported_at, tables, problems };
}

async function main(argv: string[]): Promise<number> {
  const args = argv.filter((a) => !a.startsWith("--"));
  const replace = argv.includes("--replace");
  const [dumpPath, target] = args;
  if (!dumpPath || !target) {
    console.error("Usage: node dist/node/import.js <dump.ndjson> <agentbrain.db> [--replace]");
    return 2;
  }
  if (existsSync(target) && !replace) {
    console.error(`${target} already exists. Pass --replace to keep it aside and use the import instead.`);
    return 1;
  }
  const staging = `${target}.importing`;
  for (const suffix of ["", "-wal", "-shm"]) rmSync(staging + suffix, { force: true });
  let report: ImportReport;
  try {
    report = await importDump(dumpPath, staging);
  } catch (e) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(staging + suffix, { force: true });
    console.error(`Import failed: ${(e as Error).message}`);
    return 1;
  }
  if (!report.ok) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(staging + suffix, { force: true });
    console.log(JSON.stringify(report, null, 2));
    return 1;
  }
  // Fold the WAL into the main file so a single rename moves the whole database.
  const db = openDatabase(staging);
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
  if (existsSync(target)) {
    const aside = `${target}.before-import-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(target + suffix)) renameSync(target + suffix, aside + suffix);
  }
  for (const suffix of ["-wal", "-shm"]) rmSync(staging + suffix, { force: true });
  renameSync(staging, target);
  console.log(JSON.stringify(report, null, 2));
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
