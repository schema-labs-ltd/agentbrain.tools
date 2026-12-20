import { describe, expect, it } from "vitest";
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
  const get = (path: string) => t.fetch(BASE + path, { headers: { cookie, accept: "text/html" } });
  const search = async (q: string, page = "1") => (await get("/search?" + new URLSearchParams({ q, page }))).text();
  return { ...t, actor, project, reference, token, path, search, get };
}

describe("website search", () => {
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
    const urls = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!).filter((url) => url.startsWith(path + "/documents/"));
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
      const res = await t.fetch(BASE + "/search?q=personal-phrase");
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/login?next=%2Fsearch");
      expect(JSON.stringify(logs)).not.toContain("personal-phrase");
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
