/** Compare the release with the revision actually used by the CI path selector. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import semver from "semver";

export function checkVersion(previous: string, current: string, paths: string[]) {
  if (!semver.valid(previous) || !semver.valid(current)) throw new Error("Expected semantic plugin versions on both revisions.");
  const changed = paths.some((p) => p.startsWith("plugins/") || p === "src/core/guide.ts");
  if (semver.lt(current, previous) || (changed && !semver.gt(current, previous))) {
    throw new Error(`Plugin version must increase from ${previous}. Update both manifests and both marketplace entries.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.argv[2];
  if (!base || !/^[0-9a-f]{40}$/.test(base)) throw new Error("Pass the full base commit SHA.");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
  // Include both paths of a rename and any deletions. The parity tests require all four versions to match.
  const paths = git("diff", "--name-only", "-z", "--no-renames", base, "HEAD", "--", "plugins/", "src/core/guide.ts").split("\0");
  const manifest = "plugins/agentbrain/plugin.json";
  const previous = JSON.parse(git("show", base + ":" + manifest)).version;
  const current = JSON.parse(readFileSync(manifest, "utf8")).version;
  checkVersion(previous, current, paths);
  console.log(`Plugin version check passed (base ${previous}, candidate ${current}).`);
}
