import { describe, expect, it } from "vitest";
import { checkUpgrade } from "../scripts/upgrade.js";
import { createInstance } from "../src/core/instance.js";
import { BASE, OWNER, testInstance } from "./helpers.js";

describe("upgrade checks", () => {
  const original = '<article id="original"><a href="/whats-new#original">First</a></article>';
  const corrected = original.replace("First", "Updated");
  const more = '<article id="another"><a href="/whats-new#another">New</a></article>';
  const newest = '<article id="newest"><a href="/whats-new#newest">Latest</a></article>';
  it.each([
    { scenario: "retained", after: more + corrected },
    { scenario: "removed", after: more, error: /whats-new#original/ },
    { scenario: "before-release-notes", after: more + corrected },
    { scenario: "appended", after: original + more, error: /whats-new#another.*before/i },
    { scenario: "split", after: newest + original + more, error: /whats-new#another.*before/i },
    { scenario: "duplicate", after: more + original + original, error: /duplicate.*whats-new#original/i },
    { scenario: "several", after: newest + more + original },
    { scenario: "correction", after: corrected },
    { scenario: "data attribute", after: more + original.replace(" id=", " data-id="), error: /lost published link.*whats-new#original/i },
    { scenario: "missing link", after: original.replace('href="/whats-new#original"', ""), error: /missing release link.*whats-new#original/i },
  ])("checks published links across image replacement ($scenario)", async ({ scenario, after, error }) => {
    const t = testInstance();
    let replaced = false;
    const check = checkUpgrade({
      base: BASE,
      fetch: async (input, init) => {
        const req = new Request(input, init);
        if (new URL(req.url).pathname !== "/whats-new") return t.fetch(req);
        if (!replaced && scenario === "before-release-notes") return new Response(null, { status: 404 });
        const notes = replaced ? after : original;
        return new Response(`<section><time datetime="2026-12-01"></time>${notes}</section>`);
      },
    }, OWNER, () => { replaced = true; });
    if (error) await expect(check).rejects.toThrow(error);
    else await check;
    expect(replaced).toBe(true);
    expect(t.sql.all("SELECT id FROM brains WHERE status = 'active'")).toEqual([]);
    expect(t.sql.all("SELECT id FROM api_keys WHERE revoked_at IS NULL")).toEqual([]);
    expect(t.sql.all("SELECT token_hash FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
    expect(t.sql.all("SELECT token_hash FROM web_sessions")).toEqual([]);
  });

  it.each([false, true])("reopens the same database and detects lost revisions (drop = %s)", async (drop) => {
    const { sql, app } = testInstance();
    let server = app;
    const check = checkUpgrade({
      base: BASE,
      fetch: (input, init) => Promise.resolve(server.fetch(new Request(input, init))),
    }, OWNER, () => {
      if (drop) sql.run("DELETE FROM revisions WHERE revision = 1");
      server = createInstance(sql, { PUBLIC_URL: BASE, OWNER_EMAIL: OWNER.email, OWNER_PASSWORD: OWNER.password }).app;
    });
    if (drop) await expect(check).rejects.toThrow(/older revision/i);
    else await check;
    expect(sql.all("SELECT id FROM brains WHERE status = 'active'")).toEqual([]);
    expect(sql.all("SELECT id FROM api_keys WHERE revoked_at IS NULL")).toEqual([]);
    expect(sql.all("SELECT token_hash FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
    expect(sql.all("SELECT token_hash FROM web_sessions")).toEqual([]);
  });
});
