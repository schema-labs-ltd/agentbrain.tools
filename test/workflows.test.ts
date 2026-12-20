import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

type Step = { id?: string; if?: string; run?: string; env?: Record<string, string>; "continue-on-error"?: boolean };
type Job = {
  uses?: string;
  if?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  steps?: Step[];
  "continue-on-error"?: boolean;
};

function jobs(name: string): Record<string, Job> {
  return parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8")).jobs;
}

const ci = jobs("ci");
const deploy = jobs("deploy");

describe("workflow dependencies", () => {
  it("passes the complete CI job set to verify even on failures and skips", () => {
    const verify = ci.verify!;
    expect(verify.if).toBe("always()");
    expect(verify.needs).toBeInstanceOf(Array);
    expect(new Set(verify.needs)).toEqual(new Set(Object.keys(ci).filter((name) => name !== "verify")));
    const gate = verify.steps!.find((step) => step.run?.includes("scripts/checks.ts verify"));
    expect(gate?.env?.CI_RESULTS).toBe("${{ toJSON(needs) }}");
    expect(gate?.if).toBeUndefined();
    expect(gate?.["continue-on-error"]).toBeUndefined();
    expect(verify["continue-on-error"]).toBeUndefined();
  });

  it.each([
    ["test", "typecheck", "npm run typecheck"],
    ["test", "unit", "npm test"],
    ["test", "build", "npm run build"],
    ["docker", "runtime", "npm run test:docker"],
    ["terraform", "format", "terraform fmt -check -recursive infra"],
    ["terraform", "validate", "terraform -chdir=infra/$stack validate"],
  ])("reports the actual outcome for %s.%s", (jobName, id, command) => {
    const job = ci[jobName]!;
    const step = job.steps!.find((s) => s.id === id);
    expect(step?.run?.split("\n").map((line) => line.trim())).toContain(command);
    expect(step?.if).toBeUndefined();
    expect(job.outputs?.[id]).toBe("${{ steps." + id + ".outcome }}");
  });

  it("gates infrastructure, image, deployment and public checks on their prerequisites", () => {
    expect(deploy.ci?.uses).toBe("./.github/workflows/ci.yml");
    expect(deploy.ci?.if).toBeUndefined();
    expect(deploy.ci?.["continue-on-error"]).toBeUndefined();
    for (const [jobName, prerequisite] of [["infra", "ci"], ["image", "infra"], ["deploy", "image"], ["smoke", "deploy"]] as const) {
      const job = deploy[jobName]!;
      expect([job.needs].flat(), jobName).toContain(prerequisite);
      expect(job.if, jobName).toBeUndefined(); // Keep GitHub's default success() condition.
      expect(job["continue-on-error"], jobName).toBeUndefined();
    }
    const check = deploy.smoke!.steps!.find((s) => s.run === "npm run canary");
    expect(check?.env).toEqual({ AGENTBRAIN_URL: "https://agentbrain.tools" });
    expect(check?.if).toBeUndefined();
    expect(check?.["continue-on-error"]).toBeUndefined();
  });
});
