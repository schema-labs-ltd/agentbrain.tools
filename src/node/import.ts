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
import {
  closeSync, constants, copyFileSync, createReadStream, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  renameSync, rmSync, statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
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

// A replacement character inserted during decoding would also enter the
// expected row checksum, making a damaged transfer look like an exact copy.
async function* decoded(path: string) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of createReadStream(path)) yield decoder.decode(chunk, { stream: true });
  yield decoder.decode();
}

async function* records(path: string): AsyncGenerator<DumpRecord> {
  const input = Readable.from(decoded(path));
  const lines = createInterface({ input, crlfDelay: Infinity });
  let number = 0;
  try {
    for await (const line of lines) {
      number++;
      if (!line.trim()) continue;
      let record: DumpRecord;
      try {
        record = JSON.parse(line) as DumpRecord;
      } catch {
        throw new Error(`Invalid transfer record at line ${number}.`);
      }
      yield record;
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

async function restore(dumpPath: string, db: Database.Database) {
  const problems: string[] = [];
  // The staging database has a single writer. Keep all committed data
  // in the main file. The server switches back to WAL when it starts.
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = OFF");
  let header: DumpHeader | undefined;
  let end: DumpEnd | undefined;
  const dumped = new Map<string, ReturnType<typeof hasher>>();
  const received = new Map<string, number>();
  let later: SchemaEntry[] = [];

  db.exec("BEGIN");
  try {
    for await (const record of records(dumpPath)) {
      if (end) throw new Error("Unexpected record after the end of the dump.");
      if (record.kind === "header") {
        if (header) throw new Error("The dump contains more than one header.");
        if (record.format !== DUMP_FORMAT) throw new Error(`Unknown dump format ${String(record.format)}.`);
        header = record;
        if (!record.schema.some(e => e.type === "table")) throw new Error("The transfer has no tables.");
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
        if (!header) throw new Error("The dump has no header.");
        end = record;
      } else {
        throw new Error("Unknown transfer record.");
      }
    }
    if (!header) throw new Error("The dump has no header.");
    if (!end) throw new Error("The dump is incomplete: it has no end record.");
    for (const entry of later) db.exec(entry.sql);
    db.exec("COMMIT");
  } catch (e) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw e;
  }

  const fk = db.prepare("PRAGMA foreign_key_check").all();
  if (fk.length) problems.push(`${fk.length} foreign key violations.`);
  const integrity = db.pragma("integrity_check", { simple: true });
  if (integrity !== "ok") problems.push(`integrity_check: ${String(integrity)}`);
  return { dumped, received, problems, header, end };
}

// Read the closed file back through the same code that wrote the dump.
function verify(check: Database.Database, state: Awaited<ReturnType<typeof restore>>): ImportReport {
  const { dumped, received, problems, header, end } = state;
  const copy = new Map<string, ReturnType<typeof hasher>>();
  const copyCounts = new Map<string, number>();
  for (const line of dumpLines(readOnly(check))) {
    const record = JSON.parse(line) as DumpRecord;
    if (record.kind !== "rows") continue;
    if (!copy.has(record.table)) copy.set(record.table, hasher());
    for (const row of record.rows) copy.get(record.table)!.add(row);
    copyCounts.set(record.table, (copyCounts.get(record.table) ?? 0) + record.rows.length);
  }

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

function destination(target: string, replace: boolean) {
  const info = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (info && !replace) throw new Error(`${target} already exists. Pass --replace to keep it aside and use the import instead.`);
  if (info && !info.isFile()) throw new Error(`${target} is not a regular file.`);
  // Replacing one file while a WAL or rollback journal is pending could
  // detach committed data from the original, or apply it to the new copy.
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(target + suffix, { throwIfNoEntry: false })) {
      throw new Error(`SQLite file ${target + suffix} is present. Stop the service and finish recovery before importing.`);
    }
  }
  return info;
}

function syncFile(path: string) {
  const file = openSync(path, "r");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/** Verify a complete transfer in an exclusive directory on the destination
 * filesystem. The only file published at target is a verified database. */
export async function importDump(dumpPath: string, path: string, options: { replace?: boolean } = {}): Promise<ImportReport> {
  const target = resolve(path);
  const lock = target + ".import-lock";
  const staging = join(lock, "copy.db");
  // Never take over an active or interrupted restore.
  mkdirSync(lock, { mode: 0o700 });
  try {
    const original = destination(target, !!options.replace);
    if (original) {
      const source = statSync(dumpPath, { bigint: true });
      if (source.dev === original.dev && source.ino === original.ino) throw new Error("Use separate transfer and database files.");
    }
    closeSync(openSync(staging, "wx", 0o600));
    const db = openDatabase(staging);
    let state;
    try {
      state = await restore(dumpPath, db);
    } finally {
      db.close();
    }
    const check = openDatabase(staging);
    let report;
    try {
      report = verify(check, state);
    } finally {
      check.close();
    }
    if (!report.ok) return report;
    syncFile(staging);
    if (original) {
      const unchanged = () => {
        const current = destination(target, true);
        if (!current || original.dev !== current.dev || original.ino !== current.ino ||
            original.size !== current.size || original.ctimeNs !== current.ctimeNs || original.mtimeNs !== current.mtimeNs) {
          throw new Error("The destination changed during import. Stop all writers before replacing it.");
        }
      };
      unchanged();
      // Keep the original at its path until a separate backup is safe. The
      // final rename is atomic, so an installation failure leaves it usable.
      const backup = `${target}.before-import-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      destination(backup, false);
      copyFileSync(target, backup, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      syncFile(backup);
      unchanged();
      renameSync(staging, target);
    } else {
      // A concurrent creator must win, even after verification. rename would
      // silently overwrite a file that appeared while the dump was read.
      destination(target, false);
      linkSync(staging, target);
    }
    return report;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

async function main(argv: string[]): Promise<number> {
  const args = argv.filter((a) => a !== "--replace");
  const replace = argv.includes("--replace");
  const [dumpPath, target] = args;
  if (!dumpPath || !target || args.length !== 2 || args.some(a => a.startsWith("--"))) {
    console.error("Usage: node dist/node/import.js <dump.ndjson> <agentbrain.db> [--replace]");
    return 2;
  }
  try {
    const report = await importDump(dumpPath, target, { replace });
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  } catch (e) {
    console.error(`Import failed: ${(e as Error).message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
