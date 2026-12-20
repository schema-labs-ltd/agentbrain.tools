import { describe, expect, it, vi } from "vitest";
import { migrate } from "../src/core/schema.js";
import { WEB_SESSION_TTL_MS, WebSessionService } from "../src/core/websession.js";
import { BASE, connect, OWNER, signIn, testInstance } from "./helpers.js";

async function fixture() {
  let now = Date.UTC(2026, 11, 9, 13, 2, 1);
  const clock = () => now;
  const t = testInstance({}, { now: clock });
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const other = t.store.upsertUser("another@example.test", "unused");
  const sessions = new WebSessionService(t.sql, clock);
  async function open(owner = userId) {
    const { token } = await sessions.create(owner);
    const cookie = "__Host-agentbrain_session=" + token;
    const get = (path = "/sessions") => t.fetch(BASE + path, { headers: { cookie, accept: "text/html" }, redirect: "manual" });
    const end = (body = "confirm=others", source: Record<string, string> = { origin: BASE }) => t.fetch(BASE + "/sessions", {
      method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...source }, body, redirect: "manual",
    });
    return { get, end, token };
  }
  return { ...t, userId, other, sessions, open, advance: (ms: number) => now += ms };
}

describe("Browser sessions", () => {
  it("shows this session's dates and counts active sign-ins for this account only", async () => {
    const { open, other, advance, sql } = await fixture();
    const expired = await open();
    advance(1000);
    const current = await open();
    const foreign = await open(other);
    expect(await (await current.get("/")).text()).toContain('href="/sessions"');
    const a = await open();
    const b = await open();
    advance(WEB_SESSION_TTL_MS - 1000);
    const result = await current.get();
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(result.headers.has("etag")).toBe(false);
    const html = await result.text();
    expect(html).toContain("2 other active sessions");
    expect(html).toContain('datetime="2026-12-09T13:02:02.000Z"');
    expect(html).toContain('datetime="2026-12-16T13:02:02.000Z"');
    expect(html).not.toMatch(/another@example|Clerk|<script/);
    for (const { token } of [current, a, b, foreign, expired]) expect(html).not.toContain(token);
    for (const { token_hash } of sql.all<{ token_hash: string }>("SELECT token_hash FROM web_sessions")) {
      expect(html).not.toContain(token_hash);
    }
    expect((await expired.get()).status).toBe(303);
    expect((await expired.get("/sessions?ended=1")).headers.get("location")).toBe("/login?next=%2Fsessions");
    expect((await expired.end()).status).toBe(303);
    expect((await a.get()).status).toBe(200);
    advance(1000);
    expect((await current.get()).headers.get("location")).toBe("/login?next=%2Fsessions");
  });

  it("keeps this session, other accounts, agents, API keys and task state intact", async () => {
    const { open, other, store, userId, fetch, apiKeys } = await fixture();
    const current = await open();
    const alone = await (await current.get()).text();
    expect(alone).toContain("No other active sessions");
    expect(alone).not.toContain('action="/sessions"');
    const a = await open();
    const b = await open();
    const foreign = await open(other);
    const { reference } = store.createBrain({ userId, clientId: "test" }, { project: "Work" });
    const before = store.getIndex(userId, reference);
    const oauth = await signIn(fetch, "Reviewer");
    const { key } = await apiKeys.create(userId, { name: "Reader", access: "read" });
    const ended = await current.end();
    expect(ended.status).toBe(303);
    expect(ended.headers.get("location")).toBe("/sessions?ended=1");
    expect(ended.headers.get("cache-control")).toBe("no-store");
    expect(ended.headers.has("set-cookie")).toBe(false);
    const html = await (await current.get("/sessions?ended=1")).text();
    expect(html).toContain('role="status"');
    expect(html).toContain("No other active sessions");
    expect((await a.get("/connections")).status).toBe(303);
    expect((await b.get("/keys")).status).toBe(303);
    expect((await current.get("/keys")).status).toBe(200);
    expect((await foreign.get("/keys")).status).toBe(200);
    expect((await current.end()).status).toBe(303);
    const fresh = await open();
    expect(await (await current.get()).text()).toContain("1 other active session");
    expect((await b.end()).status).toBe(303);
    expect((await fresh.get("/connections")).status).toBe(200);
    for (const token of [key, oauth.access_token]) {
      const { call, client } = await connect(fetch, token);
      expect((await call("read_index", { reference })).body).toEqual(before);
      await client.close();
    }
    expect(store.getIndex(userId, reference)).toEqual(before);
  });

  it("requires a deliberate same-origin confirmation and leaves other sessions alone until then", async () => {
    const { open } = await fixture();
    const current = await open();
    const keep = await open();
    const sources: Record<string, string>[] = [{}, { origin: "null" }, { origin: "https://unrelated.example" }, { "sec-fetch-site": "same-site" }];
    for (const source of sources) {
      expect((await current.end("confirm=others", source)).status).toBe(403);
    }
    for (const body of ["", "confirm=", "confirm=one", "confirm=others&confirm=others"]) {
      expect((await current.end(body)).status).toBe(400);
    }
    const review = await current.get("/sessions?ended=1");
    expect(review.status).toBe(200);
    expect(await review.text()).not.toContain('role="status"');
    expect((await keep.get()).status).toBe(200);
    expect((await current.end("confirm=others", { "sec-fetch-site": "same-origin" })).status).toBe(303);
    expect((await keep.get()).status).toBe(303);
  });

  it("allows only one of two simultaneously confirming sessions to end the other", async () => {
    const { open, sessions, userId, other, advance } = await fixture();
    const a = await open();
    const b = await open();
    const foreign = await open(other);
    expect(await sessions.endOthers(userId, foreign.token)).toBe(false);
    const results = await Promise.all([a, b].map(({ token }) => sessions.endOthers(userId, token)));
    expect(results.sort()).toEqual([false, true]);
    const active = (await Promise.all([a, b].map(({ token }) => sessions.verify(token)))).filter(Boolean);
    expect(active).toHaveLength(1);
    expect(await sessions.verify(foreign.token)).toMatchObject({ userId: other });
    advance(1);
    const fresh = await open();
    advance(WEB_SESSION_TTL_MS - 1);
    for (const { token } of [a, b]) expect(await sessions.endOthers(userId, token)).toBe(false);
    expect(await sessions.verify(fresh.token)).toMatchObject({ userId });
  });

  it("upgrades live sign-ins without rewriting them and indexes the owner and expiry lookups", async () => {
    const { open, sessions, userId, sql } = await fixture();
    sql.run("DROP INDEX web_sessions_active");
    sql.run("DROP INDEX web_sessions_expiry");
    sql.run("DELETE FROM schema_migrations WHERE version = 16");
    const a = await open();
    await open();
    const rows = sql.all("SELECT * FROM web_sessions ORDER BY rowid");
    migrate(sql);
    migrate(sql);
    expect(sql.all("SELECT * FROM web_sessions ORDER BY rowid")).toEqual(rows);
    const reads = vi.spyOn(sql, "all");
    const writes = vi.spyOn(sql, "run");
    await a.get();
    await sessions.endOthers(userId, a.token);
    await open();
    const calls = [...reads.mock.calls, ...writes.mock.calls].filter(([query]) => query.includes("web_sessions"));
    reads.mockRestore();
    writes.mockRestore();
    const plans = calls.map(([query, ...args]) =>
      sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...args).map(r => r.detail).join("\n"));
    expect(plans.filter(p => p.includes("web_sessions_active"))).toHaveLength(2);
    expect(plans.some(p => p.includes("web_sessions_expiry"))).toBe(true);
    expect(plans.join("\n")).not.toContain("SCAN web_sessions");
  });
});
