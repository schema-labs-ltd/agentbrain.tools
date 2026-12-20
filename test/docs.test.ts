import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDocs, inspectDocs } from "../scripts/docs.js";

const page = [
  "# Set up",
  "[Same page](#step-1) and [root](../README.md#agent-brain)",
  "## Step", "## Step", "![icon](icon.svg)",
  "## Using `npm` with [Codex](https://example.invalid)",
  "[Section](#using-npm-with-codex)",
  "Run `npm run check:docs`.",
  "",
  "| Variable | Meaning |", "| --- | --- |",
  ...["OWNER", "SAMPLE", "DOCKER", "HOST", "CHANNEL"].map((name) => "| `" + name + "` | [Help](#set-up) |"),
].join("\n");

function inspectFixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "agentbrain-docs-"));
  try {
    for (const [path, text] of Object.entries({
      "README.md": "# Agent Brain\n[Setup](docs/set%20up.md#set-up)\n[Offline](https://example.invalid)\n",
      "docs/set up.md": page,
      "docs/icon.svg": "<svg/>",
      ".env.example": "# SAMPLE=default",
      "compose.yaml": "services:\n  agentbrain:\n    environment:\n      DOCKER: x\n",
      "src/core/instance.ts": "export interface InstanceConfig {\n  OWNER?: string;\n}",
      "src/node/server.ts": "const host = env.HOST;",
      "src/channel/main.ts": "const channel = env.CHANNEL;",
      "package.json": JSON.stringify({ scripts: { "check:docs": "check" } }),
      ...files,
    })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return inspectDocs(root);
  } finally {
    rmSync(root, { recursive: true });
  }
}

function fixture(files: Record<string, string>) {
  return inspectFixture(files).errors;
}

describe("offline documentation checks", () => {
  it("finds published references and images but ignores links inside examples and email addresses", () => {
    const file = "docs/links.md";
    const { external } = inspectFixture({ [file]: [
      "[Spec][ref] and ![logo](https://example.invalid/logo.svg)",
      '<a href="https://example.invalid/help">Help</a>',
      "", "[Contact](mailto:owner@example.invalid)",
      "`[inline](https://example.invalid/inline)`",
      "```md", "[Example](https://example.invalid/fenced)", "```",
      "", "[ref]: https://example.invalid/spec#intro",
    ].join("\n") });
    expect(external.filter((entry) => entry.file === file)).toEqual([
      { file, href: "https://example.invalid/spec#intro" },
      { file, href: "https://example.invalid/logo.svg" },
      { file, href: "https://example.invalid/help" },
    ]);
  });

  it("keeps links in the published pages valid when other files move", () => {
    expect(checkDocs(join(import.meta.dirname, ".."))).toEqual([]);
  });

  it("accepts relative paths, encoded spaces, repeated headings, formatted headings, JSON and JSONC", () => {
    expect(fixture({ "docs/nested/examples.md": [
      "See [setup](../set%20up.md#step).",
      "```json", '{"key": 42}', "```",
      "```jsonc", '{ // sample', '  "key": true,', "}", "```",
      "```text", "[Example only](missing.md)", "```",
    ].join("\n") })).toEqual([]);
  });

  it.each([
    ["[missing](broken.md)", "broken.md"],
    ["[missing anchor](#absent)", "#absent"],
    ["[broken reference][guide]\n\n[guide]: ../README.md#renamed", "#renamed"],
    ["![broken](icons/missing.svg)", "icons/missing.svg"],
    ['<a href="./missing.html">Link</a>', "missing.html"],
    ['<img src="./missing.png" alt="Image">', "missing.png"],
    ["[bad](bad%ZZ.md)", "bad%ZZ.md"],
    ["[outside](../../not-in-the-checkout)", "not-in-the-checkout"],
    ["| Link |\n| --- |\n| [bad](#unknown) |", "#unknown"],
    ["~~~json\n{bad}\n~~~", "json"],
    ["```json\n{\"name\": 1,}\n```", "json"],
    ["```jsonc\n{ // unfinished\n```", "jsonc"],
    ["Run `npm run test:typo`.", "test:typo"],
  ])("reports the file and cause for %s", (example, reason) => {
    const errors = fixture({ "docs/bad.md": example }).join("\n");
    expect(errors).toContain("docs/bad.md");
    expect(errors).toContain(reason);
  });

  it("reports unknown settings and omissions on both sides", () => {
    const errors = fixture({
      "docs/set up.md": page.replace("OWNER", "OLD_OWNER"),
      ".env.example": "SAMPLE=value\n# NEW_SAMPLE=empty",
      "src/node/server.ts": "const host = env.HOST; const extra = process.env.NEW_SERVER;",
      "src/channel/main.ts": "env.CHANNEL; env.NEW_CHANNEL;",
      "src/channel/config.ts": 'process.env["OTHER_SETTING"];',
      "src/core/instance.ts": "export interface InstanceConfig {\n  OWNER?: string;\n  NEW_CONFIG?: string;\n}",
      "compose.yaml": "services:\n  agentbrain:\n    environment:\n      DOCKER: x\n      NEW_COMPOSE: y\n",
    });
    for (const name of ["OLD_OWNER", "OWNER", "NEW_SAMPLE", "NEW_SERVER", "NEW_CHANNEL", "NEW_COMPOSE", "NEW_CONFIG", "OTHER_SETTING"]) {
      expect(errors.some((error) => error.split(/\W/).includes(name)), name).toBe(true);
    }
  });
});
