import { describe, expect, it } from "vitest";
import { BrainStore } from "../src/core/store.js";
import { connect, OWNER, testInstance } from "./helpers.js";

const source = { title: "Café", description: "Plan & next steps", markdown: "🌿Å\0\n" };

async function setup(limits: Record<string, string> = {}) {
  const t = testInstance(limits);
  await t.ready();
  const { store } = t;
  const userId = store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "author" };
  const editor = { userId, clientId: "editor", clientName: "Editor" };
  const { reference } = store.createBrain(actor, { project: "Plan" });
  const { id } = store.createDocument(actor, reference, source).document;
  const { cursor } = store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "x" });
  const input = { id, baseRevision: 2, sourceRevision: 1 };
  const snapshot = () => ({
    index: store.getIndex(userId, reference),
    current: store.readDocuments(userId, reference, [id]),
    history: store.documentHistory(userId, reference, id),
    events: store.getChanges(userId, reference, cursor),
  });
  const writer = async () => {
    const { key } = await t.apiKeys.create(userId, { name: "Writer", access: "write" });
    return connect(t.fetch, key);
  };
  return { ...t, actor, editor, userId, reference, id, input, snapshot, writer };
}

describe("restoring a retained revision", () => {
  it("restores the complete version under the same ID with current usage, attribution and one event", async () => {
    const { store, userId, actor, editor, reference, id, input } = await setup({ LIMIT_DOCUMENT_BYTES: "10" });
    const { cursor } = store.renameDocument(actor, reference, { id, baseRevision: 2, title: "New", description: "" });
    const result = store.restoreDocument(editor, reference, { ...input, baseRevision: 3, summary: "  Undo a rewrite  " });
    const current = { id, title: source.title, description: source.description, revision: 4, bytes: 8 };
    expect(result).toMatchObject({ document: current, restoredFrom: 1, cursor: String(Number(cursor) + 1) });
    expect(result.warnings.join(" ")).toContain("8 of 10");
    const by = { client: "editor", clientName: "Editor" };
    expect(store.readDocuments(userId, reference, [id]).documents).toMatchObject([{ ...current, markdown: source.markdown, updatedBy: by }]);
    expect(store.readRevision(userId, reference, id, 4)).toEqual({ id, revision: 4, ...source });
    expect(store.readRevision(userId, reference, id, 3)).toMatchObject({ title: "New", description: "", markdown: "x" });
    expect(store.getIndex(userId, reference).usage).toMatchObject({ documents: 1, bytes: 8 });
    const { revisions } = store.documentHistory(userId, reference, id);
    expect(revisions.map(r => r.revision)).toEqual([4, 3, 2, 1]);
    expect(revisions[0]).toMatchObject({ kind: "restored", summary: "Restored revision 1. Undo a rewrite", ...by });
    expect(store.getChanges(userId, reference, cursor)).toMatchObject({
      cursor: result.cursor, events: [{ type: "document.updated", documentId: id, revision: 4, ...by }],
    });
  });

  it("shows the saved description and safely replays a retry even when the source has since been pruned", async () => {
    const { store, userId, reference, id, writer, snapshot, actor } = await setup({ LIMIT_REVISIONS_PER_DOCUMENT: "2" });
    const { call } = await writer();
    const doc = { reference, document_id: id };
    expect((await call("document_history", { ...doc, revision: 1 })).body).toEqual({ id, revision: 1, ...source });
    const args = { ...doc, source_revision: 1, base_revision: 2, idempotency_key: "restore-first" };
    const { body } = await call("restore_document", args);
    expect(body).toMatchObject({ document: { id, revision: 3, bytes: 8 }, restoredFrom: 1 });
    expect(store.documentHistory(userId, reference, id).revisions.map(r => r.revision)).toEqual([3, 2]);
    expect(snapshot().history.revisions[0]?.summary).toBe("Restored revision 1.");
    store.replaceDocument(actor, reference, { id, baseRevision: 3, markdown: "New work" });
    const before = snapshot();
    expect((await call("restore_document", args)).body).toEqual({ ...body, replayed: true });
    expect((await call("restore_document", { ...args, base_revision: 4 })).body.error.code).toBe("idempotency_mismatch");
    expect(snapshot()).toEqual(before);
    store.closeBrain(actor, reference, false);
    expect((await call("restore_document", args)).body.error.code).toBe("brain_closed");
  });

  it("stops on an intervening change and returns the current version for review", async () => {
    const { id, writer, reference, actor, store, snapshot } = await setup();
    const { call } = await writer();
    store.patchDocument(actor, reference, { id, baseRevision: 2, edits: [{ find: "x", replace: "New work" }] });
    const before = snapshot();
    const { body } = await call("restore_document", { reference, document_id: id, source_revision: 1, base_revision: 2 });
    expect(body.error).toMatchObject({ code: "conflict", message: expect.stringMatching(/stop.*review/i), current: { revision: 3, markdown: "New work" } });
    expect(body.error.message).not.toContain("reapply");
    expect(snapshot()).toEqual(before);
  });

  it("requires an older retained version of a live document in this task and account", async () => {
    const { store, actor, reference, id, snapshot, input } = await setup({ LIMIT_REVISIONS_PER_DOCUMENT: "2" });
    const other = store.createBrain(actor, { project: "Other" });
    const before = snapshot();
    for (const sourceRevision of [-1, 0, 1.5, 2, 3]) {
      expect(() => store.restoreDocument(actor, reference, { ...input, sourceRevision })).toThrow(expect.objectContaining({ code: "invalid_request" }));
    }
    const otherUser = { userId: store.upsertUser("other@example.org", "x"), clientId: "other" };
    expect(() => store.restoreDocument(otherUser, reference, input)).toThrow(expect.objectContaining({ code: "forbidden" }));
    expect(() => store.restoreDocument(actor, other.reference, input)).toThrow(expect.objectContaining({ code: "not_found" }));
    expect(snapshot()).toEqual(before);
    store.renameDocument(actor, reference, { id, baseRevision: 2, title: "Third" });
    const pruned = snapshot();
    expect(() => store.restoreDocument(actor, reference, { ...input, baseRevision: 3 })).toThrow(expect.objectContaining({ code: "not_found" }));
    expect(snapshot()).toEqual(pruned);
    store.deleteDocument(actor, reference, { id, baseRevision: 3 });
    const after = store.getIndex(actor.userId, reference);
    expect(() => store.restoreDocument(actor, reference, { ...input, baseRevision: 4 })).toThrow(expect.objectContaining({ code: "not_found" }));
    expect(store.getIndex(actor.userId, reference)).toEqual(after);
  });

  it("enforces both current limits before restoring a larger version", async () => {
    const { sql, store, actor, reference, input, snapshot } = await setup({ LIMIT_BRAIN_BYTES: "10" });
    store.createDocument(actor, reference, { title: "Other", markdown: "123" });
    const before = snapshot();
    const reduced = new BrainStore(sql, { ...store.limits, documentBytes: 7 });
    for (const [target, limit] of [[reduced, "documentBytes"], [store, "brainBytes"]] as const) {
      expect(() => target.restoreDocument(actor, reference, input)).toThrow(expect.objectContaining({
        code: "limit_exceeded", details: expect.objectContaining({ limit }),
      }));
      expect(snapshot()).toEqual(before);
    }
  });

  it("rolls back the document, retention and cursor together if the event fails", async () => {
    const { sql, store, actor, reference, input, snapshot } = await setup({ LIMIT_REVISIONS_PER_DOCUMENT: "2" });
    const before = snapshot();
    sql.run(`CREATE TEMP TRIGGER stop_restore BEFORE INSERT ON events WHEN NEW.type = 'document.updated'
      BEGIN SELECT RAISE(ABORT, 'event failed'); END`);
    expect(() => store.restoreDocument(actor, reference, input)).toThrow("event failed");
    expect(snapshot()).toEqual(before);
  });
});
