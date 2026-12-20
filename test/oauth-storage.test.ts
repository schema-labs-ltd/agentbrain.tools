import { expect, it, vi } from "vitest";
import { hasReadGrant } from "../src/core/oauth.js";
import { migrate } from "../src/core/schema.js";
import { BASE, OWNER, signIn, testInstance } from "./helpers.js";

it("uses the expiry range and the active owner's rows for token cleanup, review and callback checks", async () => {
  const { fetch, oauth, store, sql } = testInstance();
  const grant = await signIn(fetch, "Reviewer");
  const owner = store.findUserByEmail(OWNER.email)!.id;
  const now = Date.now();
  sql.run(`WITH RECURSIVE ns(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ns WHERE n < 500)
           INSERT INTO oauth_tokens (token_hash, kind, family_id, client_id, user_id, scopes, expires_at)
           SELECT 'other-' || n, 'access', 'family-' || n, 'app', 'other-' || n, 'brain:read', ? FROM ns`, now + 3600000);
  const reads = vi.spyOn(sql, "all");
  const writes = vi.spyOn(sql, "run");
  await oauth.refresh(grant.clientId, grant.refresh_token, null, null);
  expect(oauth.listConnections(owner).items.map(g => g.name)).toEqual(["Reviewer"]);
  expect(hasReadGrant(sql, owner, grant.clientId, BASE, now)).toBe(true);
  const cleanup = writes.mock.calls.filter(([q]) => q.startsWith("DELETE FROM oauth_tokens"));
  const lookups = reads.mock.calls.filter(([q]) => q.includes("FROM oauth_tokens") && q.includes("expires_at"));
  writes.mockRestore();
  reads.mockRestore();
  expect(cleanup).toHaveLength(1);
  expect(lookups).toHaveLength(2);
  for (const [query, ...args] of [...cleanup, ...lookups]) {
    const plan = sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...args);
    const expected = query.startsWith("DELETE") ? "expires_at<" : "user_id=";
    const access = plan.find(row => /^SEARCH (?:t|oauth_tokens) USING /.test(row.detail));
    expect.soft(access?.detail ?? JSON.stringify(plan)).toContain(expected);
    if (query.includes("client_id = ?")) expect(access?.detail).toContain("client_id=");
  }
});

it("indexes existing grants in place and preserves expiry, ownership, limits and revocation", async () => {
  const now = 1_800_000_000_000;
  const { fetch, store, sql, oauth } = testInstance({}, { now: () => now });
  sql.run("DROP INDEX oauth_tokens_expiry");
  sql.run("DROP INDEX oauth_tokens_active");
  sql.run("DELETE FROM schema_migrations WHERE version = 14");
  const active = await signIn(fetch, "Live");
  const ended = await signIn(fetch, "Ended");
  await oauth.revoke(ended.clientId, ended.refresh_token);
  const owner = store.findUserByEmail(OWNER.email)!.id;
  const other = store.upsertUser("other@example.test", "unused");
  const project = store.openProject(other, "Fieldwork", true);
  sql.run(`INSERT INTO oauth_tokens (token_hash, kind, family_id, client_id, user_id, scopes, expires_at, project_id)
           VALUES ('project:other', 'access', 'limited', ?, ?, 'project:read', ?, ?),
                  ('past', 'access', 'expired', ?, ?, 'brain:read', ?, NULL),
                  ('edge', 'access', 'boundary', ?, ?, 'brain:read', ?, NULL)`,
    active.clientId, other, now + 1000, project.token, active.clientId, other, now - 1, active.clientId, other, now);
  const tokens = () => sql.all("SELECT * FROM oauth_tokens ORDER BY token_hash");
  const before = tokens();
  const connections = oauth.listConnections(other);
  migrate(sql);
  migrate(sql);
  expect(tokens()).toEqual(before);
  expect(oauth.listConnections(other)).toEqual(connections);
  expect(connections.items).toMatchObject([{ project: { token: project.token } }, { id: "boundary" }]);
  expect(oauth.listConnections(owner).items.map(g => g.name)).toEqual(["Live"]);
  expect(hasReadGrant(sql, other, active.clientId, BASE, now)).toBe(false);
  expect(hasReadGrant(sql, owner, ended.clientId, BASE, now)).toBe(false);
  const next = await oauth.refresh(active.clientId, active.refresh_token, null, null);
  expect((await oauth.verifyAccessToken(next.access_token))?.userId).toBe(owner);
  expect(sql.all("SELECT token_hash FROM oauth_tokens WHERE user_id = ? ORDER BY token_hash", other))
    .toEqual([{ token_hash: "edge" }, { token_hash: "project:other" }]);
  await expect(oauth.refresh(active.clientId, active.refresh_token, null, null)).rejects.toMatchObject({ error: "invalid_grant" });
  expect(oauth.listConnections(owner).items).toEqual([]);
  expect(oauth.listConnections(other)).toEqual(connections);
});
