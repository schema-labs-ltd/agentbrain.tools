import Database from "better-sqlite3";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openSqlite } from "../src/node/sqlite.js";

describe("SQLite statements", () => {
  it("closes a file-backed adapter, releases its journal and preserves committed rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrain-sqlite-"));
    const file = join(dir, "notes.db");
    try {
      const db = openSqlite(file);
      const read = "SELECT title FROM notes WHERE id = ?";
      try {
        db.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT)");
        db.run("INSERT INTO notes VALUES (?, ?)", 1, "Coast");
        expect(db.all(read, 1)).toEqual([{ title: "Coast" }]);
        expect(existsSync(file + "-wal")).toBe(true);
      } finally {
        db.close();
      }
      expect(existsSync(file + "-wal")).toBe(false);
      expect(existsSync(file + "-shm")).toBe(false);
      expect(() => db.all(read, 1)).toThrow(/closed|not open/i);
      const reopened = openSqlite(file);
      try {
        expect(reopened.all(read, 1)).toEqual([{ title: "Coast" }]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prepares each repeated read and write once per connection and always uses current values", () => {
    const left = openSqlite(":memory:");
    const right = openSqlite(":memory:");
    for (const db of [left, right]) db.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
    const write = "INSERT INTO notes (id, body) VALUES (?, ?)";
    const read = "SELECT body FROM notes WHERE id = ?";
    const edit = "UPDATE notes SET body = ? WHERE id = ? RETURNING body";
    const prepare = vi.spyOn(Database.prototype, "prepare");
    try {
      for (const [db, label] of [[left, "Coast"], [right, "Marsh"]] as const) {
        expect(db.run(write, 1, label)).toBe(1);
        expect(db.all(write, 2, null)).toEqual([]);
        expect(db.all(read, 2)).toEqual([{ body: null }]);
        expect(db.all(read, 1)).toEqual([{ body: label }]);
        expect(db.all(edit, label + " ✓", 1)).toEqual([{ body: label + " ✓" }]);
        expect(db.all(edit, "missing", 3)).toEqual([]);
        expect(db.all(read, 1)).toEqual([{ body: label + " ✓" }]);
      }
      for (const text of [write, read, edit]) expect(prepare.mock.calls.filter(([q]) => q === text)).toHaveLength(2);
    } finally {
      prepare.mockRestore();
    }
  });

  it("bounds distinct SQL, keeps hot statements and bypasses oversized or one-off commands", () => {
    const db = openSqlite(":memory:");
    const hot = "SELECT ? AS hot";
    const cold = "SELECT ? AS cold";
    const large = "SELECT ? AS item /*" + "x".repeat(8192) + "*/";
    const prepare = vi.spyOn(Database.prototype, "prepare");
    try {
      db.all(cold, 1);
      for (let i = 0; i < 160; i++) {
        db.all(`SELECT ? AS item${i}`, i);
        expect(db.all(hot, i)).toEqual([{ hot: i }]);
      }
      expect(db.all(cold, 2)).toEqual([{ cold: 2 }]);
      for (const i of [1, 2]) {
        expect(db.all(large, i)).toEqual([{ item: i }]);
        db.all("SELECT 1");
        db.run("CREATE TABLE IF NOT EXISTS notes (id INTEGER)");
        db.all("PRAGMA table_info(notes)");
      }
      const count = (text: string) => prepare.mock.calls.filter(([q]) => q === text).length;
      expect(count(hot)).toBe(1);
      expect(count(cold)).toBe(2);
      expect(count(large)).toBe(2);
      expect(count("SELECT 1")).toBe(2);
      expect(count("CREATE TABLE IF NOT EXISTS notes (id INTEGER)")).toBe(2);
      expect(count("PRAGMA table_info(notes)")).toBe(2);
    } finally {
      prepare.mockRestore();
    }
  });

  it("recovers from constraint, binding and schema errors and joins the current transaction", () => {
    const db = openSqlite(":memory:");
    db.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, data BLOB)");
    const insert = "INSERT INTO notes (id, data) VALUES (?, ?)";
    const read = "SELECT * FROM notes WHERE id = ?";
    const bytes = new Uint8Array([0, 1, 255]);
    expect(db.run(insert, 1, bytes.subarray(1))).toBe(1);
    expect(() => db.run(insert, 1, null)).toThrow(/UNIQUE/);
    expect(() => db.run(insert, 2)).toThrow(/parameter/i);
    expect(db.all(read, 1)).toEqual([{ id: 1, data: Buffer.from([1, 255]) }]);
    expect(() => db.transaction(() => {
      db.transaction(() => db.run(insert, 2, bytes.buffer));
      expect(db.all(read, 2)).toEqual([{ id: 2, data: Buffer.from(bytes) }]);
      throw new Error("Roll back");
    })).toThrow("Roll back");
    expect(db.all(read, 2)).toEqual([]);
    expect(db.run(insert, 2, null)).toBe(1);
    db.run("ALTER TABLE notes ADD COLUMN title TEXT");
    expect(db.all(read, 2)).toEqual([{ id: 2, data: null, title: null }]);
    db.run("DROP TABLE notes");
    expect(() => db.all(read, 1)).toThrow(/no such table/);
    db.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT)");
    db.run("INSERT INTO notes (id, title) VALUES (?, ?)", 1, "New");
    expect(db.all(read, 1)).toEqual([{ id: 1, title: "New" }]);
  });
});
