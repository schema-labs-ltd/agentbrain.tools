import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dumpLines } from "../src/core/dump.js";
import { importDump } from "../src/node/import.js";
import { openSqlite } from "../src/node/sqlite.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agentbrain-restore-"));
  dirs.push(dir);
  const source = openSqlite(":memory:");
  source.run("CREATE TABLE notes (body TEXT)");
  source.run("INSERT INTO notes VALUES (?)", "New copy");
  const dump = join(dir, "transfer file.ndjson");
  const target = join(dir, "test data.db");
  const lines = [...dumpLines(source)];
  writeFileSync(dump, lines.join(""));
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/node/import.ts", dump, target, ...args], { encoding: "utf8" });
  return { dir, dump, target, lines, run };
}

function oldDatabase(target: string) {
  const db = new Database(target);
  db.exec("CREATE TABLE notes (body TEXT)");
  db.prepare("INSERT INTO notes VALUES (?)").run("Older notes");
  db.close();
}

function body(file: string) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return db.prepare("SELECT body FROM notes").pluck().get();
  } finally {
    db.close();
  }
}

describe("offline database imports", () => {
  it("keeps earlier staging files and the destination after an incomplete CLI restore", () => {
    const { dir, dump, target, lines, run } = fixture();
    oldDatabase(target);
    writeFileSync(dump, lines.slice(0, -1).join(""));
    const prior = ["", "-shm", "-wal"].map(s => target + ".importing" + s);
    for (const file of prior) writeFileSync(file, "Earlier work");
    const before = readdirSync(dir).sort();
    const result = run("--replace");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/incomplete/);
    expect(readdirSync(dir).sort()).toEqual(before);
    for (const file of prior) expect(readFileSync(file, "utf8")).toBe("Earlier work");
    expect(body(target)).toBe("Older notes");
  });

  it("publishes a private verified file and refuses a second import without explicit replacement", async () => {
    const { dump, target, run } = fixture();
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, tables: { notes: { match: true } } });
    if (process.platform !== "win32") expect(statSync(target).mode & 0o077).toBe(0);
    expect(body(target)).toBe("New copy");
    const bytes = readFileSync(target);
    await expect(importDump(dump, target)).rejects.toThrow(/already exists/);
    expect(run().status).toBe(1);
    expect(readFileSync(target)).toEqual(bytes);
  });

  it("keeps the old database as a readable backup when the CLI replaces it", () => {
    const { dir, target, run } = fixture();
    oldDatabase(target);
    const previous = readFileSync(target);
    const result = run("--replace");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).ok).toBe(true);
    const backups = readdirSync(dir).filter(name => name.startsWith("test data.db.before-import-"));
    expect(backups).toHaveLength(1);
    const backup = join(dir, backups[0]!);
    expect(readFileSync(backup)).toEqual(previous);
    expect(body(backup)).toBe("Older notes");
    expect(body(target)).toBe("New copy");
  });

  it("rejects ambiguous record sequences and removes only its own incomplete copy", async () => {
    const { dir, dump, target, lines } = fixture();
    const before = readdirSync(dir).sort();
    const [header, rows, end] = lines;
    for (const text of [
      [header, header, rows, end], [rows, header, end], [header, end, rows], [header, rows, end, end],
      [header, '{"kind":"unexpected"}\n', rows, end], [header, rows], ['{"kind":'],
    ]) {
      writeFileSync(dump, text.join(""));
      await expect(importDump(dump, target)).rejects.toThrow();
      expect(readdirSync(dir).sort()).toEqual(before);
    }
    writeFileSync(dump, lines.join("").replace('"notes":1', '"notes":2'));
    expect((await importDump(dump, target)).ok).toBe(false);
    expect(existsSync(target)).toBe(false);
    oldDatabase(target);
    const result = await importDump(dump, target, { replace: true });
    expect(result.ok).toBe(false);
    expect(body(target)).toBe("Older notes");
  });

  it("rejects damaged UTF-8, empty schemas and missing inputs before replacing the old file", async () => {
    const { dir, dump, target, lines } = fixture();
    oldDatabase(target);
    const previous = readFileSync(target);
    const transfer = Buffer.from(lines.join(""));
    const index = transfer.indexOf("New copy");
    expect(index).toBeGreaterThan(0);
    transfer[index] = 0xff;
    writeFileSync(dump, transfer);
    const restore = () => importDump(dump, target, { replace: true });
    await expect(restore()).rejects.toThrow(/encoded|UTF-8/i);
    writeFileSync(dump, [...dumpLines(openSqlite(":memory:"))].join(""));
    await expect(restore()).rejects.toThrow(/no tables/);
    rmSync(dump);
    await expect(restore()).rejects.toThrow(/ENOENT/);
    await expect(importDump(target, target, { replace: true })).rejects.toThrow(/separate/);
    expect(readdirSync(dir)).toEqual(["test data.db"]);
    expect(readFileSync(target)).toEqual(previous);
  });

  it("keeps real replacement characters and a multibyte character split across stream chunks", async () => {
    const { target, dump, lines } = fixture();
    const text = lines.join("").replaceAll("\n", "\r\n");
    const before = Buffer.byteLength(text.slice(0, text.indexOf("New copy")));
    const value = "a".repeat(65535 - before) + "🌊�";
    writeFileSync(dump, text.replace("New copy", value).trimEnd());
    expect((await importDump(dump, target)).ok).toBe(true);
    expect(body(target)).toBe(value);
  });

  it("refuses overlapping imports and rechecks the destination after reading the dump", async () => {
    const { dir, dump, target } = fixture();
    const first = importDump(dump, target);
    const second = importDump(dump, target);
    const settled = await Promise.allSettled([first, second]);
    expect(settled.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const late = join(dir, "late.db");
    const next = importDump(dump, late);
    writeFileSync(late, "Other copy");
    await expect(next).rejects.toThrow();
    expect(readFileSync(late, "utf8")).toBe("Other copy");
    const replacement = importDump(dump, target, { replace: true });
    writeFileSync(target, "Changed by another operation");
    await expect(replacement).rejects.toThrow(/changed/);
    expect(readFileSync(target, "utf8")).toBe("Changed by another operation");
    expect(readdirSync(dir).sort()).toEqual(["late.db", "test data.db", "transfer file.ndjson"]);
  });

  it("leaves an existing lock, pending SQLite files and colliding backups alone", async () => {
    const { dir, dump, target } = fixture();
    const replace = () => importDump(dump, target, { replace: true });
    const lock = target + ".import-lock";
    mkdirSync(lock);
    writeFileSync(join(lock, "copy.db"), "Interrupted");
    await expect(replace()).rejects.toThrow(/import-lock/);
    expect(readFileSync(join(lock, "copy.db"), "utf8")).toBe("Interrupted");
    rmSync(lock, { recursive: true });
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      writeFileSync(target + suffix, "Pending");
      await expect(replace()).rejects.toThrow(/SQLite/);
      expect(readFileSync(target + suffix, "utf8")).toBe("Pending");
      expect(existsSync(target)).toBe(false);
      rmSync(target + suffix);
    }
    oldDatabase(target);
    const busy = new Database(target);
    try {
      busy.pragma("journal_mode = WAL");
      busy.exec("INSERT INTO notes VALUES ('Live')");
      await expect(replace()).rejects.toThrow(/SQLite/);
      expect(busy.prepare("SELECT count(*) FROM notes").pluck().get()).toBe(2);
    } finally {
      busy.close();
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const backup = target + ".before-import-2026-01-01T00-00-00-000Z";
    writeFileSync(backup, "Already here");
    const before = readdirSync(dir).sort();
    await expect(replace()).rejects.toThrow();
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(readFileSync(backup, "utf8")).toBe("Already here");
    expect(body(target)).toBe("Older notes");
  });
});
