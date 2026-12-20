import { describe, expect, it } from "vitest";
import { selectChecks, verify } from "../scripts/checks.js";

describe("CI selection", () => {
  it.each(["src/core/oauth.ts", "src/core/jwt.ts", "src/node/main.ts", "scripts/test-client.ts",
    "scripts/oauth-metadata.ts", "scripts/docker-metadata.ts", "scripts/metadata-server.mjs", "test/oauth-metadata.test.ts",
    "scripts/ci-reports.ts", "Dockerfile", "compose.yaml", "package-lock.json", ".github/workflows/ci.yml",
  ])("checks metadata over HTTPS for %s", (path) => {
    expect(selectChecks([path]).metadata).toBe(true);
  });

  it("skips the HTTPS fixture on a docs-only change", () => {
    expect(selectChecks(["docs/events.md"]).metadata).toBe(false);
  });

  it.each(["scripts/ci-reports.ts", "test/ci-reports.test.ts"])("exercises each Docker reporter for %s", (path) => {
    expect(selectChecks([path])).toMatchObject({ upgrade: true, channel: true, events: true });
  });

  it.each([
    "src/core/schema.ts", "src/core/websession.ts", "src/core/oauth.ts", "src/core/store.ts", "src/core/events.ts",
    "src/node/main.ts", "src/node/sqlite.ts", "Dockerfile", ".dockerignore", "compose.yaml", ".env.example",
    "scripts/upgrade.ts", "scripts/compose.ts", "scripts/test-client.ts", "test/upgrade.test.ts",
    ".railway/railway.ts", "test/railway.test.ts",
    "package.json", "package-lock.json", "tsconfig.build.json", ".github/workflows/ci.yml", "scripts/checks.ts",
  ])("checks the previous version for %s", (path) => {
    expect(selectChecks(["docs/self-hosting.md", path]).upgrade).toBe(true);
  });

  it("skips an unrelated upgrade for docs, client and hosting changes", () => {
    expect(selectChecks(["docs/events.md", "src/channel/main.ts", "infra/README.md"]).upgrade).toBe(false);
  });

  it.each(["src/core/site.ts", "src/core/app.ts", "src/core/websession.ts", "src/node/main.ts", "scripts/test-client.ts",
    "playwright.config.ts", "test/browser-fixture.ts", "test/browser-server.ts", "test/browser-policy.ts", "test/browser-policy.test.ts",
    "test/website.browser.ts", "test/helpers.ts", "package-lock.json", ".github/workflows/ci.yml",
  ])("runs the browser for %s", (path) => {
    expect(selectChecks([path]).browser).toBe(true);
  });

  it("does not launch a browser for changes to unrelated files", () => {
    expect(selectChecks(["src/channel/main.ts", "docs/website.md", "infra/README.md"]).browser).toBe(false);
  });

  it.each(["src/channel/main.ts", "src/channel/bridge.ts", "src/core/events.ts", "src/core/oauth.ts", "src/core/mcp.ts",
    "src/node/main.ts", "scripts/channel-stdio.ts", "scripts/test-client.ts", "compose.yaml", "scripts/compose.ts",
    "package-lock.json", "tsconfig.build.json", ".github/workflows/ci.yml",
  ])("checks the built channel for %s", (path) => {
    expect(selectChecks([path]).channel).toBe(true);
  });

  it("does not start a bridge for a documentation or browser test change", () => {
    expect(selectChecks(["docs/events.md", "test/website.browser.ts"]).channel).toBe(false);
  });

  it.each(["src/core/events.ts", "src/core/oauth.ts", "src/node/main.ts", "src/node/server.ts", "scripts/docker-events.ts",
    "scripts/events-receiver.mjs", "scripts/docker-check.ts", "scripts/test-client.ts", "compose.yaml", "scripts/compose.ts", "test/node-events.test.ts", "test/events.test.ts",
    "package-lock.json", "Dockerfile", "tsconfig.build.json", ".github/workflows/ci.yml",
  ])("exercises Docker webhook delivery for %s", (path) => {
    expect(selectChecks([path]).events).toBe(true);
  });

  it("skips the Docker receiver for docs or unrelated tests", () => {
    expect(selectChecks(["docs/events.md", "test/website.browser.ts", "src/channel/main.ts"]).events).toBe(false);
  });

  it.each(["plugins/agentbrain/skills/agent-brain/SKILL.md", "plugins/agentbrain/assets/icon.svg", "plugins/agentbrain/.mcp.json",
    ".agents/plugins/marketplace.json", ".claude-plugin/marketplace.json", "src/core/guide.ts", "src/core/mcp.ts",
    "scripts/sync-guide.ts", "scripts/plugin-version.ts", "scripts/claude-cli/package-lock.json", "test/plugins.test.ts", "test/plugin-version.test.ts",
    ".github/workflows/ci.yml", "package-lock.json",
  ])("validates the packaged plugin for %s", (path) => {
    expect(selectChecks([path]).plugin).toBe(true);
  });

  it("skips CLI installation for unrelated changes", () => {
    expect(selectChecks(["docs/events.md", "src/core/site.ts", "src/channel/main.ts"]).plugin).toBe(false);
  });

  it.each(["README.md", "docs/events.md", "docs/other/page.md", "test/docs.test.ts", "scripts/docs.ts",
    ".env.example", "compose.yaml", "src/core/instance.ts", "src/channel/main.ts", "src/node/server.ts",
    "scripts/external-docs.ts", "test/external-docs.test.ts",
    "package-lock.json", ".github/workflows/ci.yml",
  ])("checks the documentation for %s", (path) => {
    expect(selectChecks([path]).docs).toBe(true);
  });
});

describe("overall CI result", () => {
  const needs = {
    changes: { result: "success", outputs: { upgrade: "true", browser: "true", channel: "true", events: "true", plugin: "true", docs: "true", metadata: "true" } },
    docs: { result: "success" },
    plugin: { result: "success" },
    docker: { result: "success", outputs: { runtime: "success", upgrade: "success", channel: "success", events: "success", metadata: "success" } },
    "website-browser": { result: "success" },
    test: { result: "success", outputs: { typecheck: "success", unit: "success", build: "success" } },
    terraform: { result: "success", outputs: { format: "success", validate: "success" } },
  };

  it("accepts a complete run or an intentional skip", () => {
    expect(() => verify(needs)).not.toThrow();
    expect(() => verify({
      ...needs, changes: { result: "success", outputs: { upgrade: "false", browser: "false", channel: "false", events: "false", plugin: "false", docs: "false", metadata: "false" } },
      docs: { result: "skipped" },
      plugin: { result: "skipped" },
      docker: { result: "success", outputs: { runtime: "success", upgrade: "skipped", channel: "skipped", events: "skipped", metadata: "skipped" } },
      "website-browser": { result: "skipped" },
    })).not.toThrow();
  });

  it.each([
    ["test", "typecheck"], ["test", "unit"], ["test", "build"],
    ["docker", "runtime"], ["terraform", "format"], ["terraform", "validate"],
  ] as const)("requires %s.%s even when its job reports success", (job, step) => {
    for (const value of ["skipped", "failure", "cancelled", "", undefined]) {
      const outputs: Record<string, string> = { ...needs[job].outputs };
      if (value === undefined) delete outputs[step];
      else outputs[step] = value;
      expect(() => verify({ ...needs, [job]: { result: "success", outputs } })).toThrow(`${job}.${step}`);
    }
  });

  it.each(["skipped", "failure", "cancelled"])("rejects a %s required check", (result) => {
    expect(() => verify({ ...needs, docker: { result } })).toThrow("docker");
    expect(() => verify({ ...needs, terraform: { result } })).toThrow("terraform");
    expect(() => verify({ ...needs, "website-browser": { result } })).toThrow("website-browser");
    expect(() => verify({ ...needs, plugin: { result } })).toThrow("plugin");
    expect(() => verify({ ...needs, docs: { result } })).toThrow("docs");
    expect(() => verify({ ...needs, docker: { result: "success", outputs: { upgrade: result } } })).toThrow("upgrade");
    expect(() => verify({ ...needs, docker: { result: "success", outputs: { upgrade: "success", channel: result } } })).toThrow("channel-stdio");
    expect(() => verify({ ...needs, docker: { result: "success", outputs: { ...needs.docker.outputs, events: result } } })).toThrow("docker-events");
    expect(() => verify({ ...needs, docker: { result: "success", outputs: { ...needs.docker.outputs, metadata: result } } })).toThrow("docker-metadata");
  });

  it("fails closed on missing jobs, selectors or step results", () => {
    expect(() => verify({ ...needs, changes: { result: "success", outputs: { ...needs.changes.outputs, metadata: "" } } })).toThrow("metadata selection");
    expect(() => verify({ ...needs, docker: { result: "success", outputs: { ...needs.docker.outputs, metadata: "" } } })).toThrow("docker-metadata");
    expect(() => verify({})).toThrow("changes");
    expect(() => verify({ ...needs, docs: { result: "" } })).toThrow("docs");
    expect(() => verify({ ...needs, changes: { result: "success", outputs: { upgrade: "true", browser: "true", channel: "true", events: "true", plugin: "true" } } })).toThrow("docs selection");
    expect(() => verify({ ...needs, plugin: { result: "" } })).toThrow("plugin");
    expect(() => verify({ ...needs, changes: { result: "success", outputs: { upgrade: "true", browser: "true", channel: "true", events: "true" } } })).toThrow("plugin selection");
    expect(() => verify({ ...needs, changes: { result: "success" } })).toThrow("upgrade");
    expect(() => verify({ ...needs, docker: { result: "success" } })).toThrow("upgrade");
    expect(() => verify({ ...needs, docker: { result: "success", outputs: { upgrade: "success" } } })).toThrow("channel-stdio");
    expect(() => verify({ ...needs, docker: { result: "success", outputs: { upgrade: "success", channel: "success" } } })).toThrow("docker-events");
    expect(() => verify({ ...needs, changes: { result: "success", outputs: { upgrade: "true", browser: "true", channel: "true" } } })).toThrow("events selection");
  });
});
