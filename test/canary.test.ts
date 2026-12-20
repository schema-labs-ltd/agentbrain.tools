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

  it.each(["https://user:pass@brain.test", "https://brain.test/?key=secret", "https://brain.test/other", "file:///"])(
    "rejects an invalid origin before sending requests",
    async (url) => {
      await expect(checkDeployment(url, async () => { throw new Error("should not fetch"); })).rejects.toThrow("origin");
    },
  );
});
