import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDockerCheck, serverDiagnostics } from "../scripts/ci-reports.js";

const privateValue = "private-fixture-value";
const line = (extra = {}) => JSON.stringify({
  level: "info", svc: "agentbrain", time: "2026-12-20T11:02:03.004Z", msg: "request",
  method: "POST", path: "/mcp", status: 200, ms: 12, ...extra,
});

describe("server diagnostics", () => {
  it("only keeps known fields and strips queries, addresses, errors and arbitrary paths", () => {
    const logs = serverDiagnostics([
      privateValue, "null", "{", "[]",
      line({ svc: "other" }), line({ msg: privateValue }),
      line({ ua: privateValue, ip: privateValue, body: privateValue, cookie: privateValue, authorization: privateValue }),
      line({ path: "/authorize?token=" + privateValue, status: 401, level: "warn" }),
      line({ path: "/upload/" + privateValue, status: 403, method: privateValue, ms: privateValue, time: privateValue }),
      line({ level: "error", msg: "startup failed", error: { message: privateValue, stack: privateValue } }),
    ].join("\n"));
    expect(logs).not.toContain(privateValue);
    const records = logs.trim().split("\n").map((l) => JSON.parse(l));
    expect(records).toHaveLength(4);
    expect(records[0]).toEqual({
      time: "2026-12-20T11:02:03.004Z", msg: "request", level: "info", method: "POST", path: "/mcp", status: 200, ms: 12,
    });
    expect(records[1]).toMatchObject({ path: "/authorize", status: 401 });
    expect(records[2]).toMatchObject({ path: "[other]", status: 403 });
    expect(records[3]).toMatchObject({ level: "error", msg: "startup failed" });
  });

  it("limits the recorded tail and ignores invalid values", () => {
    const lines = Array.from({ length: 120 }, (_, ms) => line({ ms }));
    const output = serverDiagnostics(lines.join("\n")).trim().split("\n");
    expect(output).toHaveLength(100);
    expect(JSON.parse(output[0]!).ms).toBe(20);
    expect(serverDiagnostics(line({ level: privateValue, status: privateValue }))).not.toContain(privateValue);
  });
});

describe("Docker check reports", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ci-reports-")); });
  afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true }); });
  const xml = () => readFileSync(join(dir, "upgrade.xml"), "utf8");

  it("writes a passing JUnit case and tears down without collecting logs", async () => {
    const compose = vi.fn(() => "");
    await runDockerCheck("upgrade", compose, async () => {}, dir);
    expect(compose).toHaveBeenCalledExactlyOnceWith(["down", "--volumes", "--timeout", "10"]);
    expect(readdirSync(dir)).toEqual(["upgrade.xml"]);
    expect(xml()).toContain('tests="1" failures="0"');
    expect(xml()).toContain('<testcase classname="docker" name="upgrade" time="');
  });

  it("records a failed check before cleanup and rethrows the same error", async () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const fail = new Error(privateValue);
    const compose = vi.fn((args: string[]) => args[0] === "logs" ? line({ ua: privateValue }) : "");
    await expect(runDockerCheck("upgrade", compose, async () => { throw fail; }, dir)).rejects.toBe(fail);
    expect(compose.mock.calls.map(([args]) => args[0])).toEqual(["logs", "down"]);
    expect(String(printed.mock.calls)).not.toContain(privateValue);
    expect(xml()).toContain('tests="1" failures="1"');
    expect(xml()).toContain("<failure");
    expect(xml()).not.toContain(privateValue);
    expect(readFileSync(join(dir, "upgrade.log"), "utf8")).toBe(serverDiagnostics(line()));
  });

  it("does not lose the original failure or skip teardown when reading logs fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fail = new Error("check");
    const compose = vi.fn((args: string[]) => {
      if (args[0] === "logs") throw new Error(privateValue);
      return "";
    });
    await expect(runDockerCheck("upgrade", compose, async () => { throw fail; }, dir)).rejects.toBe(fail);
    expect(compose).toHaveBeenLastCalledWith(["down", "--volumes", "--timeout", "10"]);
    expect(readFileSync(join(dir, "upgrade.log"), "utf8")).not.toContain(privateValue);
    expect(xml()).toContain("<failure");
  });

  it("fails if cleanup fails and preserves simultaneous failures", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const cleanup = new Error("teardown");
    const original = new Error("check");
    const compose = () => { throw cleanup; };
    await expect(runDockerCheck("upgrade", compose, async () => {}, dir)).rejects.toBe(cleanup);
    expect(xml()).toContain("<failure");
    await expect(runDockerCheck("upgrade", compose, async () => { throw original; }, dir)).rejects.toMatchObject({
      errors: [original, cleanup],
    });
  });

  it("preserves a check failure and removes the volume when the report path is unwritable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const conflict = join(dir, "file");
    writeFileSync(conflict, "");
    const fail = new Error("check");
    const compose = vi.fn(() => "");
    await expect(runDockerCheck("upgrade", compose, async () => { throw fail; }, conflict)).rejects.toMatchObject({
      errors: [fail, expect.any(Error)],
    });
    expect(compose).toHaveBeenLastCalledWith(["down", "--volumes", "--timeout", "10"]);
  });
});
