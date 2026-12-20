import Database from "better-sqlite3";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dumpLines } from "../src/core/dump.js";
import { migrate } from "../src/core/schema.js";
import { importDump } from "../src/node/import.js";
import { openSqlite } from "../src/node/sqlite.js";

function source() {
  const dir = mkdtempSync(join(tmpdir(), "agentbrain-dump-"));
  const sql = openSqlite(join(dir, "source.db"));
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
    expect(copy.prepare(typesQuery).all()).toEqual(sql.all(typesQuery));
    const rows = copy.prepare(`SELECT rowid, "we""ird col" AS w, n, r, b, typeof(untyped) AS t FROM odd ORDER BY rowid`).all() as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({ rowid: 5, w: "it's\nmulti-line ✓", n: 9007199254740991, r: 1.5 });
    expect([...(rows[0]!.b as Buffer)]).toEqual([0, 1, 254, 255]);
    expect(rows[1]).toMatchObject({ rowid: 42, w: null, n: -3, t: "text" });
    expect((rows[1]!.b as Buffer).length).toBe(1024 * 1024);
    expect(copy.prepare(`SELECT name FROM sqlite_master WHERE name = 'odd_n'`).get()).toBeTruthy();
    copy.close();

    // The app starts on the copy without re-running any migration.
    const reopened = openSqlite(target);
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
