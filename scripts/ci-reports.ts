/** Reports for the disposable Docker commands. Never persist raw Compose output. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const messages = new Set([
  "request", "listening", "startup failed", "unhandled error", "uncaught exception",
  "unhandled rejection", "tool error", "event delivery failed",
]);
const paths = new Set([
  "/", "/mcp", "/healthz", "/login", "/logout", "/keys", "/authorize", "/register", "/token", "/revoke",
  "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp",
]);

/** Only known fields and values from the server logger. No free text, IDs or connection details. */
export function serverDiagnostics(raw: string): string {
  const lines: string[] = [];
  for (const line of raw.trim().split("\n").slice(-100)) {
    try {
      const row = JSON.parse(line);
      if (row?.svc !== "agentbrain" || !messages.has(row.msg) || !["info", "warn", "error"].includes(row.level)) continue;
      const record: Record<string, string | number> = { msg: row.msg, level: row.level };
      if (typeof row.time === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.time)) record.time = row.time;
      if (row.msg === "request") {
        const path = typeof row.path === "string" ? row.path.split("?")[0] : "";
        record.path = paths.has(path) ? path : "[other]";
        if (["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"].includes(row.method)) record.method = row.method;
        if (Number.isInteger(row.status) && row.status >= 100 && row.status <= 599) record.status = row.status;
        if (Number.isSafeInteger(row.ms) && row.ms >= 0) record.ms = row.ms;
      }
      lines.push(JSON.stringify(record));
    } catch {
      // Drop unstructured output, including startup stacks.
    }
  }
  return lines.length ? lines.join("\n") + "\n" : "No structured server entries available.\n";
}

type Check = "docker" | "upgrade" | "channel-stdio" | "docker-events" | "docker-metadata";

/** Collect evidence before teardown. Check and cleanup failures must both reach the caller. */
export async function runDockerCheck(
  name: Check,
  compose: (command: string[]) => string,
  check: () => Promise<void>,
  directory = process.env.CI === "true" ? "test-results/docker" : undefined,
) {
  const started = performance.now();
  const failures: unknown[] = [];
  let log: string | undefined;
  try {
    await check();
  } catch (error) {
    failures.push(error);
    try {
      log = serverDiagnostics(compose(["logs", "--no-color", "--no-log-prefix", "--tail", "100", "agentbrain"]));
    } catch {
      log = "Unable to read the temporary server log.\n";
    }
  } finally {
    try {
      compose(["down", "--volumes", "--timeout", "10"]);
    } catch (error) {
      failures.push(error);
    }
  }

  if (log) console.error(log);
  if (directory) {
    const time = ((performance.now() - started) / 1000).toFixed(3);
    // Only fixed command names and numbers belong in XML. The assertion stays in the job console.
    const failure = failures.length ? '<failure message="Check or teardown failed. See the Actions job."/>' : "";
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="${name}" tests="1" failures="${failure ? 1 : 0}" errors="0" skipped="0" time="${time}">
  <testcase classname="docker" name="${name}" time="${time}">${failure}</testcase>
</testsuite>
`;
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, name + ".xml"), xml);
      if (log) writeFileSync(join(directory, name + ".log"), log);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, "Docker checks, teardown or reporting failed.");
}
