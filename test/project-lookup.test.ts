import { describe, expect, it, vi } from "vitest";
import { connect, OWNER, testInstance } from "./helpers.js";

async function fixture() {
  const t = testInstance();
  await t.ready();
  const owner = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId: owner, clientId: "fixture" };
  const project = (name: string) => t.store.openProjectDetails(owner, name, true).token;
  const reader = async (projects?: string[]) => {
    const { key } = await t.apiKeys.create(owner, { name: "Reader", access: "read", projects });
    return connect(t.fetch, key);
  };
  return { ...t, owner, actor, project, reader };
}

const empty = { projects: [], hasMore: false, nextCursor: null };

describe("project discovery", () => {
  it("keeps the full legacy result and pages by normalised name across insertions", async () => {
    const { project, reader, store, owner, actor } = await fixture();
    const z = project("Zulu");
    const a = project("alpha");
    const b = project("Bravo");
    store.createBrain(actor, { project: b });
    store.closeBrain(actor, store.createBrain(actor, { project: b }).reference, false);
    const { call, client } = await reader();
    const alpha = { name: "alpha", token: a, activeBrains: 0 };
    const bravo = { name: "Bravo", token: b, activeBrains: 1 };
    const zulu = { name: "Zulu", token: z, activeBrains: 0 };
    expect((await call("list_projects")).body).toEqual({ projects: [bravo, zulu, alpha] });
    const first = (await call("list_projects", { limit: 2 })).body;
    expect(first).toEqual({ projects: [alpha, bravo], hasMore: true, nextCursor: expect.any(String) });
    project("Another");
    const c = project("Charlie");
    const last = await call("list_projects", { cursor: first.nextCursor, limit: 2 });
    expect(last.body).toEqual({ projects: [{ name: "Charlie", token: c, activeBrains: 0 }, zulu], hasMore: false, nextCursor: null });
    expect(store.listProjects(owner)).toHaveLength(5);
    await client.close();
  });

  it("finds literal name fragments regardless of case and spacing, including empty projects", async () => {
    const { project, reader, store, owner } = await fixture();
    const a = project("Plan  55%_Åland 🌊");
    const b = project("Plan 55%_Åland 🌊 (Archive)");
    project("Plan 55a Åland 🌊");
    project("Plan 55%_Aland 🌊");
    const { call, client } = await reader();
    const query = "  an    55%_åLAND 🌊 ";
    const first = (await call("list_projects", { query, limit: 1 })).body;
    expect(first).toEqual({ projects: [{ name: "Plan 55%_Åland 🌊", token: a, activeBrains: 0 }], hasMore: true, nextCursor: expect.any(String) });
    const last = await call("list_projects", { query, cursor: first.nextCursor });
    expect(last.body).toEqual({ ...empty, projects: [{ name: "Plan 55%_Åland 🌊 (Archive)", token: b, activeBrains: 0 }] });
    expect((await call("list_projects", { query: "Never created" })).body).toEqual(empty);
    expect(store.listProjects(owner)).toHaveLength(4);
    await client.close();
  });

  it("checks account, project grant and filter on the cursor before returning a page", async () => {
    const { project, store, reader, owner } = await fixture();
    const hidden = project("Atlas A");
    const b = project("Atlas B");
    project("Atlas C");
    const d = project("Atlas D");
    const foreign = store.upsertUser("other@example.test", "unused");
    const other = store.openProjectDetails(foreign, "Atlas E", true).token;
    const { call, client } = await reader([d, b]);
    const args = { query: "Atlas", limit: 1 };
    const first = (await call("list_projects", args)).body;
    expect(first).toMatchObject({ projects: [{ token: b }], hasMore: true });
    const next = await call("list_projects", { ...args, cursor: first.nextCursor });
    expect(next.body).toEqual({ ...empty, projects: [{ name: "Atlas D", token: d, activeBrains: 0 }] });
    expect((await call("list_projects", { query: "Atlas C" })).body).toEqual(empty);
    for (const projects of [[], [other]]) expect(store.listProjectPage(owner, { projects })).toEqual(empty);
    const narrow = await reader([d]);
    const denied = (await narrow.call("list_projects", { ...args, cursor: first.nextCursor })).body.error;
    expect(denied.code).toBe("invalid_request");
    for (const cursor of ["", "unknown", "0".repeat(26), hidden, other]) {
      expect((await call("list_projects", { ...args, cursor })).body.error).toEqual(denied);
    }
    expect((await call("list_projects", { query: "Atlas D", cursor: first.nextCursor })).body.error).toEqual(denied);
    await client.close();
    await narrow.client.close();
  });

  it("uses twenty by default, validates limits and requires a real search fragment", async () => {
    const { store, owner, project, reader } = await fixture();
    expect(store.listProjectPage(owner, { limit: 100 })).toEqual(empty);
    for (let i = 0; i < 41; i++) project("Camp " + i);
    const { client, call } = await reader();
    const page = (await call("list_projects", { query: "CAMP" })).body;
    expect(page.projects).toHaveLength(20);
    const second = (await call("list_projects", { cursor: page.nextCursor })).body;
    expect(second.projects).toHaveLength(20);
    const third = (await call("list_projects", { cursor: second.nextCursor })).body;
    expect(third.projects).toHaveLength(1);
    expect(third.hasMore).toBe(false);
    const names = [...page.projects, ...second.projects, ...third.projects].map(p => p.name);
    expect(names).toEqual(store.listProjects(owner).map(p => p.name));
    for (const args of [{ query: " " }, { query: "a".repeat(201) }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }]) {
      expect(() => store.listProjectPage(owner, args)).toThrow(expect.objectContaining({ code: "invalid_request" }));
      expect((await client.callTool({ name: "list_projects", arguments: args })).isError).toBe(true);
    }
    await client.close();
  });

  it("limits rows in SQLite and seeks the next page on the existing account and name index", async () => {
    const { sql, owner, project, store } = await fixture();
    const tokens = Array.from({ length: 40 }, (_, i) => project("Survey " + i));
    const reads = vi.spyOn(sql, "all");
    const first = store.listProjectPage(owner, { limit: 3 });
    store.listProjectPage(owner, { cursor: first.nextCursor!, limit: 3 });
    store.listProjectPage(owner, { query: "survey", limit: 3, projects: tokens.slice(-6) });
    const calls = reads.mock.calls.flatMap(([query, ...args], i) => query.includes("FROM brains")
      ? [{ query, args, rows: reads.mock.results[i]!.value }] : []);
    reads.mockRestore();
    expect(calls).toHaveLength(3);
    const plans = calls.map(({ query, args, rows }) => {
      expect(rows).toHaveLength(4);
      return sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...args).map(r => r.detail).join("\n");
    });
    expect(plans[0]).toMatch(/SEARCH p USING INDEX .*user_id=/);
    expect(plans[1]).toContain("user_id=? AND name_key>?");
    for (const plan of plans.slice(0, 2)) expect(plan).not.toContain("TEMP B-TREE");
    expect(plans[2]).toMatch(/SEARCH p USING INDEX .*\(id=\?\)/);
  });
});
