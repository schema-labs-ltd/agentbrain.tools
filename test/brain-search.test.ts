import { describe, expect, it } from "vitest";
import { testPicture } from "../scripts/test-client.js";
import { connect, OWNER, testInstance } from "./helpers.js";

async function setup() {
  const t = testInstance({}, { now: () => 1_800_000_000_000 });
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "fixture" };
  const brain = (project: string, title?: string) => t.store.createBrain(actor, { project, title });
  const document = (reference: string, title: string, markdown: string, description?: string) =>
    t.store.createDocument(actor, reference, { title, markdown, description }).document.id;
  const reader = async (projects?: string[]) => {
    const { key } = await t.apiKeys.create(userId, { access: "read", name: "Reader", projects });
    const { client, call } = await connect(t.fetch, key);
    const search = async (query: string, options: Record<string, unknown> = {}) => {
      const result = await call("search_brains", { query, ...options });
      expect(result.isError).toBe(false);
      return result.body;
    };
    return { client, call, search };
  };
  return { ...t, actor, brain, document, reader };
}

describe("search_brains", () => {
  it("returns compact image and request matches a reader can verify without changing the task", async () => {
    const { brain, reader, store, actor } = await setup();
    const { reference, project } = brain("Moorings", "Upper reach");
    const query = "Pier 50%_done";
    const image = store.createImage(actor, reference, {
      title: "Scale drawing", description: query, data: testPicture().slice(0, 128),
    }).image;
    const request = store.createRequest(actor, reference, {
      title: "Check measurements", details: "Review " + reference, to: "Bridge team", deliverTo: "private destination",
    }).request;
    const result = "🌊".repeat(350) + " " + query + " " + "x".repeat(800);
    store.updateRequest(actor, reference, { id: request.id, status: "done", result, baseRevision: 1 });
    const index = store.getIndex(actor.userId, reference);
    const { search, call } = await reader([project.token]);
    const base = { reference, project, brainTitle: "Upper reach" };
    expect((await search(query)).hits).toEqual([]);
    expect(await search(reference, { type: "work" })).toEqual(await search(reference));
    const images = await search(query.toLowerCase(), { type: "images", project: project.name });
    expect(images).toEqual({
      hits: [{ ...base, imageId: image.id, imageTitle: "Scale drawing", excerpt: query }], hasMore: false, nextPage: null,
    });
    const photo = images.hits[0];
    expect((await call("read_image", { reference: photo.reference, image_id: photo.imageId })).body.image.id).toBe(image.id);
    const requests = await search(query, { type: "requests", reference });
    expect(requests.hits).toEqual([{
      ...base, requestId: request.id, requestTitle: request.title, to: "Bridge team", status: "done", excerpt: expect.stringContaining(query),
    }]);
    const hit = requests.hits[0];
    expect([...hit.excerpt]).toHaveLength(240);
    expect(hit.excerpt).not.toContain("�");
    const read = await call("read_requests", { reference: hit.reference, request_ids: [hit.requestId] });
    expect(read.body.requests[0].result).toBe(result);
    for (const q of ["Bridge team", "check measurements", reference]) {
      expect((await search(q, { type: "requests" })).hits).toMatchObject([{ requestId: request.id }]);
    }
    for (const type of ["images", "requests"]) {
      for (const q of ["private destination", "50__done"]) expect((await search(q, { type })).hits).toEqual([]);
    }
    expect(store.getIndex(actor.userId, reference)).toEqual(index);
    store.updateRequest(actor, reference, { id: request.id, result: "Updated", baseRevision: 2 });
    expect((await search(query, { type: "requests" })).hits).toEqual([]);
    store.deleteImage(actor, reference, { id: image.id, baseRevision: 1 });
    expect((await search(query, { type: "images" })).hits).toEqual([]);
    store.closeBrain(actor, reference, false);
    expect((await search("Updated", { type: "requests" })).hits).toEqual([]);
  });

  it.each(["images", "requests"])("limits %s to allowed projects before ranking and pagination", async type => {
    const { brain, reader, store, actor } = await setup();
    const a = brain("Allowed A");
    const b = brain("Allowed B");
    const hidden = brain("Hidden");
    const alsoHidden = brain(hidden.project.token);
    const other = { userId: store.upsertUser("other@example.test", "x"), clientId: "other" };
    const foreign = store.createBrain(other, { project: "Other" });
    const data = testPicture().slice(0, 128);
    const create = (owner: typeof actor, ref: string, title: string) => type === "images"
      ? store.createImage(owner, ref, { title, description: "Early crossing", data }).image.id
      : store.createRequest(owner, ref, { title, details: "Early crossing", to: "Planner" }).request.id;
    const query = "crossing";
    create(other, foreign.reference, query);
    const ids = [];
    for (let i = 0; i < 21; i++) {
      create(actor, i % 2 ? hidden.reference : alsoHidden.reference, query);
      ids.push(create(actor, i % 2 ? a.reference : b.reference, "Proposal " + i));
    }
    const { search } = await reader([a.project.token, b.project.token]);
    const one = await search(query, { type });
    expect(one).toMatchObject({ nextPage: 2, hasMore: true });
    expect(one.hits).toHaveLength(20);
    const two = await search(query, { type, page: one.nextPage });
    expect(two).toMatchObject({ nextPage: null, hasMore: false });
    expect(two.hits).toHaveLength(1);
    expect([...one.hits, ...two.hits].map(h => h.imageId ?? h.requestId).sort()).toEqual(ids.sort());
    expect((await search(query, { type, project: b.project.token })).hits).toHaveLength(11);
    expect((await search(query, { type, reference: a.reference })).hits).toHaveLength(10);
    const unrestricted = await reader();
    expect((await unrestricted.search(query, { type, page: 3 })).hits).toHaveLength(2);
    for (const hit of (await unrestricted.search(query, { type })).hits) expect(hit.project).toEqual(hidden.project);
  });

  it("ranks literal matches, bounds excerpts and lets a reader follow the result", async () => {
    const { brain, document, reader } = await setup();
    const { reference, project } = brain("Survey", "Pier 50%_done");
    const phrase = "50%_done";
    const exact = document(reference, phrase, "One");
    const description = document(reference, "Plan", "Two", "Status " + phrase);
    const markdown = "🌊".repeat(600) + " " + phrase + " " + "z".repeat(500);
    const content = document(reference, "Log", markdown);
    const { search, call } = await reader();
    const page = await search(" 50%_DONE ");
    expect(page).toMatchObject({ hasMore: false, nextPage: null });
    expect(page.hits.map((h: { documentId: string | null }) => h.documentId)).toEqual([exact, null, description, content]);
    const hit = page.hits[3];
    expect(hit).toEqual({ reference, project, brainTitle: "Pier 50%_done", documentId: content, documentTitle: "Log", excerpt: expect.stringContaining(phrase) });
    expect([...hit.excerpt].length).toBeLessThanOrEqual(240);
    expect((await search("50__done")).hits).toEqual([]);
    expect((await call("read_index", { reference: hit.reference })).body.documents).toHaveLength(3);
    const read = await call("read_documents", { reference: hit.reference, document_ids: [hit.documentId] });
    expect(read.body.documents[0].markdown).toBe(markdown);
  });

  it("preserves zero characters and complete Unicode in bounded excerpts", async () => {
    const { brain, document, reader, store, actor } = await setup();
    const { reference } = brain("Water");
    store.updateBrain(actor, reference, { title: "Lake", description: "East\0West" });
    const query = "日".repeat(120);
    const markdown = "🌊".repeat(800) + "a\0" + query + "🎣".repeat(700);
    document(reference, "Diary", markdown);
    const { search } = await reader();
    expect((await search(reference)).hits[0].excerpt).toBe("East\0West");
    expect((await search("west")).hits[0].excerpt).toBe("East\0West");
    const excerpt = (await search(query)).hits[0].excerpt;
    expect(excerpt).toContain("a\0" + query);
    expect([...excerpt]).toHaveLength(240);
    expect(excerpt).not.toContain("�");
    expect((await search("🎣")).hits[0].excerpt).toContain("🎣");
  });

  it("limits the live search to the requested project or task and canonicalises references", async () => {
    const { brain, document, reader, actor, store } = await setup();
    const a = brain("Alpha", "Sample");
    const b = brain("Alpha");
    const c = brain("Sample", "Sample");
    document(b.reference, "Notes", "Sample");
    const { search } = await reader();
    expect((await search("sample")).hits).toHaveLength(3); // No project-only rows.
    for (const project of [" alpha ", a.project.token]) {
      const { hits } = await search("Sample", { project });
      expect(hits.map((h: { reference: string }) => h.reference)).toEqual([a.reference, b.reference]);
    }
    const legacy = "agentBrain:" + b.reference.split(".")[1];
    expect((await search("sample", { reference: legacy })).hits).toMatchObject([{ reference: b.reference, documentTitle: "Notes" }]);
    for (const query of [b.reference, legacy, b.reference.slice("agentBrain:".length)]) {
      expect((await search(query)).hits).toMatchObject([{ reference: b.reference, documentId: null }]);
      expect((await search(query, { project: c.project.token })).hits).toEqual([]);
      expect((await search(query, { reference: a.reference })).hits).toEqual([]);
      expect((await search(query, { page: 2 })).hits).toEqual([]);
    }
    expect((await search(c.project.token + "." + b.reference.split(".")[1])).hits).toEqual([]);
    expect(store.listProjects(actor.userId)).toHaveLength(2);
  });

  it("applies key and account limits before ranking, pagination and direct lookups", async () => {
    const { brain, document, reader, store } = await setup();
    const hidden = brain("Secret", "Valve");
    const a = brain("Allowed A");
    const b = brain("Allowed B");
    const other = { userId: store.upsertUser("other@example.test", "x"), clientId: "other" };
    const foreign = store.createBrain(other, { project: "Other", title: "Valve" });
    store.createDocument(other, foreign.reference, { title: "Valve", markdown: "Private" });
    const ids = [];
    for (let i = 0; i < 23; i++) {
      document(hidden.reference, "Valve", "Hidden");
      ids.push(document(i % 2 ? a.reference : b.reference, "Log " + i, "Check valve"));
    }
    const { search } = await reader([a.project.token, b.project.token]);
    const one = await search("valve");
    expect(one).toMatchObject({ hasMore: true, nextPage: 2 });
    expect(one.hits).toHaveLength(20);
    const two = await search("valve", { page: one.nextPage });
    expect(two).toMatchObject({ hasMore: false, nextPage: null });
    expect(two.hits).toHaveLength(3);
    expect([...one.hits, ...two.hits].map(h => h.documentId).sort()).toEqual(ids.sort());
    expect((await search("valve", { project: "Allowed A" })).hits).toHaveLength(11);
    const unrestricted = await reader();
    for (const ref of [hidden.reference, foreign.reference]) {
      expect((await search(ref)).hits).toEqual([]);
      expect((await search("agentBrain:" + ref.split(".")[1])).hits).toEqual([]);
    }
    expect((await unrestricted.search(foreign.reference)).hits).toEqual([]);
    expect((await unrestricted.search("valve", { page: 3 })).hits).toHaveLength(7);
  });

  it("drops superseded, deleted and closed content on the next query", async () => {
    const { brain, document, reader, actor, store } = await setup();
    const { reference } = brain("Logs", "Observations");
    const id = document(reference, "Diary", "Sunrise");
    store.createRequest(actor, reference, { to: "Reader", title: "Sunrise", details: "Sunset" });
    const { search } = await reader();
    expect((await search("Sunrise")).hits).toHaveLength(1);
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "Sunset" });
    expect((await search("Sunrise")).hits).toEqual([]);
    expect((await search("Sunset")).hits).toHaveLength(1);
    store.deleteDocument(actor, reference, { id, baseRevision: 2 });
    expect((await search("Sunset")).hits).toEqual([]);
    document(reference, "Diary", "Evening");
    store.closeBrain(actor, reference, false);
    for (const q of [reference, "Observations", "Evening"]) expect((await search(q)).hits).toEqual([]);
  });

  it("rejects bad input and avoids creating a project on a lookup", async () => {
    const { brain, reader, actor, store } = await setup();
    const { reference } = brain("Alpha");
    const { client, call } = await reader();
    for (const args of [
      { query: " " }, { query: "a".repeat(121) }, { project: " " }, { reference: "" },
      { type: "all" }, { type: "" }, { type: ["images", "requests"] },
      { page: 0 }, { page: 1.5 }, { page: 1_000_001 }, { project: "Alpha", reference },
    ]) {
      const result = await client.callTool({ name: "search_brains", arguments: { query: "lookup", ...args } });
      expect(result.isError).toBe(true);
    }
    const unknown = await call("search_brains", { project: "Missing", query: "lookup" });
    expect(unknown.body.error.code).toBe("not_found");
    expect(store.listProjects(actor.userId)).toHaveLength(1);
  });
});
