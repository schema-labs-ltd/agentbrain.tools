import { describe, expect, it } from "vitest";
import { BASE, OWNER, connect, testInstance } from "./helpers.js";

async function setup() {
  // A common timestamp catches pagination that relies on wall-clock precision.
  const t = testInstance({ LIMIT_BRAIN_REQUESTS: "600" }, { now: () => 1_800_000_000_000 });
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "fixture" };
  const brain = (project: string) => t.store.createBrain(actor, { project });
  function request(reference: string, title: string, to = "Reader") {
    return t.store.createRequest(actor, reference, { title, to, details: "Private " + title }).request;
  }
  async function reader(projects?: string[]) {
    const { key } = await t.apiKeys.create(userId, { access: "read", name: "Reader", projects });
    return connect(t.fetch, key);
  }
  return { ...t, actor, brain, request, reader };
}

describe("request pages", () => {
  it("filters before the 500-row limit, including for a project-limited key", async () => {
    const t = await setup();
    const allowed = t.brain("Allowed");
    const first = t.request(allowed.reference, "Waiting");
    const other = t.brain("Other");
    for (let i = 0; i < 500; i++) t.request(other.reference, "Later " + i);
    t.sql.run("UPDATE requests SET status = 'done' WHERE id <> ?", first.id);
    const all = await t.reader();
    const restricted = await t.reader([allowed.project.token]);

    const waiting = await all.call("list_requests", { to: " reader " });
    const visible = await restricted.call("list_requests", { status: "all" });
    expect(waiting.body.requests.map((r: { id: string }) => r.id)).toEqual([first.id]);
    expect(visible.body.requests).toEqual(waiting.body.requests);
    expect(visible.body.hasMore).toBe(false);
    await expect(restricted.call("list_requests", { reference: other.reference })).rejects.toMatchObject({
      code: 403, message: expect.stringContaining("forbidden"),
    });

    const page = (await all.call("list_requests", { status: "all" })).body;
    expect(page.requests).toHaveLength(500);
    expect(page.hasMore).toBe(true);
    expect(page.requests[0].title).toBe("Later 499");
    expect(page.requests[0]).not.toHaveProperty("details");
    const last = (await all.call("list_requests", { status: "all", cursor: page.nextCursor })).body;
    expect(last.requests).toEqual(waiting.body.requests);
    expect(last).toMatchObject({ hasMore: false, nextCursor: null });
    expect((await restricted.call("list_requests", { status: "all", cursor: page.nextCursor })).body).toEqual(last);
    const exactly = (await all.call("list_requests", { status: "done" })).body;
    expect(exactly.requests).toHaveLength(500);
    expect(exactly.hasMore).toBe(false);
    await all.client.close();
    await restricted.client.close();
  });

  it("uses stable continuation across new arrivals and closure of the previous page's brain", async () => {
    const t = await setup();
    const one = t.brain("P");
    const two = t.brain("Q");
    const first = t.request(one.reference, "First", "Code Reader");
    t.store.updateRequest(t.actor, one.reference, { id: first.id, baseRevision: 1, status: "accepted" });
    t.request(one.reference, "Second", "Code Reader");
    t.request(one.reference, "Filtered", "Writer");
    t.request(two.reference, "Third", "Code Reader");
    const { call, client } = await t.reader();
    const args = { to: " code  READER ", limit: 1 };
    const page = (await call("list_requests", args)).body;
    expect(page).toMatchObject({ requests: [{ title: "Third" }], hasMore: true, nextCursor: expect.any(String) });
    t.store.closeBrain(t.actor, two.reference, false);
    t.request(one.reference, "Newest", "Code Reader");
    const next = (await call("list_requests", { ...args, cursor: page.nextCursor })).body;
    expect(next).toMatchObject({ requests: [{ title: "Second" }], hasMore: true });
    const last = (await call("list_requests", { ...args, cursor: next.nextCursor })).body;
    expect(last).toMatchObject({ requests: [{ id: first.id, status: "accepted" }], hasMore: false, nextCursor: null });
    const filtered = (await call("list_requests", { ...args, status: "accepted", reference: one.reference })).body;
    expect(filtered.requests).toEqual(last.requests);
    await client.close();
  });

  it("rejects malformed cursors and invalid page sizes", async () => {
    const { client } = await (await setup()).reader();
    for (const args of [{ cursor: "abc" }, { cursor: "-1" }, { cursor: "1.5" }, { cursor: "" },
      { cursor: "9007199254740992" }, { limit: 0 }, { limit: 501 }, { limit: 1.5 }]) {
      const response = await client.callTool({ name: "list_requests", arguments: args });
      expect(response.isError, JSON.stringify(args)).toBe(true);
    }
    await client.close();
  });

  it("rechecks account and project access on every page, even with an unrestricted cursor", async () => {
    const t = await setup();
    const allowed = t.brain("Allowed");
    const elsewhere = t.brain("Elsewhere");
    t.request(allowed.reference, "Visible");
    const actor = { ...t.actor, userId: t.store.upsertUser("another@example.test", "unused") };
    const separate = t.store.createBrain(actor, { project: "Allowed" });
    t.store.createRequest(actor, separate.reference, { title: "Different account", to: "Reader" });
    t.request(elsewhere.reference, "Other project");
    t.request(allowed.reference, "Newest");
    const all = await t.reader();
    const restricted = await t.reader([allowed.project.token]);
    const { nextCursor } = (await all.call("list_requests", { limit: 1 })).body;
    const page = (await restricted.call("list_requests", { cursor: nextCursor, limit: 1 })).body;
    expect(page).toMatchObject({ requests: [{ title: "Visible" }], hasMore: false, nextCursor: null });
    const full = (await all.call("list_requests", { cursor: nextCursor })).body;
    expect(full.requests.map((r: { title: string }) => r.title)).toEqual(["Other project", "Visible"]);
    expect(t.store.listRequests(t.actor.userId, { projects: [] }).requests).toEqual([]);
    await all.client.close();
    await restricted.client.close();
  });

  it("includes older requests on a website with a custom per-brain limit above 500", async () => {
    const t = await setup();
    const { reference } = t.brain("P");
    t.request(reference, "Earliest");
    for (let i = 1; i <= 500; i++) t.request(reference, "Request " + i);
    const login = await t.fetch(BASE + "/login", {
      method: "POST", headers: { origin: BASE }, body: new URLSearchParams(OWNER), redirect: "manual",
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const path = reference.slice("agentBrain:".length).replace(".", "/");
    const page = await t.fetch(BASE + "/brains/" + path, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html.match(/class="item request"/g)).toHaveLength(501);
    expect(html).toContain("Private Earliest");
  });
});
