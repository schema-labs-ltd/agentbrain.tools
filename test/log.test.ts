import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isProbePath, redactPath, setLogSink, type LogSink } from "../src/core/log.js";
import { authorize, BASE, registerClient, testInstance } from "./helpers.js";

type Entry = Parameters<LogSink>[0];
let entries: Entry[] = [];
let previous: LogSink;

beforeEach(() => {
  entries = [];
  previous = setLogSink((e) => entries.push(e));
});
afterEach(() => {
  setLogSink(previous);
});

const requests = () => entries.filter((e) => e.msg === "request");
const last = () => requests().at(-1)!;

describe("access log", () => {
  it("is off unless asked for", async () => {
    const { fetch } = testInstance();
    await fetch(`${BASE}/healthz`);
    expect(requests()).toHaveLength(0);
  });

  it("logs one line per request without the query string or headers", async () => {
    const { fetch } = testInstance({}, { accessLog: true });
    await fetch(`${BASE}/healthz?code=secret-code&state=abc`, { headers: { "x-real-ip": "203.0.113.7", "user-agent": "curl/8", cookie: "s=topsecret" } });
    expect(last()).toMatchObject({ level: "info", method: "GET", path: "/healthz", status: 200, ip: "203.0.113.7", ua: "curl/8" });
    expect(typeof last().ms).toBe("number");
    expect(last().security).toBeUndefined();
    const line = JSON.stringify(entries);
    expect(line).not.toContain("secret-code");
    expect(line).not.toContain("topsecret");
  });

  it("keeps recipient filters out of access logs and sign-in links", async () => {
    const { fetch } = testInstance({}, { accessLog: true });
    const res = await fetch(BASE + "/requests?to=private-test-agent&status=accepted");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login?next=%2Frequests");
    expect(last().path).toBe("/requests");
    expect(JSON.stringify(entries)).not.toContain("private-test-agent");
  });

  it("keeps release note searches out of request logs", async () => {
    const { fetch } = testInstance({}, { accessLog: true });
    const res = await fetch(BASE + "/whats-new?type=fixed&q=private-test-phrase");
    expect(res.status).toBe(200);
    expect(last().path).toBe("/whats-new");
    expect(JSON.stringify(entries)).not.toContain("private-test-phrase");
  });

  it("treats a 401 without credentials as the normal OAuth challenge, not an attack", async () => {
    const { fetch } = testInstance({}, { accessLog: true });
    const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(last()).toMatchObject({ status: 401, level: "info" });
    expect(last().security).toBeUndefined();
  });

  it("tags a bad bearer token or API key as auth_failed without logging it", async () => {
    const { fetch } = testInstance({}, { accessLog: true });
    for (const token of ["not-a-real-access-token-1234567890", "abk_definitelynotavalidkey0123456789"]) {
      const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" });
      expect(res.status).toBe(401);
      expect(last()).toMatchObject({ level: "warn", security: "auth_failed", path: "/mcp" });
      expect(JSON.stringify(entries)).not.toContain(token);
    }
  });

  it("tags a wrong sign-in password as auth_failed", async () => {
    const { fetch } = testInstance({}, { accessLog: true });
    const client = await registerClient(fetch, "Agent");
    const { res } = await authorize(fetch, client.client_id, { password: "wrong password!" });
    expect(res.status).toBe(401);
    expect(last()).toMatchObject({ method: "POST", path: "/authorize", security: "auth_failed" });
    expect(JSON.stringify(entries)).not.toContain("wrong password!");
  });

  it("tags a guessed authorization code at /token as auth_failed", async () => {
    const { fetch } = testInstance({}, { accessLog: true });
    const client = await registerClient(fetch, "Agent");
    const res = await fetch(`${BASE}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: "guessed-code-value", code_verifier: "x".repeat(43), client_id: client.client_id, redirect_uri: "http://127.0.0.1:9999/callback" }),
    });
    expect(res.status).toBe(400);
    expect(last()).toMatchObject({ path: "/token", oauth_error: "invalid_grant", security: "auth_failed" });
    expect(JSON.stringify(entries)).not.toContain("guessed-code-value");
  });

  it("tags scanner paths as probes and leaves real routes alone", async () => {
    const { fetch } = testInstance({}, { accessLog: true });
    await fetch(`${BASE}/wp-login.php`);
    expect(last()).toMatchObject({ status: 404, security: "probe" });
    await fetch(`${BASE}/.env`);
    expect(last()).toMatchObject({ status: 404, security: "probe" });
    await fetch(`${BASE}/.well-known/oauth-protected-resource`);
    expect(last()).toMatchObject({ status: 200 });
    expect(last().security).toBeUndefined();
    await fetch(`${BASE}/no-such-page`);
    expect(last()).toMatchObject({ status: 404 });
    expect(last().security).toBeUndefined();
  });

  it("redacts capability tokens in paths", async () => {
    const { fetch } = testInstance({}, { accessLog: true });
    await fetch(`${BASE}/i/abcdefghijklmnopqrstuvwxyz012345.png`);
    expect(last().path).toBe("/i/*.png");
    await fetch(`${BASE}/images/upload/abcdefghijklmnopqrstuvwxyz012345`, { method: "PUT", body: "x" });
    expect(last().path).toBe("/images/upload/*");
    expect(JSON.stringify(entries)).not.toContain("abcdefghijklmnopqrstuvwxyz012345");
  });

  it("logs an unexpected error once, with its stack, and answers a generic 500", async () => {
    const { app, fetch } = testInstance({}, { accessLog: true });
    app.get("/boom", () => {
      throw new Error("kaboom");
    });
    const res = await fetch(`${BASE}/boom`);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("kaboom");
    const errors = entries.filter((e) => e.msg === "unhandled error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!).toMatchObject({ level: "error", path: "/boom", error: { name: "Error", message: "kaboom" } });
    expect((errors[0]!.error as { stack: string }).stack).toContain("kaboom");
    expect(last()).toMatchObject({ status: 500, level: "error" });
  });
});

describe("log helpers", () => {
  it("recognises common scanner paths", () => {
    for (const p of ["/wp-admin/", "/xmlrpc.php", "/.git/config", "/admin.php", "/phpmyadmin/", "/cgi-bin/luci", "/../../etc/passwd", "/config.yml", "/actuator/health"]) {
      expect(isProbePath(p), p).toBe(true);
    }
    for (const p of ["/", "/login", "/mcp", "/token", "/favicon.ico", "/.well-known/oauth-authorization-server", "/i/abc.png", "/p/abc"]) {
      expect(isProbePath(p), p).toBe(false);
    }
  });

  it("redacts long segments and caps length", () => {
    expect(redactPath("/p/7h7qf4z77t1a947qkg4hkwcnfe/b/409nawgbke9zsnzg3dm4d9sqvn")).toBe("/p/*/b/*");
    expect(redactPath(`/${"a/".repeat(200)}`).length).toBeLessThanOrEqual(201);
  });
});
