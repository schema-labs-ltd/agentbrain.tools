import { describe, expect, it, vi } from "vitest";
import type { BrainIndex } from "../src/core/store.js";
import { connect, OWNER, signIn, testInstance } from "./helpers.js";

const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

function short(full: BrainIndex) {
  return {
    ...full,
    documents: full.documents.map(({ description, ...item }) => item),
    images: full.images.map(({ description, url, ...item }) => item),
    requests: full.requests.map(({ id, title, to, status, revision, updatedAt, result }) => ({
      id, title, to, status, revision, updatedAt, hasResult: result !== null,
    })),
  };
}

async function setup() {
  const t = testInstance({}, { now: () => 123456789 });
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "writer", clientName: "Notebook" };
  const { reference, project } = t.store.createBrain(actor, { project: "Coast", title: "Tides", description: "Survey" });
  const { key } = await t.apiKeys.create(userId, { name: "Reader", projects: [project.token], access: "read" });
  const { call, client } = await connect(t.fetch, key);
  const read = () => call("read_index", { reference, compact: true });
  return { ...t, actor, userId, reference, call, client, read };
}

describe("compact task indexes", () => {
  it("keeps all live items in index order, then reads only the chosen content", async () => {
    const { store, read, reference, call, actor, userId } = await setup();
    const check = async () => {
      const full = store.getIndex(userId, reference);
      expect((await call("read_index", { reference })).body).toEqual(full);
      expect((await call("read_index", { reference, compact: false })).body).toEqual(full);
      const { body, isError } = await read();
      expect(isError).toBe(false);
      expect(body).toEqual(short(full));
      expect(store.getIndex(userId, reference)).toEqual(full);
      return body;
    };
    await check();
    const doc = (title: string) => store.createDocument(actor, reference, { title, description: "Protected note", markdown: "Tide 🌊" }).document.id;
    const photo = (title: string) => store.createImage(actor, reference, { title, description: "Protected image", data: pixel }).image.id;
    const ask = (title: string) => store.createRequest(actor, reference, { title, to: "Log", details: "Protected text", deliverTo: "Notebook" }).request.id;
    const docs = ["Route", "Draft", "Route"].map(doc);
    const images = ["Bay", "Chart", "Bay"].map(photo);
    const requests = ["Check", "Measure", "Check"].map(ask);
    const initial = await check();
    expect(initial.requests.map((r: { id: string }) => r.id)).toEqual(requests);
    store.deleteDocument(actor, reference, { id: docs[1]!, baseRevision: 1 });
    store.replaceDocument(actor, reference, { id: docs[0]!, baseRevision: 1, markdown: "New tide" });
    store.deleteImage(actor, reference, { id: images[1]!, baseRevision: 1 });
    store.rotateImageUrl(actor, reference, { id: images[0]!, baseRevision: 1 });
    store.updateRequest(actor, reference, { id: requests[1]!, baseRevision: 1, status: "done" });
    store.updateRequest(actor, reference, { id: requests[2]!, baseRevision: 1, status: "accepted", result: "Protected result" });
    const current = await check();
    expect(JSON.stringify(current)).not.toMatch(/Protected|Notebook|\/i\//);
    expect(current.requests.map((r: { hasResult: boolean }) => r.hasResult)).toEqual([false, true]);
    expect((await call("read_documents", { reference, document_ids: [current.documents[0].id] })).body.documents[0].markdown).toBe("New tide");
    expect((await call("read_image", { reference, image_id: current.images[0].id, as: "url" })).body.image.url)
      .toBe(store.getIndex(userId, reference).images[0]!.url);
    expect((await call("read_requests", { reference, request_ids: [current.requests[1].id] })).body.requests[0])
      .toMatchObject({ result: "Protected result", details: "Protected text", deliverTo: "Notebook" });
    store.closeBrain(actor, reference, false);
    expect((await read()).body.error.code).toBe("brain_closed");
  });

  it("selects only short rows with a constant number of queries on a full task", async () => {
    const { store, sql, actor, reference, userId } = await setup();
    const description = "x".repeat(1000);
    for (let i = 0; i < 50; i++) store.createDocument(actor, reference, { title: "Report " + i, description, markdown: "Text" });
    for (let i = 0; i < 20; i++) store.createImage(actor, reference, { title: "Image " + i, description, data: pixel });
    for (let i = 0; i < 100; i++) {
      const { request } = store.createRequest(actor, reference, { title: "Check " + i, to: "Log", details: description, deliverTo: "Field notes" });
      store.updateRequest(actor, reference, { id: request.id, baseRevision: 1, status: "accepted", result: "r".repeat(4000) });
    }
    const full = store.getIndex(userId, reference);
    const writes = vi.spyOn(sql, "run");
    const reads = vi.spyOn(sql, "all");
    const compact = store.getCompactIndex(userId, reference);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(4);
    expect(writes).not.toHaveBeenCalled();
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    const items = rows.filter(r => "revision" in r);
    expect(items).toHaveLength(170);
    for (const column of ["body", "description", "public_token", "data", "details", "result", "deliver_to", "created_by", "updated_by"]) {
      expect(items.some(row => column in row), column).toBe(false);
    }
    reads.mockRestore();
    writes.mockRestore();
    expect(compact).toEqual(short(full));
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(Buffer.byteLength(JSON.stringify(full)) / 10);
  });

  it("checks account, project, read scope and input type", async () => {
    const { store, actor, reference, fetch, apiKeys, call, client } = await setup();
    const outside = store.createBrain(actor, { project: "Elsewhere" });
    await expect(call("read_index", { reference: outside.reference, compact: true })).rejects.toMatchObject({ code: 403 });
    const foreign = store.upsertUser("other@example.test", "unused");
    const { key } = await apiKeys.create(foreign, { name: "Other", access: "read" });
    const writer = await signIn(fetch, "Writer", "brain:write");
    for (const [token, code] of [[key, "forbidden"], [writer.access_token, "insufficient_scope"]] as const) {
      const reader = await connect(fetch, token);
      expect((await reader.call("read_index", { reference, compact: true })).body.error.code).toEqual(code);
    }
    const invalid = await client.callTool({ name: "read_index", arguments: { reference, compact: "true" } });
    expect(invalid.isError).toBe(true);
  });
});
