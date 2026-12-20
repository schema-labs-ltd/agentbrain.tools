/** Standalone review of public references. Pull requests never run this network command. */
import { pathToFileURL } from "node:url";
import { inspectDocs, type DocLink } from "./docs.js";

// Review a new destination before requesting it, including every redirect hop.
const hosts = new Set([
  "agentbrain.tools", "clerk.com", "dashboard.clerk.com", "github.com", "code.claude.com",
  "developers.openai.com", "docs.claude.com", "highlightjs.org", "marked.js.org",
  "modelcontextprotocol.io", "www.standardwebhooks.com",
]);

type Send = (request: Request) => Promise<Response>;
type Outcome = { status: "ok" | "missing" | "unavailable" | "review"; reason: string };
export type Result = Outcome & { url: string; files: string[] };

function approved(href: string, from?: string): string | undefined {
  const target = URL.parse(href, from);
  if (!target || target.protocol !== "https:" || !hosts.has(target.hostname) || target.port ||
      target.username || target.password || target.search) return;
  target.hash = "";
  return target.href;
}

async function checkPage(url: string, send: Send): Promise<Outcome> {
  const seen = new Set<string>();
  const signal = AbortSignal.timeout(10_000);
  try {
    while (seen.size < 6 && !seen.has(url)) {
      seen.add(url);
      const response = await send(new Request(url, { credentials: "omit", redirect: "manual", signal }));
      await response.body?.cancel();
      const reason = "HTTP " + response.status;
      if (response.ok) return { status: "ok", reason };
      if (response.status === 404 || response.status === 410) return { status: "missing", reason };
      if (response.status >= 500 || [408, 429].includes(response.status)) return { status: "unavailable", reason };
      if (![301, 302, 303, 307, 308].includes(response.status)) return { status: "review", reason };
      const location = response.headers.get("location");
      const next = location && approved(location, url);
      if (!next) return { status: "review", reason: reason + " redirect requires review" };
      url = next;
    }
    return { status: "review", reason: "redirect loop or too many redirects" };
  } catch (error) {
    const timeout = signal.aborted || (error instanceof Error && error.name === "TimeoutError");
    return { status: "unavailable", reason: timeout ? "timed out" : "request failed" };
  }
}

export async function checkExternal(links: DocLink[], send: Send = fetch): Promise<Result[]> {
  const results: Result[] = [];
  const pages = new Map<string, Set<string>>();
  for (const { file, href } of links) {
    const url = approved(href);
    if (!url) {
      results.push({ url: "(withheld)", files: [file], status: "review", reason: "unapproved destination" });
      continue;
    }
    const files = pages.get(url) ?? new Set();
    files.add(file);
    pages.set(url, files);
  }
  // One outstanding request at a time. Do not retry or fan out when an origin is unavailable.
  for (const [url, files] of pages) {
    results.push({ url, files: [...files], ...await checkPage(url, send) });
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { external } = inspectDocs(process.cwd());
  const results = await checkExternal(external);
  for (const { status, reason, url, files } of results) {
    console.log(`[${status}] ${url} (${reason}) — ${files.join(", ")}`);
  }
  const unresolved = results.filter((r) => r.status !== "ok").length;
  console.log(`${results.length} public references checked, ${unresolved} unresolved.`);
  if (unresolved) process.exitCode = 1;
}
