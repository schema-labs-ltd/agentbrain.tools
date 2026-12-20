/** Select supplemental CI checks from a trusted revision and verify their outcomes. */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function selectChecks(paths: string[]) {
  const all = paths.some((p) =>
    /^(package(-lock)?\.json|tsconfig[^/]*\.json|scripts\/checks\.ts|test\/checks\.test\.ts)$/.test(p) ||
    p.startsWith(".github/workflows/"),
  );
  const server = paths.some((p) => p.startsWith("src/core/") || p.startsWith("src/node/"));
  const docker = paths.some((p) =>
    ["Dockerfile", ".dockerignore", ".env.example", "compose.yaml", "scripts/compose.ts", "scripts/ci-reports.ts", "test/ci-reports.test.ts"].includes(p),
  );
  const client = paths.includes("scripts/test-client.ts");
  const railway = paths.some((p) => p.startsWith(".railway/") || p === "test/railway.test.ts");
  return {
    docs: all || paths.some((p) =>
      p.endsWith(".md") || p.startsWith("docs/") || p.startsWith("src/node/") || p.startsWith("src/channel/") ||
      ["src/core/instance.ts", ".env.example", "compose.yaml", "scripts/docs.ts", "test/docs.test.ts",
        "scripts/external-docs.ts", "test/external-docs.test.ts"].includes(p),
    ),
    plugin: all || paths.some((p) =>
      p.startsWith("plugins/") || p.startsWith(".claude-plugin/") || p.startsWith(".agents/plugins/") || p.startsWith("scripts/claude-cli/") ||
      ["src/core/guide.ts", "src/core/mcp.ts", "scripts/sync-guide.ts", "scripts/plugin-version.ts", "test/plugin-version.test.ts", "test/plugins.test.ts"].includes(p),
    ),
    upgrade: all || server || docker || client || railway || paths.includes("scripts/upgrade.ts") || paths.includes("test/upgrade.test.ts"),
    channel: all || server || docker || client || paths.some((p) => p.startsWith("src/channel/") || p === "scripts/channel-stdio.ts"),
    events: all || server || docker || client || paths.some((p) =>
      ["scripts/docker-events.ts", "scripts/events-receiver.mjs", "scripts/docker-check.ts", "test/node-events.test.ts", "test/events.test.ts"].includes(p),
    ),
    metadata: all || server || docker || client || paths.some((p) =>
      ["scripts/oauth-metadata.ts", "scripts/docker-metadata.ts", "scripts/metadata-server.mjs", "test/oauth-metadata.test.ts"].includes(p),
    ),
    browser: all || server || client || paths.some((p) =>
      ["playwright.config.ts", "test/helpers.ts", "test/browser-fixture.ts", "test/browser-server.ts"].includes(p) || p.endsWith(".browser.ts"),
    ),
  };
}

type Job = { result: string; outputs?: Record<string, string> };

/** Missing output must never turn a selected check into an allowed skip. */
export function verify(needs: Record<string, Job>) {
  for (const name of ["changes", "test", "docker", "terraform"]) {
    if (needs[name]?.result !== "success") throw new Error(`${name}: ${needs[name]?.result ?? "missing job"}`);
  }
  function selected(key: string, result: string | undefined, label = key) {
    const value = needs.changes?.outputs?.[key];
    if (value !== "true" && value !== "false") throw new Error(`Missing ${key} selection.`);
    if (result !== (value === "true" ? "success" : "skipped")) throw new Error(`${label}: ${result ?? "missing outcome"}`);
  }
  selected("upgrade", needs.docker?.outputs?.upgrade);
  selected("browser", needs["website-browser"]?.result, "website-browser");
  selected("channel", needs.docker?.outputs?.channel, "channel-stdio");
  selected("events", needs.docker?.outputs?.events, "docker-events");
  selected("plugin", needs.plugin?.result);
  selected("docs", needs.docs?.result);
  selected("metadata", needs.docker?.outputs?.metadata, "docker-metadata");

  // A job can succeed despite a skipped step. Check the original step outcomes too.
  const required = { test: ["typecheck", "unit", "build"], docker: ["runtime"], terraform: ["format", "validate"] };
  for (const [job, steps] of Object.entries(required)) {
    for (const step of steps) {
      const outcome = needs[job]?.outputs?.[step];
      if (outcome !== "success") throw new Error(`${job}.${step}: ${outcome || "missing outcome"}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "verify") {
    verify(JSON.parse(process.env.CI_RESULTS!));
    console.log("All required checks passed.");
  } else {
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
    const previous = process.env.BASE_SHA;
    // Manual deploys have no push event. Exercise all checks against the preceding revision.
    const manual = !previous || /^0+$/.test(previous);
    const base = manual ? git("rev-parse", "HEAD^").trim() : previous;
    if (!/^[0-9a-f]{40}$/.test(base)) throw new Error("Expected a full base commit SHA.");
    // The PR checkout is GitHub's merge commit. Include both paths for renames and deletions.
    const paths = git("diff", "--name-only", "-z", "--no-renames", base, "HEAD", "--").split("\0");
    console.log(`base=${base}`);
    for (const [name, selected] of Object.entries(selectChecks(paths))) console.log(`${name}=${manual || selected}`);
  }
}
