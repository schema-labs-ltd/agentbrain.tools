import { describe, expect, it } from "vitest";
import { connect, OWNER, testInstance } from "./helpers.js";

async function setup(limits: Record<string, string> = {}) {
  const t = testInstance(limits);
  await t.ready();
  const { store } = t;
  const userId = store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "first" };
  const { reference, project } = store.createBrain(actor, { project: "Survey" });
  const doc = (title: string, markdown: string) => store.createDocument(actor, reference, { title, markdown }).document.id;
  const a = doc("Decisions", "Friday");
  const b = doc("Handover", "Friday 9am");
  const cursor = store.getIndex(userId, reference).cursor;
  const snapshot = () => ({
    index: store.getIndex(userId, reference),
    current: store.readDocuments(userId, reference, [a, b]),
    history: [a, b].map(id => store.documentHistory(userId, reference, id)),
    changes: store.getChanges(userId, reference, cursor),
    retries: t.sql.all("SELECT key FROM idempotency"),
  });
  const agent = async (name: string, access: "read" | "write" = "write", projects?: string[]) => {
    const { key } = await t.apiKeys.create(userId, { name, access, projects });
    return connect(t.fetch, key);
  };
  const patches = [a, b].map(document_id => ({
    document_id, base_revision: 1, edits: [{ find: "Friday", replace: "Monday" }], change_summary: "Reschedule the visit",
  }));
  const args = { reference, patches, idempotency_key: "both" };
  return { ...t, userId, actor, reference, project, doc, a, b, cursor, snapshot, agent, args };
}

describe("patch_documents", () => {
  it("preserves both versions on a stale edit and records one revision and event per patch on retry", async () => {
    const { reference, userId, a, b, agent, args, snapshot, store, sql } = await setup();
    const editor = await agent("Editor");
    const reviewer = await agent("Reviewer");
    const other = await reviewer.call("patch_document", {
      reference, document_id: b, base_revision: 1, edits: [{ find: "9am", replace: "noon" }],
    });
    const before = snapshot();
    const stale = await editor.call("patch_documents", args);
    expect(stale.isError).toBe(true);
    expect(stale.body.error).toMatchObject({
      code: "conflict", message: expect.stringContaining("Review all affected documents"),
      documentId: b, patch: 2, current: { id: b, revision: 2, markdown: "Friday noon" },
    });
    expect(snapshot()).toEqual(before);
    args.patches[1]!.base_revision = 2;
    args.patches[1]!.edits.push({ find: "Monday noon", replace: "Monday noon 🌊\0North" });
    args.patches[1]!.change_summary = "Confirm the new time";
    const result = await editor.call("patch_documents", args);
    const { documents, cursor, warnings } = result.body;
    expect(result.isError).toBe(false);
    const after = snapshot();
    expect({ documents, cursor }).toEqual({ documents: after.index.documents, cursor: after.index.cursor });
    expect(warnings).toEqual([]);
    expect(after.current.documents.map(d => d.markdown)).toEqual(["Monday", "Monday noon 🌊\0North"]);
    expect(after.history.map(h => h.revisions[0]?.summary)).toEqual(["Reschedule the visit", "Confirm the new time"]);
    expect(store.readRevision(userId, reference, b, 2).markdown).toBe("Friday noon");
    const changes = store.getChanges(userId, reference, other.body.cursor);
    expect(changes).toMatchObject({ cursor, hasMore: false, events: [
      { type: "document.updated", documentId: a, revision: 2 },
      { type: "document.updated", documentId: b, revision: 3 },
    ] });
    expect(changes.events.map(e => e.clientName)).toEqual(after.current.documents.map(d => d.updatedBy.clientName));
    expect(JSON.stringify([result.body, changes, sql.all("SELECT response FROM idempotency")])).not.toMatch(/Monday|Friday|noon|North/);
    expect((await editor.call("patch_documents", args)).body).toEqual({ ...result.body, replayed: true });
    expect((await editor.call("patch_documents", { ...args, patches: [...args.patches].reverse() })).body.error.code).toBe("idempotency_mismatch");
    expect(snapshot()).toEqual(after);
    await editor.client.close();
    await reviewer.client.close();
  });

  it("allows one of two competing edits to commit and never mixes the results", async () => {
    const { agent, args, snapshot } = await setup();
    const editors = await Promise.all([agent("A"), agent("B")]);
    const results = await Promise.all(editors.map(({ call }, i) => call("patch_documents", {
      ...args, idempotency_key: "edit-" + i, patches: args.patches.map(patch => ({
        ...patch, edits: [{ find: "Friday", replace: i ? "Tuesday" : "Monday" }],
      })),
    })));
    expect(results.filter(r => !r.isError)).toHaveLength(1);
    expect(results.find(r => r.isError)?.body.error.code).toBe("conflict");
    const after = snapshot();
    const day = results[0]!.isError ? "Tuesday" : "Monday";
    expect(after.current.documents.map(d => d.markdown)).toEqual([day, day + " 9am"]);
    expect(after.changes.events).toHaveLength(2);
    expect(after.retries).toHaveLength(1);
    await Promise.all(editors.map(editor => editor.client.close()));
  });

  it("rejects invalid edits, repeated targets and missing or ambiguous matches without writing", async () => {
    const { agent, args, b, snapshot } = await setup();
    const { client, call } = await agent("QA");
    const first = args.patches[0]!;
    const second = args.patches[1]!;
    const before = snapshot();
    for (const patches of [
      [], [first], Array(11).fill(first), [first, { ...second, edits: [] }],
      [first, { ...second, base_revision: 0 }], [first, { ...second, edits: [{ find: "", replace: "a" }] }],
    ]) {
      expect((await client.callTool({ name: "patch_documents", arguments: { ...args, patches } })).isError).toBe(true);
    }
    expect((await call("patch_documents", { ...args, patches: [first, first] })).body.error.code).toBe("invalid_request");
    for (const find of ["Sunday", "a"]) {
      const edits = [{ find: "9am", replace: "10am" }, { find, replace: "b" }];
      const result = await call("patch_documents", { ...args, patches: [first, { ...second, edits }] });
      expect(result.body.error).toMatchObject({ code: "invalid_request", documentId: b, patch: 2, edit: 2 });
    }
    expect(snapshot()).toEqual(before);
    await client.close();
  });

  it("supports ten documents with fifty edits in total and rejects one more", async () => {
    const { agent, args, doc, reference, userId, store, snapshot } = await setup();
    const { call, client } = await agent("QA");
    const ids = Array.from({ length: 11 }, (_, i) => doc("Counter " + i, "0"));
    const edits = Array.from({ length: 5 }, (_, i) => ({ find: String(i), replace: String(i + 1) }));
    const patches = ids.slice(0, 10).map(document_id => ({ document_id, base_revision: 1, edits }));
    const before = snapshot();
    const extra = { ...patches[0]!, edits: [...edits, { find: "5", replace: "6" }] };
    const result = await call("patch_documents", { ...args, patches: [extra, ...patches.slice(1)] });
    expect(result.body.error).toMatchObject({ code: "invalid_request", message: expect.stringContaining("50") });
    expect(() => store.patchDocuments({ userId, clientId: "QA" }, reference,
      ids.map(id => ({ id, baseRevision: 1, edits: edits.slice(0, 1) })))).toThrow(expect.objectContaining({ code: "invalid_request" }));
    expect(snapshot()).toEqual(before);
    const saved = await call("patch_documents", { ...args, patches });
    expect(saved.body.documents).toHaveLength(10);
    expect(store.readDocuments(userId, reference, ids.slice(0, 10)).documents.every(d => d.markdown === "5")).toBe(true);
    await client.close();
  });

  it("requires live documents in one task and account and checks permissions before replay", async () => {
    const { store, actor, project, userId, doc, reference, snapshot, args, agent, sql } = await setup();
    const other = store.createBrain(actor, { project: "Unrelated" });
    const elsewhere = store.createDocument(actor, other.reference, { title: "Other", markdown: "Private Friday" }).document.id;
    const removed = doc("Obsolete", "Friday");
    store.deleteDocument(actor, reference, { id: removed, baseRevision: 1 });
    const foreign = { userId: store.upsertUser("other@example.test", "unused"), clientId: "other" };
    const allowed = await agent("Editor", "write", [project.token]);
    const limited = await agent("Limited", "write", [other.project.token]);
    const reader = await agent("Reader", "read");
    const before = snapshot();
    const patches = args.patches.map(p => ({ id: p.document_id, baseRevision: 1, edits: p.edits }));
    expect(() => store.patchDocuments(foreign, reference, patches)).toThrow(expect.objectContaining({ code: "forbidden" }));
    for (const document_id of [elsewhere, removed]) {
      const result = await allowed.call("patch_documents", { ...args, patches: [args.patches[0], { ...args.patches[1], document_id }] });
      expect(result.body.error).toMatchObject({ code: "not_found", patch: 2, documentId: document_id });
      expect(JSON.stringify(result.body)).not.toContain("Private");
    }
    const denied = async () => {
      await expect(reader.call("patch_documents", args)).rejects.toMatchObject({ code: 403 });
      await expect(limited.call("patch_documents", args)).rejects.toMatchObject({ code: 403 });
    };
    await denied();
    expect(snapshot()).toEqual(before);
    expect((await allowed.call("patch_documents", args)).body.documents).toHaveLength(2);
    const after = snapshot();
    await denied();
    expect(snapshot()).toEqual(after);
    expect(store.readDocuments(userId, other.reference, [elsewhere]).documents[0]?.markdown).toBe("Private Friday");
    store.closeBrain(actor, reference, false);
    expect(sql.all("SELECT key FROM idempotency")).toEqual([]);
    expect((await allowed.call("patch_documents", args)).body.error.code).toBe("brain_closed");
    await Promise.all([allowed, limited, reader].map(a => a.client.close()));
  });

  it.each([true, false])("checks the final UTF-8 size and warnings in either order (grow first = %s)", async growFirst => {
    const { a, b, reference, store, actor, snapshot } = await setup({ LIMIT_DOCUMENT_BYTES: "12", LIMIT_BRAIN_BYTES: "16" });
    const grow = { id: a, baseRevision: 1, edits: [{ find: "Friday", replace: "Friday 🌊" }] };
    const shrink = { id: b, baseRevision: 1, edits: [{ find: "Friday 9am", replace: "noon" }] };
    const before = snapshot();
    for (const [text, limit] of [["Friday 🌊ab", "documentBytes"], ["Friday 🌊a", "brainBytes"]]) {
      const next = { ...grow, edits: [{ find: "Friday", replace: text! }] };
      const other = { ...shrink, edits: [{ find: "Friday 9am", replace: "noon!" }] };
      const target = limit === "documentBytes" ? { documentId: a, patch: growFirst ? 1 : 2 } : {};
      expect(() => store.patchDocuments(actor, reference, growFirst ? [next, other] : [other, next])).toThrow(expect.objectContaining({
        code: "limit_exceeded", details: expect.objectContaining({ limit, ...target }),
      }));
      expect(snapshot()).toEqual(before);
    }
    const result = store.patchDocuments(actor, reference, growFirst ? [grow, shrink] : [shrink, grow]);
    expect(result.documents.map(d => d.id)).toEqual(growFirst ? [a, b] : [b, a]);
    expect(result.warnings.join(" ")).toContain("11 of 12 bytes");
    expect(result.warnings.join(" ")).toContain("15 of 16 bytes");
    expect(snapshot().index.usage.bytes).toBe(15);
  });

  it("rolls back both patches if saving the retry receipt fails", async () => {
    const { actor, args, userId, reference, store, snapshot, sql } = await setup();
    const before = snapshot();
    sql.run("CREATE TEMP TRIGGER stop_retry BEFORE INSERT ON idempotency BEGIN SELECT RAISE(ABORT, 'receipt failed'); END");
    const patches = args.patches.map(p => ({ id: p.document_id, baseRevision: 1, edits: p.edits }));
    expect(() => store.idempotent(userId, "both", "hash", reference,
      () => store.patchDocuments(actor, reference, patches))).toThrow("receipt failed");
    expect(snapshot()).toEqual(before);
  });

  it("rolls back stored text, event retention, history and cursor on a late database failure", async () => {
    const { a, b, actor, reference, store, snapshot, sql } = await setup({ LIMIT_REVISIONS_PER_DOCUMENT: "1", LIMIT_EVENTS_PER_BRAIN: "3" });
    const before = snapshot();
    const events = sql.all("SELECT * FROM events ORDER BY seq");
    sql.run(`CREATE TEMP TRIGGER stop_batch BEFORE INSERT ON events WHEN NEW.type = 'document.updated'
      AND EXISTS (SELECT 1 FROM events WHERE type = 'document.updated')
      BEGIN SELECT RAISE(ABORT, 'event failed'); END`);
    expect(() => store.patchDocuments(actor, reference, [a, b].map(id => ({
      id, baseRevision: 1, edits: [{ find: "Friday", replace: "Monday" }],
    })))).toThrow("event failed");
    expect(snapshot()).toEqual(before);
    expect(sql.all("SELECT * FROM events ORDER BY seq")).toEqual(events);
  });
});
