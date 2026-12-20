/** Exercise the shipped image and Compose file on a private, disposable volume. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { docker, owner, project, target } from "./compose.js";
import { checkMcpLimits } from "./mcp-limits.js";
import { checkMcpScenarios } from "./mcp-scenarios.js";
import { checkOAuthScenarios } from "./oauth-scenarios.js";
import { connect, temporarySignIn, withCleanup } from "./test-client.js";

const image = process.argv[2] ?? "agentbrain:ci";
const { name, compose, start } = project();

function checkConfig() {
  for (const variable of ["PUBLIC_URL", "OWNER_EMAIL", "OWNER_PASSWORD"]) {
    assert.throws(() => compose(["config", "--quiet"], { [variable]: "" }), new RegExp("Set " + variable));
  }
  const settings = JSON.parse(compose(["config", "--format", "json"], { LIMIT_BRAIN_IMAGES: "4", ACCESS_LOG: "off" }));
  const env = settings.services.agentbrain.environment;
  assert.equal(env.ACCESS_LOG, "off");
  assert.equal(env.LIMIT_BRAIN_IMAGES, "4");

  const size = Number(docker(["image", "inspect", "--format", "{{.Size}}", image]));
  const report = `Production image size: ${(size / 1024 ** 2).toFixed(1)} MiB (limit 350 MiB).`;
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + "\n");
  assert(size > 0 && size <= 350 * 1024 ** 2, "Image exceeds its size budget.");

  expectStartupFailure(["OWNER_EMAIL=" + owner.email, "OWNER_PASSWORD=short"], /OWNER_PASSWORD must be at least 12 characters/);
  expectStartupFailure(["PUBLIC_URL=https://server.example.test", "EVENTS_ALLOW_INSECURE_CALLBACKS=1"], /EVENTS_ALLOW_INSECURE_CALLBACKS/);
  console.log("Required settings, Compose overrides and startup checks passed.");
}

function expectStartupFailure(settings: string[], reason: RegExp) {
  // Keep container creation and volume removal outside the startup timeout.
  const invalid = docker(["create", "--network=none", ...settings.flatMap((value) => ["-e", value]), image]);
  try {
    const result = spawnSync("docker", ["start", "--attach", invalid], { encoding: "utf8", timeout: 30_000 });
    if (result.error) throw result.error;
    assert.equal(docker(["inspect", "--format", "{{.State.ExitCode}}", invalid]), "1", "Invalid configuration must stop startup.");
    const logs = result.stdout + result.stderr;
    assert.match(logs, reason);
    assert.doesNotMatch(logs, /"msg":"listening"/);
  } finally {
    docker(["container", "remove", "--force", "--volumes", invalid]);
  }
}

async function checkPersistence(first: string) {
  await withCleanup(async (defer) => {
    const grant = await temporarySignIn(target, "Compose persistence", owner, defer);
    const { client, call } = await connect(target, grant.access_token);
    defer(() => client.close());
    const brain = await call("create_brain", { project: name, title: "Persistence" });
    assert(!brain.isError);
    const { reference, usage } = brain.body;
    defer(async () => {
      const closed = await call("close_brain", { reference, export: true });
      assert.equal(closed.body.export?.reference, reference);
    });
    assert.equal(usage.limits.documentBytes, 1000);
    assert.equal(usage.limits.brainImages, 20);
    const markdown = "x".repeat(800);
    const created = await call("create_document", { reference, title: "Volume check", markdown });
    assert(created.body.warnings.some((s: string) => s.includes("800 of 1000")), "Expected an 80% limit warning.");
    const { id } = created.body.document;
    const rejected = await call("replace_document", { reference, document_id: id, base_revision: 1, markdown: "x".repeat(1001) });
    assert.equal(rejected.body.error?.code, "limit_exceeded");

    async function readBack() {
      const result = await call("read_documents", { reference, document_ids: [id] });
      assert.equal(result.body.documents[0].revision, 1);
      assert.equal(result.body.documents[0].markdown, markdown);
    }
    await readBack();
    compose(["restart", "--timeout", "10"]);
    assert.equal(start(image), first, "Expected the same container after restart.");
    await readBack();

    // Docker sends SIGTERM and escalates to SIGKILL after ten seconds. Only a clean exit passes.
    docker(["stop", "--timeout", "10", first]);
    assert.equal(docker(["inspect", "--format", "{{.State.ExitCode}}", first]), "0");
    assert.notEqual(start(image, true), first, "Expected a new container on the existing volume.");
    await readBack();
    console.log("Document limits, restart, clean SIGTERM and container replacement passed.");
  });
}

checkConfig();
try {
  const id = start(image);
  assert.equal(docker(["exec", id, "id", "-un"]), "node");
  docker(["exec", id, "sh", "-ec", "test -s /data/agentbrain.db && test -w /data/agentbrain.db"]);
  assert.equal((await target.fetch(target.base + "/healthz")).status, 200);
  const env = { ...process.env, AGENTBRAIN_URL: target.base, OWNER_EMAIL: owner.email, OWNER_PASSWORD: owner.password, AGENTBRAIN_API_KEY: "" };
  for (const script of ["canary", "smoke"]) {
    execFileSync("npm", ["run", script], { env, stdio: "inherit", timeout: 120_000 });
  }
  await checkMcpLimits(target, owner);
  console.log("Inline image, declared and streamed MCP size limits passed.");
  await checkMcpScenarios(target, owner);
  console.log("MCP tool list, guide, references, retries, ten concurrent writes, history and closure passed.");
  await checkOAuthScenarios(target, owner);
  console.log("OAuth consent, PKCE, scopes, resource binding, refresh rotation and revocation passed.");
  await checkPersistence(id);
} catch (error) {
  console.error(compose(["logs", "--no-color", "--tail", "100"]));
  throw error;
} finally {
  compose(["down", "--volumes", "--timeout", "10"]);
}
