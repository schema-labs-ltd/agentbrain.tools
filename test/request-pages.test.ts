import { describe, expect, it, vi } from "vitest";
import { migrate } from "../src/core/schema.js";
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

async function website(t: Awaited<ReturnType<typeof setup>>) {
  const login = await t.fetch(BASE + "/login", {
    method: "POST", headers: { origin: BASE }, body: new URLSearchParams(OWNER), redirect: "manual",
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  return async (path = "/requests", status = 200) => {
    const res = await t.fetch(BASE + path, { headers: { cookie, accept: "text/html" }, redirect: "manual" });
    expect(res.status, path).toBe(status);
    if (path !== "/") {
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("etag")).toBeNull();
    }
    return res.text();
  };
}

function cards(html: string) {
  return [...html.matchAll(/href="\/brains\/[^"]+#request-([a-z0-9]+)"/g)].map((m) => m[1]);
}

describe("agent requests on the website", () => {
  it("starts with the oldest requests, pages both ways and returns to the beginning within each scope", async () => {
    const t = await setup();
    const get = await website(t);
    const first = t.brain("Harbour");
    const next = t.brain("Harbour");
    const other = t.brain("Hills");
    const to = "Field & shore";
    const earliest = t.request(other.reference, "Another project", to);
    const matching = (reference: string, count: number) =>
      Array.from({ length: count }, (_, i) => t.request(reference, "Plot " + i, to).id);
    const older = matching(first.reference, 20);
    t.request(next.reference, "Another recipient");
    const later = matching(next.reference, 27);
    t.store.updateRequest(t.actor, first.reference, { id: older[0]!, baseRevision: 1, status: "done" });
    t.store.updateRequest(t.actor, first.reference, { id: older[0]!, baseRevision: 2, status: "open", title: "Edited" });
    const account = t.store.upsertUser("other@example.test", "unused");
    const actor = { ...t.actor, userId: account };
    const separate = t.store.createBrain(actor, { project: "Harbour" });
    t.store.createRequest(actor, separate.reference, { title: "Other account", to });
    const before = t.store.getIndex(t.actor.userId, next.reference);
    const path = "/projects/" + first.project.token + "/requests";
    const filters = "?status=open&to=Field+%26+shore&order=oldest";
    const nav = (html: string, label: string) => new RegExp('href="([^"]+)">' + label + '</a>').exec(html)?.[1]?.replaceAll("&amp;", "&");
    const page = await get(path + filters);
    expect(cards(page)).toEqual(older);
    expect(page).toContain('name="order" value="oldest" checked');
    expect(page).toContain("Oldest requests first");
    expect(page).toContain("Edited");
    expect(page).toContain("Updated within a minute");
    expect(page.match(/<time datetime=/g)).toHaveLength(20);
    expect(page).not.toMatch(/Private |Another project|Another recipient|Other account/);
    expect(nav(page, "Older requests")).toBeUndefined();
    expect(nav(page, "Reset filters")).toBe(path);
    expect(nav(page, "Requests across all projects")).toBe("/requests" + filters);
    expect(cards(await get("/requests" + filters))).toEqual([earliest.id, ...older.slice(0, 19)]);
    const forward = nav(page, "Newer requests")!;
    expect(forward).toBe(path + filters + "&after=21");
    const middle = await get(forward);
    expect(cards(middle)).toEqual(later.slice(0, 20));
    expect(nav(middle, "Oldest requests")).toBe(path + filters);
    expect(cards(await get(nav(middle, "Older requests")!))).toEqual(older);
    const end = await get(nav(middle, "Newer requests")!);
    expect(cards(end)).toEqual(later.slice(20));
    expect(nav(end, "Newer requests")).toBeUndefined();
    expect(cards(await get(nav(end, "Older requests")!))).toEqual(later.slice(0, 20));
    expect(t.store.getIndex(t.actor.userId, next.reference)).toEqual(before);
    t.store.closeBrain(t.actor, first.reference, false);
    expect(nav(await get(forward), "Older requests")).toBeUndefined();
    t.store.closeBrain(t.actor, next.reference, false);
    const empty = await get(forward);
    expect(empty).toContain("No requests left on this page");
    expect(nav(empty, "Oldest requests")).toBe(path + filters);
  });

  it("shows the original date on each card and a later update without reordering the request", async () => {
    const t = await setup();
    const get = await website(t);
    const { reference } = t.brain("Survey");
    const first = t.request(reference, "Read the chart");
    const second = t.request(reference, "Check depths");
    t.sql.run("UPDATE requests SET created_at = created_at - 86400000 WHERE id = ?", first.id);
    t.store.updateRequest(t.actor, reference, { id: first.id, baseRevision: 1, to: "Reviewer" });
    const html = await get("/requests?order=oldest");
    expect(cards(html)).toEqual([first.id, second.id]);
    expect(html.match(/Asked <time/g)).toHaveLength(2);
    expect(html).toContain('Asked <time datetime="' + new Date(1_800_000_000_000 - 86400000).toISOString() + '"');
    expect(html.match(/Updated <time/g)).toHaveLength(1);
    expect(html).toContain('href="/requests">Reset filters');
    expect(cards(await get())).toEqual([second.id, first.id]);
    expect(cards(await get("/requests?order=newest"))).toEqual([second.id, first.id]);
  });

  it("rejects unknown or repeated request ordering without returning cards or echoing the input", async () => {
    const t = await setup();
    const get = await website(t);
    const task = t.brain("Survey");
    t.request(task.reference, "Read the chart");
    for (const base of ["/requests", "/projects/" + task.project.token + "/requests"]) {
      for (const q of ["order=private", "order=", "order=oldest&order=newest", "order=oldest&%6frder=oldest"]) {
        const html = await get(base + "?" + q, 400);
        expect(html).toContain('role="alert"');
        expect(html).not.toMatch(/Read the chart|order=private/);
        expect(html).toContain('href="' + base + '">Start again');
      }
    }
  });

  it("keeps the project through filters, both directions of paging, empty states and reset links", async () => {
    const t = await setup();
    const get = await website(t);
    const first = t.brain("Coast & river");
    const other = t.brain("Unrelated");
    const last = t.brain("Coast & river");
    const path = "/projects/" + first.project.token + "/requests";
    const to = "Jo & Lee";
    const waiting = t.request(first.reference, "Waiting", to);
    t.request(other.reference, "Ignore", to);
    const newest = Array.from({ length: 20 }, (_, i) => t.request(last.reference, "Site " + i, to).id).reverse();
    t.request(other.reference, "Skip", to);
    const filtered = t.request(first.reference, "Filter", "Reviewer");
    const url = path + "?status=open&to=Jo+%26+Lee";
    const find = (html: string, label: string) =>
      new RegExp('href="([^"]+)">' + label).exec(html)![1]!.replaceAll("&amp;", "&");
    const page = await get(url);
    expect(cards(page)).toEqual(newest);
    expect(page).toContain("Coast &amp; river");
    expect(page).not.toMatch(/Unrelated|Ignore|Skip|Private Waiting/);
    expect(page).toContain('action="' + path + '"');
    expect(find(page, "Reset filters")).toBe(path);
    expect(find(page, "Requests across all projects")).toBe("/requests?status=open&to=Jo+%26+Lee");
    const next = find(page, "Older requests");
    expect(next).toBe(url + "&before=3");
    const older = await get(next);
    expect(cards(older)).toEqual([waiting.id]);
    expect(find(older, "Newest requests")).toBe(url);
    const back = find(older, "Newer requests");
    expect(back).toBe(url + "&after=1");
    expect(cards(await get(back))).toEqual(newest);
    t.store.closeBrain(t.actor, last.reference, false);
    expect(await get(next)).not.toContain("Newer requests");
    expect(cards(await get(path))).toEqual([filtered.id, waiting.id]);
    t.store.updateRequest(t.actor, first.reference, { id: waiting.id, baseRevision: 1, status: "done" });
    expect(await get(next)).toContain("No requests left on this page");
    expect(cards(await get(path + "?status=done"))).toEqual([waiting.id]);
    t.store.closeBrain(t.actor, first.reference, false);
    expect(await get(path)).toContain("No outstanding requests.");
    expect(find(await get(path + "?before=0", 400), "Start again")).toBe(path);
  });

  it("drops private filters on sign-in and denies missing and foreign project pages", async () => {
    const t = await setup();
    const first = t.brain("Mine");
    const other = { ...t.actor, userId: t.store.upsertUser("other@example.test", "unused") };
    const outside = t.store.createBrain(other, { project: "Hidden project" });
    t.store.createRequest(other, outside.reference, { title: "Hidden task", to: "Tide team" });
    const path = "/projects/" + first.project.token + "/requests";
    const res = await t.fetch(BASE + path + "?to=Secret&status=accepted&before=20", { redirect: "manual" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path));
    const login = await t.fetch(BASE + "/login", {
      method: "POST", headers: { origin: BASE }, body: new URLSearchParams({ ...OWNER, next: path }), redirect: "manual",
    });
    expect(login.headers.get("location")).toBe(path);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    for (const [token, status] of [[outside.project.token, 403], ["unknown", 404]] as const) {
      const denied = await t.fetch(BASE + "/projects/" + token + "/requests?to=Secret", { headers: { cookie } });
      expect(denied.status).toBe(status);
      expect(await denied.text()).not.toMatch(/Hidden project|Hidden task|Secret|Tide team/);
    }
  });

  it("shows the signed-in owner's current assignments with no details, results or delivery links", async () => {
    const t = await setup();
    const get = await website(t);
    const first = t.brain("Orchard & river");
    const second = t.store.createBrain(t.actor, { project: "Crops", title: "Harvest <north>" });
    const to = "Field Agent";
    const a = t.request(first.reference, "Review <plot>", to);
    const b = t.request(second.reference, "Review <plot>", "Reader");
    const c = t.request(second.reference, "Filed");
    t.store.updateRequest(t.actor, first.reference, {
      id: a.id, baseRevision: 1, status: "accepted", result: "Confidential result", deliverTo: "https://private.invalid/",
    });
    t.store.updateRequest(t.actor, second.reference, { id: c.id, baseRevision: 1, status: "done" });
    const other = { ...t.actor, userId: t.store.upsertUser("other@example.test", "unused") };
    const separate = t.store.createBrain(other, { project: "Crops" });
    t.store.createRequest(other, separate.reference, { title: "Another account", to });
    const before = t.store.getIndex(t.actor.userId, first.reference);
    expect(await get("/")).toContain('href="/requests"');
    const page = await get();
    expect(cards(page)).toEqual([b.id, a.id]);
    expect(page).toContain("in progress");
    expect(page).toContain("Review &lt;plot&gt;");
    expect(page).toContain("Orchard &amp; river");
    expect(page).toContain("Harvest &lt;north&gt;");
    expect(page).toContain("Open request · Review &lt;plot&gt; · Crops / Harvest &lt;north&gt;");
    expect(page).toContain("Open request · Review &lt;plot&gt; · Orchard &amp; river / Untitled task");
    expect(page).toContain("Untitled task");
    expect(page).toContain(`href="/brains/${first.reference.slice("agentBrain:".length).replace(".", "/")}#request-${a.id}"`);
    expect(page).not.toMatch(/Another account|Filed|Private |Confidential|private\.invalid|<plot>|<north>|<script/);
    expect(cards(await get("/requests?to=field++AGENT"))).toEqual([a.id]);
    expect(cards(await get("/requests?to=Field"))).toEqual([]);
    expect(cards(await get("/requests?status=open"))).toEqual([b.id]);
    expect(cards(await get("/requests?status=accepted"))).toEqual([a.id]);
    expect(cards(await get("/requests?status=done"))).toEqual([c.id]);
    expect(cards(await get("/requests?status=all"))).toEqual([c.id, b.id, a.id]);
    expect(t.store.getIndex(t.actor.userId, first.reference)).toEqual(before);
    t.store.updateRequest(t.actor, second.reference, { id: c.id, baseRevision: 2, status: "open", to });
    expect(cards(await get("/requests?to=Field+Agent"))).toEqual([c.id, a.id]);
    t.store.closeBrain(t.actor, second.reference, false);
    expect(cards(await get("/requests?status=all"))).toEqual([a.id]);
    t.store.closeBrain(t.actor, first.reference, false);
    expect(await get()).toContain("No outstanding requests");
  });

  it("offers one direct link per visible request alongside each task card in both inboxes", async () => {
    const t = await setup();
    const get = await website(t);
    const first = t.brain("North");
    const hidden = t.brain("South");
    const rows = Array.from({ length: 21 }, (_, i) => t.request(first.reference, "Read <plot> & " + i));
    const extra = t.request(hidden.reference, "Other", "Someone else");
    const task = "/brains/" + first.reference.slice("agentBrain:".length).replace(".", "/");
    const before = t.store.getIndex(t.actor.userId, first.reference);
    const detail = vi.spyOn(t.store, "requestForWebsite");
    try {
      for (const base of ["/requests", "/projects/" + first.project.token + "/requests"]) {
        const html = await get(base + "?to=Reader");
        const ids = [...html.matchAll(/href="\/brains\/[^"]+\/requests\/([a-z0-9]+)"/g)].map(m => m[1]);
        expect(ids).toHaveLength(20);
        expect(ids).toEqual(cards(html));
        expect(html).toContain(`href="${task}/requests/${rows[20]!.id}" aria-label="Open request · Read &lt;plot&gt; &amp; 20 · North / Untitled task"`);
        expect(html).not.toMatch(/Private |<plot>/);
        expect(html).not.toContain(extra.id);
        const next = /href="([^"]+)">Older requests/.exec(html)![1]!.replaceAll("&amp;", "&");
        const last = await get(next);
        expect(last).toContain(`href="${task}/requests/${rows[0]!.id}"`);
        expect(cards(last)).toEqual([rows[0]!.id]);
      }
      expect(detail).not.toHaveBeenCalled();
    } finally {
      detail.mockRestore();
    }
    expect(t.store.getIndex(t.actor.userId, first.reference)).toEqual(before);
  });

  it("preserves both filters and follows older and newer pages past 500 equal timestamps", async () => {
    const t = await setup();
    const get = await website(t);
    const { reference } = t.brain("A");
    const ids = Array.from({ length: 501 }, (_, i) => t.request(reference, "Check " + i, "Jo & Lee").id).reverse();
    t.request(reference, "Someone else");
    const skipped = t.request(reference, "In progress", "Jo & Lee");
    t.store.updateRequest(t.actor, reference, { id: skipped.id, baseRevision: 1, status: "accepted" });
    const nav = (html: string, label: string) => new RegExp('href="([^"]+)">' + label + '</a>').exec(html)?.[1]?.replaceAll("&amp;", "&");
    const first = await get("/requests?status=open&to=Jo+%26+Lee");
    expect(cards(first)).toEqual(ids.slice(0, 20));
    expect(nav(first, "Newer requests")).toBeUndefined();
    const late = t.request(reference, "New arrival", "Jo & Lee");
    let page = first;
    for (let i = 20; i < ids.length; i += 20) {
      const older = nav(page, "Older requests")!;
      expect(older).toContain("status=open");
      expect(older).toContain("to=Jo+%26+Lee");
      page = await get(older);
      expect(cards(page)).toEqual(ids.slice(i, i + 20));
    }
    expect(nav(page, "Older requests")).toBeUndefined();
    const prev = await get(nav(page, "Newer requests")!);
    expect(cards(prev)).toEqual(ids.slice(480, 500));
    expect(cards(await get(nav(prev, "Newest requests")!))[0]).toBe(late.id);
  });

  it("validates filter and page values without reflecting invalid input or exposing terms at sign-in", async () => {
    const t = await setup();
    const res = await t.fetch(BASE + "/requests?to=Personal+name", { redirect: "manual" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login?next=%2Frequests");
    const get = await website(t);
    const escaped = await get("/requests?to=%22%3E%3Cscript%3E");
    expect(escaped).toContain('value="&quot;&gt;&lt;script&gt;"');
    expect(escaped).not.toContain("<script");
    expect(await get("/requests?to=" + "a".repeat(100))).toContain("No matching requests");
    for (const q of ["status=owner", "status=open&status=done", "to=one&%74o=two", "before=1&after=1", "before=0",
      "after=-1", "before=1&before=2", "after=9007199254740992", "after=2.5", "before=01", "to=" + "a".repeat(101)]) {
      const html = await get("/requests?" + q, 400);
      expect(html).toContain('role="alert"');
      expect(html).not.toMatch(/a{101}|value="one"|value="two"/);
      expect(cards(html)).toEqual([]);
    }
  });

  it("keeps a way back when the previous or next page no longer matches", async () => {
    const t = await setup();
    const get = await website(t);
    const first = t.brain("Older");
    const last = t.brain("Newer");
    const a = t.request(first.reference, "Oldest");
    const b = t.request(first.reference, "Also older");
    for (let i = 0; i < 20; i++) t.request(last.reference, "Latest " + i);
    const link = /href="([^"]+)">Older requests/.exec(await get("/requests?to=Reader"))![1]!.replaceAll("&amp;", "&");
    expect(cards(await get(link))).toEqual([b.id, a.id]);
    t.store.closeBrain(t.actor, last.reference, false);
    const page = await get(link);
    expect(cards(page)).toEqual([b.id, a.id]);
    expect(page).not.toMatch(/Newer requests|Older requests/);
    t.store.updateRequest(t.actor, first.reference, { id: a.id, baseRevision: 1, status: "declined" });
    t.store.updateRequest(t.actor, first.reference, { id: b.id, baseRevision: 1, status: "cancelled" });
    const empty = await get(link);
    expect(empty).toContain("No requests left on this page.");
    expect(empty).toContain('href="/requests?to=Reader">Newest requests');
    expect(cards(await get("/requests?status=declined"))).toEqual([a.id]);
    expect(cards(await get("/requests?status=cancelled"))).toEqual([b.id]);
  });
});

describe("request pages", () => {
  it("lets an agent start with the oldest waiting assignments and page forward across tied creation times", async () => {
    const t = await setup();
    const a = t.brain("Harbour");
    const b = t.brain("Harbour");
    const c = t.brain("Nearby");
    const hidden = t.brain("Hidden");
    const other = { ...t.actor, userId: t.store.upsertUser("elsewhere@example.test", "unused") };
    const outside = t.store.createBrain(other, { project: "Harbour" });
    t.store.createRequest(other, outside.reference, { to: "Reader", title: "Other account" });
    t.request(hidden.reference, "Not permitted");
    const first = t.request(a.reference, "First");
    const ignored = t.request(b.reference, "Filed");
    t.store.updateRequest(t.actor, b.reference, { id: ignored.id, baseRevision: 1, status: "done", result: "Final" });
    t.request(b.reference, "Another recipient", "Office");
    const second = t.request(b.reference, "Second");
    const third = t.request(c.reference, "Third");
    t.store.updateRequest(t.actor, a.reference, { id: first.id, baseRevision: 1, status: "accepted", title: "Revised" });
    const before = t.store.getIndex(t.actor.userId, a.reference);
    const { client, call } = await t.reader([a.project.token, c.project.token]);
    const schema = (await client.listTools()).tools.find(tool => tool.name === "list_requests")!;
    expect(schema.inputSchema.properties?.order).toMatchObject({ enum: ["newest", "oldest"] });
    const options = { to: " READER ", limit: 2 };
    const desc = (await call("list_requests", options)).body;
    expect(desc.requests.map((r: { id: string }) => r.id)).toEqual([third.id, second.id]);
    expect(desc.nextCursor).toMatch(/^[1-9]\d*$/);
    expect((await call("list_requests", { ...options, order: "newest" })).body).toEqual(desc);
    const read = async (extra: Record<string, unknown> = {}) =>
      (await call("list_requests", { ...options, order: "oldest", ...extra })).body;
    const page = await read();
    expect(page.requests).toMatchObject([{ id: first.id, title: "Revised", status: "accepted" }, { id: second.id }]);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBeTruthy();
    const compact = await read({ compact: true });
    expect(compact.nextCursor).toBe(page.nextCursor);
    expect(compact.requests).toMatchObject([{ id: first.id, hasResult: false }, { id: second.id }]);
    expect(compact.requests[0]).not.toHaveProperty("result");
    expect((await read({ project: " HARBOUR " })).requests).toEqual(page.requests);
    expect((await read({ project: a.project.token })).hasMore).toBe(false);
    expect((await read({ reference: b.reference, status: "all", compact: true })).requests)
      .toMatchObject([{ id: ignored.id, hasResult: true }, { id: second.id }]);
    expect((await read({ status: "open" })).requests).toMatchObject([{ id: second.id }, { id: third.id }]);
    expect(t.store.getIndex(t.actor.userId, a.reference)).toEqual(before);
    await expect(call("list_requests", { order: "oldest", project: hidden.project.token })).rejects.toMatchObject({ code: 403 });
    t.store.closeBrain(t.actor, b.reference, false);
    const next = t.request(c.reference, "Arrived later");
    const end = await read({ cursor: page.nextCursor });
    expect(end).toMatchObject({ requests: [{ id: third.id }, { id: next.id }], hasMore: false, nextCursor: null });
    expect((await read({ cursor: page.nextCursor, reference: a.reference })).requests).toEqual([]);
    const saved = (await read({ limit: 1 })).nextCursor;
    t.store.updateRequest(t.actor, c.reference, { id: third.id, baseRevision: 1, status: "done" });
    expect((await read({ cursor: saved })).requests).toMatchObject([{ id: next.id }]);
    t.store.updateRequest(t.actor, c.reference, { id: third.id, baseRevision: 2, status: "open" });
    expect((await read({ cursor: saved })).requests).toMatchObject([{ id: third.id, revision: 3 }, { id: next.id }]);
    await client.close();
  });

  it("rejects a reversed cursor and malformed oldest-first positions", async () => {
    const t = await setup();
    const { reference } = t.brain("Shore");
    t.request(reference, "Read");
    t.request(reference, "Write");
    const { client, call } = await t.reader();
    const asc = (await call("list_requests", { order: "oldest", limit: 1 })).body.nextCursor;
    const desc = (await call("list_requests", { limit: 1 })).body.nextCursor;
    for (const args of [
      { order: "oldest", cursor: desc }, { cursor: asc }, { order: "newest", cursor: asc },
      ...["", "after:", "after:0", "after:01", "after:-1", "after:+1", "after:1.5", "after:9007199254740992",
        "after:1 ", "before:1", "AFTER:1"].map(cursor => ({ cursor, order: "oldest" })),
      ...["", "reverse", "OLDest", false, 0, null, []].map(order => ({ order })),
    ]) {
      const reply = await client.callTool({ name: "list_requests", arguments: args });
      expect(reply.isError, JSON.stringify(args)).toBe(true);
    }
    await client.close();
  });

  it("returns compact request pages with the same filters and cursors and reads the full selected result separately", async () => {
    const t = await setup();
    const task = t.store.createBrain(t.actor, { project: "Field", title: "Station" });
    const { reference } = task;
    const long = "Findings " + "x".repeat(3991);
    const details = "Private observations";
    const deliverTo = "https://example.test/field-reports";
    for (const status of ["open", "accepted", "declined", "cancelled", "done"] as const) {
      const { request } = t.store.createRequest(t.actor, reference, { to: "Reader", title: status, details, deliverTo });
      if (status !== "open") t.store.updateRequest(t.actor, reference, {
        id: request.id, baseRevision: 1, status, result: status === "done" ? long : status === "declined" ? "Outside remit" : undefined,
      });
    }
    t.request(reference, "Other recipient", "Other");
    const before = t.store.getIndex(t.actor.userId, reference);
    const { client, call } = await t.reader();
    const spec = (await client.listTools()).tools.find(x => x.name === "list_requests")!;
    expect(spec.annotations?.readOnlyHint).toBe(true);
    expect(spec.inputSchema.properties?.compact).toMatchObject({ type: "boolean" });
    expect(spec.inputSchema.required ?? []).toEqual([]);
    const filters = { to: " READER ", reference, status: "all", limit: 2 };
    const first = (await call("list_requests", filters)).body;
    expect(first.requests[0]).toMatchObject({ result: long, deliverTo, createdBy: expect.any(Object) });
    expect((await call("list_requests", { ...filters, compact: false })).body).toEqual(first);
    let cursor: string | undefined;
    const titles: string[] = [];
    do {
      const args = { ...filters, cursor };
      const full = (await call("list_requests", args)).body;
      const reads = vi.spyOn(t.sql, "all");
      const small = (await call("list_requests", { ...args, compact: true })).body;
      const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []).filter(r => "feed_seq" in r);
      reads.mockRestore();
      expect(rows.length).toBeGreaterThan(0);
      for (const prop of ["result", "details", "deliver_to", "created_by", "updated_by"]) expect(rows.some(row => prop in row)).toBe(false);
      expect(small).toEqual({
        ...full, requests: full.requests.map((r: Record<string, unknown>) => ({
          id: r.id, reference, brainTitle: "Station", title: r.title, to: "Reader", status: r.status,
          revision: r.revision, updatedAt: r.updatedAt, hasResult: r.result !== null,
        })),
      });
      for (const r of small.requests) titles.push(r.title);
      expect(titles.length).toBeLessThanOrEqual(5);
      cursor = small.nextCursor;
    } while (cursor);
    expect(titles).toEqual(["done", "cancelled", "declined", "accepted", "open"]);
    const id = first.requests[0].id;
    const selected = (await call("read_requests", { reference, request_ids: [id] })).body;
    expect(selected.requests[0]).toEqual({ ...first.requests[0], details });
    expect(t.store.getIndex(t.actor.userId, reference)).toEqual(before);
    t.store.updateRequest(t.actor, reference, { id, baseRevision: 2, status: "open" });
    const reopened = (await call("list_requests", { to: "Reader", compact: true, limit: 1 })).body;
    expect(reopened.requests[0]).toMatchObject({ id, revision: 3, status: "open", hasResult: false });
    await client.close();
  });

  it("omits result text in SQL and keeps delivery and author metadata on each permitted page", async () => {
    const t = await setup();
    const { reference, project } = t.brain("Field");
    const progress = "Measurements " + "x".repeat(3900);
    const { request } = t.store.createRequest(t.actor, reference, {
      title: "Review", to: "Reader", details: "Private", deliverTo: "Field notebook",
    });
    t.store.updateRequest(t.actor, reference, { id: request.id, status: "accepted", baseRevision: 1, result: progress });
    t.request(reference, "Queued");
    t.request(reference, "Other agent", "Mapper");
    const other = t.brain("Other");
    t.request(other.reference, "Outside");
    const { client, call } = await t.reader([project.token]);
    const spec = (await client.listTools()).tools.find(x => x.name === "list_requests")!;
    expect(spec.inputSchema.properties?.omit_results).toMatchObject({ type: "boolean" });
    const base = { to: "Reader", limit: 1 };
    for (const order of ["newest", "oldest"]) {
      let cursor: string | undefined;
      const seen: boolean[] = [];
      do {
        const args = { ...base, order, cursor };
        const full = (await call("list_requests", args)).body;
        expect((await call("list_requests", { ...args, omit_results: false })).body).toEqual(full);
        const { result, ...metadata } = full.requests[0];
        const reads = vi.spyOn(t.sql, "all");
        const page = (await call("list_requests", { ...args, omit_results: true })).body;
        const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []).filter(r => "feed_seq" in r);
        reads.mockRestore();
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every(row => !("result" in row) && !("details" in row) && "has_result" in row)).toBe(true);
        expect(page).toEqual({ ...full, requests: [{ ...metadata, hasResult: result !== null }] });
        expect(JSON.stringify(page)).not.toMatch(/Measurements|Private|Outside|Other agent/);
        const row = page.requests[0];
        if (row.hasResult) expect(row).toMatchObject({ id: request.id, deliverTo: "Field notebook", createdBy: request.createdBy });
        seen.push(row.hasResult);
        expect(seen.length).toBeLessThanOrEqual(2);
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(order === "oldest" ? [true, false] : [false, true]);
    }
    const compact = { ...base, compact: true };
    expect((await call("list_requests", { ...compact, omit_results: true })).body).toEqual((await call("list_requests", compact)).body);
    await expect(call("list_requests", { reference: other.reference, omit_results: true })).rejects.toMatchObject({ code: 403 });
    for (const omit_results of [1, "true", null]) {
      expect((await client.callTool({ name: "list_requests", arguments: { omit_results } })).isError).toBe(true);
    }
    t.store.closeBrain(t.actor, reference, false);
    expect((await call("list_requests", { ...base, omit_results: true })).body.requests).toEqual([]);
    await client.close();
  });

  it("keeps compact request lists scoped before paging and rejects invalid flags", async () => {
    const t = await setup();
    const task = t.brain("Selected");
    const hidden = t.brain("Other");
    const foreign = { userId: t.store.upsertUser("elsewhere@example.test", "unused"), clientId: "fixture" };
    const separate = t.store.createBrain(foreign, { project: "Selected" });
    const visible = t.request(task.reference, "Visible");
    t.request(hidden.reference, "Other");
    t.store.createRequest(foreign, separate.reference, { title: "Other owner", to: "Reader" });
    const { client, call } = await t.reader([task.project.token]);
    const args = { compact: true, limit: 1 };
    const page = (await call("list_requests", args)).body;
    expect(page).toMatchObject({ requests: [{ id: visible.id, hasResult: false }], hasMore: false, nextCursor: null });
    expect(page.requests[0]).not.toHaveProperty("result");
    expect((await call("list_requests", { ...args, project: task.project.token })).body).toEqual(page);
    await expect(call("list_requests", { ...args, reference: hidden.reference })).rejects.toMatchObject({ code: 403 });
    for (const compact of ["true", 1, null, {}, []]) {
      const reply = await client.callTool({ name: "list_requests", arguments: { compact } });
      expect(reply.isError, JSON.stringify(compact)).toBe(true);
    }
    const unauthenticated = await t.fetch(BASE + "/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_requests", arguments: args } }),
    });
    expect(unauthenticated.status).toBe(401);
    t.store.closeBrain(t.actor, task.reference, false);
    expect((await call("list_requests", args)).body.requests).toEqual([]);
    await client.close();
  });

  it("bounds recipient lookups in inboxes, tools and event feeds with and without SQLite statistics", async () => {
    const { sql, store, brain, request, actor: { userId } } = await setup();
    const { reference } = brain("Coast");
    const brainId = reference.split(".")[1]!;
    const first = request(reference, "First", "Field team");
    for (let i = 0; i < 18; i++) {
      const task = brain("Other " + i);
      for (let j = 0; j < 30; j++) request(task.reference, "Report", "Reader " + (j % 5));
    }
    const to = "  FIELD   team ";
    const input = { to, limit: 20 };
    const feed = { ...input, after: 0 };
    const check = (read: () => string[], ids: string[], index: RegExp) => {
      const reads = vi.spyOn(sql, "all");
      try {
        expect(read()).toEqual(ids);
        const queries = reads.mock.calls.filter(([q]) => /\brequests r\b/.test(q));
        expect(queries).toHaveLength(1);
        const [q, ...args] = queries[0]!;
        const plan = sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + q, ...args).map(r => r.detail).join("\n");
        expect(plan).toMatch(index);
      } finally {
        reads.mockRestore();
      }
    };
    const byRecipient = /SEARCH r USING INDEX requests_recipient_feed \(user_id=\? AND to_key=\?/;
    const byTask = /SEARCH r USING INDEX .+\(brain_id=\?/;
    for (const analyse of [false, true]) {
      if (analyse) sql.run("ANALYZE");
      check(() => store.agentRequests(userId, { to }).items.map(r => r.id), [first.id], byRecipient);
      check(() => store.listRequests(userId, input).requests.map(r => r.id), [first.id], byRecipient);
      check(() => store.requestFeed(userId, feed).items.map(r => r.request.id), [first.id], byRecipient);
      check(() => store.requestFeed(userId, { ...feed, after: 1 }).items.map(r => r.request.id), [], byRecipient);
      check(() => store.requestFeed(userId, { ...feed, brainId }).items.map(r => r.request.id), [first.id], byTask);
      check(() => store.requestFeed(userId, { ...feed, brainId, to: "Reader 2" }).items.map(r => r.request.id), [], byTask);
      check(() => store.listRequests(userId, { ...input, reference }).requests.map(r => r.id), [first.id], byTask);
      check(() => store.agentRequests(userId, {}).items.map(r => r.id),
        store.listRequests(userId, { limit: 20 }).requests.map(r => r.id), /SEARCH r USING INDEX requests_feed /);
    }
  });

  it("indexes existing recipient rows in place and keeps scope, reassignment and cursor order", async () => {
    const { sql, store, brain, request, actor } = await setup();
    const { userId } = actor;
    sql.run("DROP INDEX requests_recipient_feed");
    sql.run("DELETE FROM schema_migrations WHERE version = 19");
    const task = brain("Coast");
    const brainId = task.reference.split(".")[1]!;
    const old = request(task.reference, "First");
    const other = brain("Mountain");
    const hidden = request(other.reference, "Next");
    const foreign = { userId: store.upsertUser("other@example.test", "unused"), clientId: "fixture" };
    const away = store.createBrain(foreign, { project: "Forest" });
    store.createRequest(foreign, away.reference, { title: "Other owner", to: "Reader", details: "Private" });
    const recent = request(task.reference, "Last");
    const feed = { to: "READER", after: 0, limit: 1, projects: [task.project.token] };
    const before = store.requestFeed(userId, feed);
    expect(before.items.map(r => r.request.id)).toEqual([old.id]);
    expect(before.hasMore).toBe(true);
    migrate(sql);
    migrate(sql);
    expect(store.requestFeed(userId, feed)).toEqual(before);
    const next = store.requestFeed(userId, { ...feed, after: before.last });
    expect(next.items.map(r => r.request.id)).toEqual([recent.id]);
    expect(next.hasMore).toBe(false);
    expect(store.requestFeed(foreign.userId, { ...feed, projects: null, brainId }).items).toEqual([]);
    expect(store.requestFeed(userId, { ...feed, projects: [other.project.token], brainId }).items).toEqual([]);
    store.updateRequest(actor, task.reference, { id: old.id, baseRevision: 1, to: "Editor" });
    store.updateRequest(actor, task.reference, { id: recent.id, baseRevision: 1, status: "done" });
    expect(store.requestFeed(userId, { ...feed, brainId }).items.map(r => r.request.id)).toEqual([recent.id]);
    expect(store.requestFeed(userId, { ...feed, to: "editor" }).items.map(r => r.request.id)).toEqual([old.id]);
    expect(store.listRequests(userId, { to: "Reader" }).requests.map(r => r.id)).toEqual([hidden.id]);
    expect(store.agentRequests(userId, { to: "READER", status: "done" }).items.map(r => r.id)).toEqual([recent.id]);
    store.closeBrain(actor, task.reference, false);
    expect(store.requestFeed(userId, { ...feed, brainId }).items).toEqual([]);
    expect(store.requestFeed(userId, { ...feed, projects: null }).items.map(r => r.request.id)).toEqual([hidden.id]);
  });

  it("uses task keys for a small project and the ordered feed for a large one", async () => {
    const { actor: { userId }, store, sql, brain, request } = await setup();
    const first = brain("Charts");
    const second = brain("Charts");
    const token = first.project.token;
    const { id } = request(first.reference, "North");
    const check = (expected: RegExp) => {
      const reads = vi.spyOn(sql, "all");
      const page = store.agentRequests(userId, {}, token);
      const agent = store.listRequests(userId, { projects: [token], limit: 20 });
      const queries = reads.mock.calls.slice();
      reads.mockRestore();
      expect(queries).toHaveLength(4);
      for (const [i, [q, ...args]] of queries.entries()) {
        const plan = sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + q, ...args).map(row => row.detail).join("\n");
        expect(plan).toMatch(i % 2 ? expected : /SEARCH r USING COVERING INDEX .*brain_id=/);
      }
      expect(page.items.map(x => x.id)).toEqual(agent.requests.map(x => x.id));
      return page;
    };
    const byTask = /SEARCH r USING INDEX .*\(brain_id=/;
    expect(check(byTask).items.map(r => r.id)).toEqual([id]);
    for (let i = 1; i < 1000; i++) request(i % 2 ? first.reference : second.reference, "Site " + i);
    expect(check(byTask).items).toHaveLength(20);
    const newest = request(second.reference, "Newest");
    expect(check(/SEARCH r USING INDEX requests_feed/).items[0]?.id).toBe(newest.id);
  });

  it("starts small project grants at their own tasks and keeps recent polls on the recipient feed", async () => {
    const { store, sql, actor, brain, request } = await setup();
    const { userId } = actor;
    const a = brain("Chart");
    const b = brain("Museum");
    const first = request(a.reference, "Read");
    const second = request(b.reference, "File");
    const projects = [a.project.token, b.project.token];
    const large = [brain("Unrelated"), brain("Nearby")];
    for (const task of large) for (let i = 0; i < 520; i++) request(task.reference, "Noise");
    const input = { projects, to: " READER ", limit: 20 };
    const check = (read: () => string[], expected: string[], path: "projects" | "feed") => {
      const reads = vi.spyOn(sql, "all");
      let statements;
      try {
        expect(read()).toEqual(expected);
        statements = reads.mock.calls.slice();
      } finally {
        reads.mockRestore();
      }
      const plans = statements.map(([q, ...args]) => sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + q, ...args)
        .map(row => row.detail).join("\n"));
      const last = plans.at(-1)!;
      if (path === "projects") {
        expect(last).toMatch(/SEARCH b USING INDEX brains_active_project \(project_id=/);
        expect(last).toMatch(/SEARCH r USING INDEX .*\(brain_id=/);
        expect(plans.at(-2)).toMatch(/SEARCH r USING COVERING INDEX .*\(brain_id=/);
      } else {
        expect(last).toMatch(/SEARCH r USING INDEX requests_recipient_feed \(user_id=\? AND to_key=\?/);
      }
    };
    for (const analyse of [false, true]) {
      if (analyse) sql.run("ANALYZE");
      for (const compact of [false, true]) {
        check(() => store.listRequests(userId, { ...input, compact }).requests.map(r => r.id), [second.id, first.id], "projects");
      }
      check(() => store.listRequests(userId, { projects }).requests.map(r => r.id), [second.id, first.id], "projects");
      const poll = (after: number, ids = projects) =>
        store.requestFeed(userId, { ...input, after, projects: ids }).items.map(r => r.request.id);
      check(() => poll(0), [first.id, second.id], "projects");
      check(() => poll(1, [b.project.token]), [second.id], "projects");
      check(() => poll(1040), [], "feed");
      check(() => poll(1042), [], "feed");
      check(() => store.listRequests(userId, { ...input, to: "No assignments" }).requests.map(r => r.id), [], "feed");
      const broad = large.map(task => task.project.token);
      check(() => store.listRequests(userId, { ...input, projects: broad }).requests.map(r => r.title), Array(20).fill("Noise"), "feed");
      check(() => store.requestFeed(userId, { ...input, projects: broad, after: 0 }).items.map(r => r.request.title),
        Array(20).fill("Noise"), "feed");
    }
  });

  it("bounds grant checks even when most permitted tasks have no requests", async () => {
    const { store, sql, actor, brain, request } = await setup();
    const a = brain("First");
    const b = brain("Second");
    const other = brain("Separate");
    const { id } = request(b.reference, "Visible");
    for (let n = 0; n < 140; n++) {
      brain("First");
      request(other.reference, "Outside");
    }
    const projects = [a.project.token, b.project.token];
    const reads = vi.spyOn(sql, "all");
    try {
      const page = store.listRequests(actor.userId, { projects, limit: 2 });
      expect(page.requests.map(r => r.id)).toEqual([id]);
      expect(page.hasMore).toBe(false);
      const [q, ...args] = reads.mock.calls.at(-1)!;
      expect(sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + q, ...args).map(r => r.detail).join("\n"))
        .toContain("SEARCH r USING INDEX requests_feed");
    } finally {
      reads.mockRestore();
    }
  });

  it("intersects several allowed projects with ownership and task filters before either page limit", async () => {
    const { store, actor, brain, request } = await setup();
    const { userId } = actor;
    const a = brain("First");
    const b = brain("Second");
    const hidden = brain("Hidden");
    const other = { ...actor, userId: store.upsertUser("other@example.test", "unused") };
    const foreign = store.createBrain(other, { project: "First" });
    const first = request(a.reference, "First");
    const elsewhere = request(hidden.reference, "Elsewhere");
    store.createRequest(other, foreign.reference, { title: "Outside", to: "Reader" });
    const second = request(b.reference, "Second");
    const projects = [a.project.token, foreign.project.token, a.project.token, b.project.token];
    const list = (cursor?: string) => store.listRequests(userId, { projects, to: "reader", limit: 1, cursor });
    const head = list();
    expect(head.requests.map(r => r.id)).toEqual([second.id]);
    expect(head.hasMore).toBe(true);
    expect(list(head.nextCursor!).requests.map(r => r.id)).toEqual([first.id]);
    expect(list(head.nextCursor!).hasMore).toBe(false);
    expect(store.listRequests(userId, { projects, reference: hidden.reference }).requests).toEqual([]);
    expect(store.listRequests(userId, { projects, project: hidden.project.token }).requests).toEqual([]);
    expect(store.listRequests(userId, { projects: [], cursor: String(100) }).requests).toEqual([]);
    const poll = (after: number) => store.requestFeed(userId, { projects, to: "reader", limit: 1, after });
    expect(poll(0)).toMatchObject({ items: [{ request: { id: first.id } }], hasMore: true });
    const after = poll(0).last;
    expect(poll(after)).toMatchObject({ items: [{ request: { id: second.id } }], hasMore: false });
    store.updateRequest(actor, a.reference, { id: first.id, baseRevision: 1, to: "Editor" });
    expect(list().requests.map(r => r.id)).toEqual([second.id]);
    store.closeBrain(actor, b.reference, false);
    expect(poll(after)).toEqual({ items: [], hasMore: false, last: after });
    expect(list().requests).toEqual([]);
    expect(store.listRequests(userId, { to: "reader" }).requests.map(r => r.id)).toEqual([elsewhere.id]);
  });

  it("accepts one project by name or token and intersects it with read-only access before paging", async () => {
    const t = await setup();
    const first = t.brain("Coast survey");
    const last = t.brain("Coast survey");
    const other = t.brain("Other");
    const waiting = t.request(first.reference, "Check");
    const newer = t.request(last.reference, "Measure");
    t.request(other.reference, "Unrelated");
    t.request(last.reference, "For someone else", "Assistant");
    const all = await t.reader();
    const restricted = await t.reader([first.project.token]);
    const args = { project: " COAST  survey ", to: "reader", limit: 1 };
    const page = (await all.call("list_requests", args)).body;
    expect(page).toMatchObject({ requests: [{ id: newer.id }], hasMore: true, nextCursor: expect.any(String) });
    expect((await restricted.call("list_requests", { ...args, project: first.project.token })).body).toEqual(page);
    const next = (await restricted.call("list_requests", { ...args, cursor: page.nextCursor })).body;
    expect(next).toMatchObject({ requests: [{ id: waiting.id }], hasMore: false, nextCursor: null });
    for (const project of ["Other", other.project.token]) {
      await expect(restricted.call("list_requests", { project })).rejects.toMatchObject({ code: 403 });
      expect(t.store.listRequests(t.actor.userId, { project, projects: [first.project.token] }).requests).toEqual([]);
    }
    for (const input of [{ project: " " }, { project: "unknown" }, { ...args, reference: first.reference }]) {
      expect((await all.client.callTool({ name: "list_requests", arguments: input })).isError).toBe(true);
    }
    expect(t.store.listProjects(t.actor.userId)).toHaveLength(2);
    await all.client.close();
    await restricted.client.close();
  });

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
