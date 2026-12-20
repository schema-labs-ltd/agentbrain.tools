import { describe, expect, it, vi } from "vitest";
import { testPicture } from "../scripts/test-client.js";
import { setLogSink } from "../src/core/log.js";
import { BASE, OWNER, testInstance } from "./helpers.js";

async function fixture() {
  const t = testInstance();
  const login = await t.fetch(BASE + "/login", {
    method: "POST", headers: { origin: BASE }, body: new URLSearchParams(OWNER), redirect: "manual",
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "test" };
  const project = "Coastal Survey";
  const { reference, project: { token } } = t.store.createBrain(actor, { project, title: "Spring tides", description: "North harbour" });
  const path = "/brains/" + reference.slice("agentBrain:".length).replace(".", "/");
  const get = (path: string, tag?: string) => t.fetch(BASE + path, {
    headers: { cookie, accept: "text/html", ...(tag ? { "if-none-match": tag } : {}) },
  });
  const search = async (q: string, page = "1") => (await get("/search?" + new URLSearchParams({ q, page }))).text();
  return { ...t, actor, project, reference, token, path, search, get };
}

describe("website search", () => {
  it("finds image metadata and current requests only when selected, with safe links and bounded excerpts", async () => {
    const { actor, store, reference, path, get, sql } = await fixture();
    const data = testPicture();
    const image = store.createImage(actor, reference, {
      title: "Shore <print>", description: "Coast 25%_east & north", data,
    }).image;
    const request = store.createRequest(actor, reference, {
      title: "Review <print>", to: "Team & Editor", details: "Read the 25%_east field log", deliverTo: "private-destination",
    }).request;
    const result = "X".repeat(1000) + "🌿".repeat(65) + " \0Tide report <script> " + "Y".repeat(800);
    store.updateRequest(actor, reference, { id: request.id, status: "done", baseRevision: 1, result });
    const index = store.getIndex(actor.userId, reference);
    const view = async (type: string, q: string) => (await get("/search?" + new URLSearchParams({ type, q }))).text();
    const href = `href="${path}/images/${image.id}"`;
    const anchor = `href="${path}#request-${request.id}"`;
    const calls = vi.spyOn(sql, "all");
    expect(await view("work", "25%_east")).toContain("No matches");
    expect(calls.mock.calls.some(([s]) => /\b(?:images|requests|image_chunks)\b/i.test(s))).toBe(false);
    calls.mockClear();
    const photo = await view("images", "25%_EAST");
    expect(photo).toContain(href);
    expect(photo).not.toContain(anchor);
    expect(photo).toContain("Shore &lt;print&gt;");
    expect(photo).toContain("Coast <mark>25%_east</mark> &amp; north");
    expect(calls.mock.calls.some(([s]) => /\b(?:documents|requests|image_chunks|image_links)\b/i.test(s))).toBe(false);
    calls.mockClear();
    const response = await view("requests", "tide report");
    expect(response).toContain(anchor);
    expect(response).toContain("<mark>Tide report</mark> &lt;script&gt;");
    expect(response).toContain("Review &lt;print&gt;");
    expect(response).toContain("Team &amp; Editor");
    expect(response).toContain("done");
    expect(response).not.toMatch(/private-destination|<script>|X{250}|Y{250}/);
    expect(calls.mock.calls.some(([s]) => /\b(?:documents|images|image_chunks|deliver_to)\b/i.test(s))).toBe(false);
    calls.mockRestore();
    expect(await view("images", "SHORE")).toContain(href);
    for (const q of ["review", "editor", "25%_east"]) expect(await view("requests", q)).toContain(anchor);
    for (const q of ["25__east", "private-destination", "SHORE"]) expect(await view("requests", q)).not.toContain(anchor);
    expect(store.getIndex(actor.userId, reference)).toEqual(index);
    store.updateImage(actor, reference, { id: image.id, baseRevision: 1, title: "Updated caption" });
    expect(await view("images", "shore")).not.toContain(href);
    expect(await view("images", "updated caption")).toContain(href);
    store.deleteImage(actor, reference, { id: image.id, baseRevision: 2 });
    expect(await view("images", "updated caption")).not.toContain(href);
    store.updateRequest(actor, reference, { id: request.id, baseRevision: 2, status: "open" });
    expect(await view("requests", "tide report")).not.toContain(anchor);
    store.closeBrain(actor, reference, false);
    expect(await view("requests", "review")).not.toContain(anchor);
  });

  it("opens the current section from a busy task’s request matches without loading the full requests", async () => {
    const { store, actor, path, reference, get } = await fixture();
    const { request } = store.createRequest(actor, reference, {
      title: "Sample <plot> & dunes", to: "Field team", details: "Private instruction for **high water**.", deliverTo: "Notebook",
    });
    store.updateRequest(actor, reference, { id: request.id, baseRevision: 1, status: "done", result: "At 14:35 on Friday" });
    for (let i = 0; i < 5; i++) store.createRequest(actor, reference, { title: "Older draft", to: "Archive", details: "A".repeat(15000) });
    const card = await (await get(path)).text();
    expect(card).toContain("Open request and result");
    expect(card).not.toMatch(/high water|14:35 on Friday/);
    const url = path + "/requests/" + request.id;
    const preview = vi.spyOn(store, "requestForWebsite");
    try {
      for (const [q, target, label] of [
        ["dunes", "", "Open request"], ["field team", "", "Open request"],
        ["high water", "#details", "Open details"], ["Friday", "#result", "Open result"],
      ] as const) {
        const response = await get("/search?" + new URLSearchParams({ q, type: "requests", reference }));
        expect(response.headers.get("cache-control")).toBe("no-store");
        const html = await response.text();
        expect(html).toContain(`href="${path}#request-${request.id}"`);
        expect(html).toContain(`href="${url}${target}" aria-label="${label} · Sample &lt;plot&gt; &amp; dunes · Coastal Survey / Spring tides">${label}</a>`);
        expect(html).not.toContain("Notebook");
      }
      expect(preview).not.toHaveBeenCalled();
    } finally {
      preview.mockRestore();
    }
    const single = await (await get(url)).text();
    expect(single).toContain('id="details" tabindex="-1">Details</h2>');
    expect(single).toContain('id="result" tabindex="-1">Result</h2>');
    expect(single).toContain("14:35 on Friday");
    store.updateRequest(actor, reference, { id: request.id, baseRevision: 2, status: "open", details: "New place" });
    const current = await (await get(url)).text();
    expect(current).toContain("New place");
    expect(current).toContain("No result recorded.");
    expect(current).not.toMatch(/high water|14:35 on Friday/);
    store.closeBrain(actor, reference, false);
    expect((await get(url)).status).toBe(410);
  });

  it("applies request and image scope before paging and keeps the category while widening", async () => {
    const { store, get, actor, reference, token, path } = await fixture();
    const near = store.createBrain(actor, { project: token, title: "Sibling" });
    const far = store.createBrain(actor, { project: "Elsewhere", title: "Elsewhere" });
    const other = { ...actor, userId: store.upsertUser("other@example.test", "unused") };
    const foreign = store.createBrain(other, { project: "Separate", title: "Private task" });
    const q = "Photo & drift";
    for (const [author, ref, title] of [
      [actor, near.reference, "Sibling"], [actor, far.reference, "Elsewhere"], [other, foreign.reference, "Private task"],
    ] as const) {
      store.createImage(author, ref, { title: title + " photo", description: q, data: testPicture().slice(0, 128) });
      store.createRequest(author, ref, { title: title + " " + q, to: "Team" });
    }
    for (let i = 0; i < 21; i++) store.createRequest(actor, reference, { title: "Entry " + i, to: "Team", details: q });
    const results = (type: string, scope = {}) => get("/search?" + new URLSearchParams({ type, q, ...scope }));
    const first = await results("requests", { reference });
    expect(first.headers.get("cache-control")).toBe("no-store");
    const html = await first.text();
    const ids = (s: string) => [...s.matchAll(/href="[^"]+#request-([^"]+)"/g)].map(m => m[1]);
    expect(ids(html)).toHaveLength(20);
    expect(html).toContain('name="type" value="requests"');
    expect(html).not.toMatch(/Sibling|Elsewhere|Private task/);
    const link = (label: string) => new RegExp('href="([^"]+)">' + label + '<').exec(html)![1]!.replaceAll("&amp;", "&");
    for (const label of ["Next", "Search all projects", "Search this project"]) expect(link(label)).toContain("type=requests");
    const second = await (await get(link("Next"))).text();
    expect(ids(second)).toHaveLength(1);
    expect(new Set([...ids(html), ...ids(second)]).size).toBe(21);
    expect(second).toContain(path + "#request-");
    const photos = await (await results("images", { project: token })).text();
    expect(photos).toContain("Sibling photo");
    expect(photos).not.toMatch(/Elsewhere|Private task/);
    expect(await (await results("images", { reference })).text()).toContain("No matches");
    for (const type of ["images", "requests"]) expect(await (await results(type)).text()).not.toContain("Private task");
  });

  it("rejects unknown or repeated search categories before reading any results", async () => {
    const { get, store } = await fixture();
    const read = vi.spyOn(store, "search");
    for (const filter of ["type=", "type=unknown", "type=images&type=requests", "type=work&type=work"]) {
      const res = await get("/search?q=tides&" + filter);
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).not.toContain("Spring tides");
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("searches a project or one task and widens deliberately with the same phrase", async () => {
    const { get, store, actor, reference, token, path } = await fixture();
    const sibling = store.createBrain(actor, { project: token, title: "Second survey" });
    const outside = store.createBrain(actor, { project: "Separate", title: "Unrelated" });
    const phrase = "A&B + 50%";
    for (const [ref, title] of [[reference, "Inside"], [sibling.reference, "Nearby"], [outside.reference, "Elsewhere"]] as const) {
      store.createDocument(actor, ref, { title, markdown: phrase });
    }
    const q = encodeURIComponent(phrase);
    const index = store.getIndex(actor.userId, reference);
    const list = vi.spyOn(store, "projectWithBrains");
    const read = vi.spyOn(store, "getIndex");
    const inProject = await (await get("/search?q=" + q + "&project=" + token)).text();
    expect(inProject).toContain("Inside");
    expect(inProject).toContain("Nearby");
    expect(inProject).not.toContain("Elsewhere");
    expect(inProject).toContain(`name="project" value="${token}"`);
    expect(inProject).toContain(`href="/search?q=${q}">Search all projects`);
    const inTask = await (await get("/search?reference=" + reference + "&q=" + q)).text();
    expect(inTask).toContain("Inside");
    expect(inTask).not.toMatch(/Nearby|Elsewhere/);
    expect(inTask).toContain(`name="reference" value="${reference}"`);
    expect(inTask).toContain(`href="/search?q=${q}&amp;project=${token}">Search this project`);
    expect(inTask).toContain(`href="${path}"`);
    expect(inTask).toContain(`href="/projects/${token}"`);
    expect(read).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(store.getIndex(actor.userId, reference)).toEqual(index);
    expect(await (await get("/projects/" + token)).text()).toContain(`name="project" value="${token}"`);
    expect(await (await get(path)).text()).toContain(`href="/search?reference=${encodeURIComponent(reference)}"`);
  });

  it("keeps local pages full, canonicalises references and drops removed matches", async () => {
    const { get, store, actor, token, reference } = await fixture();
    const sibling = store.createBrain(actor, { project: token, title: "Nearby test" });
    const other = store.createBrain(actor, { project: "Other project", title: "Different test" });
    for (let n = 0; n < 21; n++) store.createDocument(actor, reference, { title: "Measurement " + n, markdown: "sample" });
    const last = store.createDocument(actor, reference, { title: "Removable", markdown: "sample" });
    store.createDocument(actor, sibling.reference, { title: "Sibling", markdown: "sample" });
    store.createDocument(actor, other.reference, { title: "Outside", markdown: "sample" });
    const legacy = "agentBrain:" + reference.split(".")[1];
    store.deleteDocument(actor, reference, { id: last.document.id, baseRevision: 1 });
    const view = async (scope: string, term: string) => (await get("/search?" + scope + "&q=" + encodeURIComponent(term))).text();
    for (const [scope, retained, remaining] of [
      ["reference=" + legacy, "reference=" + encodeURIComponent(reference), 1],
      ["project=" + token, "project=" + token, 2],
    ] as const) {
      const first = await view(scope, "sample");
      const next = /href="([^"]+)">Next</.exec(first)![1]!;
      expect(next).toContain(retained);
      const second = await (await get(next.replaceAll("&amp;", "&"))).text();
      for (const [results, count] of [[first, 20], [second, remaining]] as const) {
        expect(results.match(/\/documents\/[^"?]+"/g)).toHaveLength(count);
        expect(results.match(/\/documents\/[^"?]+\?revision=1&amp;match=0\.6#source-match"/g)).toHaveLength(count);
      }
      expect(second).toContain(retained + '">Previous');
      expect(first + second).not.toMatch(/Outside|Removable/);
      expect(await view(scope, other.reference)).toContain("No matches");
      expect(await view(scope, legacy)).not.toContain("No matches");
    }
    expect(await view("reference=" + reference, sibling.reference)).toContain("No matches");
    store.closeBrain(actor, reference, false);
    const closed = await get("/search?reference=" + reference + "&q=sample");
    expect(closed.status).toBe(410);
    expect(closed.headers.get("cache-control")).toBe("no-store");
    expect(await closed.text()).not.toMatch(/Measurement|Sibling|Outside/);
    expect(await view("project=" + token, "sample")).not.toContain("Measurement");
  });

  it("rejects empty, repeated, mixed, foreign or missing locations without searching the account", async () => {
    const { get, fetch, actor, store, project, token, reference } = await fixture();
    const foreign = store.createBrain({ ...actor, userId: store.upsertUser("elsewhere@example.test", "unused") }, {
      project: "Foreign name", title: "Private contents",
    });
    const search = vi.spyOn(store, "search");
    for (const [scope, status] of [
      ["project=", 400], ["reference=+", 400], ["project=" + token + "&project=" + token, 400],
      ["project=" + token + "&q=", 400],
      ["reference=" + reference + "&reference=", 400], ["reference=" + reference + "&project=" + token, 400],
      ["project=" + project, 404], ["reference=not-a-reference", 404], ["project=" + "0".repeat(26), 404],
      ["project=" + foreign.project.token, 403], ["reference=" + foreign.reference, 403],
      ["reference=" + foreign.project.token + "." + reference.split(".")[1], 404],
    ] as const) {
      const res = await get("/search?q=tides&" + scope);
      expect(res.status, scope).toBe(status);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.has("etag")).toBe(false);
      expect(await res.text()).not.toMatch(/Spring tides|Foreign name|Private contents/);
    }
    expect(search).not.toHaveBeenCalled();
    expect((await fetch(BASE + "/search?reference=" + reference + "&q=private")).headers.get("location")).toBe("/login?next=%2Fsearch");
  });

  it("links only body matches to the exact saved passage in escaped Markdown while keeping the current document link", async () => {
    const { actor, store, reference, path, get, search } = await fixture();
    const before = "\uFEFF🌊\0\n" + "tidal pool ".repeat(4800) + "\r\n";
    const phrase = "<Bay> & 港";
    const { document: { id } } = store.createDocument(actor, reference, {
      title: "Observer notes", description: "Morning visit", markdown: before + phrase + " then " + phrase,
    });
    const doc = path + "/documents/" + id;
    const pinned = doc + "?revision=1&match=" + Buffer.byteLength(before) + "." + Buffer.byteLength(phrase);
    const results = await search("<bay> & 港");
    expect(results).toContain('href="' + doc + '"');
    expect(results).toContain('href="' + pinned.replace("&", "&amp;") + '#source-match"');
    for (const q of ["Observer", "Morning", "Spring", "Coastal", reference]) {
      expect(await search(q)).not.toContain("#source-match");
    }
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "Moved away" });
    const page = await (await get(pinned)).text();
    expect(page).toContain('<details class="source" open>');
    expect(page).toContain('\uFEFF🌊�\n');
    expect(page).toContain('\r\n<mark id="source-match" tabindex="-1">&lt;Bay&gt; &amp; 港</mark> then &lt;Bay&gt; &amp; 港');
    expect(page).not.toContain("<Bay>");
    expect(page).toContain("See the latest (revision 2)");
    expect(await (await get(doc)).text()).toContain("Moved away");
    expect(await (await get(doc + "?revision=1")).text()).toContain('<details class="source"><summary>');
  });

  it("requires one explicit revision and a complete, bounded UTF-8 passage, including at either end", async () => {
    const { actor, store, reference, path, get, search } = await fixture();
    const { document: { id } } = store.createDocument(actor, reference, { title: "Record", markdown: "🌊又" });
    const doc = path + "/documents/" + id + "?";
    const first = "revision=1&match=0.4";
    expect(await search("🌊")).toContain("revision=1&amp;match=0.4#source-match");
    expect(await (await get(doc + first)).text()).toContain('tabindex="-1">🌊</mark>又');
    expect(await (await get(doc + "revision=1&match=4.3")).text()).toContain('tabindex="-1">又</mark>');
    for (const params of ["match=0.4", first + "&revision=1", first + "&match=4.3",
      ...["", "00.4", "0.04", "0.0", "-1.1", "0.3", "1.3", "4.4", "7.1", "1.2.3", "9007199254740992.1"]
        .map(v => "revision=1&match=" + v)]) {
      const res = await get(doc + params);
      expect(res.status, params).toBe(400);
      expect(res.headers.has("etag")).toBe(false);
      expect(await res.text()).not.toContain("🌊");
    }
    const wide = store.createDocument(actor, reference, { title: "Second", markdown: "波".repeat(180) });
    const link = path + "/documents/" + wide.document.id + "?revision=1&match=0.";
    expect(await search("波".repeat(120))).toContain("revision=1&amp;match=0.360#source-match");
    expect((await get(link + "360")).status).toBe(200);
    expect((await get(link + "540")).status).toBe(400);
  });

  it("revalidates each passage privately and observes sign-in, ownership, pruning, deletion and closure", async () => {
    const { actor, store, reference, path, get, fetch } = await fixture();
    const { document: { id } } = store.createDocument(actor, reference, { title: "Notebook", markdown: "Original" });
    const doc = path + "/documents/" + id;
    const link = doc + "?revision=1&match=0.4";
    expect((await fetch(BASE + link)).headers.get("location")).toBe("/login?next=" + encodeURIComponent(link));
    const res = await get(link);
    const tag = res.headers.get("etag")!;
    expect(tag).toBeTruthy();
    expect(res.headers.get("cache-control")).toContain("private");
    expect((await get(link, tag)).status).toBe(304);
    expect((await get(doc, tag)).status).toBe(200);
    expect((await get(doc + "?revision=1&match=4.4", tag)).status).toBe(200);

    const userId = store.upsertUser("other@example.test", "unused");
    const other = { userId, clientId: "other" };
    const foreign = store.createBrain(other, { project: "Offshore" });
    const entry = store.createDocument(other, foreign.reference, { title: "Log", markdown: "Private data" });
    const response = await get("/brains/" + foreign.reference.slice("agentBrain:".length).replace(".", "/") +
      "/documents/" + entry.document.id + "?revision=1&match=0.7", tag);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("Private data");

    for (let i = 1; i <= store.limits.revisionsPerDocument; i++) {
      store.replaceDocument(actor, reference, { id, baseRevision: i, markdown: "Revision " + (i + 1) });
    }
    expect((await get(link, tag)).status).toBe(404);
    const latest = store.limits.revisionsPerDocument + 1;
    store.deleteDocument(actor, reference, { id, baseRevision: latest });
    expect((await get(doc + "?revision=" + latest + "&match=0.4", tag)).status).toBe(404);
    store.closeBrain(actor, reference, false);
    const closed = await get(link, tag);
    expect(closed.status).toBe(200);
    expect(await closed.text()).not.toMatch(/Original|id="source-match"/);
  });

  it("links to matching projects, tasks and the current document, with context around a literal match", async () => {
    const { actor, store, reference, search, get, path, token } = await fixture();
    const { document } = store.createDocument(actor, reference, {
      title: "Logbook", description: "Observations at dawn", markdown: "Z".repeat(2000) + " with a Rare Find on deck " + "Q".repeat(2000),
    });
    expect(await (await get("/")).text()).toContain('action="/search"');
    expect(await search(" COASTAL ")).toContain(`href="/projects/${token}"`);
    expect(await search("tides")).toContain(`href="${path}"`);
    expect(await search("harbour")).toContain(`href="${path}"`);
    for (const q of ["Logbook", "DAWN", "rare find"]) {
      expect(await search(q)).toContain(`href="${path}/documents/${document.id}"`);
    }
    const result = await search("rare find");
    expect(result).toContain("a <mark>Rare Find</mark> on deck");
    expect(result).not.toContain("Z".repeat(250));
    expect(result).not.toContain("Q".repeat(250));
  });

  it("matches modern and legacy task references without exposing another account", async () => {
    const { store, reference, path, token, search, actor } = await fixture();
    const id = reference.split(".")[1]!;
    for (const q of [reference, "agentBrain:" + id, token + "." + id]) expect(await search(q)).toContain(`href="${path}"`);
    const userId = store.upsertUser("someone@example.test", "unused");
    const other = { userId, clientId: "other" };
    const foreign = store.createBrain(other, { project: "Tides confidential", title: "Private tide table", description: "Tides analysis" });
    store.createDocument(other, foreign.reference, { title: "Tides calendar", markdown: "Hidden tides schedule" });
    for (const q of ["tides", foreign.reference, "agentBrain:" + foreign.reference.split(".")[1], "agentBrain:" + foreign.project.token + "." + id]) {
      const html = await search(q);
      expect(html).not.toMatch(/confidential|Private tide|analysis|calendar|schedule/);
      expect(html).not.toContain('href="/projects/' + foreign.project.token);
      expect(html).not.toContain('href="/brains/' + foreign.project.token);
      if (q !== "tides") expect(html).not.toContain(`href="${path}"`);
    }
    expect(store.listBrains(actor.userId)).toHaveLength(1);
  });

  it("never searches old revisions, deleted records or closed brains", async () => {
    const { actor, store, reference, path, search } = await fixture();
    const { document: { id } } = store.createDocument(actor, reference, { title: "Notes", markdown: "Former value" });
    const href = `href="${path}/documents/${id}"`;
    expect(await search("former")).toContain(href);
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "Current value" });
    expect(await search("former")).not.toContain(href);
    expect(await search("current")).toContain(href);
    store.deleteDocument(actor, reference, { id, baseRevision: 2 });
    expect(await search("current")).not.toContain(href);
    store.createDocument(actor, reference, { title: "Another", markdown: "Ephemeral" });
    store.closeBrain(actor, reference, false);
    for (const q of ["tides", "ephemeral", reference]) expect(await search(q)).not.toContain(`href="${path}`);
  });

  it("treats punctuation literally and escapes the query, title and Markdown excerpt", async () => {
    const { store, actor, reference, path, search } = await fixture();
    const { document: { id } } = store.createDocument(actor, reference, {
      title: "<b>Résumé</b>", markdown: '50%_done <script>source</script> " onload="test',
    });
    const href = `href="${path}/documents/${id}"`;
    expect(await search("%_")).toContain(href);
    expect(await search("50__done")).not.toContain(href);
    expect(await search("Résumé")).toContain(href);
    for (const q of ["<script>", '" onload="test', "%_"]) {
      const html = await search(q);
      expect(html).toContain(href);
      expect(html).toContain("&lt;b&gt;Résumé&lt;/b&gt;");
      expect(html).not.toContain("<script>");
      expect(html).not.toContain(' onload="test');
    }
  });

  it("keeps a visible escaped match after a zero and compares the whole title", async () => {
    const { store, actor, reference, search, path } = await fixture();
    const { document: { id } } = store.createDocument(actor, reference, {
      title: "Log\0east", description: "Map\0eastern inlet", markdown: "<script>\0rocks & sand",
    });
    const href = path + "/documents/" + id;
    expect(await search("Log\0west")).not.toContain(href);
    expect(await search("LOG\0EAST")).toContain(href);
    expect(await search("inlet")).toContain("eastern <mark>inlet</mark>");
    const html = await search("rocks");
    expect(html).toContain("&lt;script&gt;�<mark>rocks</mark> &amp; sand");
    expect(html).not.toContain("\0");
    expect(store.readDocuments(actor.userId, reference, [id]).documents[0]?.markdown).toBe("<script>\0rocks & sand");
  });

  it("paginates in a stable order and preserves special characters in links", async () => {
    const { store, actor, reference, search, path } = await fixture();
    for (let n = 0; n < 23; n++) store.createDocument(actor, reference, { title: "Sample " + n, markdown: "A&B" });
    const first = await search("A&B");
    const second = await search("A&B", "2");
    const urls = (html: string) => {
      const links = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!).filter((url) => url.startsWith(path + "/documents/"));
      const current = links.filter(url => !url.includes("?"));
      expect(links).toEqual(current.flatMap(url => [url, url + "?revision=1&amp;match=0.3#source-match"]));
      return current;
    };
    expect(urls(first)).toHaveLength(20);
    expect(urls(second)).toHaveLength(3);
    expect(new Set([...urls(first), ...urls(second)]).size).toBe(23);
    expect(first).toContain("q=A%26B&amp;page=2");
    expect(second).toContain("q=A%26B&amp;page=1");
    expect(urls(await search("A&B", "invalid"))).toEqual(urls(first));
  });

  it("ranks titles ahead of descriptions and text, and shows the match in a long description", async () => {
    const { actor, store, reference, search } = await fixture();
    const inputs = [
      { title: "Sampling" },
      { title: "Sampling dates" },
      { title: "Plan", description: "N".repeat(420) + " sampling programme" },
      { title: "Schedule", markdown: "Next sampling run" },
    ];
    const ids = inputs.map((input) => store.createDocument(actor, reference, { markdown: "Notes", ...input }).document.id);
    const html = await search("Sampling");
    const positions = ids.map((id) => html.indexOf("/documents/" + id));
    expect(positions.every((n) => n > 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(html).toContain(" <mark>sampling</mark> programme");
    expect(html).not.toContain("N".repeat(250));
  });

  it("keeps search private and explains empty, missing and excessive input", async () => {
    const { get, search, path } = await fixture();
    const logs: unknown[] = [];
    const previous = setLogSink((e) => logs.push(e));
    try {
      const t = testInstance({}, { accessLog: true });
      const res = await t.fetch(BASE + "/search?q=personal-phrase&project=private-location");
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/login?next=%2Fsearch");
      expect(JSON.stringify(logs)).not.toContain("personal-phrase");
      expect(JSON.stringify(logs)).not.toContain("private-location");
    } finally {
      setLogSink(previous);
    }
    const result = await get("/search?q=tides");
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await search("  ")).not.toContain(`href="${path}"`);
    expect(await search("zzzzzzz")).toContain("No matches");
    const long = await get("/search?q=" + "A".repeat(121));
    expect(long.status).toBe(400);
    expect(await long.text()).toContain("120 characters");
  });
});
