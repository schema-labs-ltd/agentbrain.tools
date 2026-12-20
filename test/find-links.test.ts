import { describe, expect, it } from "vitest";
import { testPicture } from "../scripts/test-client.js";
import { connect, OWNER, signIn, testInstance } from "./helpers.js";

async function setup() {
  const t = testInstance({ LIMIT_DOCUMENT_BYTES: "200000" }, { now: () => 1_800_000_000_000 });
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "author" };
  const { reference, project } = t.store.createBrain(actor, { project: "Tides" });
  const create = (markdown: string, title = "Log") => t.store.createDocument(actor, reference, { title, markdown }).document;
  const { id } = create("Private measurements", "Chart");
  const { key } = await t.apiKeys.create(userId, { name: "Tides reader", access: "read", projects: [project.token] });
  const { client, call } = await connect(t.fetch, key);
  const args = { reference, type: "document", id };
  const find = (options: Record<string, unknown> = {}) => call("find_links", { ...args, ...options });
  return { ...t, actor, userId, reference, args, id, create, client, find };
}

describe("find_links", () => {
  it("returns only current source metadata, separating details and results without touching the task", async () => {
    const { store, reference, actor, userId, id, create, find } = await setup();
    const picture = store.createImage(actor, reference, { title: "Coast", data: testPicture().slice(0, 100) }).image;
    const doc = "[Chart](document:" + id + "?revision=1#h-tides)";
    const image = "![Coast](image:" + picture.id + ")";
    const request = store.createRequest(actor, reference, { title: "Review", to: "Editor", details: doc + " " + image }).request;
    store.updateRequest(actor, reference, { id: request.id, baseRevision: 1, status: "done", result: doc + " " + doc });
    const link = "[Review](request:" + request.id + "#result)";
    const source = create(link + " " + image + " " + link + "\n\nPrivate journal");
    create("`" + doc + "` " + id + " " + picture.id + " " + request.id);
    const before = store.getIndex(userId, reference);
    const details = { field: "details", id: request.id, title: "Review", revision: 2, count: 1 };
    const document = { field: "document", id: source.id, title: "Log", revision: 1, count: 2 };
    const first = await find({ expected_cursor: before.cursor });
    expect(first.body).toEqual({
      reference, cursor: before.cursor, target: { type: "document", id, title: "Chart", revision: 1 },
      sources: [details, { ...details, field: "result", count: 2 }], hasMore: false, nextPage: null,
    });
    const pictureUse = (await find({ type: "image", id: picture.id })).body;
    expect(pictureUse.target).toEqual({ type: "image", id: picture.id, title: "Coast", revision: 1 });
    expect(pictureUse.sources).toHaveLength(2);
    expect(pictureUse.sources).toEqual(expect.arrayContaining([details, { ...document, count: 1 }]));
    const outcome = (await find({ type: "request", id: request.id })).body;
    expect(outcome.target).toEqual({ type: "request", id: request.id, title: "Review", revision: 2 });
    expect(outcome.sources).toEqual([document]);
    expect(JSON.stringify([first.body, pictureUse, outcome])).not.toMatch(/Private|https?:|updatedBy|Editor/);
    expect(store.getIndex(userId, reference)).toEqual(before);
    store.deleteDocument(actor, reference, { id: source.id, baseRevision: 1 });
    expect((await find({ type: "request", id: request.id })).body.sources).toEqual([]);
    store.deleteImage(actor, reference, { id: picture.id, baseRevision: 1 });
    expect((await find({ type: "image", id: picture.id })).body.error.code).toBe("not_found");
    store.closeBrain(actor, reference, false);
    expect((await find()).body.error.code).toBe("brain_closed");
  });

  it("requires a stable cursor across candidate pages and identifies unchecked sources", async () => {
    const { id, find, create, store, actor, reference, userId } = await setup();
    const seen = Array.from({ length: 20 }, () => create("[Tides](document:" + id + ")").id);
    const big = create("🧭".repeat(33000) + id, "Journal");
    const cursor = store.getIndex(userId, reference).cursor;
    const first = (await find()).body;
    expect(first).toMatchObject({ hasMore: true, nextPage: 2, cursor });
    expect(first.sources).toHaveLength(20);
    expect((await find({ page: 2 })).body.error.code).toBe("invalid_request");
    const more = { page: first.nextPage, expected_cursor: first.cursor };
    const last = (await find(more)).body;
    expect(last).toMatchObject({ hasMore: false, nextPage: null, cursor });
    const all = [...first.sources, ...last.sources];
    expect(all.map(s => s.id)).toEqual([...seen, big.id].sort());
    expect(all.filter(s => s.count === null)).toEqual([
      { field: "document", id: big.id, title: "Journal", revision: 1, count: null, reason: "too_large" },
    ]);
    const { cursor: latestCursor } = store.replaceDocument(actor, reference, { id: big.id, baseRevision: 1, markdown: "Updated" });
    expect((await find(more)).body.error).toMatchObject({ code: "conflict", latestCursor });
    expect((await find()).body).toMatchObject({ cursor: latestCursor, hasMore: false, nextPage: null });
  });

  it("continues past empty pages that only have plain text examples", async () => {
    const { id, find, create, store, reference, actor } = await setup();
    const items = Array.from({ length: 21 }, () => create(id).id).sort();
    store.replaceDocument(actor, reference, { id: items.at(-1)!, baseRevision: 1, markdown: "[Map](document:" + id + ")" });
    const { body } = await find();
    expect(body).toMatchObject({ sources: [], hasMore: true, nextPage: 2 });
    const last = await find({ page: 2, expected_cursor: body.cursor });
    expect(last.body.sources).toEqual([{ field: "document", id: items.at(-1), title: "Log", revision: 2, count: 1 }]);
  });

  it("checks arguments, active task, account and project access on every call", async () => {
    const { id, args, fetch, store, actor, apiKeys, client, find } = await setup();
    for (const input of [{ type: "unknown" }, { type: ["document", "image"] }, { id: "document:" + id }, { id: "" },
      { page: 0 }, { page: 1.5 }, { page: 1_000_001 }, { expected_cursor: "01" }]) {
      const result = await client.callTool({ name: "find_links", arguments: { ...args, ...input } });
      expect(result.isError).toBe(true);
    }
    expect((await find({ type: "image" })).body.error.code).toBe("not_found");
    const another = store.createBrain(actor, { project: "Tides" });
    expect((await find({ reference: another.reference })).body.error.code).toBe("not_found");
    const other = store.createBrain(actor, { project: "Other" });
    await expect(find({ reference: other.reference, page: 2, expected_cursor: "1" })).rejects.toMatchObject({ code: 403 });
    const foreign = store.upsertUser("another@example.test", "unused");
    const { key } = await apiKeys.create(foreign, { name: "Other owner", access: "read" });
    const grant = await signIn(fetch, "Writer", "brain:write");
    for (const [token, code] of [[key, "forbidden"], [grant.access_token, "insufficient_scope"]] as const) {
      const { call } = await connect(fetch, token);
      const { body } = await call("find_links", args);
      expect(body.error.code).toBe(code);
      expect(JSON.stringify(body)).not.toMatch(/sources|Chart|latestCursor/);
    }
  });
});
