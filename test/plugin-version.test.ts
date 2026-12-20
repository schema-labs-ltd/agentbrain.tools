import { describe, expect, it } from "vitest";
import { checkVersion } from "../scripts/plugin-version.js";

describe("plugin release version", () => {
  it.each(["plugins/agentbrain/skills/agent-brain/SKILL.md", "plugins/agentbrain/.mcp.json",
    "plugins/removed/old-file", "src/core/guide.ts",
  ])("requires a new version for %s", (path) => {
    expect(() => checkVersion("1.4.0", "1.4.0", ["docs/plugins.md", path])).toThrow("increase");
    expect(() => checkVersion("1.4.0", "1.4.0+build", [path])).toThrow("increase");
  });

  it.each(["1.4.1", "1.5.0", "1.10.0", "2.0.0"])("accepts %s after 1.4.0", (version) => {
    expect(() => checkVersion("1.4.0", version, ["src/core/guide.ts"])).not.toThrow();
  });

  it("allows marketplace-only alignment and rejects downgrades and malformed versions", () => {
    expect(() => checkVersion("1.4.0", "1.4.0", [".agents/plugins/marketplace.json"])).not.toThrow();
    expect(() => checkVersion("1.4.0", "1.3.99", [])).toThrow();
    expect(() => checkVersion("1.4.0", "1.4", ["src/core/guide.ts"])).toThrow();
    expect(() => checkVersion("", "1.5.0", ["src/core/guide.ts"])).toThrow();
  });
});
