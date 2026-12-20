import { describe, expect, it, vi } from "vitest";
import { connect, OWNER, signIn, testInstance } from "./helpers.js";

async function setup(markdown: string, revisions = 50) {
  const t = testInstance({ LIMIT_REVISIONS_PER_DOCUMENT: String(revisions) });
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "author" };
  const { reference, project } = t.store.createBrain(actor, { project: "Tides" });
  const { id } = t.store.createDocument(actor, reference, { title: "Log", description: "Draft", markdown }).document;
  const { key } = await t.apiKeys.create(userId, { name: "Reader", access: "read", projects: [project.token] });
  const { call, client } = await connect(t.fetch, key);
  const doc = { reference, document_id: id };
  const read = (args: Record<string, unknown>) => call("document_history", { ...doc, ...args });
  return { ...t, doc, actor, userId, reference, id, read, client };
}

describe("reading part of a saved revision", () => {
  it("retains the full reply by default and reads a bounded slice from SQLite on request", async () => {
    const markdown = "🌊".repeat(15000);
    const { doc, read, id, sql, userId, store, reference } = await setup(markdown);
    const before = store.getIndex(userId, reference);
    expect((await read({})).body).toEqual(store.documentHistory(userId, reference, id));
    const info = { id: doc.document_id, revision: 1, title: "Log", description: "Draft" };
    expect((await read({ revision: 1 })).body).toEqual({ ...info, markdown });
    const reads = vi.spyOn(sql, "all");
    const { body } = await read({ revision: 1, max_bytes: 1025 });
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    reads.mockRestore();
    expect(body).toEqual({ ...info, markdown: "🌊".repeat(256), offset: 0, bytes: 60000, hasMore: true, nextOffset: 1024 });
    expect(rows.find(row => row.part)?.part).toHaveLength(1026);
    expect(rows.some(row => "body" in row)).toBe(false);
    expect((await read({ revision: 1, offset: body.nextOffset })).body.nextOffset).toBe(5120);
    expect(store.getIndex(userId, reference)).toEqual(before);
  });

  it("keeps every character and the original metadata across edits and page boundaries", async () => {
    const markdown = "\uFEFFx\uFEFF\r\n🌊a🧭漢字\0€e\u0301\r\n\t ";
    const { read, reference, id, actor, store } = await setup(markdown);
    const first = await read({ revision: 1, max_bytes: 4 });
    expect(first.body.markdown).toBe("\uFEFFx");
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "Different draft" });
    store.renameDocument(actor, reference, { id, baseRevision: 2, title: "Final", description: "Reviewed" });
    let text = first.body.markdown;
    for (let n = 1; n <= markdown.length; n++) {
      const offset = Buffer.byteLength(text);
      const { body } = await read({ revision: 1, max_bytes: 4, offset });
      expect(body).toMatchObject({ id, revision: 1, title: "Log", description: "Draft", offset, bytes: Buffer.byteLength(markdown) });
      expect(Buffer.byteLength(body.markdown)).toBeGreaterThanOrEqual(1);
      expect(Buffer.byteLength(body.markdown)).toBeLessThanOrEqual(4);
      text += body.markdown;
      if (!body.hasMore) {
        expect(body.nextOffset).toBeUndefined();
        break;
      }
      expect(body.nextOffset).toBe(Buffer.byteLength(text));
    }
    expect(text).toBe(markdown);
  });

  it("returns an exact empty revision and rejects unpinned reads and offsets inside characters", async () => {
    const { read, reference, id, store, actor, client, doc } = await setup("");
    expect((await read({ revision: 1, offset: 0 })).body).toEqual({
      id, revision: 1, title: "Log", description: "Draft", markdown: "", offset: 0, bytes: 0, hasMore: false,
    });
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "🌊!" });
    for (const args of [{ offset: 0 }, { max_bytes: 4 }, { revision: 1, offset: 1 },
      ...[1, 2, 3, 5, 6, Number.MAX_SAFE_INTEGER].map(offset => ({ revision: 2, offset }))]) {
      expect((await read(args)).body.error.code).toBe("invalid_request");
    }
    expect((await read({ revision: 2, offset: 4 })).body).toMatchObject({ markdown: "!", hasMore: false, bytes: 5 });
    for (const args of [{ offset: -1 }, { offset: 0.5 }, { max_bytes: 3 }, { max_bytes: 16385 }]) {
      const result = await client.callTool({ name: "document_history", arguments: { ...doc, revision: 2, ...args } });
      expect(result.isError).toBe(true);
    }
  });

  it("never falls through to newer, deleted, pruned or closed work", async () => {
    const { read, store, id, reference, actor } = await setup("Private old draft", 2);
    const part = (await read({ revision: 1, max_bytes: 5 })).body;
    expect(part.markdown).toBe("Priva");
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "Private middle draft" });
    store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: "Private new draft" });
    const denied = async (revision: number, code = "not_found") => {
      const { body, isError } = await read({ revision, offset: part.nextOffset });
      expect(isError).toBe(true);
      expect(body.error.code).toBe(code);
      expect(JSON.stringify(body)).not.toContain("draft");
    };
    await denied(1);
    await denied(4);
    expect((await read({ revision: 2, offset: part.nextOffset })).body.markdown).toBe("te middle draft");
    store.deleteDocument(actor, reference, { id, baseRevision: 3 });
    await denied(3);
    store.closeBrain(actor, reference, false);
    await denied(3, "brain_closed");
  });

  it("enforces account, project and scope checks even with the correct reference", async () => {
    const { store, doc, fetch, apiKeys, actor } = await setup("Private draft");
    const args = { ...doc, revision: 1, max_bytes: 4 };
    const foreign = store.upsertUser("other@example.test", "unused");
    const { key } = await apiKeys.create(foreign, { name: "Other owner", access: "read" });
    const grant = await signIn(fetch, "Writer", "brain:write");
    for (const [token, code] of [[key, "forbidden"], [grant.access_token, "insufficient_scope"]] as const) {
      const { call } = await connect(fetch, token);
      const { body } = await call("document_history", args);
      expect(body.error.code).toBe(code);
      expect(body.markdown).toBeUndefined();
    }
    const { token } = store.openProject(actor.userId, "Other", true);
    const limited = await apiKeys.create(actor.userId, { name: "Other project", access: "read", projects: [token] });
    const { call } = await connect(fetch, limited.key);
    await expect(call("document_history", args)).rejects.toMatchObject({ code: 403 });
  });
});
