import Database from "better-sqlite3";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { dumpLines, tableRows } from "../src/core/dump.js";
import { migrate } from "../src/core/schema.js";
import { importDump } from "../src/node/import.js";
import { openSqlite } from "../src/node/sqlite.js";

function source() {
  const dir = mkdtempSync(join(tmpdir(), "agentbrain-dump-"));
  // Vitest runs these in reverse order, even after a failed setup or assertion.
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const sql = openSqlite(join(dir, "source.db"));
  onTestFinished(() => sql.close());
  migrate(sql);
  sql.run(`CREATE TABLE odd ("we""ird col" TEXT, n INTEGER, r REAL, b BLOB, untyped)`);
  sql.run(`INSERT INTO odd (rowid, "we""ird col", n, r, b, untyped) VALUES (?, ?, ?, ?, ?, ?)`, 5, "it's\nmulti-line ✓", 9007199254740991, 1.5, new Uint8Array([0, 1, 254, 255]), 7);
  sql.run(`INSERT INTO odd (rowid, "we""ird col", n, r, b, untyped) VALUES (?, ?, ?, ?, ?, ?)`, 42, null, -3, null, new Uint8Array(1024 * 1024).fill(7), "7");
  sql.run(`CREATE INDEX odd_n ON odd (n)`);
  for (let i = 0; i < 250; i++) sql.run(`INSERT INTO counters (name, value) VALUES (?, ?)`, `c${i}`, i);
  return { dir, sql };
}

function writeDump(dir: string, lines: Iterable<string>): string {
  const path = join(dir, "dump.ndjson");
  writeFileSync(path, [...lines].join(""));
  return path;
}

describe("database dump and import", () => {
  it("walks exact signed 64-bit row IDs without repeating or skipping an entry", () => {
    const sql = openSqlite(":memory:");
    sql.run("CREATE TABLE samples (data BLOB)");
    const ids = [
      "-9223372036854775808", "-9223372036854775807", "-9007199254740993", "-9007199254740992",
      "0", "9007199254740993", "9007199254740994", "9007199254740995", "9007199254740996", "9223372036854775807",
    ];
    for (const id of ids) sql.run("INSERT INTO samples (rowid, data) VALUES (?, X'FF')", id);
    // Step a bounded number of times. Converting the cursor to Number can repeat the same batch forever.
    for (const size of [1, 2, 3]) {
      const batches = tableRows(sql, "samples", ["data"], size);
      for (let i = 0; i < ids.length; i += size) {
        expect(batches.next().value).toEqual(ids.slice(i, i + size).map((id) => [id, "X'FF'"]));
      }
      expect(batches.next().done).toBe(true);
    }
  });

  it("restores text containing zero bytes exactly, including untyped columns, without changing other literals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrain-transfer-"));
    try {
      const sql = openSqlite(":memory:");
      sql.run('CREATE TABLE sample ("text" TEXT, extra, data BLOB)');
      sql.run("CREATE TABLE extremes (body TEXT)");
      sql.run("INSERT INTO extremes (rowid, body) VALUES (-9223372036854775808, ?), (9223372036854775807, ?)", "a\u0000b", "b\u0000a");
      const values = ["Before\u0000After", "\u0000", "🍎\u0000it's\n中\u0000", "ordinary 'text'", ""];
      for (const [i, value] of values.entries()) {
        sql.run("INSERT INTO sample(rowid, text, extra, data) VALUES (?, ?, ?, ?)", i - 2, value, value, new Uint8Array([i, 0, 255]));
      }
      const query = "SELECT quote(rowid) id, typeof(text) t, hex(text) body, typeof(extra) e, hex(extra) other, typeof(data) b, hex(data) raw FROM sample ORDER BY rowid";
      const original = sql.all(query);
      const target = join(dir, "copy.db");
      const report = await importDump(writeDump(dir, dumpLines(sql)), target);
      expect(report.ok).toBe(true);
      expect(report.tables.sample).toMatchObject({ source: values.length, imported: values.length, match: true });
      const db = new Database(target, { readonly: true });
      try {
        expect(db.prepare(query).all()).toEqual(original);
        expect(db.prepare("SELECT quote(rowid) id, hex(body) bytes FROM extremes ORDER BY rowid").all()).toEqual([
          { id: "-9223372036854775808", bytes: "610062" }, { id: "9223372036854775807", bytes: "620061" },
        ]);
        expect(db.prepare("SELECT text, extra FROM sample ORDER BY rowid").all()).toEqual(values.map((text) => ({ text, extra: text })));
      } finally {
        db.close();
      }
      expect([...tableRows(sql, "sample", ["text", "data"])][0]![3]).toEqual(["1", "'ordinary ''text'''", "X'0300FF'"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects Node-API 9 before the server or importer opens a database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrain-runtime-"));
    const target = join(dir, "copy.db");
    const original = Object.getOwnPropertyDescriptor(process.versions, "napi")!;
    try {
      Object.defineProperty(process.versions, "napi", { value: "9" });
      expect(() => openSqlite(target)).toThrow(/Node-API 10.*22\.14/);
      await expect(importDump(writeDump(dir, []), target)).rejects.toThrow(/Node-API 10.*22\.14/);
      expect(existsSync(target)).toBe(false);
    } finally {
      Object.defineProperty(process.versions, "napi", original);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("copies every table exactly, keeping rowids and storage classes", async () => {
    const { dir, sql } = source();
    const dumpPath = writeDump(dir, dumpLines(sql, { source: "test" }));
    const target = join(dir, "copy.db");
    const report = await importDump(dumpPath, target);
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.tables.odd).toMatchObject({ source: 2, imported: 2, match: true });
    expect(report.tables.counters?.imported).toBe(250);
    expect(report.tables.schema_migrations?.match).toBe(true);

    const typesQuery = `SELECT typeof(rowid), typeof("we""ird col"), typeof(n), typeof(r), typeof(b), typeof(untyped) FROM odd ORDER BY rowid`;
    const copy = new Database(target);
    try {
      expect(copy.prepare(typesQuery).all()).toEqual(sql.all(typesQuery));
      const rows = copy.prepare(`SELECT rowid, "we""ird col" AS w, n, r, b, typeof(untyped) AS t FROM odd ORDER BY rowid`).all() as Record<string, unknown>[];
      expect(rows[0]).toMatchObject({ rowid: 5, w: "it's\nmulti-line ✓", n: 9007199254740991, r: 1.5 });
      expect([...(rows[0]!.b as Buffer)]).toEqual([0, 1, 254, 255]);
      expect(rows[1]).toMatchObject({ rowid: 42, w: null, n: -3, t: "text" });
      expect((rows[1]!.b as Buffer).length).toBe(1024 * 1024);
      expect(copy.prepare(`SELECT name FROM sqlite_master WHERE name = 'odd_n'`).get()).toBeTruthy();
    } finally {
      copy.close();
    }

    // The app starts on the copy without re-running any migration.
    const reopened = openSqlite(target);
    onTestFinished(() => reopened.close());
    const before = reopened.all(`SELECT * FROM schema_migrations`).length;
    migrate(reopened);
    expect(reopened.all(`SELECT * FROM schema_migrations`).length).toBe(before);
  });

  it("refuses a dump that stops early", async () => {
    const { dir, sql } = source();
    const lines = [...dumpLines(sql)];
    const dumpPath = writeDump(dir, lines.slice(0, -1));
    await expect(importDump(dumpPath, join(dir, "copy.db"))).rejects.toThrow(/incomplete/);
  });

  it("reports a table whose row count differs from the source", async () => {
    const { dir, sql } = source();
    const dumpPath = writeDump(dir, dumpLines(sql));
    const text = readFileSync(dumpPath, "utf8").replace(/"counters":250/, '"counters":251');
    writeFileSync(dumpPath, text);
    const report = await importDump(dumpPath, join(dir, "copy.db"));
    expect(report.ok).toBe(false);
    expect(report.problems.join(" ")).toMatch(/counters: source 251/);
  });
});
