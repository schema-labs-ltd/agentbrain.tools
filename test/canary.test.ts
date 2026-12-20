import { describe, expect, it } from "vitest";
import { checkDeployment } from "../scripts/canary.js";
import { BASE, testInstance } from "./helpers.js";

describe("anonymous deployment check", () => {
  it("checks only public routes, without following redirects, signing in or writing data", async () => {
    const app = testInstance();
    const calls: string[] = [];
    const version = await checkDeployment(BASE + "/", async (request) => {
      expect(request.redirect).toBe("manual");
      expect(request.credentials).toBe("omit");
      expect(request.headers.has("authorization")).toBe(false);
      expect(request.headers.has("cookie")).toBe(false);
      if (request.method === "POST") expect(await request.clone().text()).toBe("{}");
      calls.push(request.method + " " + request.url);
      return app.fetch(request);
    });
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(calls.sort()).toEqual([
      "GET " + BASE + "/",
      "GET " + BASE + "/.well-known/oauth-authorization-server",
      "GET " + BASE + "/.well-known/oauth-protected-resource",
      "GET " + BASE + "/.well-known/oauth-protected-resource/mcp",
      "GET " + BASE + "/healthz",
      "GET " + BASE + "/login",
      "GET " + BASE + "/mcp",
      "GET " + BASE + "/whats-new",
      "GET " + BASE + "/whats-new.xml",
      "POST " + BASE + "/mcp",
    ]);
    for (const table of ["projects", "brains", "oauth_clients", "oauth_tokens", "web_sessions"]) {
      expect(app.sql.all("SELECT COUNT(*) AS n FROM " + table)).toEqual([{ n: 0 }]);
    }
  });

  it("accepts the Clerk login page without contacting Clerk", async () => {
    const app = testInstance(
      { CLERK_PUBLISHABLE_KEY: "pk_test_" + btoa("clerk.brain.test$"), CLERK_SECRET_KEY: "test" },
      { fetch: async () => { throw new Error("Unexpected external request"); } },
    );
    await expect(checkDeployment(BASE, app.fetch)).resolves.toBeTruthy();
  });

  it.each([
    ["GET /healthz", () => new Response("private details", { status: 503 }), "HTTP 503"],
    ["GET /healthz", () => new Response("private details", { status: 200 }), "JSON"],
    ["GET /healthz", () => Response.json({ ok: true }), "version"],
    ["GET /", () => Response.redirect(BASE + "/login"), "HTTP 302"],
    ["GET /.well-known/oauth-protected-resource/mcp", () => Response.json({ resource: BASE }), "resource"],
    ["GET /.well-known/oauth-authorization-server", () => Response.json({ issuer: "https://elsewhere.test" }), "issuer"],
    ["POST /mcp", () => new Response(null, { status: 401 }), "challenge"],
    ["GET /mcp", () => new Response(null, { status: 405 }), "Allow"],
    ["GET /login", () => new Response('<form action="/login"></form>', { headers: { "content-type": "text/html" } }), "Content-Security-Policy"],
    ["GET /whats-new", () => new Response("private details", { headers: { "content-type": "text/html" } }), "release notes"],
    ["GET /whats-new", () => new Response('<h1>What’s new</h1><article id="update"></article>', { headers: { "content-type": "text/html" } }), "Content-Security-Policy"],
    ["GET /whats-new.xml", () => new Response("private details", { headers: { "content-type": "text/html" } }), "RSS"],
    ["GET /whats-new.xml", () => new Response("<rss version=\"2.0\"><channel><item><link>https://old.example/whats-new#old</link></item></channel></rss>", { headers: { "content-type": "application/rss+xml" } }), "latest"],
  ] as const)("flags a broken %s without printing response bodies", async (route, broken, reason) => {
    const app = testInstance();
    const result = checkDeployment(BASE, (req) =>
      req.method + " " + new URL(req.url).pathname === route ? Promise.resolve(broken()) : app.fetch(req),
    );
    await expect(result).rejects.toThrow(route);
    await expect(result).rejects.toThrow(reason);
    await expect(result).rejects.not.toThrow("private details");
  });

  it("reports the failing route when the server is unreachable", async () => {
    await expect(checkDeployment(BASE, async () => { throw new Error("upstream details"); })).rejects.toThrow("GET /healthz");
  });

  it("keeps the HTTP status even when the error body cannot be read", async () => {
    const failure = checkDeployment(BASE, async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error("private upstream diagnostics")); },
    }), { status: 503 }));
    await expect(failure).rejects.toThrow("GET /healthz — expected HTTP 200, got HTTP 503");
    await expect(failure).rejects.not.toThrow("private");
  });

  it.each([
    [502, null, "HTTP 502", 0],
    [200, 262145, "256 KiB", 0],
    [200, null, "256 KiB", 2],
    [200, 24, "256 KiB", 2],
  ] as const)("cancels status %i, declared length %s before buffering excess bytes", async (status, length, reason, expectedReads) => {
    let reads = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads++;
        if (reads > 2) controller.close();
        else controller.enqueue(new Uint8Array(reads === 1 ? 256 * 1024 : 1).fill(32));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const headers = length === null ? undefined : { "content-length": String(length) };
    await expect(checkDeployment(BASE, async () => new Response(stream, { status, headers }))).rejects.toThrow(reason);
    expect(reads).toBe(expectedReads);
    expect(cancelled).toBe(true);
  });

  it("accepts exactly 256 KiB across split UTF-8 sequences", async () => {
    const app = testInstance();
    const bytes = new Uint8Array(256 * 1024).fill(32);
    bytes.set(new TextEncoder().encode('\uFEFF{"note":"☕","ok":true,"version":"1.2.3"}'));
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 24; i++) controller.enqueue(bytes.subarray(i, i + 1));
        controller.enqueue(bytes.subarray(24));
        controller.close();
      },
    });
    const version = await checkDeployment(BASE, (req) => new URL(req.url).pathname === "/healthz"
      ? Promise.resolve(new Response(body, { headers: { "content-length": String(bytes.length) } }))
      : app.fetch(req));
    expect(version).toBe("1.2.3");
  });

  it("withholds errors from a failed response stream", async () => {
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("private response")); },
      pull(controller) { controller.error(new Error("private diagnostics")); },
    });
    const check = checkDeployment(BASE, async () => new Response(body));
    await expect(check).rejects.toThrow("GET /healthz — request failed");
    await expect(check).rejects.not.toThrow("private");
  });

  it("refuses an excessive version string before reporting success", async () => {
    const app = testInstance();
    const version = "1.0.0-" + "private".repeat(100);
    const check = checkDeployment(BASE, (req) => new URL(req.url).pathname === "/healthz"
      ? Promise.resolve(Response.json({ ok: true, version })) : app.fetch(req));
    await expect(check).rejects.toThrow("GET /healthz — missing or invalid version");
    await expect(check).rejects.not.toThrow("private");
  });

  it.each(["https://user:pass@brain.test", "https://brain.test/?key=secret", "https://brain.test/other", "file:///"])(
    "rejects an invalid origin before sending requests",
    async (url) => {
      await expect(checkDeployment(url, async () => { throw new Error("should not fetch"); })).rejects.toThrow("origin");
    },
  );
});
