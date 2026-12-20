import { describe, expect, it, vi } from "vitest";
import { API_KEY_CLIENT_PREFIX } from "../src/core/apikeys.js";
import { migrate } from "../src/core/schema.js";
import { WEB_LOGIN_WINDOW_MS, WebSessionService } from "../src/core/websession.js";
import { OWNER, signIn, testInstance } from "./helpers.js";

const now = 1_800_000_000_000;
const tables = ["oauth_requests", "oauth_codes", "event_subscriptions", "image_links", "web_login_failures"];
const indexes = ["oauth_requests_expiry", "oauth_codes_expiry", "event_subscriptions_expiry",
  "image_links_expiry", "image_links_user", "web_login_failures_window"];

describe("temporary record cleanup", () => {
  it("uses indexed ranges in the actual authorisation, transfer, subscription and sign-in queries", async () => {
    const { store, sql, ready, apiKeys, events, fetch } = testInstance({}, { now: () => now });
    await ready();
    const userId = store.findUserByEmail(OWNER.email)!.id;
    const { summary } = await apiKeys.create(userId, { name: "Uploader", access: "write" });
    const actor = { userId, clientId: API_KEY_CLIENT_PREFIX + summary.id };
    const { reference } = store.createBrain(actor, { project: "Links" });
    const writes = vi.spyOn(sql, "run");
    try {
      await signIn(fetch, "Reader");
      new WebSessionService(sql, () => now).recordFailure("fixture");
      await events.deliver();
      store.createUploadLink(actor, reference, "sample", { title: "Diagram" });
      expect(apiKeys.revoke(userId, summary.id)).toBe(true);
      const cleanup = writes.mock.calls.filter(([q]) =>
        tables.some(table => q.startsWith("DELETE FROM " + table + " WHERE ")) && !q.includes("WHERE id ="));
      const plans = cleanup.flatMap(([query, ...params]) =>
        sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...params).map(row => row.detail));
      for (const index of indexes) {
        expect.soft(plans.some(p => p.startsWith("SEARCH ") && p.includes("INDEX " + index + " (")), plans.join("\n")).toBe(true);
      }
      expect(sql.all("SELECT kind FROM image_links")).toEqual([]);
    } finally {
      writes.mockRestore();
    }
  });

  it("indexes existing rows in place and keeps the exact cutoffs on both sides of an upgrade", async () => {
    const { store, sql, ready, events, fetch } = testInstance({}, { now: () => now });
    await ready();
    for (const index of indexes) sql.run("DROP INDEX IF EXISTS " + index);
    sql.run("DELETE FROM schema_migrations WHERE version = 17");
    const actor = { userId: store.findUserByEmail(OWNER.email)!.id, clientId: "fixture" };
    const { reference } = store.createBrain(actor, { project: "Plans" });
    const data = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const image = store.createImage(actor, reference, { title: "Picture", data }).image;
    store.createDownloadLink(actor, reference, image.id, "saved");
    store.createUploadLink(actor, reference, "pending", { title: "Map" });
    for (const delta of [-1, 0, 1]) {
      const expiry = now + delta;
      const key = "edge" + delta;
      sql.run("INSERT INTO web_login_failures VALUES (?, 1, ?)", key, expiry - WEB_LOGIN_WINDOW_MS);
      sql.run(`INSERT INTO oauth_requests (id, client_id, redirect_uri, code_challenge, scopes, expires_at)
               VALUES (?, 'fixture', '', '', '', ?)`, key, expiry);
      sql.run(`INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, expires_at)
               VALUES (?, 'fixture', 'other', '', '', '', ?)`, key, expiry);
      // Keep the surviving subscription queued in the future. This test only exercises expiry.
      sql.run(`INSERT INTO event_subscriptions
               (id, user_id, client_id, name, args, brain_id, url, secrets, delivered_seq, next_attempt_at, expires_at, created_at, updated_at)
               VALUES (?, 'other', 'fixture', 'brain.changed', '{}', 'brain', '', '[]', 0, ?, ?, 0, 0)`,
               key, now + 1000, expiry);
      sql.run(`INSERT INTO image_links (token_hash, kind, user_id, brain_id, actor, expires_at)
               VALUES (?, 'upload', 'other', 'brain', '{}', ?)`, key, expiry);
    }
    const snapshot = () => tables.map(table => sql.all("SELECT * FROM " + table + " ORDER BY rowid"));
    const before = snapshot();
    migrate(sql);
    migrate(sql);
    expect(snapshot()).toEqual(before);
    expect(sql.all("SELECT version FROM schema_migrations WHERE version = 17")).toEqual([{ version: 17 }]);
    const installed = sql.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'index'").map(row => row.name);
    expect(installed).toEqual(expect.arrayContaining(indexes));
    await signIn(fetch, "Viewer");
    await events.deliver();
    const sessions = new WebSessionService(sql, () => now);
    sessions.recordFailure("edge0");
    expect(sql.all("SELECT key, failures, window_start FROM web_login_failures ORDER BY key")).toEqual([
      { key: "edge0", failures: 1, window_start: now },
      { key: "edge1", failures: 1, window_start: now - WEB_LOGIN_WINDOW_MS + 1 },
    ]);
    expect(sql.all("SELECT id FROM oauth_requests")).toEqual([{ id: "edge1" }]);
    expect(sql.all("SELECT code_hash FROM oauth_codes ORDER BY code_hash")).toEqual([{ code_hash: "edge0" }, { code_hash: "edge1" }]);
    expect(sql.all("SELECT id FROM event_subscriptions")).toEqual([{ id: "edge1" }]);
    store.createUploadLink(actor, reference, "next", { title: "New" });
    expect(sql.all("SELECT token_hash FROM image_links WHERE user_id = 'other'")).toEqual([{ token_hash: "edge1" }]);
    expect(store.downloadWithLink("saved").image).toEqual(image);
    expect(store.uploadWithLink("pending", data).image).toMatchObject({ title: "Map", revision: 1 });
    expect(() => store.uploadWithLink("pending", data)).toThrow(expect.objectContaining({ code: "not_found" }));
  });
});
