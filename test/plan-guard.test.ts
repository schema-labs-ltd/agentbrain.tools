import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { destructiveChanges, guard, type PlanJson } from "../scripts/plan-guard.js";

const plan = (...changes: [string, string[]][]): PlanJson => ({
  resource_changes: changes.map(([address, actions]) => ({ address, change: { actions } })),
});

describe("Terraform plan guard", () => {
  it("passes creates, updates, reads and no-ops", () => {
    const p = plan(["aws_s3_bucket.a", ["create"]], ["aws_instance.app", ["update"]], ["data.x", ["read"]], ["aws_iam_role.r", ["no-op"]]);
    expect(destructiveChanges(p)).toEqual([]);
    expect(guard(p, false).ok).toBe(true);
    expect(guard({}, false).ok).toBe(true);
  });

  it("fails a delete and both kinds of replacement, naming each resource", () => {
    const p = plan(["aws_instance.app", ["delete", "create"]], ["aws_eip.ip", ["create", "delete"]], ["aws_sns_topic.t", ["delete"]]);
    const result = guard(p, false);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("aws_instance.app (delete, create)");
    expect(result.message).toContain("aws_eip.ip (create, delete)");
    expect(result.message).toContain("aws_sns_topic.t (delete)");
    expect(result.message).toContain("infra-replace-ok");
  });

  it("passes a replacement when the label allows it, still listing it", () => {
    const result = guard(plan(["aws_instance.app", ["delete", "create"]]), true);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("aws_instance.app");
  });

  it("exits non-zero from the command line exactly as CI runs it", () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-guard-"));
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(plan(["aws_instance.app", ["delete", "create"]])));
    const run = (allow: string) =>
      execFileSync(process.execPath, ["--experimental-strip-types", "scripts/plan-guard.ts", file], { env: { ...process.env, ALLOW_REPLACE: allow }, stdio: "pipe" }).toString();
    expect(() => run("false")).toThrow();
    expect(run("true")).toContain("allowed by the infra-replace-ok label");
  });
});
