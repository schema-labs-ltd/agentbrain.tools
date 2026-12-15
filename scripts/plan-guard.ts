/**
 * Fail a Terraform plan that deletes or replaces any resource, unless the
 * change is explicitly allowed (CI sets ALLOW_REPLACE=true when the PR has the
 * `infra-replace-ok` label).
 *
 *   terraform show -json tfplan > plan.json
 *   node --experimental-strip-types scripts/plan-guard.ts plan.json
 *
 * Plain TypeScript with no imports beyond Node, so CI can run it without
 * installing the project's dependencies.
 */
import { readFileSync } from "node:fs";

export interface PlanJson {
  resource_changes?: { address: string; change: { actions: string[] } }[];
}

/** Addresses of resources the plan deletes, including replacements (delete + create in either order). */
export function destructiveChanges(plan: PlanJson): string[] {
  return (plan.resource_changes ?? [])
    .filter((rc) => rc.change.actions.includes("delete"))
    .map((rc) => `${rc.address} (${rc.change.actions.join(", ")})`);
}

export function guard(plan: PlanJson, allow: boolean): { ok: boolean; message: string } {
  const found = destructiveChanges(plan);
  if (found.length === 0) return { ok: true, message: "Plan guard: no resource is deleted or replaced." };
  const list = found.map((a) => `- ${a}`).join("\n");
  if (allow) return { ok: true, message: `Plan guard: allowed by the infra-replace-ok label:\n${list}` };
  return {
    ok: false,
    message: `Plan guard: this plan deletes or replaces resources in production:\n${list}\nIf that is intended, add the infra-replace-ok label to the PR.`,
  };
}

if (process.argv[1]?.endsWith("plan-guard.ts")) {
  const path = process.argv[2];
  if (!path) throw new Error("usage: plan-guard.ts <plan.json>");
  const result = guard(JSON.parse(readFileSync(path, "utf8")) as PlanJson, process.env.ALLOW_REPLACE === "true");
  console.log(result.message);
  process.exitCode = result.ok ? 0 : 1;
}
