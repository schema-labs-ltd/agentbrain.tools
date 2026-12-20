import { describe, expect, it, vi } from "vitest";
import { strFromU8, unzipSync } from "fflate";
import { testPicture } from "../scripts/test-client.js";
import { checkArchiveSize } from "../src/core/store.js";
import { documentReference, renderDocument, renderMarkdown, requestReference, safeHref, taskMarkdown } from "../src/core/markdown.js";
import * as markdownRenderer from "../src/core/markdown.js";
import { createInstance } from "../src/core/instance.js";
import { hashPassword, sha256Hex } from "../src/core/crypto.js";
import { CLERK_SIGNIN_URL } from "../src/core/clerkui.js";
import { setLogSink, type LogEntry } from "../src/core/log.js";
import { etagMatches } from "../src/core/web.js";
import { BASE, OWNER, signIn, testInstance } from "./helpers.js";

type T = ReturnType<typeof testInstance>;

const HTML = { accept: "text/html" };

async function ready(t: T) {
  // The owner account is created on the first request.
  await t.fetch(`${BASE}/healthz`);
  return t.store.findUserByEmail(OWNER.email)!.id;
}

async function login(t: T, opts: { email?: string; password?: string; next?: string; origin?: string; ip?: string } = {}) {
  return t.fetch(`${BASE}/login`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: opts.origin ?? BASE,
      ...(opts.ip ? { "x-real-ip": opts.ip } : {}),
    },
    body: new URLSearchParams({ email: opts.email ?? OWNER.email, password: opts.password ?? OWNER.password, next: opts.next ?? "/" }).toString(),
    redirect: "manual",
  });
}

async function session(t: T): Promise<string> {
  const res = await login(t);
  expect(res.status).toBe(303);
  const cookie = res.headers.get("set-cookie")!;
  expect(cookie).toMatch(/^__Host-agentbrain_session=/);
  expect(cookie).toMatch(/HttpOnly/i);
  expect(cookie).toMatch(/Secure/i);
  expect(cookie).toMatch(/SameSite=Lax/i);
  return cookie.split(";")[0]!;
}

async function seed(t: T) {
  const userId = await ready(t);
  const actor = { userId, clientId: "c1", clientName: "Claude Code" };
  const brain = t.store.createBrain(actor, { project: "AFX Markets", title: "Fix the export", description: "Why exports fail" });
  const markdown = [
    "# Overview",
    "",
    "| Name | Value |",
    "| --- | ---: |",
    "| a | 1 |",
    "",
    "```ts",
    "const x: number = 42;",
    "```",
    "",
    "- [x] done",
    "- [ ] todo",
    "",
    "<script>alert(1)</script>",
    "",
    "[bad](javascript:alert(1)) [good](https://example.com)",
  ].join("\n");
  const created = t.store.createDocument(actor, brain.reference, { title: "Overview", description: "Start here", markdown, summary: "first" });
  t.store.replaceDocument(actor, brain.reference, { id: created.document.id, baseRevision: 1, markdown: "Second **version**", summary: "rewrite" });
  return { userId, actor, brain, docId: created.document.id };
}

const pathOf = (reference: string) => {
  const [p, b] = reference.slice("agentBrain:".length).split(".");
  return `/brains/${p}/${b}`;
};

describe("website", () => {
  it("pages through projects by recent activity and active work with one bounded query", async () => {
    let now = 1_800_000_000_000;
    const t = testInstance({}, { now: () => now });
    const actor = { userId: await ready(t), clientId: "writer" };
    const cookie = await session(t);
    const list = Array.from({ length: 41 }, (_, i) => {
      const name = "Station " + String(i).padStart(2, "0");
      if (i === 1) return { token: t.store.openProject(actor.userId, name, true).token };
      const { reference, project } = t.store.createBrain(actor, { project: name, title: "Private measurements" });
      if (i % 2) t.store.closeBrain(actor, reference, false);
      return { token: project.token, reference };
    });
    const other = { userId: t.store.upsertUser("another@example.test", "unused"), clientId: "unrelated" };
    t.store.createBrain(other, { project: "Another account" });
    const get = async (query = "") => {
      const res = await t.fetch(BASE + "/" + query, { headers: { cookie, ...HTML } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toMatch(/Another account|Private measurements/);
      return html;
    };
    const tokens = (html: string) => Array.from(html.matchAll(/href="\/projects\/([a-z0-9]+)"/g), m => m[1]);
    const reads = vi.spyOn(t.sql, "all");
    const first = await get();
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    const projectQueries = reads.mock.calls.filter(([q]) => q.includes("FROM projects "));
    reads.mockRestore();
    expect(tokens(first)).toEqual(list.slice(0, 20).map(p => p.token));
    expect(projectQueries).toHaveLength(1);
    expect(rows.filter(r => "name" in r)).toHaveLength(20);
    expect(first).toContain("1–20 of 41");
    expect(first).toContain('href="/?page=2"');
    expect(tokens(await get("?page=2"))).toEqual(list.slice(20, 40).map(p => p.token));
    expect(tokens(await get("?page=3"))).toEqual([list[40]!.token]);
    const active = await get("?status=active");
    expect(active).toContain('href="/?status=active&amp;page=2"');
    const last = await get("?status=active&page=2");
    expect(last).toContain("21 of 21");
    expect(last).toContain('rel="prev" href="/?status=active"');
    expect([...tokens(active), ...tokens(last)]).toEqual(list.filter((_, i) => i % 2 === 0).map(p => p.token));
    const dormant = await get("?status=inactive");
    expect(tokens(dormant)).toEqual(list.filter((_, i) => i % 2 === 1).map(p => p.token));
    expect(dormant).not.toContain('rel="next"');
    now += 1000;
    const mixed = list[39]!;
    t.store.createBrain(actor, { project: mixed.token, title: "Private measurements" });
    const recent = await get();
    expect(tokens(recent)[0]).toBe(mixed.token);
    expect(recent).toContain("1 active task</span><span>1 closed");
    t.store.closeBrain(actor, list[40]!.reference!, false);
    t.store.closeBrain(actor, list[0]!.reference!, false);
    const stale = await get("?status=active&page=2");
    expect(stale).toContain("No projects on this page");
    expect(stale).toContain('href="/?status=active">First page');
  });

  it("keeps project filters private, validates pages and distinguishes empty results", async () => {
    const t = testInstance();
    const userId = await ready(t);
    const cookie = await session(t);
    const read = (query = "") => t.fetch(BASE + "/" + query, { headers: { ...HTML, cookie } });
    expect(await (await read()).text()).toContain("No projects yet.");
    t.store.openProject(userId, "Water & land", true);
    expect(await (await read("?status=active")).text()).toContain("No projects with active tasks");
    expect(await (await read("?status=inactive")).text()).toContain("Water &amp; land");
    for (const bad of ["page=0", "page=", "page=1.5", "page=1000001", "page=2&page=3", "status=closed", "status=active&status=all"]) {
      const res = await read("?" + bad);
      expect(res.status, bad).toBe(400);
      expect(await res.text()).not.toContain("Water &amp; land");
    }
    const anonymous = await t.fetch(BASE + "/?status=inactive", { headers: HTML });
    expect(anonymous.status).toBe(200);
    expect(await anonymous.text()).not.toContain("Water &amp; land");
    expect(await (await t.fetch(BASE + "/?page=2")).text()).toContain("This is an MCP server");
  });

  it("pages through active and closed tasks in a single project and retains the selected status", async () => {
    const t = testInstance({}, { now: () => 1_800_000_000_000 });
    const actor = { userId: await ready(t), clientId: "editor" };
    const create = (n: number) => t.store.createBrain(actor, { title: "Survey " + n, project: "Coast & cliffs" });
    const all = Array.from({ length: 43 }, (_, i) => create(i));
    const { project } = all[0]!;
    for (const { reference } of all.slice(22)) t.store.closeBrain(actor, reference, false);
    t.store.createBrain(actor, { project: "Elsewhere", title: "Different project" });
    const cookie = await session(t);
    const path = "/projects/" + project.token;
    const get = async (query = "") => {
      const res = await t.fetch(BASE + path + query, { headers: { cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("22 active tasks");
      expect(html).toContain("21 closed");
      expect(html).not.toContain("Different project");
      expect(html).toContain('name="project" value="' + project.token + '"');
      return html;
    };
    const pages = async (suffix: string, n: number) => {
      const results = [];
      for (let page = 1; page <= n; page++) {
        const html = await get(suffix + (suffix ? "&" : "?") + "page=" + page);
        const paths = Array.from(html.matchAll(/href="(\/brains\/[^"]+)"/g), m => m[1]);
        expect(paths.length).toBeLessThanOrEqual(20);
        if (page < n) {
          expect(paths).toHaveLength(20);
          expect(html).toContain(`href="${path}${suffix}${suffix ? "&amp;" : "?"}page=${page + 1}"`);
        }
        if (page > 1) expect(html).toContain(">Previous</a>");
        results.push(...paths);
      }
      return results;
    };
    const paths = all.map(b => pathOf(b.reference));
    expect(await pages("", 3)).toEqual(paths);
    expect(await pages("?status=active", 2)).toEqual(paths.slice(0, 22));
    expect(await pages("?status=closed", 2)).toEqual(paths.slice(22));
    const first = await get();
    expect(first).toContain("1–20 of 43");
    expect(first).not.toContain("Survey 20");
    const closed = await get("?status=closed&page=2");
    expect(closed).toContain("21 of 21");
    expect(closed).toContain('href="' + path + '?status=closed" aria-current="page"');
    expect(closed).not.toContain("Survey");
    expect(closed).toContain(paths[42]!.slice(-8));
    expect(await get("?status=closed&page=3")).toContain("First page");
  });

  it("handles empty projects, empty filters and invalid pages without losing the project boundary", async () => {
    const t = testInstance();
    const userId = await ready(t);
    const { token } = t.store.openProject(userId, "Empty", true);
    const other = t.store.upsertUser("other@example.test", "unused");
    const foreign = t.store.openProject(other, "Separate", true);
    const cookie = await session(t);
    const get = (query: string, project = token) =>
      t.fetch(BASE + "/projects/" + project + query, { headers: { cookie, ...HTML } });
    expect(await (await get("")).text()).toContain("This project has no tasks yet.");
    t.store.createBrain({ userId, clientId: "writer" }, { project: token, title: "Active" });
    expect(await (await get("?status=closed")).text()).toContain("No closed tasks");
    for (const query of ["?status=other", "?status=closed&status=active", "?page=0", "?page=1.5",
      "?page=-1", "?page=", "?page=2&page=3", "?page=9007199254740992"]) {
      expect((await get(query)).status, query).toBe(400);
    }
    expect((await get("?status=active&page=2", foreign.token)).status).toBe(403);
  });

  it("links to the displayed revision's sections including forward links, without copying markup into navigation", async () => {
    const t = testInstance();
    const { actor, brain } = await seed(t);
    const markdown = [
      "[Forward](#résumé) [Old](#h-résumé) [Missing](#elsewhere) [Full](https://example.test/#résumé)",
      "## **Résumé**",
      "### [Sites](https://example.test) & `<paths>`",
      "## 朝ご飯",
      "## Salt &amp; pepper, caf&eacute; and `&amp;`",
      "## Label <em>Words</em>",
      "~~~\n## Code only\n~~~",
    ].join("\n\n");
    const { id } = t.store.createDocument(actor, brain.reference, { title: "Notes", markdown }).document;
    t.store.replaceDocument(actor, brain.reference, { id, baseRevision: 1, markdown: "No headings" });
    const headers = { cookie: await session(t) };
    const url = BASE + pathOf(brain.reference) + "/documents/" + id;
    const old = await (await t.fetch(url + "?revision=1", { headers })).text();
    const outline = old.match(/<nav aria-label="Document sections">([\s\S]*?)<\/nav>/)?.[1];
    expect(outline).toContain('href="#h-résumé"');
    expect(outline).toContain("Sites &amp; &lt;paths&gt;");
    expect(outline).toContain("朝ご飯");
    expect(outline).toContain("Salt &amp; pepper, caf&eacute; and &amp;amp;");
    expect(outline).toContain("&lt;em&gt;Words&lt;/em&gt;");
    expect(outline).not.toMatch(/<strong|<code|<em>|<img|example.test|Code only/);
    expect(old).toContain('href="#h-résumé">Forward</a>');
    expect(old).toContain('href="#h-résumé">Old</a>');
    expect(old).toContain('href="#elsewhere">Missing</a>');
    expect(old).toContain('href="https://example.test/#résumé"');
    expect(await (await t.fetch(url, { headers })).text()).not.toContain('aria-label="Document sections"');
  });

  it("saves the original image after a rename and public link replacement without changing the task", async () => {
    const t = testInstance();
    const { actor, brain: { reference }, userId } = await seed(t);
    const cookie = await session(t);
    const data = testPicture();
    const { image } = t.store.createImage(actor, reference, { title: "Map", data });
    if (!("url" in image)) throw new Error("Missing link");
    const { id } = image;
    const path = pathOf(reference) + "/images/" + id;
    const view = await t.fetch(BASE + path, { headers: { cookie } });
    const html = await view.text();
    expect(html).toContain(`method="post" action="${path}/download"`);
    expect(html).toContain("Download original");
    t.store.updateImage(actor, reference, { id, baseRevision: 1, title: 'Café "west" / Plan.PNG' });
    t.store.rotateImageUrl(actor, reference, { id, baseRevision: 2 });
    expect((await t.fetch(image.url)).status).toBe(404);
    const before = t.store.getIndex(userId, reference);
    const res = await t.fetch(BASE + path + "/download", { method: "POST", headers: { cookie, origin: BASE } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="Cafe-west-Plan.png"');
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.has("etag")).toBe(false);
    expect(Buffer.from(data).equals(Buffer.from(await res.arrayBuffer()))).toBe(true);
    expect(t.store.getIndex(userId, reference)).toEqual(before);
    expect(t.sql.all("SELECT kind FROM image_links")).toEqual([]);
  });

  it("keeps image extensions on inline and attachment responses for every supported format", async () => {
    const t = testInstance();
    const { actor, brain: { reference } } = await seed(t);
    const cookie = await session(t);
    for (const [title, data, type, filename] of [
      ["a".repeat(180), testPicture().slice(0, 80), "image/png", "a".repeat(76) + ".png"],
      ["../Photo.JPEG", Uint8Array.of(255, 216, 255, 217), "image/jpeg", "Photo.jpg"],
      ["東京 🌌", Buffer.from("GIF89a"), "image/gif", "image.gif"],
      ["CON.png", testPicture().slice(0, 80), "image/png", "image-CON.png"],
      ["Map.txt.png", Buffer.from("RIFFabcdWEBP"), "image/webp", "Map-txt.webp"],
    ] as const) {
      const { image } = t.store.createImage(actor, reference, { title, data });
      if (!("url" in image)) throw new Error("Missing link");
      const page = BASE + pathOf(reference) + "/images/" + image.id;
      const token = "fixture-" + image.id;
      t.store.createDownloadLink(actor, reference, image.id, await sha256Hex(token));
      for (const url of [page + "/raw", image.url, BASE + "/images/download/" + token, page + "/download"]) {
        const save = url.endsWith("/download");
        const response = await t.fetch(url, { method: save ? "POST" : "GET", headers: { origin: BASE, cookie } });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(type);
        expect(response.headers.get("content-disposition")).toBe(`${save ? "attachment" : "inline"}; filename="${filename}"`);
        expect(response.headers.get("cache-control")).toBe(url === image.url ? "public, max-age=3600" : "private, no-store");
        expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(data));
      }
    }
  });

  it("requires a signed-in owner and a deliberate same-origin image download from an open task", async () => {
    const t = testInstance();
    const { actor, brain: { reference } } = await seed(t);
    const cookie = await session(t);
    const data = testPicture().slice(0, 80);
    const { id } = t.store.createImage(actor, reference, { title: "Private map", data }).image;
    const path = (ref: string) => pathOf(ref) + "/images/" + id;
    const url = BASE + path(reference) + "/download";
    const save = (headers: Record<string, string>, target = url) => t.fetch(target, { method: "POST", headers, redirect: "manual" });
    const out = await save({ origin: BASE });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path(reference)));
    const expired = await save({ origin: BASE }, url + "?revision=4");
    expect(expired.headers.get("location")).toBe(out.headers.get("location"));
    const ok = { cookie, origin: BASE };
    const other = { ...actor, userId: t.store.upsertUser("other@example.test", "unused") };
    const foreign = t.store.createBrain(other, { project: "Other" });
    const blocked = async (res: Response, status: number) => {
      expect(res.status).toBe(status);
      expect(res.headers.has("content-disposition")).toBe(false);
      expect(await res.text()).not.toContain("Private map");
    };
    await blocked(await t.fetch(url, { headers: ok }), 404);
    await blocked(await save({ cookie }), 403);
    await blocked(await save({ cookie, origin: "https://elsewhere.example" }), 403);
    await blocked(await save(ok, BASE + path(foreign.reference) + "/download"), 403);
    t.store.deleteImage(actor, reference, { id, baseRevision: 1 });
    await blocked(await save(ok), 404);
    t.store.closeBrain(actor, reference, false);
    await blocked(await save(ok), 410);
  });

  it("treats a stale private image link as gone after closure without logging a server error", async () => {
    const t = testInstance();
    const { actor, brain: { reference } } = await seed(t);
    const cookie = await session(t);
    const data = testPicture().slice(0, 128);
    const image = t.store.createImage(actor, reference, { title: "Secret map", data }).image;
    if (!("url" in image)) throw new Error("Missing public link");
    const path = (ref: string, id = image.id) => BASE + pathOf(ref) + "/images/" + id + "/raw";
    const raw = path(reference);
    const headers = { cookie, "if-none-match": "*" };
    const active = await t.fetch(raw, { headers });
    expect(active.status).toBe(200);
    expect(new Uint8Array(await active.arrayBuffer())).toEqual(data);
    const other = t.store.createImage(actor, reference, { title: "Old map", data }).image;
    t.store.deleteImage(actor, reference, { id: other.id, baseRevision: 1 });
    expect((await t.fetch(path(reference, other.id), { headers })).status).toBe(404);
    t.store.closeBrain(actor, reference, false);
    expect((await t.fetch(raw, { redirect: "manual" })).status).toBe(303);
    expect((await t.fetch(image.url)).status).toBe(404);
    const foreign = { ...actor, userId: t.store.upsertUser("other@example.test", "unused") };
    const theirs = t.store.createBrain(foreign, { project: "Private" });
    t.store.closeBrain(foreign, theirs.reference, false);
    expect((await t.fetch(path(theirs.reference), { headers })).status).toBe(403);

    const logs: LogEntry[] = [];
    const previous = setLogSink(entry => logs.push(entry));
    try {
      const stale = await t.fetch(raw, { headers });
      expect(stale.status).toBe(410);
      expect(stale.headers.get("content-type")).toContain("text/html");
      expect(stale.headers.get("cache-control")).toContain("no-store");
      expect(stale.headers.has("content-disposition")).toBe(false);
      expect(stale.headers.has("etag")).toBe(false);
      const page = await stale.text();
      expect(page).toContain("Task closed");
      for (const text of ["Secret map", "AFX Markets", image.id, image.url]) expect(page).not.toContain(text);
      expect(logs.some(entry => entry.level === "error")).toBe(false);
    } finally {
      setLogSink(previous);
    }
  });

  it("fetches only the selected image metadata on a busy task page", async () => {
    const t = testInstance();
    const { actor, brain: { reference } } = await seed(t);
    const data = testPicture().slice(0, 128);
    const { id } = t.store.createImage(actor, reference, { title: "Selected drawing", data }).image;
    t.store.createImage(actor, reference, { title: "Other drawing", data });
    t.store.createRequest(actor, reference, { title: "Check proportions", to: "Artist" });
    const cookie = await session(t);
    const view = (ref: string) => t.fetch(BASE + pathOf(ref) + "/images/" + id.toUpperCase(), { headers: { cookie } });
    const reads = vi.spyOn(t.sql, "all");
    const response = await view(reference);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("Selected drawing");
    expect(html).toContain("image:" + id);
    expect(html).not.toContain("Other drawing");
    expect(reads.mock.calls.some(([s]) => /\b(?:documents|requests|image_chunks)\b/i.test(s))).toBe(false);
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    expect(rows.filter(row => "mime_type" in row)).toHaveLength(1);
    reads.mockRestore();
    const sibling = t.store.createBrain(actor, { project: "AFX Markets", title: "Other" });
    expect((await view(sibling.reference)).status).toBe(404);
    const foreign = { ...actor, userId: t.store.upsertUser("other@example.test", "unused") };
    const theirs = t.store.createBrain(foreign, { project: "Private" });
    expect((await view(theirs.reference)).status).toBe(403);
    t.store.deleteImage(actor, reference, { id, baseRevision: 1 });
    expect((await view(reference)).status).toBe(404);
    t.store.closeBrain(actor, reference, false);
    expect(await (await view(reference)).text()).toContain("This task was closed");
  });

  it("changes the external image preference in this browser only on an explicit same-origin choice", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const url = BASE + "/image-settings";
    const read = (cookies: string) => t.fetch(url, { headers: { cookie: cookies } });
    const save = (body: string, auth = cookie, origin = BASE) => t.fetch(url, {
      method: "POST", headers: { cookie: auth, "content-type": "application/x-www-form-urlencoded", ...(origin ? { origin } : {}) }, body,
    });
    expect((await t.fetch(url)).headers.get("location")).toBe("/login?next=%2Fimage-settings");
    const out = await save("images=block", "");
    expect(out.headers.get("location")).toBe("/login?next=%2Fimage-settings");
    expect(out.headers.has("set-cookie")).toBe(false);
    for (const origin of ["", "null", "https://other.test"]) {
      const res = await save("images=block", cookie, origin);
      expect(res.status).toBe(403);
      expect(res.headers.has("set-cookie")).toBe(false);
    }
    for (const body of ["", "images=both", "images=allow&images=block", "images=block&images=block"]) {
      const res = await save(body);
      expect(res.status).toBe(400);
      expect(res.headers.has("set-cookie")).toBe(false);
    }
    const page = await read(cookie);
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    expect(await page.text()).toContain("Block external images");
    const saved = await save("images=block");
    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe("/image-settings");
    const preference = saved.headers.get("set-cookie")!;
    expect(preference).toMatch(/^__Host-agentbrain_images=block;/);
    for (const property of ["Max-Age=15552000", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"]) expect(preference).toContain(property);
    expect(preference).not.toMatch(/Domain=|session|@/);
    const blocked = cookie + "; " + preference.split(";")[0];
    expect(await (await read(blocked)).text()).toContain("Allow external images");
    expect(await (await read(await session(t))).text()).toContain("Block external images");
    const cleared = await save("images=allow", blocked);
    expect(cleared.headers.get("set-cookie")).toMatch(/^__Host-agentbrain_images=;.*Max-Age=0/);
    expect(cleared.headers.get("cache-control")).toContain("no-store");
  });

  it("blocks external images on reading pages while preserving headings, task pictures and source bytes", async () => {
    const t = testInstance();
    const { actor, brain: { reference }, docId } = await seed(t);
    const photo = t.store.createImage(actor, reference, { title: "On task", data: testPicture().slice(0, 128) }).image;
    const base = pathOf(reference);
    const doc = base + "/documents/" + docId;
    const url = "https://pictures.example.test/map.png";
    const picture = "![Map <review> & tide](" + url + ")";
    const local = "![On task](image:" + photo.id + ")";
    const markdown = ["# Survey " + picture, "[Notes](#h-survey)", "[Visitor guide](https://guide.example.test/)", local,
      "[![](" + url + ")](https://coast.example.test/)"].join("\n\n");
    t.store.replaceDocument(actor, reference, { id: docId, baseRevision: 2, markdown });
    t.store.replaceDocument(actor, reference, { id: docId, baseRevision: 3, markdown: markdown + "\n\nLatest" });
    const r = t.store.createRequest(actor, reference, { title: "Check", details: picture + local, to: "Survey" }).request;
    t.store.updateRequest(actor, reference, { id: r.id, baseRevision: 1, status: "done", result: picture + local });
    const before = t.store.getIndex(actor.userId, reference);
    const cookie = await session(t);
    const block = cookie + "; __Host-agentbrain_images=block";
    const read = (path: string, auth: string, tag?: string | null) =>
      t.fetch(BASE + path, { headers: { cookie: auth, ...(tag ? { "if-none-match": tag } : {}) } });
    for (const path of [base, base + "/requests/" + r.id, doc, doc + "?revision=3"]) {
      const original = await read(path, cookie);
      const previous = await original.text();
      expect(previous).toContain('src="' + url + '"');
      expect(original.headers.get("content-security-policy")).toContain("img-src 'self' https:");
      const hidden = await read(path, block, original.headers.get("etag"));
      expect(hidden.status).toBe(200);
      expect(hidden.headers.get("content-security-policy")).toContain("img-src 'self';");
      const html = await hidden.text();
      expect(html).not.toContain('src="' + url + '"');
      expect(html).toContain('src="' + base + "/images/" + photo.id + '/raw"');
      expect(html).toContain("External image blocked");
      expect(html).toContain("Map &lt;review&gt; &amp; tide");
      expect(html).not.toContain("<review>");
      if (path.startsWith(doc)) {
        for (const body of [previous, html]) {
          expect(body).toContain('id="h-survey"');
          expect(body).toContain('href="#h-survey"');
          expect(body).toContain('href="https://guide.example.test/"');
          expect(body).toContain('href="https://coast.example.test/"');
        }
      }
      if (!path.includes("/requests/")) {
        expect(hidden.headers.get("vary")).toContain("Cookie");
        const tag = hidden.headers.get("etag")!;
        expect(tag).not.toBe(original.headers.get("etag"));
        const unchanged = await read(path, block, tag);
        expect(unchanged.status).toBe(304);
        expect(unchanged.headers.get("content-security-policy")).toContain("img-src 'self';");
        expect((await read(path, cookie, tag)).status).toBe(200);
      }
    }
    const download = await t.fetch(BASE + doc + "/download?revision=3", { method: "POST", headers: { cookie: block, origin: BASE } });
    expect(await download.text()).toBe(markdown);
    expect(t.store.getIndex(actor.userId, reference)).toEqual(before);
  });

  it("finds real links to an item in current Markdown without reading unrelated bodies", async () => {
    const t = testInstance();
    const { actor, brain: { reference }, docId } = await seed(t);
    const task = pathOf(reference);
    const target = t.store.createRequest(actor, reference, { to: "Editor", title: "Review", details: "Unrelated details" }).request;
    const picture = t.store.createImage(actor, reference, { title: "Bay", data: testPicture().slice(0, 128) }).image;
    if (!("url" in picture)) throw new Error("Expected a live picture");
    const doc = "[Tide](document:" + docId + ")";
    const image = "![Tide](image:" + picture.id + ")";
    const request = "[Tide](request:" + target.id + "#result)";
    const escaped = "[Bay](document\\:" + docId + ")";
    const markdown = [
      "# Survey", "> [**Tide**][one] and " + escaped, "[one]: DOCUMENT:" + docId.toUpperCase() + "?revision=1#h-%E6%B5%B7",
      "[" + image + "](document:" + docId + ")", request, "[Next](REQUEST:" + target.id.toUpperCase() + ")",
      "Private source body",
    ].join("\n\n");
    const title = "測定 <low> & high";
    const saved = t.store.createDocument(actor, reference, { title, markdown }).document;
    const other = t.store.createRequest(actor, reference, { title, to: "Team", details: doc + " " + image + " " + request }).request;
    t.store.updateRequest(actor, reference, { id: other.id, baseRevision: 1, status: "done", result: request + " " + image + " " + doc });
    const decoys = [
      docId, "`" + doc + " " + request + "`", "```md\n" + image + "\n```", "[test](https://example.org/document:" + docId + ")",
      "[unused]: document:" + docId, "[old](document:" + docId + "?revision=0)", "[sample](request:" + target.id + "#details)",
      "![" + doc + "](https://example.org/alt)", "[sample](image:" + picture.id + ")", "<a href=\"document:" + docId + "\">",
    ].join("\n\n");
    t.store.createDocument(actor, reference, { title: "Examples", markdown: decoys });
    t.store.createDocument(actor, reference, { title: "Unrelated", markdown: "Unrelated contents" });
    const cookie = await session(t);
    const get = (path: string) => t.fetch(BASE + path, { headers: { cookie } });
    const before = t.store.getIndex(actor.userId, reference);
    const docUrl = task + "/documents/" + docId;
    const picUrl = task + "/images/" + picture.id;
    const reqUrl = task + "/requests/" + target.id;
    for (const [url, count] of [[docUrl, 3], [picUrl, 1], [reqUrl, 2]] as const) {
      const reads = vi.spyOn(t.sql, "all");
      const item = await (await get(url)).text();
      expect(item).toContain('href="' + url + '/links"');
      expect(reads.mock.calls.some(([q]) => q.includes("instr("))).toBe(false);
      reads.mockClear();
      const res = await get(url + "/links");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const html = await res.text();
      const queries = reads.mock.calls.filter(([q]) => /\b(documents|images|requests|revisions|image_chunks)\b/.test(q));
      const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
      reads.mockRestore();
      expect(queries).toHaveLength(2);
      expect(JSON.stringify(rows)).not.toMatch(/Unrelated contents|Unrelated details|Second \*\*version|public_token|image_chunks/);
      expect(html).toContain('href="' + url + '"');
      expect(html.match(/測定 &lt;low&gt; &amp; high/g)).toHaveLength(3);
      expect(html).toContain('/documents/' + saved.id + '?revision=1"');
      expect(html).toContain('/requests/' + other.id + '#details"');
      expect(html).toContain('/requests/' + other.id + '#result"');
      expect(html).toContain(count + (count === 1 ? " link" : " links"));
      expect(html).not.toMatch(/Examples|Unrelated|Private source body|example.org/);
      expect(html).not.toContain(picture.url);
    }
    expect(t.store.getIndex(actor.userId, reference)).toEqual(before);
    t.store.replaceDocument(actor, reference, { id: saved.id, baseRevision: 1, markdown: "No links now" });
    t.store.updateRequest(actor, reference, { id: other.id, baseRevision: 2, status: "open" });
    const after = await (await get(docUrl + "/links")).text();
    expect(after).not.toContain(saved.id);
    expect(after).toContain(other.id + '#details"');
    expect(after).not.toContain(other.id + '#result"');
    expect((await (await get(docUrl + "?revision=1")).text())).toContain(docUrl + '/links"');
    t.store.deleteImage(actor, reference, { id: picture.id, baseRevision: 1 });
    expect((await get(picUrl + "/links")).status).toBe(404);
  });

  it("keeps links to an item inside one active task and account", async () => {
    const t = testInstance();
    const { actor, brain: { reference }, docId } = await seed(t);
    const other = { ...actor, userId: t.store.upsertUser("another@example.test", "unused") };
    const theirs = t.store.createBrain(other, { project: "Other" });
    const second = t.store.createBrain(actor, { project: "Another" });
    const markdown = "[Link](document:" + docId + ")";
    const create = (name: string) => ({ title: name, markdown });
    const privateDoc = t.store.createDocument(other, theirs.reference, create("Confidential")).document;
    t.store.createDocument(actor, second.reference, create("Other task"));
    const removed = t.store.createDocument(actor, reference, create("Removed")).document;
    t.store.deleteDocument(actor, reference, { id: removed.id, baseRevision: 1 });
    const invalid = t.store.createRequest(actor, reference, { title: "Another owner", to: "Reviewer", details: markdown }).request;
    t.sql.run("UPDATE requests SET user_id = ? WHERE id = ?", other.userId, invalid.id);
    const cookie = await session(t);
    const get = (path: string) => t.fetch(BASE + path, { headers: { cookie } });
    const url = (ref: string, id: string) => pathOf(ref) + "/documents/" + id + "/links";
    const path = url(reference, docId);
    const signedOut = await t.fetch(BASE + path);
    expect(signedOut.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path));
    const empty = await (await get(path)).text();
    expect(empty).toContain("No links found");
    expect(empty).not.toMatch(/Other task|Confidential|Removed|Another owner/);
    expect((await get(url(theirs.reference, privateDoc.id))).status).toBe(403);
    expect((await get(url(second.reference, docId))).status).toBe(404);
    expect((await get(pathOf(reference) + "/requests/" + invalid.id + "/links")).status).toBe(404);
    expect((await get(path.replace("/documents/", "/other/"))).status).toBe(404);
    t.store.deleteDocument(actor, reference, { id: docId, baseRevision: 2 });
    expect((await get(path)).status).toBe(404);
    t.store.closeBrain(actor, reference, false);
    expect((await get(path)).status).toBe(410);
  });

  it("checks task links in private and points to the affected fields without copying their text", async () => {
    const t = testInstance({ LIMIT_REVISIONS_PER_DOCUMENT: "2" });
    const { actor, brain: { reference }, docId } = await seed(t);
    const task = pathOf(reference);
    const path = task + "/links";
    const add = (title: string, markdown: string) => t.store.createDocument(actor, reference, { title, markdown }).document;
    const target = add("Measurements", "# 海\n\n# 海");
    t.store.replaceDocument(actor, reference, { id: target.id, baseRevision: 1, markdown: "# Coast" });
    t.store.replaceDocument(actor, reference, { id: docId, baseRevision: 2, markdown: "# Current" });
    const deleted = add("Removed", "Secret document");
    const photo = t.store.createImage(actor, reference, { title: "Photo", data: testPicture().slice(0, 128) }).image;
    const waiting = t.store.createRequest(actor, reference, { title: "No answer", to: "Reviewer" }).request;
    const ok = [
      "[Current](document:" + target.id + "#h-coast)",
      "[Old][1]", "[1]: DOCUMENT:" + target.id.toUpperCase() + "?revision=1#h-%E6%B5%B7-1",
      "[Answer](request:" + waiting.id + ")", "![Alt](image:" + photo.id + ")",
    ].join("\n\n");
    const missing = "0123456789abcdef";
    const fake = "[Example](document:" + missing + ")";
    const examples = [missing, "`" + fake + "`", "~~~md\n" + fake + "\n~~~", "[unused]: document:" + missing,
      "![" + fake + "](https://example.invalid/alt)", "[Web](https://example.invalid/document:" + missing + ")",
      "[Wrong](image:" + missing + ")", "[Text](request:" + missing + "#details)"].join("\n\n");
    add("Good links", ok + "\n\n" + examples);
    const cookie = await session(t);
    const get = (url = path) => t.fetch(BASE + url, { headers: { cookie }, redirect: "manual" });
    const spy = vi.spyOn(t.sql, "all");
    expect(await (await get(task)).text()).toContain('href="' + path + '">Check task links');
    expect(spy.mock.calls.some(([q]) => q.includes("link_sources"))).toBe(false);
    spy.mockRestore();
    const clear = await (await get()).text();
    expect(clear).toContain("4 links checked");
    expect(clear).toContain("No problems found");
    expect(clear).not.toContain("Good links");
    const stale = "[Private label](document:" + deleted.id + ")";
    const old = "[Old](document:" + docId + "?revision=1)";
    const bad = add("Review <coast> & notes", [stale, stale, old, "[Missing](document:" + target.id + "#h-海)",
      "[Previous](document:" + target.id + "?revision=1#h-coast)", "[Result](request:" + waiting.id + "#result)",
      "[Request](request:" + missing + ")", "Secret instructions"].join("\n\n"));
    const r = t.store.createRequest(actor, reference, {
      title: "Check tide", to: "Writer", details: "Private instructions " + stale, deliverTo: "https://private.invalid/",
    }).request;
    t.store.updateRequest(actor, reference, { id: r.id, baseRevision: 1, status: "done", result: old + " Private outcome" });
    t.store.deleteDocument(actor, reference, { id: deleted.id, baseRevision: 1 });
    t.store.deleteImage(actor, reference, { id: photo.id, baseRevision: 1 });
    const before = t.store.getIndex(actor.userId, reference);
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("etag")).toBeNull();
    const html = await res.text();
    expect(html).toContain("Review &lt;coast&gt; &amp; notes");
    expect(html).toContain("Document unavailable");
    expect(html).toContain("Image unavailable");
    expect(html).toContain("Request unavailable");
    expect(html).toContain("Revision unavailable");
    expect(html.match(/Heading unavailable/g)).toHaveLength(2);
    expect(html).toContain("No result yet");
    expect(html).toContain("2 occurrences");
    expect(html).toContain("document:" + target.id + "#h-海");
    expect(html).toContain("document:" + target.id + "?revision=1#h-coast");
    expect(html).not.toContain("document:" + target.id + "?revision=1#h-海-1");
    expect(html).toContain('href="' + task + '/documents/' + bad.id + '?revision=1"');
    for (const part of ["details", "result"]) expect(html).toContain('href="' + task + '/requests/' + r.id + '#' + part + '"');
    expect(html).not.toMatch(/Private instructions|Secret instructions|Private outcome|Private label|private\.invalid|example\.invalid|<img\b/);
    expect(t.store.getIndex(actor.userId, reference)).toEqual(before);
    t.store.updateRequest(actor, reference, { id: waiting.id, baseRevision: 1, status: "done", result: "Checked" });
    t.store.replaceDocument(actor, reference, { id: bad.id, baseRevision: 1, markdown: "No more links." });
    const after = await (await get()).text();
    expect(after).not.toMatch(/No result yet|Review &lt;coast|Heading unavailable/);
  });

  it("shows what the task link check could not cover and keeps oversized bodies in SQLite", async () => {
    const t = testInstance({ LIMIT_DOCUMENT_BYTES: "200000" });
    const { actor, brain: { reference } } = await seed(t);
    const add = (title: string, markdown: string) => t.store.createDocument(actor, reference, { title, markdown }).document;
    const huge = "🧭".repeat(32770);
    const large = add("Very large report", "# Tide\n\n" + huge + "\n\n[Gone](document:0123456789abcdef)");
    const heading = "[Tide](document:" + large.id + "#h-tide)";
    const title = "海".repeat(120);
    add(title, heading + " " + heading);
    const many = Array.from({ length: 21 }, (_, i) => "[Read](request:" + String(i).padStart(16, "0") + ")");
    add("Many requests", many.join("\n\n") + "\n\n" + many[0]);
    const cookie = await session(t);
    const spy = vi.spyOn(t.sql, "all");
    const res = await t.fetch(BASE + pathOf(reference) + "/links", { headers: { cookie } });
    const queries = spy.mock.calls.filter(([q]) => /\b(documents|images|requests|revisions|image_chunks)\b/.test(q));
    const seen = spy.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    spy.mockRestore();
    expect(queries).toHaveLength(2);
    expect(queries.some(([q]) => q.includes("image_chunks"))).toBe(false);
    expect(JSON.stringify(seen)).not.toContain("🧭");
    const html = await res.text();
    expect(html).toContain(title);
    expect(html).toContain("Over 128 KiB");
    expect(html).toContain("Only the first 20 distinct destinations");
    expect(html.match(/Request unavailable/g)).toHaveLength(20);
    expect(html).toContain("Check heading manually");
    expect(html).toContain("21 links checked");
    expect(html).not.toMatch(/No problems found|No task links found|Heading unavailable|🧭/);
  });

  it("checks each retained heading set once and flags further drafts without loading them", async () => {
    const t = testInstance();
    const { actor, brain: { reference } } = await seed(t);
    const add = (title: string, markdown: string) => t.store.createDocument(actor, reference, { title, markdown }).document;
    const docs = Array.from({ length: 11 }, (_, i) => add("Report " + i, "# Coast\n\n# Coast"));
    const targets = docs.map(({ id }) => "[Heading](document:" + id + "?revision=1#h-coast)");
    const extra = "[Next](document:" + docs[0]!.id + "?revision=1#h-coast-1)";
    add("First pass", targets.join("\n\n") + "\n\n" + extra);
    add("Second pass", targets[0]! + "\n\n" + extra);
    const reads = vi.spyOn(t.sql, "all");
    const { check } = t.store.taskLinks(actor.userId, reference, 1);
    const bodies = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []).filter(row => row.body);
    reads.mockRestore();
    expect(bodies).toHaveLength(10);
    expect(check.checked).toBe(13);
    expect(check.reports).toMatchObject([{ title: "First pass", findings: [
      { issue: "unchecked_heading", count: 1, destination: "document:" + docs[10]!.id + "?revision=1#h-coast" },
    ] }]);
    expect(JSON.stringify(check)).not.toContain("# Coast");
  });

  it("requires the task owner and a current continuation to page through task link checks", async () => {
    const t = testInstance({}, { now: () => 1_800_000_000_000 });
    const { actor, brain: { reference } } = await seed(t);
    const path = pathOf(reference) + "/links";
    const cookie = await session(t);
    const get = (url = path) => t.fetch(BASE + url, { headers: { cookie }, redirect: "manual" });
    const elsewhere = t.store.createBrain(actor, { project: "Other" });
    const foreign = { ...actor, userId: t.store.upsertUser("other@example.test", "unused") };
    const outside = t.store.createBrain(foreign, { project: "Secret" });
    const destination = t.store.createDocument(actor, elsewhere.reference, { title: "Other task", markdown: "Private" }).document;
    const source = "[Read](document:" + destination.id + ")";
    const add = (n: number) => t.store.createDocument(actor, reference, { title: "Page " + n, markdown: source }).document.id;
    const ids = Array.from({ length: 11 }, (_, i) => add(i));
    const page = await (await get()).text();
    const next = /href="([^"]+)">Next page/.exec(page)![1]!.replaceAll("&amp;", "&");
    expect(next).toMatch(/\/links\?page=2&cursor=\d+$/);
    expect(page.match(/Document unavailable/g)).toHaveLength(10);
    const more = await (await get(next)).text();
    expect(more.match(/Document unavailable/g)).toHaveLength(1);
    expect(more).toContain("Previous page");
    expect(more).not.toContain("Next page");
    for (const id of ids) expect(Number(page.includes(id)) + Number(more.includes(id))).toBe(1);
    const signedOut = await t.fetch(BASE + next, { redirect: "manual" });
    expect(signedOut.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path));
    for (const q of ["?page=2", "?page=0", "?page=1&page=2", "?cursor=01", "?cursor=1&cursor=2", "?cursor=1e4",
      "?cursor=9007199254740992", "?page=2000000"]) {
      expect((await get(path + q)).status, q).toBe(400);
    }
    add(12);
    const stale = await get(next);
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain('href="' + path + '">Start again');
    expect((await get(pathOf(outside.reference) + "/links")).status).toBe(403);
    expect(await (await get(pathOf(elsewhere.reference) + "/links")).text()).toContain("No task links found");
    t.store.closeBrain(actor, reference, false);
    expect((await get(next)).status).toBe(410);
  });

  it("pages possible links to an item at tied times and flags oversized sources", async () => {
    const t = testInstance({ LIMIT_DOCUMENT_BYTES: "200000" }, { now: () => 1_800_000_000_000 });
    const { actor, brain: { reference }, docId } = await seed(t);
    const link = "[See](document:" + docId + ")";
    const create = (title: string, markdown: string) => t.store.createDocument(actor, reference, { title, markdown }).document.id;
    const ids = Array.from({ length: 20 }, (_, i) => create("Source " + i, link));
    const big = create("Long notes", link + "🧭".repeat(33000));
    const cookie = await session(t);
    const path = pathOf(reference) + "/documents/" + docId + "/links";
    const get = (query: string) => t.fetch(BASE + path + query, { headers: { cookie } });
    for (const bad of ["?page=1&page=2", "?page=01", "?page=0", "?page=1e40"]) expect((await get(bad)).status).toBe(400);
    const reads = vi.spyOn(t.sql, "all");
    const first = await (await get("")).text(), second = await (await get("?page=2")).text();
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    reads.mockRestore();
    expect(JSON.stringify(rows)).not.toContain("🧭");
    expect(first).toContain(path + '?page=2"');
    expect(second).toContain(path + '"');
    expect(second).not.toContain("Next page");
    const pages = first + second;
    for (const id of [...ids, big]) expect(pages.split(id + '?revision=1"')).toHaveLength(2);
    expect(pages).toContain("Too large to check");
    expect(pages).toContain("128 KiB");
  });

  it("opens request links from saved documents, request details and results without loading other requests", async () => {
    const t = testInstance();
    const { actor, brain: { reference } } = await seed(t);
    const task = pathOf(reference);
    const target = t.store.createRequest(actor, reference, { to: "Editor", title: "Check maps", details: "Target only" }).request;
    const url = task + "/requests/" + target.id;
    const view = `[Read](request:${target.id})`;
    const result = `[Outcome](request:${target.id}#result)`;
    const markdown = view + "\n\n" + result;
    const source = t.store.createDocument(actor, reference, { title: "Handover", markdown }).document;
    t.store.replaceDocument(actor, reference, { id: source.id, baseRevision: 1, markdown: "Another draft" });
    const other = t.store.createRequest(actor, reference, { title: "Follow up", to: "Team", details: view }).request;
    t.store.updateRequest(actor, reference, { id: other.id, baseRevision: 1, status: "done", result });
    t.store.updateRequest(actor, reference, { id: target.id, baseRevision: 1, status: "done", result: "Latest map", title: "Maps & routes" });
    const cookie = await session(t);
    const get = (path: string) => t.fetch(BASE + path, { headers: { cookie } });
    const doc = task + "/documents/" + source.id + "?revision=1";
    const before = t.store.getIndex(actor.userId, reference);
    for (const path of [doc, task + "/requests/" + other.id, task]) {
      const reads = vi.spyOn(t.sql, "all");
      const page = await (await get(path)).text();
      const queries = reads.mock.calls.filter(([q]) => /FROM requests WHERE brain_id = \? AND id = \?/.test(q));
      reads.mockRestore();
      expect(queries).toHaveLength(path.includes("/requests/") ? 1 : 0);
      expect(page).toContain(`<a href="${url}">Read</a>`);
      expect(page).toContain(`<a href="${url}#result">Outcome</a>`);
      if (path !== task) expect(page).not.toMatch(/Latest map|Target only/);
    }
    expect(t.store.readRevision(actor.userId, reference, source.id, 1).markdown).toBe(markdown);
    const res = await get(url);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const html = await res.text();
    expect(html).toContain(`[Maps \\&amp; routes](request:${target.id})`);
    expect(html).toContain(`[Maps \\&amp; routes, result](request:${target.id}#result)`);
    expect(html).toContain('id="result" tabindex="-1">Result</h2>');
    expect(html).toContain("Latest map");
    expect(t.store.getIndex(actor.userId, reference)).toEqual(before);
    t.store.updateRequest(actor, reference, { id: target.id, baseRevision: 2, status: "open" });
    const reopened = await (await get(url)).text();
    expect(reopened).toContain('id="result" tabindex="-1">No result recorded.');
    expect(reopened).not.toContain("Latest map");
    const another = t.store.createBrain(actor, { project: "Other" });
    expect((await get(pathOf(another.reference) + "/requests/" + target.id)).status).toBe(404);
    t.store.closeBrain(actor, reference, false);
    expect((await get(url)).status).toBe(410);
  });

  it("links documents from a handover, a request and its result without fetching targets or changing the source", async () => {
    const t = testInstance({ LIMIT_REVISIONS_PER_DOCUMENT: "3" });
    const { actor, brain: { reference }, docId: id } = await seed(t);
    const task = pathOf(reference);
    const current = task + "/documents/" + id;
    const latest = `[Latest](document:${id})`;
    const pinned = `[Agreed](document:${id}?revision=2)`;
    const markdown = latest + "\n\n" + pinned;
    const handover = t.store.createDocument(actor, reference, { title: "Handover", markdown }).document.id;
    const request = t.store.createRequest(actor, reference, { title: "Review", to: "Editor", details: latest }).request;
    t.store.updateRequest(actor, reference, { id: request.id, baseRevision: 1, status: "done", result: pinned });
    t.store.renameDocument(actor, reference, { id, baseRevision: 2, title: "Project overview" });
    t.store.replaceDocument(actor, reference, { id, baseRevision: 3, markdown: "New evidence" });
    const before = t.store.getIndex(actor.userId, reference);
    const cookie = await session(t);
    const get = (path: string) => t.fetch(BASE + path, { headers: { cookie } });
    const source = task + "/documents/" + handover;
    for (const path of [source, task, task + "/requests/" + request.id]) {
      const reads = vi.spyOn(t.sql, "all");
      const html = await (await get(path)).text();
      const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
      reads.mockRestore();
      expect(html).toContain(`<a href="${current}">Latest</a>`);
      expect(html).toContain(`<a href="${current}?revision=2">Agreed</a>`);
      expect(JSON.stringify(rows)).not.toMatch(/New evidence|Second \*\*version/);
    }
    const download = await t.fetch(BASE + source + "/download?revision=1", { method: "POST", headers: { cookie, origin: BASE } });
    expect(await download.text()).toBe(markdown);
    const old = await (await get(current + "?revision=2")).text();
    expect(old).toContain("Second **version**");
    expect(old).toContain(`[Project overview](document:${id})`);
    expect(old).toContain(`[Overview, revision 2](document:${id}?revision=2)`);
    expect(await (await get(current)).text()).toContain("New evidence");
    expect(t.store.getIndex(actor.userId, reference)).toEqual(before);
    t.store.replaceDocument(actor, reference, { id, baseRevision: 4, markdown: "Final" });
    expect((await get(current + "?revision=2")).status).toBe(404);
    t.store.deleteDocument(actor, reference, { id, baseRevision: 5 });
    expect((await get(current)).status).toBe(404);
    t.store.closeBrain(actor, reference, false);
    const closed = await (await get(source)).text();
    expect(closed).toContain("This task was closed");
    expect(closed).not.toContain(pinned);
  });

  it("keeps document references inside the current task and requires its owner's sign-in", async () => {
    const t = testInstance();
    const { actor, brain: { reference } } = await seed(t);
    const userId = t.store.upsertUser("other@example.test", "unused");
    const cookie = await session(t);
    for (const author of [actor, { ...actor, userId }]) {
      const other = t.store.createBrain(author, { project: "Other" });
      const id = t.store.createDocument(author, other.reference, { title: "Original", markdown: "Other notes" }).document.id;
      const doc = t.store.createDocument(actor, reference, { title: "Review", markdown: `[Notes](document:${id})` }).document;
      const get = (path: string) => t.fetch(BASE + path, { headers: { cookie } });
      const local = pathOf(reference) + "/documents/";
      const remote = pathOf(other.reference) + "/documents/" + id;
      const html = await (await get(local + doc.id)).text();
      expect(html).toContain(`<a href="${local}${id}">Notes</a>`);
      expect(html).not.toContain(remote);
      expect((await get(local + id)).status).toBe(404);
      expect((await get(remote)).status).toBe(author === actor ? 200 : 403);
      const anon = await t.fetch(BASE + local + doc.id, { redirect: "manual" });
      expect(anon.status).toBe(303);
      expect(anon.headers.get("location")).toMatch(/^\/login/);
    }
  });

  it("reads just the selected Markdown body when opening an earlier document revision", async () => {
    const t = testInstance();
    const { actor, brain: { reference }, docId: id } = await seed(t);
    const path = BASE + pathOf(reference) + "/documents/" + id;
    const latest = "latest-draft-" + "x".repeat(60_000);
    t.store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: latest });
    const cookie = await session(t);
    const view = (query: string) => t.fetch(path + query, { headers: { cookie } });
    const reads = vi.spyOn(t.sql, "all");
    const old = await view("?revision=2");
    expect(old.status).toBe(200);
    const html = await old.text();
    expect(html).toContain("Second **version**");
    expect(html).toContain("Revision 2 of 3");
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    expect(JSON.stringify(rows)).not.toContain("latest-draft-");
    expect(JSON.stringify(rows)).toContain("Second **version**");
    reads.mockRestore();
    expect(await (await view("")).text()).toContain("latest-draft-");
    expect((await view("?revision=4")).status).toBe(404);
    expect((await view("?revision=2&revision=3")).status).toBe(400);
    t.store.deleteDocument(actor, reference, { id, baseRevision: 3 });
    expect((await view("?revision=2")).status).toBe(404);
  });

  it("counts history bytes in SQLite without casting every draft to a blob", async () => {
    const t = testInstance();
    const { actor, brain: { reference }, docId: id } = await seed(t);
    t.store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: "🌊\0日" });
    t.store.replaceDocument(actor, reference, { id, baseRevision: 3, markdown: "" });
    const reads = vi.spyOn(t.sql, "all");
    const { revisions } = t.store.documentHistory(actor.userId, reference, id);
    expect(revisions.slice(0, 2).map(r => r.bytes)).toEqual([0, 8]);
    expect(reads.mock.calls.some(([s]) => /CAST\s*\(\s*body\b/i.test(s))).toBe(false);
    expect(reads.mock.results.flatMap(r => r.type === "return" ? r.value : []).some(r => "body" in r)).toBe(false);
    reads.mockRestore();
  });

  it("downloads the exact Markdown revision on screen after another save, without editing the task", async () => {
    const t = testInstance();
    const { actor, brain, userId } = await seed(t);
    const source = "\uFEFF# Café 🛶\r\n\r\n<script>literal()</script>\0  \r\n![plot](image:original)\r\n";
    const { document: { id } } = t.store.createDocument(actor, brain.reference, {
      title: 'Private "notes" / ..\\ draft', markdown: source,
    });
    const cookie = await session(t);
    const path = pathOf(brain.reference) + "/documents/" + id;
    const view = async (suffix = "") => (await t.fetch(BASE + path + suffix, { headers: { cookie } })).text();
    const before = await view();
    expect(before).toContain(`method="post" action="${path}/download?revision=1"`);
    expect(before).toContain("Download Markdown");
    const download = (revision: number) => t.fetch(BASE + path + "/download?revision=" + revision, {
      method: "POST", headers: { cookie, origin: BASE },
    });
    const verify = async (revision: number, expected: string) => {
      const res = await download(revision);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toBe(`attachment; filename="agentbrain-${id}-r${revision}.md"`);
      expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(res.headers.has("etag")).toBe(false);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from(expected));
    };
    await verify(1, source);
    t.store.replaceDocument(actor, brain.reference, { id, baseRevision: 1, markdown: "" });
    const index = t.store.getIndex(userId, brain.reference);
    const history = t.store.documentHistory(userId, brain.reference, id);
    expect(await view()).toContain(`action="${path}/download?revision=2"`);
    expect(await view("?revision=1")).toContain(`action="${path}/download?revision=1"`);
    await verify(1, source);
    await verify(2, "");
    expect(t.store.getIndex(userId, brain.reference)).toEqual(index);
    expect(t.store.documentHistory(userId, brain.reference, id)).toEqual(history);
  });

  it("requires an explicit same-origin owner download and refuses missing or ambiguous revisions", async () => {
    const t = testInstance({ LIMIT_REVISIONS_PER_DOCUMENT: "1" });
    const { actor, brain, docId } = await seed(t);
    const path = pathOf(brain.reference) + "/documents/" + docId;
    const suffix = "/download?revision=2";
    const cookie = await session(t);
    const post = (at: string, headers: Record<string, string>) => t.fetch(BASE + at, { method: "POST", headers });
    const signedOut = await post(path + suffix, { origin: BASE });
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path + "?revision=2"));
    expect((await t.fetch(BASE + path + suffix, { headers: { cookie } })).status).toBe(404);
    const refused = async (at: string, status: number, source: Record<string, string> = { origin: BASE }) => {
      const res = await post(at, { cookie, ...source });
      expect(res.status, at).toBe(status);
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(res.headers.has("content-disposition")).toBe(false);
      expect(await res.text()).not.toContain("Second **version**");
    };
    for (const q of ["", "?revision=", "?revision=0", "?revision=-2", "?revision=2&revision=1", "?revision=2.0", "?revision=1e0"]) {
      await refused(path + "/download" + q, 400);
    }
    const sources: Record<string, string>[] = [{}, { origin: "null" }, { origin: "https://another.test" }, { "sec-fetch-site": "same-site" }];
    for (const headers of sources) await refused(path + suffix, 403, headers);
    const ok = await post(path + suffix, { cookie, "sec-fetch-site": "same-origin" });
    expect(await ok.text()).toBe("Second **version**");
    await refused(path + "/download?revision=1", 404);
    await refused(path + "/download?revision=3", 404);
    await refused(path + "-missing" + suffix, 404);
    const other = { ...actor, userId: t.store.upsertUser("other@example.test", "unused") };
    const theirs = t.store.createBrain(other, { project: "Private" });
    const doc = t.store.createDocument(other, theirs.reference, { title: "Private", markdown: "Second **version**" });
    await refused(pathOf(theirs.reference) + "/documents/" + doc.document.id + "/download?revision=1", 403);
    await refused(path.replace(brain.project.token, theirs.project.token) + suffix, 404);
    t.store.deleteDocument(actor, brain.reference, { id: docId, baseRevision: 2 });
    await refused(path + suffix, 404);
    t.store.closeBrain(actor, brain.reference, false);
    await refused(path + suffix, 410);
  });

  it("saves the reviewed history of one document with exact sources and safe filenames", async () => {
    const t = testInstance({ LIMIT_REVISIONS_PER_DOCUMENT: "4" });
    const { actor, brain: { reference }, userId } = await seed(t);
    const { store } = t;
    const cookie = await session(t);
    const image = store.createImage(actor, reference, { title: "Unrelated image", data: testPicture() }).image;
    store.createRequest(actor, reference, { to: "agent", title: "Unrelated request", details: "Private details" });
    const markdown = "\uFEFF# Café 🗺️\r\n\r\n![Chart](image:" + image.id + ")\0  \r\n";
    const author = { ...actor, clientId: "raw-id-not-for-export", clientName: "Field recorder" };
    const title = "../../Rain\n\u202Etest";
    const { id } = store.createDocument(author, reference, { title, markdown: "A pruned version" }).document;
    const path = pathOf(reference) + "/documents/" + id;
    const post = (suffix: string) => t.fetch(BASE + path + "/archive" + suffix, { method: "POST", headers: { origin: BASE, cookie } });
    const view = async (suffix = "") => (await t.fetch(BASE + path + suffix, { headers: { cookie } })).text();
    expect(await view()).not.toContain("Download history ZIP");
    store.replaceDocument(author, reference, { id, baseRevision: 1, markdown, summary: "Initial map" });
    store.renameDocument(author, reference, { id, baseRevision: 2, title: "Revised", description: "With a chart", summary: "New name" });
    store.replaceDocument(author, reference, { id, baseRevision: 3, markdown: "" });
    store.restoreDocument(author, reference, { id, baseRevision: 4, sourceRevision: 2, summary: "Restore the map" });
    const before = store.getIndex(userId, reference);
    const history = store.documentHistory(userId, reference, id);
    for (const page of [await view(), await view("?revision=3")]) {
      expect(page).toContain("Download history ZIP");
      expect(page).toContain('method="post" action="' + path + '/archive?from=2&amp;to=5"');
      expect(page).toContain("revisions 2 to 5");
    }
    const sqlReads = vi.spyOn(t.sql, "all");
    const res = await post("?from=2&to=5");
    const rows = sqlReads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    sqlReads.mockRestore();
    expect(rows.filter(row => "source" in row)).toHaveLength(4);
    expect(rows.some(row => "body" in row || "public_token" in row || "details" in row)).toBe(false);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="agentbrain-' + id + '-r2-r5.zip"');
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    const archive = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(archive).sort()).toEqual(["index.txt", "manifest.json", "r2.md", "r3.md", "r4.md", "r5.md"]);
    const manifest = JSON.parse(strFromU8(archive["manifest.json"]!));
    const index = strFromU8(archive["index.txt"]!);
    expect(index).toContain("r2.md");
    expect(index).toContain("Restore the map");
    expect(index).not.toMatch(/\u202e|Rain\ntest/);
    expect(manifest).toMatchObject({ format: "agentbrain-document-history/1", reference, documentId: id });
    expect(manifest.revisions.map((r: { revision: number }) => r.revision)).toEqual([2, 3, 4, 5]);
    for (const [i, source] of [markdown, markdown, "", markdown].entries()) {
      const revision = i + 2;
      const path = "r" + revision + ".md";
      const { client, ...info } = history.revisions.find(r => r.revision === revision)!;
      expect(manifest.revisions[i]).toEqual({ ...info, path, description: store.readRevision(userId, reference, id, revision).description });
      expect(Buffer.from(archive[path]!)).toEqual(Buffer.from(source));
    }
    expect(JSON.stringify(manifest) + index).not.toMatch(/raw-id-not-for-export|Unrelated|Private details|pruned version|Second \*\*version|\/i\//);
    expect(store.getIndex(userId, reference)).toEqual(before);
    expect(store.documentHistory(userId, reference, id)).toEqual(history);
  });

  it("requires a fresh owner POST for a complete, unchanged document history", async () => {
    const t = testInstance();
    const { actor, brain: { reference }, docId: id } = await seed(t);
    const path = pathOf(reference) + "/documents/" + id;
    const range = "?from=1&to=2";
    const archive = path + "/archive";
    const cookie = await session(t);
    const post = (at: string, headers: Record<string, string>) => t.fetch(BASE + at, { method: "POST", headers });
    const expired = await post(archive + range, { origin: BASE });
    expect(expired.status).toBe(303);
    expect(expired.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path));
    expect((await t.fetch(BASE + archive + range, { headers: { cookie } })).status).toBe(404);
    const refused = async (at: string, status: number, headers: Record<string, string> = { origin: BASE }) => {
      const res = await post(at, { cookie, ...headers });
      expect(res.status, at).toBe(status);
      expect(res.headers.has("content-disposition")).toBe(false);
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(await res.text()).not.toContain("Second **version**");
    };
    for (const suffix of ["", "?from=2", "?to=2", "?from=0&to=2", "?from=2&to=1", "?from=2&to=2",
      "?from=1.0&to=2", "?from=1&from=1&to=2", "?from=1&to=1&to=2"]) await refused(archive + suffix, 400);
    await refused(archive + range, 403, {});
    await refused(archive + range, 403, { origin: "https://other.test" });
    await refused(path + "-missing/archive" + range, 404);
    const other = { ...actor, userId: t.store.upsertUser("other@example.test", "unused") };
    const hidden = t.store.createBrain(other, { project: "Other" });
    await refused(pathOf(hidden.reference) + "/documents/" + id + "/archive" + range, 403);
    t.store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: "Another draft" });
    await refused(archive + range, 409);
    await refused(archive + "?from=2&to=3", 409);
    t.sql.run("DELETE FROM revisions WHERE document_id = ? AND revision = 2", id);
    await refused(archive + "?from=1&to=3", 409);
    t.store.deleteDocument(actor, reference, { id, baseRevision: 3 });
    await refused(archive + range, 404);
    t.store.closeBrain(actor, reference, false);
    await refused(archive + range, 410);
  });

  it("rejects an oversized document history before reading revision bodies", async () => {
    const t = testInstance();
    const { brain: { reference }, docId: id } = await seed(t);
    const cookie = await session(t);
    t.sql.run(
      'WITH RECURSIVE counter(n) AS (SELECT 3 UNION ALL SELECT n+1 FROM counter WHERE n<1001) ' +
      'INSERT INTO revisions SELECT brain_id, document_id, n, kind, title, description, body, summary, actor, created_at ' +
      'FROM revisions, counter WHERE document_id = ? AND revision = 2', id,
    );
    t.sql.run("UPDATE documents SET revision = 1001 WHERE id = ?", id);
    const reads = vi.spyOn(t.sql, "all");
    const res = await t.fetch(BASE + pathOf(reference) + "/documents/" + id + "/archive?from=1&to=1001", {
      method: "POST", headers: { cookie, origin: BASE },
    });
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    reads.mockRestore();
    expect(rows.some(row => "body" in row || "source" in row)).toBe(false);
    expect(res.status).toBe(413);
    expect(res.headers.has("content-disposition")).toBe(false);
    expect(await res.text()).toContain("1,000");
  });

  it("offers the offline reader only on an explicit, authorised task download", async () => {
    const t = testInstance();
    const { actor, brain: { reference } } = await seed(t);
    const other = { ...actor, userId: t.store.upsertUser("other@example.test", "unused") };
    const privateTask = t.store.createBrain(other, { project: "Other" });
    const path = pathOf(reference);
    const cookie = await session(t);
    const save = (body: string, at = path, auth = cookie, origin = BASE) => t.fetch(BASE + at + "/archive", {
      method: "POST", headers: { cookie: auth, origin, "content-type": "application/x-www-form-urlencoded" }, body,
    });
    const html = await (await t.fetch(BASE + path, { headers: { cookie } })).text();
    expect(html).toContain("Include offline reader");
    expect(html).toContain('type="checkbox" name="reader" value="1"');
    const before = t.store.getIndex(actor.userId, reference);
    const out = await save("reader=1", path, "");
    expect(out.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path));
    expect((await save("reader=1", path, cookie, "https://other.test")).status).toBe(403);
    expect((await save("reader=1", pathOf(privateTask.reference))).status).toBe(403);
    for (const invalid of ["reader=", "reader=0", "reader=1&reader=1"]) {
      const rejected = await save(invalid);
      expect(rejected.status).toBe(400);
      expect(rejected.headers.has("content-disposition")).toBe(false);
    }
    const download = await save("reader=1");
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/zip");
    expect(download.headers.get("cache-control")).toContain("no-store");
    expect(download.headers.get("content-disposition")).toContain("-" + before.cursor + "-reader.zip");
    const entries = unzipSync(new Uint8Array(await download.arrayBuffer()));
    expect(strFromU8(entries["index.html"]!)).toContain("Overview");
    expect(t.store.getIndex(actor.userId, reference)).toEqual(before);
    t.store.closeBrain(actor, reference, false);
    expect((await save("reader=1")).status).toBe(410);
    expect(strFromU8(entries["reader/document-001.html"]!)).toContain("Second <strong>version</strong>");
  });

  it("keeps the ordinary ZIP available if one item is too large for the offline reader", async () => {
    const t = testInstance({ LIMIT_DOCUMENT_BYTES: "200000" });
    const { actor, brain: { reference } } = await seed(t);
    const markdown = "🌙".repeat(33000);
    t.store.createDocument(actor, reference, { title: "Long log", markdown });
    const cookie = await session(t);
    const save = (body: string) => t.fetch(BASE + pathOf(reference) + "/archive", {
      method: "POST", headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body,
    });
    const large = await save("reader=1");
    expect(large.status).toBe(413);
    expect(large.headers.has("content-disposition")).toBe(false);
    const message = await large.text();
    expect(message).toContain("128 KiB");
    expect(message).toContain("Return to the task");
    expect(message).not.toContain("🌙");
    const plain = await save("");
    expect(plain.status).toBe(200);
    const files = unzipSync(new Uint8Array(await plain.arrayBuffer()));
    expect(strFromU8(files["documents/002-long-log.md"]!)).toBe(markdown);
    expect(files["index.html"]).toBeUndefined();
  });

  it("offers an active task as a private ZIP without closing or changing it", async () => {
    const t = testInstance();
    const { brain, userId } = await seed(t);
    const cookie = await session(t);
    const path = pathOf(brain.reference);
    const before = t.store.getIndex(userId, brain.reference);
    const page = await t.fetch(BASE + path, { headers: { cookie } });
    const html = await page.text();
    expect(html).toContain(`action="${path}/archive"`);
    expect(html).toContain("Download ZIP");
    const download = await t.fetch(BASE + path + "/archive", { method: "POST", headers: { origin: BASE, cookie } });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/zip");
    expect(download.headers.get("content-disposition")).toMatch(/^attachment; filename="agentbrain-[\w-]+\.zip"$/);
    expect(download.headers.get("cache-control")).toContain("no-store");
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await download.arrayBuffer()).slice(0, 4)).toEqual(Uint8Array.of(80, 75, 3, 4));
    expect(t.store.getIndex(userId, brain.reference)).toEqual(before);
  });

  it("saves current files and requests at one cursor, with distinct portable paths and no public links", async () => {
    const t = testInstance();
    const { brain: { reference }, actor, docId } = await seed(t);
    const cookie = await session(t);
    const title = "../..\\CON.txt: 漢字\n\u202e";
    const data = testPicture();
    const picture = t.store.createImage(actor, reference, { title, data }).image;
    t.store.updateImage(actor, reference, { id: picture.id, baseRevision: 1, description: "Current version" });
    const tiny = data.slice(0, 100);
    const removedImage = t.store.createImage(actor, reference, { title: "Deleted image", data: tiny }).image;
    t.store.deleteImage(actor, reference, { id: removedImage.id, baseRevision: 1 });
    t.store.createImage(actor, reference, { title, data: tiny });
    const { request } = t.store.createRequest({ ...actor, clientId: "private-client-id" }, reference, {
      title: "🍐", to: "Editor", details: "Review **this**", deliverTo: "Field notes",
    });
    const body = `### Notes 🎋\r\n\r\n![view](image:${picture.id})\n[Overview](document:${docId})\n[Review](request:${request.id})\n[Outcome](request:${request.id}#result)\n`;
    t.store.createDocument(actor, reference, { title, markdown: body });
    t.store.createDocument(actor, reference, { title, markdown: "Different" });
    const gone = t.store.createDocument(actor, reference, { title: "Deleted document", markdown: "Gone" });
    t.store.deleteDocument(actor, reference, { id: gone.document.id, baseRevision: 1 });
    t.store.updateRequest(actor, reference, { id: request.id, baseRevision: 1, status: "done", result: "Looks good ✓" });
    t.store.createRequest(actor, reference, { title: "🍐", to: "Sam" });
    const before = t.store.getIndex(actor.userId, reference);
    const download = () => t.fetch(BASE + pathOf(reference) + "/archive", { method: "POST", headers: { cookie, origin: BASE } });
    const res = await download();
    expect(res.status).toBe(200);
    await (await download()).body!.cancel();
    expect(t.store.getIndex(actor.userId, reference)).toEqual(before);
    // Editing and deleting after the response starts must not change the copy being read.
    t.store.replaceDocument(actor, reference, { id: docId, baseRevision: 2, markdown: "Newer than this copy" });
    t.store.deleteImage(actor, reference, { id: picture.id, baseRevision: 2 });
    const zip = unzipSync(new Uint8Array(await res.arrayBuffer()));
    const read = (path: string) => strFromU8(zip[path]!);
    const meta = JSON.parse(read("manifest.json"));
    expect(meta).toMatchObject({
      format: "agentbrain-archive/1", reference, project: before.project, cursor: before.cursor, title: before.title, description: before.description,
      documents: [{ id: docId, revision: 2, description: "Start here" }, { title }, { title }],
      images: [{ title, id: picture.id, revision: 2, description: "Current version", width: 256, height: 200, mimeType: "image/png" }, { title }],
      requests: [
        { id: request.id, title: "🍐", to: "Editor", deliverTo: "Field notes", status: "done", revision: 2 },
        { title: "🍐", status: "open", resultPath: null },
      ],
    });
    expect(Object.keys(zip).sort()).toEqual([
      "documents/001-overview.md", "documents/002-con-txt.md", "documents/003-con-txt.md",
      "images/001-con-txt.png", "images/002-con-txt.png", "index.txt", "manifest.json",
      "requests/001-result.md", "requests/001.md", "requests/002.md",
    ]);
    expect(meta.documents.map((d: { path: string }) => read(d.path))).toEqual(["Second **version**", body, "Different"]);
    expect(Buffer.from(data).equals(zip[meta.images[0].path]!)).toBe(true);
    expect(zip[meta.images[1].path]).toEqual(tiny);
    expect(read(meta.requests[0].path)).toBe("Review **this**");
    expect(read(meta.requests[0].resultPath)).toBe("Looks good ✓");
    expect(read(meta.requests[1].path)).toBe("");
    const index = read("index.txt");
    for (const doc of meta.documents) expect(index).toContain(`${doc.path}   document:${doc.id}   `);
    expect(index).toContain(`image:${picture.id}`);
    for (const request of meta.requests) expect(index).toContain(`${request.path}   request:${request.id}   `);
    expect(index).toContain(`request:${request.id}#result`);
    expect(index).toContain(meta.requests[0].resultPath);
    expect(index).not.toContain("\u202e");
    const text = index + read("manifest.json");
    for (const image of before.images) expect(text).not.toContain(image.url.split("/i/")[1]!.split(".")[0]!);
    for (const hidden of [actor.userId, cookie, "private-client-id", removedImage.id, gone.document.id, "Newer than this copy"]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("requires a same-origin owner POST and never serves a closed task or an incorrect reference", async () => {
    const t = testInstance();
    const { brain, actor } = await seed(t);
    const path = pathOf(brain.reference);
    const cookie = await session(t);
    const post = (at: string, headers: Record<string, string>) => t.fetch(BASE + at + "/archive", { method: "POST", headers });
    const signedOut = await post(path, { origin: BASE });
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path));
    expect((await t.fetch(BASE + path + "/archive", { headers: { cookie } })).status).toBe(404);
    const other = t.store.upsertUser("another@example.com", "unused");
    const theirBrain = t.store.createBrain({ ...actor, userId: other }, { project: "Theirs" });
    const wrong = path.replace(brain.project.token, theirBrain.project.token);
    const denied = async (at: string, headers: Record<string, string>, status: number) => {
      const res = await post(at, { cookie, ...headers });
      expect(res.status).toBe(status);
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(res.headers.has("content-disposition")).toBe(false);
      expect(await res.text()).not.toContain("Second **version**");
    };
    await denied(pathOf(theirBrain.reference), { origin: BASE }, 403);
    await denied(wrong, { origin: BASE }, 404);
    await denied(path, { origin: "https://elsewhere.example" }, 403);
    await denied(path, { origin: "null" }, 403);
    await denied(path, { "sec-fetch-site": "same-site" }, 403);
    await denied(path, {}, 403);
    expect((await post(path, { cookie, "sec-fetch-site": "same-origin" })).status).toBe(200);
    t.store.closeBrain(actor, brain.reference, false);
    await denied(path, { origin: BASE }, 410);
    expect(await (await t.fetch(BASE + path, { headers: { cookie } })).text()).not.toContain("Download ZIP");
  });

  it("packages empty tasks and refuses oversized copies without a write", async () => {
    const t = testInstance();
    const { brain, userId, actor, docId } = await seed(t);
    const cookie = await session(t);
    const download = (ref: string) => t.fetch(BASE + pathOf(ref) + "/archive", { method: "POST", headers: { cookie, origin: BASE } });
    const empty = t.store.createBrain(actor, { project: "Empty" });
    const zip = unzipSync(new Uint8Array(await (await download(empty.reference)).arrayBuffer()));
    expect(Object.keys(zip).sort()).toEqual(["index.txt", "manifest.json"]);
    expect(() => checkArchiveSize(64 * 1024 * 1024, 1_000)).not.toThrow();
    expect(() => checkArchiveSize(0, 1_001)).toThrow(/1,000/);
    // Simulate the recorded size on a self-hosted instance with raised limits.
    t.sql.run("UPDATE documents SET bytes = ? WHERE id = ?", 64 * 1024 * 1024, docId);
    t.store.createRequest(actor, brain.reference, { title: "One more byte", to: "Editor", details: "x" });
    const before = t.store.getIndex(userId, brain.reference);
    const res = await download(brain.reference);
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.text()).toContain("64 MiB");
    expect(t.store.getIndex(userId, brain.reference)).toEqual(before);
  });

  it("lets an owner disconnect one sign-in without affecting other sign-ins, API keys or the website", async () => {
    const t = testInstance();
    const { userId, brain: { reference } } = await seed(t);
    const cookie = await session(t);
    const url = BASE + "/connections";
    const get = (path: string) => t.fetch(BASE + path, { headers: { ...HTML, cookie } });
    for (const path of ["/", "/keys"]) expect(await (await get(path)).text()).toContain('href="/connections"');
    expect(await (await get("/connections")).text()).toContain("No active sign-ins");
    const key = await t.apiKeys.create(userId, { name: "Keep this key", access: "read" });
    const one = await signIn(t.fetch, "Reader <script>", "brain:read");
    const first = t.oauth.listConnections(userId).items[0]!;
    const two = await signIn(t.fetch, "Reader", undefined, { clientId: one.clientId, redirect: "http://127.0.0.1:9999/callback" });
    const rotated = await t.oauth.refresh(one.clientId, one.refresh_token, null, null);
    const before = t.store.getIndex(userId, reference);
    const res = await get("/connections");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("Reader &lt;script&gt;");
    expect(html).toContain("Read projects, tasks, documents, images, requests and history");
    expect(html).toContain("edit or delete documents and images");
    expect(html).toContain("Close tasks and permanently delete their content");
    expect(html).toContain('action="/connections"');
    expect(html).toContain(`name="connection" value="${first.id}"`);
    expect(html).not.toContain("<script>");
    const hashes = t.sql.all<{ token_hash: string }>("SELECT token_hash FROM oauth_tokens");
    for (const secret of [one.access_token, one.refresh_token, rotated.access_token, rotated.refresh_token, two.refresh_token,
      key.key, cookie, reference, ...hashes.map((r) => r.token_hash)]) expect(html).not.toContain(secret);
    expect(t.oauth.listConnections(userId).items).toHaveLength(2);
    const disconnect = () => t.fetch(url, { method: "POST", headers: { cookie, origin: BASE }, body: new URLSearchParams({ connection: first.id }) });
    const response = await disconnect();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/connections?disconnected=1");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect((await disconnect()).status).toBe(404);
    for (const token of [one.access_token, rotated.access_token]) {
      expect((await t.fetch(BASE + "/mcp", { method: "POST", headers: { authorization: "Bearer " + token }, body: "{}" })).status).toBe(401);
    }
    await expect(t.oauth.refresh(one.clientId, rotated.refresh_token, null, null)).rejects.toMatchObject({ error: "invalid_grant" });
    expect(await t.oauth.verifyAccessToken(two.access_token)).toBeDefined();
    expect(await t.apiKeys.verify(key.key)).toBeDefined();
    expect(t.oauth.listConnections(userId).items).toHaveLength(1);
    expect(await (await get("/connections")).text()).not.toContain(first.id);
    expect(t.store.getIndex(userId, reference)).toEqual(before);
  });

  it("checks sign-in, origin and ownership and refuses stale or ambiguous disconnects", async () => {
    const t = testInstance();
    const userId = await ready(t);
    const cookie = await session(t);
    const here = await signIn(t.fetch, "Current");
    const elsewhere = await signIn(t.fetch, "Another owner");
    const other = t.store.upsertUser("other@example.test", "unused");
    t.sql.run("UPDATE oauth_tokens SET user_id = ? WHERE client_id = ?", other, elsewhere.clientId);
    const url = BASE + "/connections";
    const id = t.oauth.listConnections(userId).items[0]!.id;
    const otherId = t.oauth.listConnections(other).items[0]!.id;
    const post = (value: string, headers: Record<string, string>, duplicate = false) => {
      const body = new URLSearchParams({ connection: value });
      if (duplicate) body.append("connection", id);
      return t.fetch(url, { method: "POST", headers, body });
    };
    for (const res of [await t.fetch(url), await post(id, { origin: BASE })]) {
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/login?next=%2Fconnections");
    }
    const body = await (await t.fetch(url, { headers: { cookie } })).text();
    expect(body).not.toContain("Another owner");
    expect(body).not.toContain(otherId);
    const invalid: Record<string, string>[] = [{ cookie }, { cookie, origin: "null" }, { cookie, origin: "https://other.example" }];
    for (const headers of invalid) {
      expect((await post(id, headers)).status).toBe(403);
    }
    const headers = { cookie, origin: BASE };
    expect((await post(id, headers, true)).status).toBe(400);
    expect((await post(otherId, headers)).status).toBe(404);
    expect(await t.oauth.verifyAccessToken(elsewhere.access_token)).toBeDefined();
    expect(await t.oauth.verifyAccessToken(here.access_token)).toBeDefined();
    await t.oauth.revoke(here.clientId, here.access_token);
    const fresh = await signIn(t.fetch, "Reconnected", undefined, { clientId: here.clientId, redirect: "http://127.0.0.1:9999/callback" });
    expect((await post(id, headers)).status).toBe(404);
    expect(await t.oauth.verifyAccessToken(fresh.access_token)).toBeDefined();
  });

  it("lists each active grant once and keeps live permissions visible across a narrower refresh", async () => {
    let now = Date.parse("2026-12-01T12:00:00Z");
    const t = testInstance({}, { now: () => now });
    const userId = await ready(t);
    const website = () => t.oauth.listConnections(userId).items;
    const grant = await signIn(t.fetch, "Desktop");
    const first = website()[0]!;
    expect(first.scopes).toEqual(["brain:read", "brain:write", "brain:close"]);
    expect(first.expiresAt).toBe("2026-12-31T12:00:00.000Z");
    now += 30_000;
    await t.oauth.refresh(grant.clientId, grant.refresh_token, "brain:read", null);
    expect(website()).toEqual([{ ...first, expiresAt: "2026-12-31T12:00:30.000Z" }]);
    now += 60 * 60_000;
    expect(website()[0]!.scopes).toEqual(["brain:read"]);
    now += 31 * 86_400_000;
    expect(website()).toEqual([]);
    expect(t.oauth.disconnect(userId, first.id)).toBe(false);
  });

  it("paginates sign-ins with identical expiry and omits private client URLs and credential data", async () => {
    const t = testInstance();
    const user = await ready(t);
    const cookie = await session(t);
    const client = "https://tools.example.test/hidden/client.json?q=private";
    const expires = Date.now() + 7_200_000;
    t.sql.run("INSERT INTO oauth_clients VALUES (?, ?, ?, ?)", client, "hidden-secret", JSON.stringify({
      client_name: "Reader", redirect_uris: ["https://tools.example.test/hidden/callback"],
    }), Date.now());
    for (let i = 1; i <= 25; i++) {
      t.sql.run(`INSERT INTO oauth_tokens (token_hash, kind, family_id, client_id, user_id, scopes, resource, expires_at)
                 VALUES (?, 'access', ?, ?, ?, 'brain:read', ?, ?)`,
        "hidden-test-" + i, String(i).padStart(26, "0"), client, user, BASE + "/mcp", expires);
    }
    const first = t.oauth.listConnections(user);
    const second = t.oauth.listConnections(user, 2);
    expect(first.items).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    expect(second.hasMore).toBe(false);
    expect(new Set([...first.items, ...second.items].map((x) => x.id)).size).toBe(25);
    for (const page of [1, 2]) {
      const res = await t.fetch(BASE + "/connections?page=" + page, { headers: { cookie } });
      const html = await res.text();
      expect(html.match(/name="connection"/g)).toHaveLength(page === 1 ? 20 : 5);
      expect(html).toContain(page === 1 ? "Next page" : "Previous page");
      expect(html).toContain("tools.example.test");
      expect(html).not.toMatch(/hidden-secret|hidden-test|hidden\/client|q=private|hidden\/callback/);
    }
  });

  it("links to public, script-free release notes without exposing signed-in account data", async () => {
    const t = testInstance();
    const { brain } = await seed(t);
    const cookie = await session(t);
    const get = (path: string, headers: Record<string, string> = {}) => t.fetch(BASE + path, { headers: { ...HTML, ...headers } });
    for (const [path, headers] of [["/", {}], ["/login", {}], ["/", { cookie }], [pathOf(brain.reference), { cookie }]] as const) {
      expect(await (await get(path, headers)).text()).toContain('href="/whats-new"');
    }
    const publicPage = await get("/whats-new");
    expect(publicPage.status).toBe(200);
    expect(publicPage.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(publicPage.headers.get("vary")).toContain("Cookie");
    const etag = publicPage.headers.get("etag")!;
    expect((await get("/whats-new", { "if-none-match": etag })).status).toBe(304);
    const ownerPage = await get("/whats-new", { cookie, "if-none-match": etag });
    expect(ownerPage.status).toBe(200);
    const anonymous = await publicPage.text();
    const signedIn = await ownerPage.text();
    expect(anonymous).toContain('href="/login"');
    expect(anonymous).not.toContain('action="/logout"');
    expect(signedIn).toContain('action="/logout"');
    for (const body of [anonymous, signedIn]) {
      expect(body).toContain("<h1>What’s new</h1>");
      expect(body).toContain("Compare document revisions");
      expect(body).toContain("Download ZIP");
      expect(body).toContain("Search");
      expect(body).toContain('id="compare-revisions"');
      expect(body).toContain('href="/whats-new#compare-revisions"');
      expect(body).not.toMatch(/<script|AFX Markets|Fix the export|Second \*\*version/i);
      for (const hidden of [brain.reference, cookie, OWNER.email]) expect(body).not.toContain(hidden);
    }
    expect(anonymous.split("<main")[1]).toBe(signedIn.split("<main")[1]);
    expect((await t.fetch(BASE + "/")).headers.get("content-type")).toContain("text/plain");
  });

  it("filters release notes using ordinary links and ignores unknown filter values", async () => {
    const t = testInstance();
    const read = async (query: string) => (await t.fetch(BASE + "/whats-new" + query)).text();
    const all = await read("");
    const filters = ["new", "improved", "fixed"];
    for (const type of filters) {
      const path = "?type=" + type;
      expect(all).toContain(`href="/whats-new${path}"`);
      const filtered = await read(path);
      expect(filtered).toContain(`href="/whats-new${path}" aria-current="page"`);
      const types = [...filtered.matchAll(/<article [^>]*data-type="([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(types)).toEqual(new Set([type]));
    }
    for (const value of ["unknown", "constructor", "__proto__", "%3Cscript%3E"]) expect(await read("?type=" + value)).toBe(all);
  });

  it("searches only public release notes with and without an owner session", async () => {
    const t = testInstance();
    const { brain } = await seed(t);
    const cookie = await session(t);
    const accountSearch = vi.spyOn(t.store, "search");
    for (const q of ["AFX Markets", "revision"]) {
      const url = BASE + "/whats-new?q=" + encodeURIComponent(q);
      const anon = await (await t.fetch(url)).text();
      const signed = await (await t.fetch(url, { headers: { cookie } })).text();
      expect(anon.split("<main")[1]).toEqual(signed.split("<main")[1]);
      expect(signed).toContain('action="/logout"');
      expect(anon).not.toContain('action="/logout"');
      if (q === "AFX Markets") expect(signed).toContain("No matching updates");
      else expect(signed).toContain('id="compare-revisions"');
      for (const hidden of [OWNER.email, cookie, brain.reference, "Fix the export", "Why exports fail"]) {
        expect(signed).not.toContain(hidden);
      }
    }
    expect(accountSearch).not.toHaveBeenCalled();
  });

  it("serves the same public RSS feed to visitors and owners and revalidates without cookies", async () => {
    const t = testInstance();
    const { brain } = await seed(t);
    const cookie = await session(t);
    const url = BASE + "/whats-new.xml";
    const res = await t.fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const tag = res.headers.get("etag")!;
    expect(tag).toMatch(/^W\/"[0-9a-f]+"$/);
    const body = await res.text();
    const signed = await t.fetch(url + "?type=fixed", { headers: { cookie, "if-none-match": '"old"' } });
    expect(signed.status).toBe(200);
    expect(signed.headers.get("etag")).toBe(tag);
    expect(signed.headers.has("set-cookie")).toBe(false);
    expect(signed.headers.has("vary")).toBe(false);
    expect(signed.headers.has("speculation-rules")).toBe(false);
    expect(await signed.text()).toBe(body);
    for (const hidden of [brain.reference, "AFX Markets", "Fix the export", cookie, OWNER.email]) expect(body).not.toContain(hidden);
    const unchanged = await t.fetch(url, { headers: { "if-none-match": '"another", ' + tag } });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("etag")).toBe(tag);
    expect(await unchanged.text()).toBe("");
  });

  it("keeps the plain-text root for agents and shows a landing page to browsers", async () => {
    const t = testInstance();
    expect(await (await t.fetch(`${BASE}/`)).text()).toContain("This is an MCP server");
    const page = await t.fetch(`${BASE}/`, { headers: HTML });
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await page.text()).toContain('href="/login"');
  });

  it("sends signed-out visitors to the sign-in page and back afterwards", async () => {
    const t = testInstance();
    const { brain } = await seed(t);
    const res = await t.fetch(`${BASE}${pathOf(brain.reference)}`, { redirect: "manual" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/login?next=${encodeURIComponent(pathOf(brain.reference))}`);
    const signedIn = await login(t, { next: pathOf(brain.reference) });
    expect(signedIn.headers.get("location")).toBe(pathOf(brain.reference));
  });

  it("never redirects off-site after sign-in", async () => {
    const t = testInstance();
    await ready(t);
    for (const next of ["//evil.example", "https://evil.example", "/\\evil.example"]) {
      expect((await login(t, { next })).headers.get("location")).toBe("/");
    }
  });

  it("rejects wrong passwords, cross-site posts and repeated guessing", async () => {
    const t = testInstance();
    await ready(t);
    expect((await login(t, { password: "wrong password!" })).status).toBe(401);
    expect((await login(t, { email: "nobody@example.com" })).status).toBe(401);
    expect((await login(t, { origin: "https://evil.example" })).status).toBe(403);
    for (let i = 0; i < 10; i++) await login(t, { password: "nope nope nope", ip: "203.0.113.9" });
    expect((await login(t, { ip: "203.0.113.9" })).status).toBe(429);
    // Another address is unaffected.
    expect((await login(t, { ip: "203.0.113.10" })).status).toBe(303);
  });

  it("lists projects, tasks and documents for the signed-in owner", async () => {
    const t = testInstance();
    const { brain, docId } = await seed(t);
    const cookie = await session(t);
    const get = async (path: string) => {
      const res = await t.fetch(`${BASE}${path}`, { headers: { cookie, ...HTML } });
      expect(res.status).toBe(200);
      return res.text();
    };
    const home = await get("/");
    expect(home).toContain("AFX Markets");
    expect(home).toContain(`/projects/${brain.project.token}`);
    const project = await get(`/projects/${brain.project.token}`);
    expect(project).toContain("Fix the export");
    expect(project).toContain(pathOf(brain.reference));
    const brainHtml = await get(pathOf(brain.reference));
    expect(brainHtml).toContain(brain.reference);
    expect(brainHtml).toContain(`${pathOf(brain.reference)}/documents/${docId}`);
    expect(brainHtml).toContain("Claude Code");
    const doc = await get(`${pathOf(brain.reference)}/documents/${docId}`);
    expect(doc).toContain("<strong>version</strong>");
    expect(doc).toContain("Revision 2");
    expect(doc).toContain("rewrite");
  });

  it("pages through task activity in both directions, even when new changes arrive between reads", async () => {
    const t = testInstance({}, { now: () => 1_800_000_000_000 });
    const { actor, brain: { reference }, docId } = await seed(t);
    const cookie = await session(t);
    const path = pathOf(reference);
    const get = async (url: string) => {
      const res = await t.fetch(BASE + url, { headers: { cookie } });
      expect(res.status).toBe(200);
      if (url !== path) expect(res.headers.get("cache-control")).toBe("private, no-store");
      return res.text();
    };
    const read = (html: string) => Array.from(html.matchAll(/id="change-(\d+)"/g), (m) => Number(m[1]));
    const follow = (html: string, label: string) => {
      const href = html.match(new RegExp('href="([^"]+)">' + label + "</a>"))?.[1];
      expect(href).toBeTruthy();
      return get(href!.replaceAll("&amp;", "&"));
    };
    for (let i = 0; i < 23; i++) {
      t.store.updateBrain(actor, reference, { description: String(i) });
      t.store.replaceDocument(actor, reference, { id: docId, baseRevision: i + 2, markdown: "Edit " + i });
    }
    const task = await get(path);
    expect(task).toContain('href="' + path + '/activity"');
    const recent = task.match(/<ul class="activity">([\s\S]+?)<\/ul>/)?.[1];
    expect(recent?.match(/<li>/g)).toHaveLength(20);
    const first = await get(path + "/activity");
    expect(read(first)).toHaveLength(20);
    expect(first).not.toContain("Newer changes");
    const docs = await follow(first, "Documents");
    expect(read(docs)).toHaveLength(20);
    t.store.replaceDocument(actor, reference, { id: docId, baseRevision: 25, markdown: "Another edit" });
    const before = t.store.getIndex(actor.userId, reference);
    const second = await follow(first, "Older changes");
    const third = await follow(second, "Older changes");
    expect(third).not.toContain("Older changes");
    const ids = Array.from({ length: 49 }, (_, i) => 49 - i);
    expect([...read(first), ...read(second), ...read(third)]).toEqual(ids);
    expect(read(await follow(third, "Newer changes"))).toEqual(read(second));
    expect(read(await follow(second, "Newer changes"))).toEqual(read(first));
    const olderDocs = await follow(docs, "Older changes");
    expect([...read(docs), ...read(olderDocs)]).toEqual(ids.filter((id) => id === 2 || (id > 1 && id % 2 === 1)));
    expect(read(await follow(olderDocs, "Newer changes"))).toEqual(read(docs));
    expect(read(await follow(olderDocs, "Latest activity"))[0]).toBe(50);
    expect(read(await follow(docs, "Task details"))).toEqual(ids.filter((id) => id > 2 && id % 2 === 0).slice(0, 20));
    expect(t.store.getIndex(actor.userId, reference)).toEqual(before);
  });

  it("links the exact saved change and comparison, hiding old and deleted content in task activity", async () => {
    const t = testInstance({ LIMIT_REVISIONS_PER_DOCUMENT: "2" });
    const { actor, brain: { reference }, docId: id } = await seed(t);
    const cookie = await session(t);
    const path = pathOf(reference);
    const activity = path + "/activity";
    const doc = path + "/documents/" + id;
    const get = async (url: string) => (await t.fetch(BASE + url, { headers: { cookie } })).text();
    const author = { ...actor, clientName: "Tess <editor>", clientId: "https://private.invalid/metadata" };
    t.store.renameDocument(author, reference, { id, baseRevision: 2, title: "Notes & plans", summary: "<script>new name</script>" });
    const before = await get(activity + "?type=document");
    for (const html of [await get(path), before]) {
      expect(html).toContain(doc + '?revision=2"');
      expect(html).toContain("Overview");
      expect(html).toContain(doc + '?revision=3"');
      expect(html).toContain("Notes &amp; plans");
      expect(html).toContain("Tess &lt;editor&gt;");
      expect(html).not.toContain(doc + "?revision=1");
      expect(html).not.toContain("private.invalid");
    }
    expect(before).toContain("Revision 1 is no longer available");
    expect(before).toContain("rewrite");
    expect(before).toContain("&lt;script&gt;new name&lt;/script&gt;");
    expect(before).toContain(doc + "/compare?from=2&amp;to=3");
    expect(before).not.toMatch(/compare\?from=1|Second \*\*version|<script>/);
    const image = t.store.createImage(author, reference, { title: "Lake sketch", data: testPicture() }).image;
    const images = await get(activity + "?type=image");
    expect(images).toContain(path + "/images/" + image.id);
    expect(images).toContain("Lake sketch");
    expect(images).not.toMatch(/\/i\/|new name|Overview/);
    const { request } = t.store.createRequest(author, reference, { title: "Check & approve", to: "Fran <reviewer>", details: "confidential request" });
    t.store.updateRequest(actor, reference, { id: request.id, baseRevision: 1, status: "done", result: "confidential result" });
    const requests = await get(activity + "?type=request");
    expect(requests).toContain("Check &amp; approve");
    expect(requests).toContain("Fran &lt;reviewer&gt;");
    expect(requests).toContain("now done");
    expect(requests).not.toMatch(/confidential|private.invalid|Lake sketch|Overview/);
    t.store.deleteImage(author, reference, { id: image.id, baseRevision: 1 });
    t.store.deleteDocument(author, reference, { id, baseRevision: 3 });
    for (const html of [await get(path), await get(activity)]) {
      expect(html).toContain("Deleted a document");
      expect(html).toContain("Deleted an image");
      expect(html).not.toMatch(/new name|rewrite|Lake sketch|Notes &amp; plans|Overview|private.invalid/);
      expect(html).not.toContain(doc);
      expect(html).not.toContain(path + "/images/" + image.id);
    }
  });

  it("keeps every request target on the task while bounding inline Markdown and looking up the task once", async () => {
    const t = testInstance({}, { now: () => 1_800_000_000_000 });
    const { actor, brain: { reference } } = await seed(t);
    const path = pathOf(reference);
    const cookie = await session(t);
    const get = (suffix = "") => t.fetch(BASE + path + suffix, { headers: { cookie } });
    const create = (title: string, details: string) =>
      t.store.createRequest(actor, reference, { to: "Readers", title, details }).request;
    const first = create("Check tide", "Review **all** stations.");
    t.store.updateRequest(actor, reference, { id: first.id, baseRevision: 1, status: "accepted" });
    const long = Array.from({ length: 10 }, (_, n) => create("Survey " + n, "🌊".repeat(4000)));
    const last = create("Return readings", "Original findings");
    t.store.updateRequest(actor, reference, { id: last.id, baseRevision: 1, status: "done", result: "Full **report**" });
    const before = t.store.getIndex(actor.userId, reference);
    const reads = vi.spyOn(t.sql, "all");
    const res = await get();
    const html = await res.text();
    const statements = reads.mock.calls.map(([q]) => q);
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    reads.mockRestore();
    expect(res.status).toBe(200);
    expect(statements.filter(q => q.includes("FROM brains b"))).toHaveLength(1);
    expect(statements.filter(q => q.includes("FROM requests r") || q.includes("FROM requests WHERE"))).toHaveLength(1);
    const source = rows.map(r => String(r.details ?? "") + String(r.result ?? "")).join("");
    expect(Buffer.byteLength(source)).toBeLessThanOrEqual(64 * 1024);
    expect(html).toContain("Review <strong>all</strong> stations.");
    expect(html).not.toMatch(/Original findings|Full <strong>report/);
    const cards = Array.from(html.matchAll(/id="request-([^"]+)"/g), m => m[1]);
    const order = [first, ...long.reverse(), last].map(r => r.id);
    expect(cards).toEqual(order);
    for (const id of order) expect(html).toContain(`href="${path}/requests/${id}"`);
    const page = await (await get("/requests/" + last.id)).text();
    expect(page).toContain("Original findings");
    expect(page).toContain("Full <strong>report</strong>");
    expect(page).toContain(`href="${path}#request-${last.id}"`);
    expect(page).not.toMatch(/Check tide|🌊/);
    expect(t.store.getIndex(actor.userId, reference)).toEqual(before);
  });

  it("reads only the selected request, including current Markdown, attribution and result", async () => {
    const t = testInstance({}, { now: () => 1_800_000_000_000 });
    const { actor, brain: { reference } } = await seed(t);
    const path = pathOf(reference);
    const cookie = await session(t);
    const image = t.store.createImage(actor, reference, { title: "Chart", data: testPicture().slice(0, 128) }).image;
    const { request: { id } } = t.store.createRequest(actor, reference, {
      to: "Water team", title: "Read <Gauge>", deliverTo: "https://example.org/review",
    });
    t.store.createRequest(actor, reference, { to: "Archives", title: "Unrelated", details: "Other work" });
    const get = () => t.fetch(BASE + path + "/requests/" + id, { headers: { cookie } });
    const empty = await (await get()).text();
    expect(empty).toContain("No details supplied");
    expect(empty).not.toMatch(/Updated by|>Result<|Unrelated/);
    const reviewer = { ...actor, clientName: "Lee & Co" };
    t.store.updateRequest(reviewer, reference, {
      id, baseRevision: 1, to: "New <team>", status: "done", result: "**Success**",
      details: "## Check tide\n\n![Tide](image:" + image.id + ")\n\n<script>example()</script>",
    });
    const reads = vi.spyOn(t.sql, "all");
    const res = await get();
    const queries = reads.mock.calls.map(([q]) => q).filter(q => q.includes("FROM requests"));
    reads.mockRestore();
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("WHERE brain_id = ? AND id = ?");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const html = await res.text();
    for (const part of ["Read &lt;Gauge&gt;", "New &lt;team&gt;", "Revision 2", "Asked by <bdi>Claude Code",
      "Updated by <bdi>Lee &amp; Co", 'href="https://example.org/review"', "Check tide", "<strong>Success</strong>",
      'src="' + path + "/images/" + image.id + '/raw"', 'href="' + path + "#request-" + id + '"']) expect(html).toContain(part);
    expect(html).not.toMatch(/<script>|Water team|Unrelated|Other work/);
    const overview = await (await t.fetch(BASE + path, { headers: { cookie } })).text();
    expect(overview).toContain("<strong>Success</strong>");
    expect(overview).toContain("<summary>Details</summary>");
    t.store.updateRequest(reviewer, reference, { id, baseRevision: 2, status: "open" });
    const reopened = await (await get()).text();
    expect(reopened).toContain("Revision 3");
    expect(reopened).not.toMatch(/Success|>Result</);
  });

  it("checks the account and task on each request read, including closed tasks and expired sign-ins", async () => {
    let now = Date.now();
    const t = testInstance({}, { now: () => now });
    const { actor, brain } = await seed(t);
    const { request } = t.store.createRequest(actor, brain.reference, { to: "Fran", title: "Private tides", details: "High water" });
    const another = t.store.createBrain(actor, { project: brain.project.name, title: "Another" });
    const other = { userId: t.store.upsertUser("another@example.org", "unused"), clientId: "c2" };
    const theirs = t.store.createBrain(other, { project: "Private coast", title: "Private map" });
    const hidden = t.store.createRequest(other, theirs.reference, { to: "Jo", title: "Private chart" }).request;
    const path = pathOf(brain.reference) + "/requests/" + request.id;
    const cookie = await session(t);
    const get = (target: string) => t.fetch(BASE + target, { headers: { cookie, ...HTML }, redirect: "manual" });
    for (const [target, status] of [
      [pathOf(another.reference) + "/requests/" + request.id, 404],
      [pathOf(theirs.reference) + "/requests/" + hidden.id, 403],
      [pathOf(brain.reference) + "/requests/" + hidden.id, 404],
    ] as const) {
      const denied = await get(target);
      expect(denied.status).toBe(status);
      expect(await denied.text()).not.toMatch(/Private (chart|tides|coast|map)|High water/);
    }
    now += 8 * 24 * 60 * 60 * 1000;
    const expired = await get(path);
    expect(expired.status).toBe(303);
    expect(expired.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path));
    expect((await login(t, { next: path })).headers.get("location")).toBe(path);
    t.store.closeBrain(actor, brain.reference, false);
    const closed = await t.fetch(BASE + path, { headers: { cookie: await session(t), ...HTML } });
    expect(closed.status).toBe(410);
    expect(closed.headers.get("cache-control")).toBe("private, no-store");
    expect(await closed.text()).not.toMatch(/Private tides|High water|Fran/);
  });

  it("links each activity entry to its request without attributing a later edit to the original author", async () => {
    const t = testInstance();
    const { brain: { reference }, actor } = await seed(t);
    const path = pathOf(reference);
    const cookie = await session(t);
    const read = async (suffix = "") => (await t.fetch(BASE + path + suffix, { headers: { cookie } })).text();
    const history = "/activity?type=request";
    const { request } = t.store.createRequest(actor, reference, { title: "Sort samples", to: "Beth", details: "Private notes" });
    const target = `${path}#request-${request.id}`;
    for (const html of [await read(), await read(history)]) {
      expect(html).toContain("Asked “Sort samples” of Beth");
    }
    const next = { ...actor, clientName: "Harvest editor" };
    t.store.updateRequest(next, reference, {
      id: request.id, baseRevision: 1, title: "Write <results>", to: "Dara & team", status: "accepted",
    });
    for (const html of [await read(), await read(history)]) {
      expect(html).not.toContain("Asked “Write &lt;results&gt;” of Dara");
      expect(html).toContain("Created request · Revision 1");
      expect(html).toContain("Updated request · Revision 2");
      expect(html).toContain("Harvest editor");
      expect(html).toContain("Claude Code");
      expect(html).toContain("Current request");
      expect(html).toContain("Write &lt;results&gt;");
      expect(html).toContain("Dara &amp; team");
      expect(html).toContain("now in progress");
      expect(html).not.toMatch(/<results>|Beth|Sort samples/);
      expect(html.split(`href="${target}"`).length - 1).toBe(2);
    }
    t.store.updateRequest(next, reference, { id: request.id, baseRevision: 2, status: "done", result: "Private report" });
    const done = await read(history);
    expect(done).not.toMatch(/Private notes|Private report/);
    expect(done).toContain("now done");
    expect(done).toContain("Updated request · Revision 3");
    const card = await read();
    expect(card).toContain(`id="request-${request.id}"`);
    expect(card).toContain("Private report");
    t.store.updateRequest(next, reference, { id: request.id, baseRevision: 3, status: "open" });
    const reopened = await read(history);
    expect(reopened).toContain("now open");
    expect(reopened.split(`href="${target}"`).length - 1).toBe(4);
    expect(reopened).not.toMatch(/Private notes|Private report|now done/);
    expect(await read()).not.toContain("Private report");
  });

  it("keeps task activity private and handles pruned, empty, invalid and closed views", async () => {
    const t = testInstance({ LIMIT_EVENTS_PER_BRAIN: "2" });
    const { actor, brain } = await seed(t);
    const cookie = await session(t);
    const path = pathOf(brain.reference) + "/activity";
    const get = (url: string) => t.fetch(BASE + url, { headers: { cookie } });
    const back = path + "?type=document&before=3";
    const res = await t.fetch(BASE + back, { redirect: "manual" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login?next=" + encodeURIComponent(back));
    expect(await (await get(back)).text()).toContain("Overview");
    t.store.updateBrain(actor, brain.reference, { description: "Later" });
    const stale = await (await get(back)).text();
    expect(stale).toContain("Older activity has been removed");
    expect(stale).toContain("Latest activity");
    expect(stale).not.toMatch(/Overview|Older changes/);
    expect(await (await get(path + "?type=image")).text()).toContain("No matching changes");
    for (const args of ["before=0", "before=-1", "before=2&after=3", "before=2&before=3", "after=1.0",
      "after=9007199254740992", "after=", "type=", "type=image&type=document", "type=__proto__", "type=private.invalid"]) {
      const error = await get(path + "?" + args);
      expect(error.status, args).toBe(400);
      expect(await error.text()).not.toMatch(/Overview|rewrite|private.invalid/);
    }
    const userId = t.store.upsertUser("other@example.org", "unused");
    const theirs = t.store.createBrain({ userId, clientId: "unknown" }, { project: "Hidden project", title: "Hidden task" });
    const denied = await get(pathOf(theirs.reference) + "/activity");
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toMatch(/Hidden project|Hidden task/);
    expect((await get(path.replace(brain.project.token, theirs.project.token))).status).toBe(404);
    for (const url of ["/whats-new", "/whats-new.xml"]) {
      expect(await (await get(url)).text()).not.toMatch(/Fix the export|AFX Markets|Overview|Hidden task/);
    }
    t.store.closeBrain(actor, brain.reference, false);
    const closed = await (await get(path)).text();
    expect(closed).toContain("This task was closed");
    expect(closed).not.toMatch(/Overview|rewrite|Claude Code|change-3/);
  });

  it("offers stable comparisons from current and older revisions without changing the task", async () => {
    const t = testInstance();
    const { actor, brain: { reference }, docId } = await seed(t);
    const cookie = await session(t);
    const base = pathOf(reference) + "/documents/" + docId;
    const get = (suffix = "") => t.fetch(BASE + base + suffix, { headers: { cookie } });
    const first = await (await get()).text();
    expect(first).toContain(`href="${base}/compare?from=1&amp;to=2"`);
    expect(first).toContain("Compare revisions");
    t.store.renameDocument({ ...actor, clientName: "Sam <editor>" }, reference, {
      id: docId, baseRevision: 2, title: "<Next> & final", description: "Read <this>", summary: "Add context",
    });
    const before = t.store.getIndex(actor.userId, reference);
    expect(await (await get()).text()).toContain(`href="${base}/compare?from=2&amp;to=3"`);
    const old = await (await get("?revision=1")).text();
    expect(old).toContain("Start here");
    for (const query of ["?revision=1&revision=2", "?revision=bad", "?revision=2.0", "?revision=0"]) {
      const invalid = await get(query);
      expect(invalid.status).toBe(400);
      expect(await invalid.text()).not.toContain("Second **version**");
    }
    expect(old).toContain(`href="${base}/compare?from=1&amp;to=3"`);
    const res = await get("/compare?from=1&to=2");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("1 line added");
    expect(html).toContain("16 lines removed");
    expect(html).toContain("Second **version**");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toMatch(/<script|href="javascript:|href="https:\/\/example.com|<strong>version/);
    expect(html).not.toContain("Read &lt;this&gt;");
    for (const n of [1, 2]) expect(html).toContain(`href="${base}?revision=${n}"`);
    const rename = await (await get("/compare?from=2&to=3")).text();
    for (const phrase of ["Title", "Overview", "&lt;Next&gt; &amp; final", "Description", "Start here", "Read &lt;this&gt;",
      "Sam &lt;editor&gt;", "Add context", "No changes to the Markdown source."]) expect(rename).toContain(phrase);
    expect(rename).not.toMatch(/<Next>|<this>|<editor>/);
    expect(t.store.getIndex(actor.userId, reference)).toEqual(before);
    expect(t.store.readRevision(actor.userId, reference, docId, 2)).toEqual({
      id: docId, revision: 2, title: "Overview", description: "Start here", markdown: "Second **version**",
    });
    t.store.restoreDocument({ ...actor, clientName: "Rae <editor>" }, reference, {
      id: docId, sourceRevision: 1, baseRevision: 3, summary: "Bring back <Overview>",
    });
    const history = await (await get()).text();
    expect(history).toContain("Restored revision 1. Bring back &lt;Overview&gt;");
    expect(history).toContain("Rae &lt;editor&gt;");
    expect(history).toContain(`href="${base}/compare?from=3&amp;to=4"`);
    const restored = await (await get("/compare?from=1&to=4")).text();
    expect(restored).toContain("No changes to the Markdown source.");
    expect(restored).toContain("Restored revision 1. Bring back &lt;Overview&gt;");
    expect(restored).not.toContain("<Overview>");
  });

  it("requires a valid pair and the same account, task and document for both revisions", async () => {
    const t = testInstance({ LIMIT_REVISIONS_PER_DOCUMENT: "2" });
    const { actor, brain, docId } = await seed(t);
    const { reference } = brain;
    const cookie = await session(t);
    const base = pathOf(reference) + "/documents/" + docId;
    const pair = base + "/compare?from=1&to=2";
    const get = (path: string) => t.fetch(BASE + path, { headers: { cookie } });
    const unauthenticated = await t.fetch(BASE + pair, { redirect: "manual" });
    expect(unauthenticated.status).toBe(303);
    expect(unauthenticated.headers.get("location")).toBe("/login?next=" + encodeURIComponent(pair));
    for (const args of ["", "to=2", "from=1", "from=1&from=1&to=2", "from=01&to=2", "from=-1&to=2",
      "from=1&to=2e0", "from=1&to=9007199254740992", "from=2&to=2", "from=2&to=1"]) {
      const res = await get(base + "/compare?" + args);
      expect(res.status, args).toBe(400);
      const body = await res.text();
      expect(body).toContain('name="from"');
      expect(body).not.toContain("Second **version**");
    }
    const other = t.store.upsertUser("someone-else@example.com", "unused");
    const theirs = t.store.createBrain({ userId: other, clientId: "c2" }, { project: "Secret" });
    const hidden = async (path: string, status: number) => {
      const res = await get(path);
      expect(res.status).toBe(status);
      expect(await res.text()).not.toMatch(/Secret|Second \*\*version|alert\(1\)/);
    };
    await hidden(pair.replace(pathOf(reference), pathOf(theirs.reference)), 403);
    await hidden(pair.replace(brain.project.token, theirs.project.token), 404);
    await hidden(base + "/compare?from=1&to=3", 404);
    const single = t.store.createDocument(actor, reference, { title: "First draft", markdown: "" }).document.id;
    expect(await (await get(base.replace(docId, single))).text()).not.toContain("Compare revisions");
    await hidden(pair.replace(docId, single), 404);
    t.store.replaceDocument(actor, reference, { id: docId, baseRevision: 2, markdown: "Third" });
    await hidden(pair, 404);
    t.store.deleteDocument(actor, reference, { id: docId, baseRevision: 3 });
    await hidden(base + "/compare?from=2&to=3", 404);
    t.store.closeBrain(actor, reference, false);
    expect(await (await get(pair)).text()).toContain("This task was closed");
  });

  it("checks retained byte sizes and line limits and offers links for an oversized comparison", async () => {
    const t = testInstance({ LIMIT_DOCUMENT_BYTES: "200000" });
    const { actor, brain: { reference }, docId: id } = await seed(t);
    const cookie = await session(t);
    const base = pathOf(reference) + "/documents/" + id;
    const long = "𐍈\0".repeat(27_000);
    t.store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: long });
    t.store.replaceDocument(actor, reference, { id, baseRevision: 3, markdown: "\n".repeat(2_000) });
    const history = t.store.documentHistory(actor.userId, reference, id);
    expect(history.revisions.map((r) => r.bytes).slice(0, 2)).toEqual([2_000, 135_000]);
    for (const [from, to] of [[2, 3], [3, 4], [1, 4]]) {
      const res = await t.fetch(`${BASE}${base}/compare?from=${from}&to=${to}`, { headers: { cookie } });
      expect(res.status).toBe(413);
      const page = await res.text();
      for (const n of [from, to]) expect(page).toContain(`href="${base}?revision=${n}"`);
      expect(page).toContain("too large");
      expect(page).not.toContain("𐍈");
      expect(page).not.toContain("Second **version**");
    }
  });

  it("marks related words in literal source while retaining context and special characters", async () => {
    const t = testInstance();
    const { actor, brain: { reference }, docId: id } = await seed(t);
    const cookie = await session(t);
    const draft = (word: string, kg: number) => [
      "Welcome", "Visit <" + word + "> & collect " + kg + " kg.  ", "Check", "Plan for " + word + "\0ok\t",
      "See notes", "Two " + word, "More " + word,
    ].join("\n");
    t.store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: draft("early", 10) });
    t.store.replaceDocument(actor, reference, { id, baseRevision: 3, markdown: draft("late", 12) });
    const pair = `${BASE}${pathOf(reference)}/documents/${id}/compare?from=3&to=4`;
    const res = await t.fetch(pair, { headers: { cookie } });
    expect(res.headers.get("cache-control")).toContain("no-store");
    const html = await res.text();
    expect(html).toContain('Visit &lt;<mark class="edit">early</mark>&gt; &amp; collect <mark class="edit">10</mark> kg.<mark>  </mark>');
    expect(html).toContain('Plan for <mark class="edit">late</mark><mark>␀</mark>ok<mark>\t</mark>');
    expect(html).toContain("Removed line 2");
    expect(html).toContain("Added line 2");
    expect(html).toContain("4 lines added");
    expect(html).toContain("4 lines removed");
    expect(html).toContain("Two early");
    expect(html).toContain("More late");
    expect(html).not.toMatch(/<early>|<late>|\0/);
  });

  it("shows trailing whitespace and embedded zeros in the compared source", async () => {
    const t = testInstance();
    const { actor, brain: { reference }, docId: id } = await seed(t);
    const cookie = await session(t);
    t.store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: "Second **version**  \n<test>\0ok\t" });
    const res = await t.fetch(`${BASE}${pathOf(reference)}/documents/${id}/compare?from=2&to=3`, { headers: { cookie } });
    const body = await res.text();
    expect(body).toContain("Second **version**<mark>  </mark>");
    expect(body).toContain("&lt;test&gt;<mark>␀</mark>ok<mark>\t</mark>");
    expect(body).not.toContain("\0");
  });

  it("renders an older revision with sanitised Markdown", async () => {
    const t = testInstance();
    const { brain, docId } = await seed(t);
    const cookie = await session(t);
    const res = await t.fetch(`${BASE}${pathOf(brain.reference)}/documents/${docId}?revision=1`, { headers: { cookie } });
    const html = await res.text();
    expect(html).toContain("You are viewing an older revision");
    expect(html).toContain("<table>");
    expect(html).toContain('style="text-align:right"');
    expect(html).toContain('<span class="hljs-keyword">const</span>');
    expect(html).toContain('<input type="checkbox" disabled checked>');
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('href="https://example.com"');
  });

  it("reads the revision query parameter alongside encoded and repeated keys", async () => {
    const t = testInstance();
    const { brain, docId } = await seed(t);
    const cookie = await session(t);
    const doc = `${BASE}${pathOf(brain.reference)}/documents/${docId}`;
    // General query-parsing guard: an encoded key containing "revision" is a different key, and
    // an unrelated encoded key must not stop the real one from being read.
    const decoy = await (await t.fetch(`${doc}?x%26revision=1`, { headers: { cookie } })).text();
    expect(decoy).not.toContain("You are viewing an older revision");
    const encoded = await (await t.fetch(`${doc}?a%3Db=c&revision=1`, { headers: { cookie } })).text();
    expect(encoded).toContain("You are viewing an older revision");
  });

  it("shows closed brains without content and hides other users' data", async () => {
    const t = testInstance();
    const { actor, brain, docId } = await seed(t);
    const cookie = await session(t);
    const otherId = t.store.upsertUser("other@example.com", await hashPassword("another long password"));
    const other = t.store.createBrain({ userId: otherId, clientId: "c2" }, { project: "Secret" });
    for (const path of [`/projects/${other.project.token}`, pathOf(other.reference)]) {
      const res = await t.fetch(`${BASE}${path}`, { headers: { cookie } });
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).toContain("belongs to another Agent Brain account");
      expect(body).not.toContain("Secret");
    }
    for (const path of ["/projects/nope", "/brains/a/b"]) {
      expect((await t.fetch(`${BASE}${path}`, { headers: { cookie } })).status).toBe(404);
    }
    expect(await (await t.fetch(`${BASE}/`, { headers: { cookie } })).text()).not.toContain("Secret");
    t.store.closeBrain(actor, brain.reference, false);
    const closed = await (await t.fetch(`${BASE}${pathOf(brain.reference)}/documents/${docId}`, { headers: { cookie } })).text();
    expect(closed).toContain("This task was closed");
    expect(closed).not.toContain("Second");
  });

  it("signs out and invalidates the session", async () => {
    const t = testInstance();
    await ready(t);
    const cookie = await session(t);
    const blocked = await t.fetch(`${BASE}/logout`, { method: "POST", headers: { cookie, origin: "https://evil.example" } });
    expect(blocked.status).toBe(403);
    const out = await t.fetch(`${BASE}/logout`, { method: "POST", headers: { cookie, origin: BASE }, redirect: "manual" });
    expect(out.status).toBe(303);
    // Hono validates __Host- cookie rules on delete as well as set; the clearing cookie must still be emitted.
    const cleared = out.headers.get("set-cookie")!;
    expect(cleared).toMatch(/^__Host-agentbrain_session=;/);
    expect(cleared).toMatch(/Max-Age=0/i);
    expect(cleared).toMatch(/Path=\//);
    expect(cleared).toMatch(/Secure/i);
    expect(cleared).not.toMatch(/Domain=/i);
    const after = await t.fetch(`${BASE}/projects/x`, { headers: { cookie }, redirect: "manual" });
    expect(after.status).toBe(303);
  });

  it("expires sessions after a week", async () => {
    let now = Date.now();
    const t = testInstance({}, { now: () => now });
    await ready(t);
    const cookie = await session(t);
    expect((await t.fetch(`${BASE}/`, { headers: { cookie, ...HTML } })).headers.get("content-type")).toContain("html");
    now += 8 * 24 * 60 * 60 * 1000;
    expect(await (await t.fetch(`${BASE}/`, { headers: { cookie, ...HTML } })).text()).toContain('href="/login"');
  });
});

describe("website caching", () => {
  it("returns unchanged document pages without parsing Markdown again, including saved drafts", async () => {
    const t = testInstance();
    const { brain, docId, actor } = await seed(t);
    const cookie = await session(t);
    const path = BASE + pathOf(brain.reference) + "/documents/" + docId;
    const get = (suffix: string, tag?: string) => t.fetch(path + suffix, {
      headers: { cookie, ...HTML, ...(tag ? { "if-none-match": tag } : {}) },
    });
    const render = vi.spyOn(markdownRenderer, "renderDocument");
    try {
      for (const suffix of ["", "?revision=1"]) {
        render.mockClear();
        const first = await get(suffix);
        const tag = first.headers.get("etag")!;
        expect(first.status).toBe(200);
        expect(render).toHaveBeenCalledTimes(1);
        const body = await first.text();
        expect(body).toContain(suffix ? "first" : "Second **version**");
        render.mockClear();
        t.store.createDocument(actor, brain.reference, { title: "Another", markdown: "Sibling" });
        for (const match of [tag, `W/"other", ${tag.slice(2)}`, "*"]) {
          const kept = await get(suffix, match);
          expect(kept.status).toBe(304);
          expect(await kept.text()).toBe("");
          expect(kept.headers.has("content-type")).toBe(false);
          expect(kept.headers.has("content-length")).toBe(false);
          for (const key of ["etag", "cache-control", "vary", "speculation-rules", "content-security-policy", "referrer-policy"]) {
            expect(kept.headers.get(key), key).toBe(first.headers.get(key));
          }
        }
        expect(render).not.toHaveBeenCalled();
        const miss = await get(suffix, '"unrelated"');
        expect(miss.status).toBe(200);
        expect(miss.headers.get("etag")).toBe(tag);
        expect(await miss.text()).toBe(body);
        expect(render).toHaveBeenCalledTimes(1);
      }
    } finally {
      render.mockRestore();
    }
  });

  it("refreshes a kept document after an edit, a rename, a history change or a server restart", async () => {
    const t = testInstance({}, { now: () => 1_800_000_000_000 });
    const { brain: { reference }, docId: id, actor } = await seed(t);
    const cookie = await session(t);
    const path = BASE + pathOf(reference) + "/documents/" + id;
    const headers = (tag: string) => ({ cookie, "if-none-match": tag });
    const get = (tag: string, suffix = "") => t.fetch(path + suffix, { headers: headers(tag) });
    const original = await get('"absent"');
    const currentTag = original.headers.get("etag")!;
    const old = await get(currentTag, "?revision=1");
    expect(old.status).toBe(200);
    let oldTag = old.headers.get("etag")!;
    expect(oldTag).not.toBe(currentTag);
    t.store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: "New text", summary: "Correct the draft" });
    const fresh = await get(currentTag);
    expect(fresh.status).toBe(200);
    expect(await fresh.text()).toContain("New text");
    const history = await get(oldTag, "?revision=1");
    expect(history.status).toBe(200);
    expect(await history.text()).toContain("Correct the draft");
    oldTag = history.headers.get("etag")!;
    t.store.renameDocument(actor, reference, { id, baseRevision: 3, title: "Renamed document" });
    const renamed = await get(oldTag, "?revision=1");
    expect(renamed.status).toBe(200);
    expect(await renamed.text()).toContain("Renamed document");
    t.store.updateBrain(actor, reference, { title: "New task title" });
    const task = await get(renamed.headers.get("etag")!, "?revision=1");
    expect(task.status).toBe(200);
    expect(await task.text()).toContain("New task title");
    const tag = task.headers.get("etag")!;
    const restarted = createInstance(t.sql, { PUBLIC_URL: BASE, OWNER_EMAIL: OWNER.email, OWNER_PASSWORD: OWNER.password },
      { now: () => 1_800_000_000_000 });
    await restarted.ready();
    const first = await restarted.app.fetch(new Request(path + "?revision=1", { headers: headers(tag) }));
    expect(first.status).toBe(200);
    expect(first.headers.get("etag")).not.toBe(tag);
  });

  it("checks current permissions and retained drafts before reusing a document", async () => {
    const t = testInstance({ LIMIT_REVISIONS_PER_DOCUMENT: "2" });
    const { brain: { reference }, docId: id, actor } = await seed(t);
    const cookie = await session(t);
    const path = (ref: string) => BASE + pathOf(ref) + "/documents/" + id;
    const first = await t.fetch(path(reference) + "?revision=1", { headers: { cookie } });
    const tag = first.headers.get("etag")!;
    const get = (url: string) => t.fetch(url, { headers: { cookie, "if-none-match": tag }, redirect: "manual" });
    const secondCookie = await session(t);
    await t.fetch(BASE + "/logout", { method: "POST", headers: { cookie: secondCookie, origin: BASE }, redirect: "manual" });
    const signedOut = await t.fetch(path(reference) + "?revision=1", {
      headers: { cookie: secondCookie, "if-none-match": tag }, redirect: "manual",
    });
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.has("etag")).toBe(false);
    t.sql.run("UPDATE users SET email = ? WHERE id = ?", "changed@example.test", actor.userId);
    const changed = await get(path(reference) + "?revision=1");
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(tag);
    t.sql.run("UPDATE users SET email = ? WHERE id = ?", OWNER.email, actor.userId);
    expect((await get(path(reference) + "?revision=1")).status).toBe(304);
    const foreign = t.store.upsertUser("other@example.test", "unused");
    const theirs = t.store.createBrain({ ...actor, userId: foreign }, { project: "Other" });
    expect((await get(path(theirs.reference))).status).toBe(403);
    expect((await get(path(reference) + "?revision=1&revision=1")).status).toBe(400);
    t.store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: "Third" });
    expect((await get(path(reference) + "?revision=1")).status).toBe(404);
    t.store.deleteDocument(actor, reference, { id, baseRevision: 3 });
    expect((await get(path(reference))).status).toBe(404);
    t.store.closeBrain(actor, reference, false);
    expect(await (await get(path(reference))).text()).toContain("This task was closed");
  });

  it("lets the browser keep pages privately and answers an unchanged page with 304", async () => {
    const t = testInstance();
    const { brain, docId } = await seed(t);
    const cookie = await session(t);
    for (const path of ["/", pathOf(brain.reference), `${pathOf(brain.reference)}/documents/${docId}`, "/keys"]) {
      const first = await t.fetch(`${BASE}${path}`, { headers: { cookie, ...HTML } });
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("private, no-cache");
      expect(first.headers.get("vary")).toBe("Cookie");
      expect(first.headers.get("speculation-rules")).toBe('"/assets/speculation-rules.json"');
      const etag = first.headers.get("etag")!;
      expect(etag).toMatch(/^W\/"[0-9a-f]{32}"$/);
      const again = await t.fetch(`${BASE}${path}`, { headers: { cookie, ...HTML, "if-none-match": etag } });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      expect(again.headers.get("etag")).toBe(etag);
      // A strong form of the same tag (as a proxy may send) still matches.
      const strong = await t.fetch(`${BASE}${path}`, { headers: { cookie, ...HTML, "if-none-match": etag.slice(2) } });
      expect(strong.status).toBe(304);
    }
  });

  it("sends a fresh page once it changes", async () => {
    const t = testInstance();
    const { brain, actor } = await seed(t);
    const cookie = await session(t);
    const first = await t.fetch(`${BASE}${pathOf(brain.reference)}`, { headers: { cookie, ...HTML } });
    const etag = first.headers.get("etag")!;
    t.store.createDocument(actor, brain.reference, { title: "Findings", description: "New", markdown: "x", summary: "add" });
    const after = await t.fetch(`${BASE}${pathOf(brain.reference)}`, { headers: { cookie, ...HTML, "if-none-match": etag } });
    expect(after.status).toBe(200);
    expect(await after.text()).toContain("Findings");
  });

  it("never serves a kept page without a valid session", async () => {
    const t = testInstance();
    const { brain } = await seed(t);
    const cookie = await session(t);
    const first = await t.fetch(`${BASE}${pathOf(brain.reference)}`, { headers: { cookie, ...HTML } });
    const etag = first.headers.get("etag")!;
    const res = await t.fetch(`${BASE}${pathOf(brain.reference)}`, { headers: { ...HTML, "if-none-match": etag }, redirect: "manual" });
    expect(res.status).toBe(303);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps sign-in, sign-out, form posts and OAuth uncached", async () => {
    const t = testInstance();
    await ready(t);
    expect((await t.fetch(`${BASE}/login`, { headers: HTML })).headers.get("cache-control")).toBe("no-store");
    const failed = await login(t, { password: "wrong password!" });
    expect(failed.headers.get("cache-control")).toBe("no-store");
    expect(failed.headers.get("etag")).toBeNull();
    const cookie = await session(t);
    const keys = await t.fetch(`${BASE}/keys`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "", access: "read" }).toString(),
    });
    expect(keys.headers.get("cache-control")).toBe("no-store");
    const out = await t.fetch(`${BASE}/logout`, { method: "POST", headers: { cookie, origin: BASE }, redirect: "manual" });
    expect(out.headers.get("cache-control")).toBe("no-store");
    expect(out.headers.get("clear-site-data")).toBe('"cache"');
    const authorize = await t.fetch(`${BASE}/authorize?client_id=x`, { headers: HTML });
    expect(authorize.headers.get("cache-control")).not.toContain("private");
    expect(authorize.headers.get("etag")).toBeNull();
    const mcp = await t.fetch(`${BASE}/mcp`, { method: "POST" });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("etag")).toBeNull();
  });

  it("serves a favicon and the static assets with long caches", async () => {
    const t = testInstance();
    for (const path of ["/favicon.svg", "/favicon.ico"]) {
      const res = await t.fetch(`${BASE}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/svg+xml");
      expect(res.headers.get("cache-control")).toBe("public, max-age=604800");
    }
    const rules = await t.fetch(`${BASE}/assets/speculation-rules.json`);
    expect(rules.headers.get("content-type")).toBe("application/speculationrules+json");
    const parsed = JSON.parse(await rules.text());
    expect(JSON.stringify(parsed)).toContain("/logout*");
    expect(JSON.stringify(parsed)).toContain("/brains/*/*/*/*/links*");
    expect(JSON.stringify(parsed)).toContain("/brains/*/*/links*");
    const landing = await (await t.fetch(`${BASE}/`, { headers: HTML })).text();
    expect(landing).toContain('<link rel="icon" href="/favicon.svg"');
    const versioned = await t.fetch(`${BASE}${CLERK_SIGNIN_URL}`);
    expect(versioned.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(CLERK_SIGNIN_URL).toMatch(/^\/assets\/clerk-signin\.js\?v=[0-9a-z]+$/);
  });

  it("compares ETags weakly", () => {
    expect(etagMatches(undefined, 'W/"a"')).toBe(false);
    expect(etagMatches('W/"a"', 'W/"a"')).toBe(true);
    expect(etagMatches('"b", W/"a"', 'W/"a"')).toBe(true);
    expect(etagMatches('"a"', 'W/"a"')).toBe(true);
    expect(etagMatches('"b"', 'W/"a"')).toBe(false);
    expect(etagMatches("*", 'W/"a"')).toBe(true);
  });
});

describe("markdown", () => {
  it("recognises request links only within task Markdown and keeps the generated labels literal", () => {
    const id = "01abcdefghjkmnpq";
    const target = "request:" + id;
    const url = "/brains/p/b/requests/" + id;
    const options = taskMarkdown("/brains/p/b");
    expect(safeHref(target)).toBeNull();
    expect(renderMarkdown(`[Read](${target})`)).toBe("<p>Read</p>\n");
    const text = [
      `[**Read**](${target.toUpperCase()} "Open")`, "[Summary][work]", `[work]: ${target}#result`,
      "`[Code](" + target + ")`", `![Picture](${target})`,
    ].join("\n\n");
    for (const html of [renderDocument(text, options).html, renderMarkdown(text, options)]) {
      expect(html).toContain(`<a href="${url}" title="Open"><strong>Read</strong></a>`);
      expect(html).toContain(`<a href="${url}#result">Summary</a>`);
      expect(html).toContain(`<code>[Code](${target})</code>`);
      expect(html.match(/<a /g)).toHaveLength(2);
      expect(html).not.toContain("<img");
    }
    for (const invalid of [
      "", id.slice(1), id + "0", "i".repeat(16), "other/" + id, id + "/path", id + "?revision=1",
      id + "#request-other", id + "#result#other", id + "#result?other=1", id + "%23result",
    ]) {
      expect(renderMarkdown(`[Read](request:${invalid})`, options), invalid).toBe("<p>Read</p>\n");
    }
    for (const result of [false, true]) {
      const link = requestReference(id, "Maps ](https://example.test)\n[**2**] `x` <draft> & 🌊", result);
      expect(link).not.toContain("\n");
      const html = renderMarkdown(link, options);
      expect(html.match(/<a /g)).toHaveLength(1);
      expect(html).toContain(`href="${url}${result ? "#result" : ""}"`);
      expect(html).toContain("[**2**] `x` &lt;draft&gt; &amp; 🌊");
      expect(html).not.toMatch(/<strong>|<code>|<draft>/);
    }
  });

  it("resolves document links only inside task Markdown, including saved sections and reference definitions", () => {
    const options = { documentBase: "/brains/p/b/documents" };
    const id = "01abcdefghjkmnpq";
    const doc = options.documentBase + "/" + id;
    const target = "document:" + id;
    expect(safeHref(target)).toBeNull();
    expect(renderMarkdown(`[Notes](${target})`)).toBe("<p>Notes</p>\n");
    const text = [
      `[**Decisions**](${target.toUpperCase()} "Open")`, `[Route](${target}#h-route-2)`,
      "[Draft][proof]", `[proof]: ${target}?revision=4#h-%E5%86%AC`,
      "`[Code](" + target + ")`", `![Diagram](${target})`,
    ].join("\n\n");
    for (const html of [renderMarkdown(text, options), renderDocument(text, options).html]) {
      expect(html).toContain(`<a href="${doc}" title="Open"><strong>Decisions</strong></a>`);
      expect(html).toContain(`<a href="${doc}#h-route-2">Route</a>`);
      expect(html).toContain(`<a href="${doc}?revision=4#h-冬">Draft</a>`);
      expect(html).toContain(`<code>[Code](${target})</code>`);
      expect(html.match(/<a /g)).toHaveLength(3);
      expect(html).not.toContain("<img");
    }
    for (const invalid of [
      "", id.slice(1), id + "1", "a".repeat(15) + "u", id + "/other", id + "?revision=0", id + "?revision=01",
      id + "?revision=-1", id + "?revision=9007199254740992", id + "?revision=1&revision=2", id + "?other=1",
      id + "#h-%GG", id + "#h-", id + "#h-%2F", id + "#elsewhere", id + "#h-plan?revision=1",
    ]) {
      expect(renderMarkdown(`[Read](document:${invalid})`, options), invalid).toBe("<p>Read</p>\n");
    }
  });

  it("keeps a generated document label on one line with formatting and links as ordinary text", () => {
    const id = "0123456789abcdef";
    for (const title of ["[Notes](document:0123456789abcdef)", "~~[s](t)~~", "[]()[]"]) {
      const link = documentReference(id, title);
      expect(renderMarkdown(link, { documentBase: "/d" })).toBe(`<p><a href="/d/${id}">${title}</a></p>\n`);
    }
    const text = documentReference(id, "Survey ](https://example.test)\n[**2**] `x` ~~z~~ <draft> &amp; 🌱 \\");
    expect(text).not.toContain("\n");
    const html = renderMarkdown(text, { documentBase: "/documents" });
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain(`href="/documents/${id}"`);
    expect(html).not.toMatch(/<strong>|<del>|<code>|<draft>/);
    expect(html).toContain("[**2**] `x` ~~z~~ &lt;draft&gt; &amp;amp; 🌱 \\");
  });

  it("escapes raw HTML and unsafe URLs", () => {
    const out = renderMarkdown(
      [
        '<img src=x onerror="alert(1)">',
        "",
        "[a](javascript:alert(1)) [b](JaVaScRiPt:alert(1)) [c](java\tscript:alert(1)) [d](data:text/html,x) [e](//evil.example)",
        "",
        "![img](http://insecure.example/x.png) ![ok](https://example.com/x.png)",
        "",
        "<https://example.com/auto>",
        "",
        '[q](https://example.com "a\\" onmouseover=\\"x")',
      ].join("\n"),
    );
    expect(out).not.toMatch(/<img src=x/);
    expect(out).not.toMatch(/href="(javascript|data|\/\/)/i);
    expect(out).not.toContain("http://insecure.example");
    expect(out).toContain('src="https://example.com/x.png"');
    expect(out).toContain('href="https://example.com/auto"');
    expect(out).not.toMatch(/" onmouseover=/);
  });

  it("allows relative links, fragments and mailto", () => {
    expect(safeHref("#section")).toBe("#section");
    expect(safeHref("/projects")).toBe("/projects");
    expect(safeHref("mailto:a@example.com")).toBe("mailto:a@example.com");
    expect(safeHref("vbscript:x")).toBeNull();
  });

  it("reserves generated suffixes alongside literal heading names", () => {
    const out = renderMarkdown("## Notes\n## Notes-1\n## Notes\n## Notes-1\n## Notes-2\n## Notes");
    const ids = [...out.matchAll(/ id="(h-[^"]+)"/g)].map(match => match[1]);
    expect(ids).toEqual(["h-notes", "h-notes-1", "h-notes-2", "h-notes-1-1", "h-notes-2-1", "h-notes-3"]);
  });

  it("resolves only matching document fragments, keeping literal links and code examples intact", () => {
    const { html, sections } = renderDocument([
      "[Intro](#hello%20world) [日本語](#%E5%86%AC) [Missing](#%GG) [Other](/docs#hello-world)",
      "Hello world\n-----------", "## 冬", "## H-hello-world", "[Existing](#h-hello-world)", "`# Other`",
      "##", "##  🪸", "##  🪸",
    ].join("\n\n"));
    expect(sections.map(h => h.id)).toEqual(["h-hello-world", "h-冬", "h-h-hello-world", "h-section-1", "h-section-2"]);
    expect(html).toContain('href="#h-hello-world">Intro');
    expect(html).toContain('href="#h-冬">日本語');
    expect(html).toContain('href="#%GG">Missing');
    expect(html).toContain('href="/docs#hello-world">Other');
    expect(html).toContain('href="#h-hello-world">Existing');
    expect(renderDocument("##\n\n    # comment").sections).toEqual([]);
  });

  it("gives headings unique anchors and labels code blocks", () => {
    const out = renderMarkdown("## Notes\n\n## Notes\n\n```python\nprint('hi')\n```\n\n```\nplain <b>\n```");
    expect(out).toContain('id="h-notes"');
    expect(out).toContain('id="h-notes-1"');
    expect(out).toContain('<span class="code-lang">python</span>');
    expect(out).toContain("plain &lt;b&gt;");
  });
});
