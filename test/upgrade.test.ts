import { describe, expect, it } from "vitest";
import { checkUpgrade } from "../scripts/upgrade.js";
import { createInstance } from "../src/core/instance.js";
import { BASE, OWNER, testInstance } from "./helpers.js";

describe("upgrade checks", () => {
  it.each(["retained", "removed", "before-release-notes"])("checks published links across image replacement (%s)", async (scenario) => {
    const t = testInstance();
    let replaced = false;
    const check = checkUpgrade({
      base: BASE,
      fetch: async (input, init) => {
        const req = new Request(input, init);
        if (new URL(req.url).pathname !== "/whats-new") return t.fetch(req);
        if (!replaced && scenario === "before-release-notes") return new Response(null, { status: 404 });
        const original = '<article id="original"><a href="/whats-new#original">First</a></article>';
        const more = '<article id="another"><a href="/whats-new#another">New</a></article>';
        if (!replaced) return new Response(original);
        return new Response(more + (scenario === "removed" ? "" : original.replace("First", "Updated")));
      },
    }, OWNER, () => { replaced = true; });
    if (scenario === "removed") await expect(check).rejects.toThrow(/whats-new#original/);
    else await check;
    expect(replaced).toBe(true);
    expect(t.sql.all("SELECT id FROM brains WHERE status = 'active'")).toEqual([]);
    expect(t.sql.all("SELECT token_hash FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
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
