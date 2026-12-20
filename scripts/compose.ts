/** Disposable Docker Compose project for integration and upgrade checks. */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { liveTarget, type Target } from "./test-client.js";

export const owner = { email: "ci@example.test", password: "ci-password-123456" };
const server = liveTarget("http://127.0.0.1:8787");
// A restart closes the old server's sockets while the Docker CLI blocks our
// event loop. Use fresh connections by default. The early 413 check opts in
// to keep-alive so it can read the response before finishing its upload.
export const target: Target = {
  base: server.base,
  fetch(input, init) {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has("connection")) headers.set("connection", "close");
    return server.fetch(input, { ...init, headers });
  },
};

export function docker(args: string[]) {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 120_000 }).trim();
}

export function project(fixture?: { command: string[]; environment: Record<string, string>; loopbackAlias?: string }) {
  const name = "agentbrain-ci-" + randomUUID();
  // Never use a developer's .env, credentials, existing containers or data volume.
  const args = ["compose", "--project-name", name, "--env-file", "/dev/null", "-f", "compose.yaml", "-f", "-"];
  const env: NodeJS.ProcessEnv = {
    ...process.env, PUBLIC_URL: target.base, OWNER_EMAIL: owner.email, OWNER_PASSWORD: owner.password,
    CLERK_PUBLISHABLE_KEY: "", CLERK_SECRET_KEY: "", ACCESS_LOG: "",
  };
  for (const key of Object.keys(env)) if (key.startsWith("LIMIT_")) delete env[key];
  env.LIMIT_DOCUMENT_BYTES = "1000";

  function compose(command: string[], overrides: NodeJS.ProcessEnv = {}) {
    let input = `services:
  agentbrain:
    image: ${JSON.stringify(image)}
    ports: !override ["127.0.0.1:8787:8787"]
`;
    if (fixture) {
      // Fixture settings apply to this disposable container only. No host mounts or image changes.
      input += "    command: " + JSON.stringify(fixture.command).replaceAll("$", () => "$$") + "\n";
      input += "    environment: " + JSON.stringify(fixture.environment) + "\n";
      if (fixture.loopbackAlias) input += "    extra_hosts: " + JSON.stringify([fixture.loopbackAlias + "=127.0.0.1"]) + "\n";
    }
    return execFileSync("docker", [...args, ...command], {
      input, env: { ...env, ...overrides }, encoding: "utf8", timeout: 120_000, stdio: "pipe",
    }).trim();
  }

  let image = "agentbrain:ci";
  function start(tag: string, recreate = false) {
    image = tag;
    compose(["up", "--no-build", "--wait", "--wait-timeout", "75", recreate ? "--force-recreate" : "--no-recreate"]);
    const id = compose(["ps", "-q", "agentbrain"]);
    const health = docker(["inspect", "--format", "{{.State.Health.Status}}", id]);
    if (health !== "healthy") throw new Error(`Expected a healthy container, got ${health}.`);
    return id;
  }

  return { name, compose, start };
}
