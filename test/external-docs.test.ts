import { describe, expect, it } from "vitest";
import { inspectDocs } from "../scripts/docs.js";
import { checkExternal, type Result } from "../scripts/external-docs.js";

const link = (href: string, file = "README.md") => ({ href, file });
const base = "https://marked.js.org/";
const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });
const status = (code: number) => async () => new Response(null, { status: code });

describe("external documentation checks", () => {
  it("shares Markdown link discovery with the offline checks", () => {
    const { external } = inspectDocs(import.meta.dirname + "/..");
    expect(external).toContainEqual(link("https://agentbrain.tools"));
    expect(external).toContainEqual(link("https://www.standardwebhooks.com/", "docs/events.md"));
    expect(external.some(({ href }) => href.startsWith("http://localhost"))).toBe(false);
    expect(external.some(({ href }) => href.includes("brain.example.com"))).toBe(false);
  });

  it("checks one anonymous GET per page, without fragments or duplicate source names", async () => {
    const seen: string[] = [];
    const results = await checkExternal([
      link(base), link(base + "#intro"), link(base + "#examples", "docs/start.md"),
    ], async (req) => {
      expect(req.method).toBe("GET");
      expect(req.credentials).toBe("omit");
      expect(req.redirect).toBe("manual");
      expect(req.headers.has("cookie") || req.headers.has("authorization")).toBe(false);
      expect(req.signal).toBeInstanceOf(AbortSignal);
      seen.push(req.url);
      return new Response("page contents");
    });
    expect(seen).toEqual([base]);
    expect(results).toEqual([{ url: base, files: ["README.md", "docs/start.md"], status: "ok", reason: "HTTP 200" }]);
  });

  it("follows relative and reviewed HTTPS redirects and cancels every body", async () => {
    const seen: string[] = [];
    let cancelled = 0;
    const [result] = await checkExternal([link(base)], async ({ url }) => {
      seen.push(url);
      const location = ["/docs", "https://highlightjs.org/"][seen.length - 1];
      const body = new ReadableStream({ cancel() { cancelled++; } });
      return new Response(body, location ? { status: 301, headers: { location } } : {});
    });
    expect(result?.status).toBe("ok");
    expect(seen).toEqual([base, base + "docs", "https://highlightjs.org/"]);
    expect(cancelled).toBe(3);
  });

  it.each([
    [404, "missing"], [410, "missing"], [429, "unavailable"], [503, "unavailable"],
    [401, "review"], [403, "review"], [302, "review"], [400, "review"],
  ] as const)("distinguishes HTTP %s results", async (code, expected) => {
    const [result] = await checkExternal([link(base)], status(code));
    expect(result?.status).toBe(expected);
  });

  it.each([
    "http://marked.js.org/", "https://127.0.0.1/", "https://marked.js.org:8080/",
    "https://other.invalid/private", "https://someone:private@marked.js.org/", "https://marked.js.org/?token=private",
    "https://marked.js.org.other.invalid/", "//marked.js.org/", "not a URL",
  ])("reviews an unapproved target without fetching or printing it (%s)", async (href) => {
    let sent = 0;
    const results = await checkExternal([link(href)], async () => { sent++; return new Response(); });
    expect(sent).toBe(0);
    expect(results[0]?.status).toBe("review");
    expect(JSON.stringify(results)).not.toContain("private");
  });

  it("reviews an unapproved redirect without following it", async () => {
    const seen: string[] = [];
    const result = await checkExternal([link(base)], async ({ url }) => {
      seen.push(url);
      return redirect("https://other.invalid/?token=private");
    });
    expect(seen).toEqual([base]);
    expect(result[0]?.status).toBe("review");
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("withholds an unreviewed destination while retaining its source file", async () => {
    const results = await checkExternal([link("https://other.invalid/token", "docs/release.md")], status(200));
    expect(results).toEqual([{
      url: "(withheld)", files: ["docs/release.md"], status: "review", reason: "unapproved destination",
    }]);
  });

  it.each(["loop", "long"])("bounds a %s redirect chain", async (mode) => {
    let calls = 0;
    const [result] = await checkExternal([link(base)], async () => {
      calls++;
      if (calls > 6) throw new Error("unbounded");
      return redirect(mode === "loop" ? base : "/page" + calls);
    });
    expect(result?.status).toBe("review");
    expect(calls).toBeLessThanOrEqual(mode === "loop" ? 1 : 6);
  });

  it("continues after a timeout or transport failure without echoing errors", async () => {
    const results: Result[] = await checkExternal([link(base), link(base + "later"), link(base + "ok")], async ({ url }) => {
      if (url === base) throw new DOMException("private", "TimeoutError");
      if (url === base + "later") throw new Error("private");
      return new Response();
    });
    expect(results.map((r) => r.status)).toEqual(["unavailable", "unavailable", "ok"]);
    expect(results[0]?.reason).toMatch(/timed out/);
    expect(JSON.stringify(results)).not.toContain("private");
  });
});
