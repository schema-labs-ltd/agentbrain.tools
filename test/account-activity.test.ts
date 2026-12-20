import { describe, expect, it, vi } from "vitest";
import { testPicture } from "../scripts/test-client.js";
import { migrate } from "../src/core/schema.js";
import { BASE, connect, OWNER, testInstance } from "./helpers.js";

async function setup(limits: Record<string, string> = {}) {
  let now = 1_800_000_000_000;
  const t = testInstance(limits, { now: () => now });
  const login = await t.fetch(BASE + "/login", {
    method: "POST", headers: { origin: BASE }, body: new URLSearchParams(OWNER), redirect: "manual",
  });
  expect(login.status).toBe(303);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "private-id", clientName: "Lee <editor>" };
  const fetch = (path: string) => t.fetch(BASE + path, { headers: { cookie }, redirect: "manual" });
  const get = async (path = "/activity") => {
    const response = await fetch(path);
    expect(response.status).toBe(200);
    if (path !== "/") expect(response.headers.get("cache-control")).toBe("private, no-store");
    return response.text();
  };
  const follow = (html: string, label: string) => {
    const href = html.match(new RegExp('href="([^"]+)">' + label + "</a>"))?.[1];
    expect(href).toBeTruthy();
    return get(href!.replaceAll("&amp;", "&"));
  };
  return { ...t, actor, userId, fetchPage: fetch, get, follow, tick: () => { now++; } };
}

const pathOf = (ref: string) => "/brains/" + ref.slice("agentBrain:".length).replace(".", "/");
const entries = (html: string) => Array.from(html.matchAll(/<li id="change-([^"]+)"/g), m => m[1]!);

describe("list_activity", () => {
  async function reader(t: Awaited<ReturnType<typeof setup>>, projects?: string[]) {
    const { key } = await t.apiKeys.create(t.userId, { name: "Timeline", access: "read", projects });
    const { client, call } = await connect(t.fetch, key);
    const recent = async (args: Record<string, unknown> = {}) => {
      const result = await call("list_activity", args);
      expect(result.isError).toBe(false);
      return result.body;
    };
    return { client, call, recent };
  }

  it("returns only activity metadata with the original event IDs and current request status", async () => {
    const t = await setup();
    const { store, actor, sql, userId } = t;
    const { reference, project } = store.createBrain(actor, { project: "Survey", title: "Coast", description: "Hidden brief" });
    const doc = store.createDocument(actor, reference, { title: "Tides", markdown: "Hidden draft" }).document;
    store.replaceDocument(actor, reference, { id: doc.id, baseRevision: 1, summary: "Corrected unit", markdown: "Hidden body" });
    const image = store.createImage(actor, reference, { title: "Jetty", data: testPicture() }).image;
    const { request } = store.createRequest(actor, reference, {
      to: "Team", title: "Measure", details: "Hidden details", deliverTo: "Hidden destination",
    });
    store.updateRequest(actor, reference, { id: request.id, baseRevision: 1, to: "Planner", title: "Check", status: "done", result: "Hidden result" });
    const before = store.getIndex(userId, reference);
    const changes = store.getChanges(userId, reference, "0");
    const { client, recent } = await reader(t);
    const tools = await client.listTools();
    const spec = tools.tools.find(tool => tool.name === "list_activity")!;
    expect(spec.annotations?.readOnlyHint).toBe(true);
    expect(spec.inputSchema.required ?? []).toEqual([]);
    expect(Object.keys(spec.inputSchema.properties!).sort()).toEqual(["cursor", "limit", "project", "reference", "type"]);
    const reads = vi.spyOn(sql, "all");
    const page = await recent();
    const eventReads = reads.mock.calls.filter(([q]) => /\b(?:events|requests|revisions|images)\b/.test(q));
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []).filter(row => "seq" in row);
    reads.mockRestore();
    expect(eventReads).toHaveLength(1);
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      for (const key of ["body", "details", "description", "result", "deliver_to", "data", "public_token"]) expect(row).not.toHaveProperty(key);
    }
    expect(page).toMatchObject({ hasMore: false, nextCursor: null });
    expect(page.events.map((e: { id: string }) => e.id)).toEqual(changes.events.map(e => e.id).reverse());
    expect(page.events).toMatchObject([
      { type: "request.updated", requestId: request.id, revision: 2, requestRevision: 2, requestStatus: "done" },
      { type: "request.created", requestTitle: "Check", requestTo: "Planner", revision: 1, requestRevision: 2 },
      { type: "image.created", imageId: image.id, imageTitle: "Jetty" },
      { type: "document.updated", documentId: doc.id, documentTitle: "Tides", comparable: true, revision: 2, summary: "Corrected unit" },
      { type: "document.created", comparable: false, revision: 1 },
      { type: "brain.created", seq: 1, revision: null },
    ]);
    for (const event of page.events) {
      expect(event).toMatchObject({ reference, brainTitle: "Coast", projectName: "Survey", clientName: actor.clientName, at: changes.events[0]!.at });
      for (const key of ["client", "actor", "user", "body", "details", "result", "url", "cursor"]) expect(event).not.toHaveProperty(key);
    }
    expect(JSON.stringify(page)).not.toMatch(/Hidden|private-id|https:/);
    expect(await recent({ project: "survey" })).toEqual(page);
    expect(await recent({ project: project.token })).toEqual(page);
    expect(await recent({ reference: "agentBrain:" + reference.split(".")[1] })).toEqual(page);
    for (const type of ["request", "document", "brain", "image"]) {
      const filtered = await recent({ reference, type });
      expect(filtered.events).toEqual(page.events.filter((e: { type: string }) => e.type.startsWith(type + ".")));
    }
    expect(store.getIndex(userId, reference)).toEqual(before);
    expect(store.getChanges(userId, reference, "0")).toEqual(changes);
    await client.close();
  });

  it("matches the website order at equal timestamps and continues past a closed page boundary", async () => {
    const t = await setup();
    const { store, actor } = t;
    const tasks = Array.from({ length: 27 }, (_, i) => store.createBrain(actor, { project: "Survey", title: "Site " + i }));
    const { recent, client, call } = await reader(t);
    const first = await recent();
    expect(first.events).toHaveLength(20);
    const html = await t.get();
    const all = [...entries(html), ...entries(await t.follow(html, "Older changes"))];
    const ids = (events: { reference: string }[]) => events.map(e => e.reference.split(".")[1]);
    expect(ids(first.events)).toEqual(all.slice(0, 20).map(x => x.split(".")[1]));
    expect(first.nextCursor).toBe(all[19]);
    expect(first.hasMore).toBe(true);
    const task = tasks.find(x => x.reference === first.events.at(-1).reference)!;
    expect((await call("get_changes", { reference: task.reference, cursor: first.nextCursor })).body.error.code).toBe("invalid_request");
    store.closeBrain(actor, task.reference, false);
    t.tick();
    store.createBrain(actor, { project: "Survey", title: "Newer" });
    const last = await recent({ cursor: first.nextCursor });
    expect(last).toMatchObject({ hasMore: false, nextCursor: null });
    expect(ids(last.events)).toEqual(all.slice(20).map(x => x.split(".")[1]));
    expect((await recent({ limit: 1 })).events[0].brainTitle).toBe("Newer");
    expect((await call("list_activity", { reference: task.reference })).body.error.code).toBe("brain_closed");
    await client.close();
  });

  it("applies the project list before the page limit and checks it again on every continuation", async () => {
    const t = await setup();
    const { store, actor } = t;
    const a = store.createBrain(actor, { project: "A" });
    const b = store.createBrain(actor, { project: "B" });
    const hidden = store.createBrain(actor, { project: "Hidden" });
    const other = store.upsertUser("elsewhere@example.test", "unused");
    const separate = store.createBrain({ userId: other, clientId: "other" }, { project: "A" });
    for (let i = 0; i < 24; i++) {
      store.createDocument(actor, i % 2 === 0 ? a.reference : b.reference, { title: "Survey " + i, markdown: "" });
    }
    t.tick();
    for (let i = 0; i < 30; i++) store.createDocument(actor, hidden.reference, { title: "Hidden " + i, markdown: "" });
    store.createDocument({ userId: other, clientId: "other" }, separate.reference, { title: "Elsewhere", markdown: "" });
    expect(store.listActivity(t.userId, { projects: [] })).toEqual({ events: [], hasMore: false, nextCursor: null });
    for (const filter of [{ project: "Hidden" }, { reference: hidden.reference }]) {
      expect(store.listActivity(t.userId, { ...filter, projects: [a.project.token] }).events).toEqual([]);
    }
    const mixed = await reader(t, [a.project.token, b.project.token]);
    const single = await reader(t, [b.project.token]);
    const args = { type: "document" };
    const first = await mixed.recent(args);
    expect(first.events).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    const last = await mixed.recent({ ...args, cursor: first.nextCursor });
    expect(last).toMatchObject({ hasMore: false, nextCursor: null });
    const all = [...first.events, ...last.events];
    expect(new Set(all.map(e => e.id)).size).toBe(24);
    expect(new Set(all.map(e => e.reference))).toEqual(new Set([a.reference, b.reference]));
    const onlyB = all.filter(e => e.reference === b.reference);
    expect((await single.recent(args)).events).toEqual(onlyB);
    expect((await mixed.recent({ ...args, project: "b" })).events).toEqual(onlyB);
    expect((await mixed.recent({ ...args, reference: b.reference })).events).toEqual(onlyB);
    const remaining = await single.recent({ ...args, cursor: first.nextCursor });
    expect(remaining.events).toEqual(all.slice(20).filter(e => e.reference === b.reference));
    for (const filter of [{ reference: hidden.reference }, { project: hidden.project.token }, { project: "Hidden" }]) {
      await expect(mixed.call("list_activity", { ...filter, cursor: first.nextCursor })).rejects.toMatchObject({ code: 403 });
    }
    const owner = await reader(t);
    const ownerEvents = await owner.recent();
    expect(ownerEvents.events).toHaveLength(20);
    expect(new Set(ownerEvents.events.map((e: { reference: string }) => e.reference))).toEqual(new Set([hidden.reference]));
    const ownerTasks = await owner.recent({ type: "brain" });
    expect(new Set(ownerTasks.events.map((e: { reference: string }) => e.reference)))
      .toEqual(new Set([a.reference, b.reference, hidden.reference]));
    await Promise.all([mixed.client.close(), single.client.close(), owner.client.close()]);
  });

  it("keeps pruned metadata out of older pages and does not substitute the newest document title", async () => {
    const t = await setup({ LIMIT_REVISIONS_PER_DOCUMENT: "2", LIMIT_EVENTS_PER_BRAIN: "3" });
    const { store, actor } = t;
    const { reference } = store.createBrain(actor, { project: "Survey" });
    const { id } = store.createDocument(actor, reference, { title: "Draft", markdown: "", summary: "Old" }).document;
    for (let n = 1; n <= 3; n++) store.replaceDocument(actor, reference, { id, baseRevision: n, markdown: String(n), summary: "Edit " + n });
    const { recent, client } = await reader(t);
    const page = await recent({ reference });
    expect(page.events).toMatchObject([
      { revision: 4, comparable: true, summary: "Edit 3" },
      { revision: 3, comparable: false, summary: "Edit 2" },
      { revision: 2, comparable: false, summary: null, documentTitle: null },
    ]);
    expect(page.hasMore).toBe(false);
    store.deleteDocument(actor, reference, { id, baseRevision: 4 });
    expect(JSON.stringify(await recent())).not.toMatch(/Draft|Edit [123]/);
    store.closeBrain(actor, reference, false);
    expect(await recent()).toEqual({ events: [], hasMore: false, nextCursor: null });
    await client.close();
  });

  it("rejects ambiguous locations, malformed cursors and invalid page sizes without creating a project", async () => {
    const t = await setup();
    const { reference } = t.store.createBrain(t.actor, { project: "Coast" });
    const before = t.store.listProjects(t.userId);
    const response = await t.fetch(BASE + "/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_activity", arguments: {} } }),
    });
    expect(response.status).toBe(401);
    const { client, call } = await reader(t);
    for (const args of [
      { project: "Coast", reference }, { project: " " }, { reference: "" }, { type: "summary" },
      { limit: 0 }, { limit: 21 }, { limit: 1.5 }, { limit: "2" },
      ...["", "5", "invalid", null, "0." + "b".repeat(26) + ".0", "9007199254740992." + "b".repeat(26) + ".1"].map(cursor => ({ cursor })),
    ]) {
      const reply = await client.callTool({ name: "list_activity", arguments: args });
      expect(reply.isError, JSON.stringify(args)).toBe(true);
    }
    expect((await call("list_activity", { project: "Missing" })).body.error.code).toBe("not_found");
    expect(t.store.listProjects(t.userId)).toEqual(before);
    await client.close();
  });
});

describe("project activity", () => {
  it("keeps one project and event type across ties, updates, both directions and a lost boundary", async () => {
    const { actor, store, get, fetchPage, follow, tick } = await setup();
    const name = "North & East";
    const a = store.createBrain(actor, { project: name, title: "Coast" });
    const b = store.createBrain(actor, { project: name, title: "Hills" });
    const path = "/projects/" + a.project.token;
    const other = store.createBrain(actor, { project: "Other", title: "Outside" });
    for (const { reference, title } of [a, b, other]) {
      for (let i = 0; i < 12; i++) store.createDocument(actor, reference, { title: `${title} ${i}`, markdown: "Unlisted body" });
    }
    expect(await (await fetchPage(path)).text()).toContain(`href="${path}/activity"`);
    const url = path + "/activity?type=document";
    const first = await get(url);
    expect(entries(first)).toHaveLength(20);
    expect(first).toContain("North &amp; East");
    expect(first).toContain('href="/activity?type=document"');
    expect(first).toContain('href="' + path + '/activity?type=document&amp;before=');
    expect(first).toContain('href="' + path + '/activity?type=request"');
    expect(first).not.toMatch(/Created the task|Outside|Unlisted body/);
    const last = await follow(first, "Older changes");
    expect(entries(last)).toHaveLength(4);
    expect(last).not.toMatch(/Older changes|Outside/);
    expect(new Set([...entries(first), ...entries(last)]).size).toBe(24);
    const newer = await follow(last, "Newer changes");
    expect(entries(newer)).toEqual(entries(first));
    expect(newer).toContain(`href="${url}">Latest activity`);
    expect(newer).not.toContain("Newer changes");
    tick();
    store.createDocument(actor, b.reference, { title: "New arrival", markdown: "Unlisted" });
    expect(entries(await follow(first, "Older changes"))).toEqual(entries(last));
    expect(await follow(last, "Latest activity")).toContain("New arrival");
    expect(entries(await get(path + "/activity?type=brain"))).toHaveLength(2);
    const removed = entries(first)[19]!.split(".")[1]!;
    store.closeBrain(actor, [a, b].find(item => item.reference.endsWith(removed))!.reference, false);
    expect(await follow(first, "Older changes")).not.toMatch(/Outside|Newer changes|Older changes/);
    const remaining = entries(await get(url));
    expect(remaining).toHaveLength(b.reference.endsWith(removed) ? 12 : 13);
    expect(remaining.every(cursor => !cursor.includes(removed))).toBe(true);
  });

  it("uses the task index for small histories and the time index for busy ones, with the same results", async () => {
    const { sql, actor, store, userId, tick } = await setup();
    const { project, reference } = store.createBrain(actor, { project: "Maps" });
    const id = reference.split(".")[1]!;
    sql.run(`WITH RECURSIVE ns(n) AS (SELECT 2 UNION ALL SELECT n+1 FROM ns WHERE n < 1000)
      INSERT INTO events (brain_id, seq, id, type, actor, created_at)
      SELECT brain_id, n, 'item-' || n, 'brain.updated', actor, created_at FROM events, ns WHERE brain_id = ? AND seq = 1`, id);
    tick();
    store.createBrain(actor, { project: "Outside", title: "More recent" });
    const page = (expected: RegExp) => {
      const reads = vi.spyOn(sql, "all");
      const result = store.accountActivity(userId, { type: "brain" }, project.token);
      const statements = reads.mock.calls.slice();
      const lengths = reads.mock.results.map(r => r.type === "return" ? r.value.length : -1);
      reads.mockRestore();
      expect(statements).toHaveLength(2);
      expect(lengths[0]).toBeLessThanOrEqual(1);
      const [probe, ...params] = statements[0]!;
      const plan = (q: string, args: typeof params) =>
        sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + q, ...args).map(r => r.detail).join("\n");
      expect(plan(probe, params)).toMatch(/SEARCH e USING COVERING INDEX .*brain_id=/);
      const [query, ...args] = statements[1]!;
      expect(plan(query, args)).toMatch(expected);
      expect(sql.all(query, ...args)).toHaveLength(21);
      expect(result.older).toBe(true);
      expect(result.items.every(item => item.reference === reference)).toBe(true);
      expect(result.items.map(item => item.seq)).toEqual(Array.from({ length: 20 }, (_, i) => 1000 - i));
      return result;
    };
    const small = page(/SEARCH e USING INDEX .*\(brain_id=/);
    // One old event on a second task takes the project past the small-history threshold.
    const second = store.createBrain(actor, { project: "Maps" });
    sql.run("UPDATE events SET created_at = 1 WHERE brain_id = ?", second.reference.split(".")[1]!);
    expect(page(/SEARCH e USING INDEX events_activity/)).toEqual(small);
    expect(store.accountActivity(userId, {}, project.token).items).toEqual(small.items);
  });

  it("handles empty, invalid and other-owner links and strips activity positions on sign-in", async () => {
    const { store, userId, fetch, fetchPage, get } = await setup();
    const project = store.openProject(userId, "Empty", true);
    const url = "/projects/" + project.token + "/activity";
    expect(await get(url)).toContain("No matching changes");
    const response = await fetch(BASE + url + "?before=private&type=image", { redirect: "manual" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/login?next=" + encodeURIComponent(url));
    for (const query of ["?before=2.3.4", "?after=3", "?type=brain&type=image"]) {
      expect((await fetchPage(url + query)).status).toBe(400);
    }
    const other = store.upsertUser("other@example.test", "unused");
    const foreign = store.openProject(other, "Elsewhere", true);
    expect((await fetchPage("/projects/" + foreign.token + "/activity")).status).toBe(403);
    expect((await fetchPage("/projects/Empty/activity")).status).toBe(404);
    expect((await fetchPage("/projects/unknown/activity")).status).toBe(404);
  });
});

describe("account activity", () => {
  it("pages through tied timestamps in both directions, keeping filters stable as new events arrive", async () => {
    const { actor, store, userId, get, follow, tick } = await setup();
    for (const project of ["East", "South", "West"]) {
      const { reference } = store.createBrain(actor, { project });
      for (let n = 1; n <= 15; n++) store.createDocument(actor, reference, { title: project + n, markdown: "Unlisted body" });
    }
    const start = await get("/");
    expect(start).toContain('href="/activity"');
    const first = await get("/activity?type=document");
    expect(entries(first)).toHaveLength(20);
    expect(first).not.toMatch(/Newer changes|Created the task|Unlisted body/);
    expect(first).toContain('type=document&amp;before=');
    tick();
    const extra = store.createBrain(actor, { project: "North" });
    store.createDocument(actor, extra.reference, { title: "Just arrived", markdown: "" });
    const second = await follow(first, "Older changes");
    const last = await follow(second, "Older changes");
    expect(entries(second)).toHaveLength(20);
    expect(entries(last)).toHaveLength(5);
    expect(last).not.toContain("Older changes");
    expect(new Set([first, second, last].flatMap(entries)).size).toBe(45);
    const back = await follow(last, "Newer changes");
    expect(entries(back)).toEqual(entries(second));
    const top = await follow(back, "Newer changes");
    expect(entries(top)).toEqual(entries(first));
    expect(await follow(top, "Newer changes")).toContain("Just arrived");
    expect(await follow(last, "Latest activity")).toContain("Just arrived");
    expect(entries(await get("/activity?type=brain"))).toHaveLength(4);
    expect(store.accountActivity(userId, {}).items[0]?.projectName).toBe("North");
  });

  it("shows useful links and summaries without loading bodies, credentials or other accounts", async () => {
    const { actor, store, userId, sql, get } = await setup();
    const { reference, project } = store.createBrain(actor, { project: "A & B", title: "<Current>" });
    const path = pathOf(reference);
    const { id } = store.createDocument(actor, reference, { title: "Meter", markdown: "Private notes" }).document;
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "Private body", summary: "Read <meters>" });
    const image = store.createImage(actor, reference, { title: "Image A", data: testPicture() }).image;
    const request = store.createRequest(actor, reference, { title: "Measure", to: "Field team", details: "Private instructions" }).request;
    const otherId = store.upsertUser("hidden@example.org", "x");
    const hidden = store.createBrain({ userId: otherId, clientId: "other" }, { project: "Hidden" });
    const closed = store.createBrain(actor, { project: "Closed" });
    store.closeBrain(actor, closed.reference, false);
    const before = store.getIndex(userId, reference);
    const reads = vi.spyOn(sql, "all");
    const page = store.accountActivity(userId, {});
    expect(page.items).toHaveLength(5);
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    reads.mockRestore();
    expect(rows).toHaveLength(5);
    for (const row of rows) for (const key of ["body", "details", "result", "public_token", "data"]) expect(row).not.toHaveProperty(key);
    const html = await get();
    for (const text of ["A &amp; B", "&lt;Current&gt;", "Lee &lt;editor&gt;", "Read &lt;meters&gt;", "Meter", "Image A", "Measure", "Field team"]) expect(html).toContain(text);
    for (const href of ["/projects/" + project.token, path, path + "/documents/" + id + "?revision=2",
      path + "/documents/" + id + "/compare?from=1&amp;to=2", path + "/images/" + image.id, path + "#request-" + request.id]) {
      expect(html).toContain('href="' + href + '"');
    }
    expect(html).not.toMatch(/private-id|Hidden|Closed|Private body|Private notes|Private instructions|<meters>|<Current>|<editor>|<script/);
    expect(html).not.toContain(hidden.project.token);
    expect(store.getIndex(userId, reference)).toEqual(before);
    // Author metadata alone must never grant access.
    sql.run("UPDATE events SET actor = json_set(actor, '$.user', ?) WHERE brain_id = ?", userId, hidden.reference.split(".")[1]!);
    expect(entries(await get())).toHaveLength(5);
    expect(entries(await get("/activity?type=image"))).toHaveLength(1);
    expect(entries(await get("/activity?type=request"))).toHaveLength(1);
  });

  it("drops expired links, deleted items and closed tasks, even when the page boundary disappears", async () => {
    const { actor, store, get, tick, follow } = await setup({ LIMIT_REVISIONS_PER_DOCUMENT: "2", LIMIT_EVENTS_PER_BRAIN: "22" });
    const older = store.createBrain(actor, { project: "Earlier" });
    tick();
    const { reference } = store.createBrain(actor, { project: "Recent" });
    const { id } = store.createDocument(actor, reference, { title: "Draft", markdown: "", summary: "Lost summary" }).document;
    for (let n = 1; n <= 20; n++) store.replaceDocument(actor, reference, { id, baseRevision: n, markdown: String(n) });
    const first = await get();
    expect(first).toContain("is no longer available");
    expect(first).toContain("compare?from=20&amp;to=21");
    expect(first).not.toContain("compare?from=19&amp;to=20");
    expect(await follow(first, "Older changes")).not.toContain("Lost summary");
    store.deleteDocument(actor, reference, { id, baseRevision: 21 });
    const image = store.createImage(actor, reference, { title: "Private sketch", data: testPicture() }).image;
    store.deleteImage(actor, reference, { id: image.id, baseRevision: 1 });
    const deleted = await get();
    expect(deleted).not.toMatch(/Draft|Private sketch|\/documents\/|\/images\//);
    expect(deleted).toContain("Deleted a document");
    expect(deleted).toContain("Deleted an image");
    store.closeBrain(actor, reference, false);
    const past = await follow(first, "Older changes");
    expect(past).toContain("Earlier");
    expect(past).not.toContain("Recent</bdi>");
    store.closeBrain(actor, older.reference, false);
    expect(await get()).toContain("No matching changes");
    expect(await follow(first, "Older changes")).toContain("Latest activity");
  });

  it("redirects signed-out users without cursor details and rejects malformed or ambiguous private links", async () => {
    const { fetch, fetchPage } = await setup();
    const res = await fetch(BASE + "/activity?before=private", { redirect: "manual" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login?next=%2Factivity");
    const cursor = "1800000000000." + "1".repeat(26) + ".3";
    for (const query of ["type=other", "type=brain&type=document", "type=", "before=0", "after=", "before=" + cursor + ".1", "after=" + cursor + "e3",
      "before=" + cursor + "&after=" + cursor, "before=" + cursor + "&before=" + cursor, "after=" + cursor.replace("1800000000000", "9007199254740992")]) {
      const answer = await fetchPage("/activity?" + query);
      expect(answer.status, query).toBe(400);
      expect(answer.headers.get("cache-control")).toBe("private, no-store");
      expect(await answer.text()).toContain("Invalid activity link");
    }
  });

  it("indexes retained history on upgrade without rewriting events or changing task cursors", async () => {
    const { store, sql, actor, userId, get } = await setup();
    const { reference } = store.createBrain(actor, { project: "Keepsake" });
    store.createDocument(actor, reference, { title: "Old data", markdown: "Text" });
    sql.run("DROP INDEX events_activity");
    sql.run("DELETE FROM schema_migrations WHERE version = 11");
    const before = sql.all("SELECT * FROM events");
    const changes = store.getChanges(userId, reference, undefined);
    migrate(sql);
    migrate(sql);
    expect(sql.all("SELECT * FROM events")).toEqual(before);
    expect(store.getChanges(userId, reference, undefined)).toEqual(changes);
    expect(await get()).toContain("Old data");
    expect(sql.all("SELECT name FROM sqlite_master WHERE type='index' AND name='events_activity'")).toHaveLength(1);
  });
});
