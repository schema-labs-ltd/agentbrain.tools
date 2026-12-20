import { describe, expect, it, vi } from "vitest";
import { migrate } from "../src/core/schema.js";
import { connect, OWNER, signIn, testInstance } from "./helpers.js";

async function fixture() {
  let now = 1_800_000_000_000;
  const t = testInstance({}, { now: () => now });
  await t.ready();
  const owner = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId: owner, clientId: "fixture" };
  const create = (title: string, project = "Harbour") => t.store.createBrain(actor, { title, project });
  const reader = async (projects?: string[]) => {
    const { key } = await t.apiKeys.create(owner, { name: "Inspect", access: "read", projects });
    return connect(t.fetch, key);
  };
  return { ...t, owner, actor, create, reader, later: () => now++ };
}

describe("optional task pages", () => {
  it("keeps full replies by default and pages in the same order when times tie", async () => {
    const { create, reader, later, store, owner } = await fixture();
    for (let n = 0; n < 9; n++) {
      if (n === 3) later();
      create("Note " + n);
    }
    const { call } = await reader();
    const all = store.listBrains(owner);
    expect((await call("list_brains")).body).toEqual({ brains: all });
    const result = [];
    let cursor: string | null = null;
    for (let n = 0; n < 3; n++) {
      const { body } = await call("list_brains", { limit: 3, ...(cursor ? { cursor } : {}) });
      expect(body.brains).toHaveLength(3);
      expect(body.hasMore).toBe(n !== 2);
      result.push(...body.brains);
      cursor = body.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(result).toEqual(all);
  });

  it("returns just the project details when asked, with no task query", async () => {
    const { create, reader, sql, owner, store } = await fixture();
    const { project } = create("No need to load this");
    const { call } = await reader();
    const reads = vi.spyOn(sql, "all");
    const { body } = await call("open_project", { name: "harbour", include_brains: false });
    const calls = reads.mock.calls.slice();
    reads.mockRestore();
    expect(body).toEqual({ ...project, created: false });
    expect(calls.some(([q]) => q.includes("FROM brains"))).toBe(false);
    expect((await call("open_project", { name: project.token })).body).toEqual({
      ...project, created: false, brains: store.listBrains(owner),
    });
  });

  it("keeps a live position across new work, edits and closures", async () => {
    const { create, reader, later, store, actor } = await fixture();
    const oldest = create("Oldest");
    later();
    const first = create("First");
    const boundary = create("Boundary");
    const skip = create("Closed later");
    const remaining = create("Still here");
    const { call } = await reader();
    const page = (await call("list_brains", { project: "harbour", limit: 2 })).body;
    expect(page.brains.map((b: typeof first) => b.title)).toEqual(["First", "Boundary"]);
    later();
    create("New");
    store.updateBrain(actor, boundary.reference, { title: "Edited" });
    store.closeBrain(actor, skip.reference, false);
    const next = () => call("list_brains", { project: first.project.token, cursor: page.nextCursor });
    const expected = {
      brains: [{ reference: remaining.reference }, { reference: oldest.reference }], hasMore: false, nextCursor: null,
    };
    expect((await next()).body).toMatchObject(expected);
    store.closeBrain(actor, boundary.reference, false);
    expect((await next()).body).toMatchObject(expected);
    store.updateBrain(actor, oldest.reference, { title: "Now recent" });
    expect((await next()).body).toMatchObject({ brains: [{ reference: remaining.reference }] });
    expect((await call("list_brains", { limit: 2 })).body.brains).toMatchObject([{ title: "Now recent" }, { title: "New" }]);
  });

  it("filters by permissions before paging and rejects out-of-scope continuations", async () => {
    const { create, reader, owner, store, later } = await fixture();
    const a = create("A");
    later();
    const b = create("B", "Ferry");
    later();
    const hidden = create("Hidden", "Other");
    const userId = store.upsertUser("someone@example.test", "unused");
    const actor = { userId, clientId: "separate" };
    store.createBrain(actor, { project: "Foreign" });
    store.createBrain(actor, { project: "Foreign" });
    const { call } = await reader([a.project.token, b.project.token]);
    const { body } = await call("list_brains", { limit: 1 });
    expect(body).toMatchObject({ brains: [{ title: "B" }], hasMore: true });
    expect((await call("list_brains", { cursor: body.nextCursor, limit: 1 })).body)
      .toMatchObject({ brains: [{ title: "A" }], hasMore: false, nextCursor: null });
    expect((await call("list_brains", { project: "harbour", limit: 1 })).body)
      .toMatchObject({ brains: [{ title: "A" }], hasMore: false, nextCursor: null });
    for (const cursor of [
      store.listBrainPage(owner, { limit: 1 }).nextCursor,
      store.listBrainPage(userId, { limit: 1 }).nextCursor, body.nextCursor,
    ]) {
      expect((await call("list_brains", { project: "Harbour", cursor })).body.error.code).toBe("invalid_request");
    }
    await expect(call("list_brains", { project: hidden.project.token, limit: 1 })).rejects.toMatchObject({ code: 403 });
    expect(store.listBrainPage(owner, { projects: [] })).toEqual({ brains: [], hasMore: false, nextCursor: null });
  });

  it("validates page sizes and continuations, including empty cursors", async () => {
    const { store, owner, reader, create } = await fixture();
    const { call } = await reader();
    expect((await call("list_brains", { limit: 100 })).body).toEqual({ brains: [], hasMore: false, nextCursor: null });
    for (const limit of [-1, 0, 0.5, 101, NaN]) {
      expect(() => store.listBrainPage(owner, { limit })).toThrow(/limit/);
    }
    const id = create("A").reference.split(".")[1];
    for (const cursor of ["", "invalid", "1.abc", "0." + "0".repeat(26), "00." + id, "9007199254740992." + id]) {
      expect((await call("list_brains", { cursor })).body.error.code).toBe("invalid_request");
    }
  });

  it("only creates missing projects with unrestricted write access", async () => {
    const { reader, fetch, owner, apiKeys } = await fixture();
    const args = { name: "New", include_brains: false };
    expect((await (await reader()).call("open_project", args)).body.error.code).toBe("not_found");
    const grant = await signIn(fetch, "Planner");
    const { call } = await connect(fetch, grant.access_token);
    const { body } = await call("open_project", args);
    expect(body).toEqual({ name: "New", token: expect.any(String), created: true });
    const { key } = await apiKeys.create(owner, { name: "Limited", access: "write", projects: [body.token] });
    const limited = await connect(fetch, key);
    await expect(limited.call("open_project", { ...args, name: "Unknown" })).rejects.toMatchObject({ code: 403 });
  });

  it("indexes existing tasks and reads at most one extra row from the right timeline", async () => {
    const { sql, owner, create, store } = await fixture();
    sql.run("DROP INDEX brains_active_owner");
    sql.run("DROP INDEX brains_active_project");
    sql.run("DELETE FROM schema_migrations WHERE version = 15");
    const { project } = create("First");
    const other = create("Other", "Ferry");
    for (let i = 0; i < 24; i++) create("More " + i);
    const before = store.listBrains(owner);
    migrate(sql);
    expect(store.listBrains(owner)).toEqual(before);
    for (const filters of [
      {}, { project: project.token }, { projects: [project.token] }, { projects: [project.token, other.project.token] },
    ]) {
      const reads = vi.spyOn(sql, "all");
      const first = store.listBrainPage(owner, { ...filters, limit: 4 });
      const second = store.listBrainPage(owner, { ...filters, cursor: first.nextCursor!, limit: 4 });
      const calls = reads.mock.calls.flatMap(([query, ...args], i) => query.includes("FROM brains b")
        ? [{ query, args, rows: reads.mock.results[i]!.value }] : []);
      reads.mockRestore();
      const expected = store.listBrains(owner, filters.project, filters.projects);
      expect(first.brains.concat(second.brains)).toEqual(expected.slice(0, 8));
      expect(calls).toHaveLength(2);
      for (const { query, args, rows } of calls) {
        expect(rows).toHaveLength(5);
        const plan = sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...args).map(r => r.detail).join("\n");
        const index = filters.projects || filters.project ? "brains_active_project" : "brains_active_owner";
        expect(plan).toContain("SEARCH b USING INDEX " + index);
        if ((filters.projects?.length ?? 0) < 2) expect(plan).not.toContain("TEMP B-TREE");
      }
    }
  });
});
