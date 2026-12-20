import { describe, expect, it, vi } from "vitest";
import { connect, OWNER, testInstance } from "./helpers.js";

async function setup() {
  const t = testInstance({ LIMIT_REVISIONS_PER_DOCUMENT: "2" });
  await t.ready();
  const { store } = t;
  const userId = store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "writer", clientName: "Editor" };
  const { reference, project } = store.createBrain(actor, { project: "Research" });
  const add = (title: string, markdown: string, ref = reference) =>
    store.createDocument(actor, ref, { title, markdown }).document.id;
  const reader = async () => {
    const { key } = await t.apiKeys.create(userId, { name: "Research", access: "read", projects: [project.token] });
    return connect(t.fetch, key);
  };
  return { ...t, userId, actor, reference, add, reader };
}

describe("refreshing a selection of documents", () => {
  it("partitions the first occurrence of each ID using the current revision and keeps ordinary reads identical", async () => {
    const { store, userId, actor, reference, add, reader } = await setup();
    const first = add("Plan", "Old");
    const keep = add("Source", "Full copy");
    const newer = add("Draft", "🌍\0text");
    const another = add("Another", "Cached");
    const fresh = add("Handover", "");
    const gone = add("Outdated", "Private");
    const foreign = add("Other", "Elsewhere", store.createBrain(actor, { project: "Other" }).reference);
    store.deleteDocument(actor, reference, { id: gone, baseRevision: 1 });
    store.renameDocument(actor, reference, { id: first, baseRevision: 1, title: "Final", description: "Reviewed" });
    const before = store.getIndex(userId, reference);
    const document_ids = [newer, another, gone, fresh, keep, first, keep, foreign, gone, first, keep + "\0"];
    const { call, client } = await reader();
    const args = { reference, document_ids };
    const baseline = (await call("read_documents", args)).body;
    expect(Object.keys(baseline).sort()).toEqual(["documents", "missing"]);
    expect(baseline.documents.map((d: { id: string }) => d.id)).toEqual([newer, another, fresh, keep, first]);
    expect(baseline.missing).toEqual([gone, foreign, keep + "\0"]);
    const known_revisions = [keep, first, gone, newer, foreign, another].map(document_id =>
      ({ document_id, revision: document_id === newer ? 2 : 1 }));
    const { isError, body } = await call("read_documents", { ...args, known_revisions });
    expect(isError).toBe(false);
    expect(body).toEqual({
      documents: [baseline.documents[0], baseline.documents[2], baseline.documents[4]],
      unchanged: [another, keep],
      missing: baseline.missing,
    });
    expect(body.documents[0].markdown).toBe("🌍\0text");
    expect(body.documents[2]).toMatchObject({ title: "Final", description: "Reviewed", revision: 2, markdown: "Old", updatedBy: { clientName: "Editor" } });
    expect((await call("read_documents", { ...args, known_revisions: [] })).body).toEqual({ ...baseline, unchanged: [] });
    expect(store.getIndex(userId, reference)).toEqual(before);
    await client.close();
  });

  it("checks a full selection in two reads with no matching body crossing the SQLite boundary", async () => {
    const { store, sql, userId, actor, reference, add } = await setup();
    const ids = Array.from({ length: 50 }, (_, i) => add("Note " + i, "🌊".repeat(5000))).reverse();
    const known = ids.map(id => ({ id, revision: 1 }));
    const read = () => {
      const queries = vi.spyOn(sql, "all");
      try {
        const result = store.readDocuments(userId, reference, ids, known);
        expect(queries).toHaveBeenCalledTimes(2);
        const rows = queries.mock.results.flatMap(r => r.type === "return" ? r.value : []);
        expect(rows.some(row => Object.values(row).some(value => typeof value === "string" && value.includes("🌊")))).toBe(false);
        return result;
      } finally {
        queries.mockRestore();
      }
    };
    expect(read()).toEqual({ documents: [], unchanged: ids, missing: [] });
    const id = ids[12]!;
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "New" });
    expect(read()).toEqual({ ...store.readDocuments(userId, reference, [id]), unchanged: ids.filter(d => d !== id) });
  });

  it("returns the latest complete copy after pruning, even when its text matches an older copy", async () => {
    const { store, userId, actor, reference, add } = await setup();
    const id = add("Record", "Same");
    for (const [baseRevision, markdown] of [[1, "Edit"], [2, "Same"]] as const) {
      store.replaceDocument(actor, reference, { id, baseRevision, markdown });
    }
    expect(store.documentHistory(userId, reference, id).revisions.map(r => r.revision)).toEqual([3, 2]);
    const read = (revision: number) => store.readDocuments(userId, reference, [id], [{ id, revision }]);
    expect(read(1)).toMatchObject({ documents: [{ revision: 3, markdown: "Same" }], unchanged: [] });
    expect(read(3)).toEqual({ documents: [], unchanged: [id], missing: [] });
  });

  it("rejects invalid, ambiguous or unrelated hints without changing task state", async () => {
    const { store, userId, reference, add, reader } = await setup();
    const document_id = add("Active", "Text");
    const before = store.getIndex(userId, reference);
    const { call, client } = await reader();
    const args = { reference, document_ids: [document_id] };
    const hint = { document_id, revision: 1 };
    for (const known_revisions of [[hint, hint], [hint, { ...hint, revision: 2 }], [{ ...hint, document_id: "other" }]]) {
      expect((await call("read_documents", { ...args, known_revisions })).body.error?.code).toBe("invalid_request");
    }
    for (const known_revisions of [[{ document_id }], [{ revision: 1 }], ...[0, -1, 1.5, "1", null, 2 ** 53].map(revision => [{ document_id, revision }]),
      Array.from({ length: 51 }, () => hint)]) {
      expect((await client.callTool({ name: "read_documents", arguments: { ...args, known_revisions } })).isError).toBe(true);
    }
    expect(store.getIndex(userId, reference)).toEqual(before);
    await client.close();
  });

  it("checks task access and closure even if all revisions match", async () => {
    const { store, actor, reference, add, reader } = await setup();
    const other = store.upsertUser("someone@example.com", "x");
    const id = add("Record", "Private");
    const elsewhere = store.createBrain(actor, { project: "Separate" }).reference;
    const { call, client } = await reader();
    const input = { reference, document_ids: [id], known_revisions: [{ document_id: id, revision: 1 }] };
    await expect(call("read_documents", { ...input, reference: elsewhere })).rejects.toMatchObject({ code: 403 });
    expect(() => store.readDocuments(other, reference, [id], [{ id, revision: 1 }])).toThrow(expect.objectContaining({ code: "forbidden" }));
    store.closeBrain(actor, reference, false);
    expect((await call("read_documents", input)).body.error.code).toBe("brain_closed");
    await client.close();
  });
});
