import { describe, expect, it, vi } from "vitest";
import { testPicture } from "../scripts/test-client.js";
import { migrate } from "../src/core/schema.js";
import { BASE, OWNER, testInstance } from "./helpers.js";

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
const entries = (html: string) => Array.from(html.matchAll(/<li id="change-([^"]+)"/g), m => m[1]);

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
