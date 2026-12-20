import { describe, expect, it } from "vitest";
import { BASE, connect, OWNER, signIn, testInstance } from "./helpers.js";

async function setup(before: string, after: string, limits: Record<string, string> = {}) {
  const t = testInstance(limits);
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "author", clientName: "Author" };
  const editor = { userId, clientId: "editor", clientName: "Editor" };
  const { reference, project } = t.store.createBrain(actor, { project: "Notes" });
  const { id } = t.store.createDocument(actor, reference, { title: "Survey", description: "Draft", markdown: before }).document;
  t.store.replaceDocument(editor, reference, { id, baseRevision: 1, markdown: after, summary: "Update findings" });
  const { key } = await t.apiKeys.create(userId, { name: "Review", access: "read", projects: [project.token] });
  const { client, call } = await connect(t.fetch, key);
  const pair = { reference, document_id: id, from_revision: 1, to_revision: 2 };
  const compare = (args: Record<string, unknown> = {}) => call("compare_document", { ...pair, ...args });
  return { ...t, userId, actor, editor, reference, project, id, pair, client, compare };
}

describe("compare_document", () => {
  it("shows the selected changes and exact owner link without changing the task", async () => {
    const { compare, id, reference, actor, userId, store, fetch } = await setup("skip\r\nold \t\r\nend", "skip\nnew 🌿\0\nend\n");
    store.renameDocument(actor, reference, { id, baseRevision: 2, title: "Research", description: "Final" });
    const snapshot = store.getIndex(userId, reference);
    const { body, isError } = await compare({ reference: reference.split(".")[1], to_revision: 3 });
    expect(isError).toBe(false);
    expect(body).toMatchObject({
      reference, id,
      from: { revision: 1, title: "Survey", description: "Draft", clientName: "Author" },
      to: { revision: 3, title: "Research", description: "Final", kind: "renamed" },
      removedLines: 1, addedLines: 2, hasMore: false,
    });
    expect(body.changes).toEqual([{ before: 2, text: "old \t" }, { after: 2, text: "new 🌿\0" }, { after: 4, text: "" }]);
    expect(body.nextOffset).toBeUndefined();
    expect(body.comparisonUrl).toBe(BASE + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/") + "/documents/" + id + "/compare?from=1&to=3");
    expect((await fetch(body.comparisonUrl)).status).toBe(303);
    const login = await fetch(BASE + "/login", {
      method: "POST", headers: { origin: BASE }, body: new URLSearchParams(OWNER),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const view = await fetch(body.comparisonUrl, { headers: { cookie } });
    expect(view.status).toBe(200);
    const html = await view.text();
    expect(html).toContain("Survey");
    expect(html).toContain("Research");
    expect(html).toContain("new 🌿");
    expect(store.getIndex(userId, reference)).toEqual(snapshot);
  });

  it("keeps positions between repeated lines and omits unchanged text", async () => {
    const { compare } = await setup("repeat\nout\nrepeat\nrepeat", "repeat\nrepeat\nin\nrepeat");
    const { body } = await compare();
    expect(body.changes).toEqual([{ before: 2, text: "out" }, { after: 3, text: "in" }]);
  });

  it("separates metadata edits from Markdown and treats line break styles alike", async () => {
    const { compare, editor, store, id, reference } = await setup("one\r\ntwo\n", "one\rtwo\r\n");
    const first = await compare();
    expect(first.body).toMatchObject({
      to: { revision: 2, client: "editor", clientName: "Editor", summary: "Update findings" },
      changes: [], removedLines: 0, addedLines: 0, hasMore: false,
    });
    store.renameDocument(editor, reference, { id, baseRevision: 2, title: "Fieldwork", description: "" });
    const second = await compare({ from_revision: 2, to_revision: 3 });
    expect(second.body).toMatchObject({
      from: { title: "Survey", description: "Draft" }, to: { title: "Fieldwork", description: "" }, changes: [],
    });
  });

  it("keeps a page tied to the explicit revisions after an edit and stops when one is no longer retained", async () => {
    const text = Array.from({ length: 115 }, (_, i) => "row " + i);
    const { compare, store, actor, reference, id } = await setup("", text.join("\n"), { LIMIT_REVISIONS_PER_DOCUMENT: "3" });
    const first = (await compare()).body;
    expect(first).toMatchObject({ hasMore: true, addedLines: 115, nextOffset: 50 });
    store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: "Changed again" });
    const second = (await compare({ offset: first.nextOffset })).body;
    const last = (await compare({ offset: second.nextOffset })).body;
    expect(last).toMatchObject({ hasMore: false, addedLines: 115, comparisonUrl: first.comparisonUrl });
    expect(last.nextOffset).toBeUndefined();
    expect([...first.changes, ...second.changes, ...last.changes]).toEqual(text.map((s, i) => ({ after: i + 1, text: s })));
    expect((await compare({ offset: 115 })).body.error.code).toBe("invalid_request");
    store.replaceDocument(actor, reference, { id, baseRevision: 3, markdown: "Latest" });
    expect((await compare({ offset: first.nextOffset })).body.error.code).toBe("not_found");
    expect((await compare({ from_revision: 2, to_revision: 4 })).body.to.revision).toBe(4);
  });

  it("reassembles long Unicode and escaped lines exactly across the text budget", async () => {
    const before = "x" + "🌿".repeat(12_000);
    const after = "a\0\t".repeat(9_000);
    const { compare } = await setup(before, after);
    const old: string[] = [];
    const current: string[] = [];
    let offset = 0;
    for (;;) {
      const { body } = await compare({ offset });
      expect(body).toMatchObject({ addedLines: 1, removedLines: 1 });
      expect(body.changes.length).toBeGreaterThan(0);
      let bytes = 0;
      for (const entry of body.changes) {
        const parts = entry.before ? old : current;
        expect(entry.part).toBe(parts.length + 1);
        expect(entry.parts).toBe(Math.ceil(Array.from(entry.before ? before : after).length / 2048));
        expect(entry.text).not.toMatch(/[\uD800-\uDFFF]/u);
        parts.push(entry.text);
        bytes += Buffer.byteLength(JSON.stringify(entry.text));
      }
      expect(bytes).toBeLessThanOrEqual(16384);
      if (!body.hasMore) break;
      expect(body.nextOffset).toBe(offset + body.changes.length);
      offset = body.nextOffset;
    }
    expect(offset).toBeGreaterThan(0);
    expect(old.join("")).toBe(before);
    expect(current.join("")).toBe(after);
  });

  it("rejects invalid pairs, expired or missing content, deletion and closure without returning either body", async () => {
    const { store, compare, id, actor, reference } = await setup("private v1", "private v2");
    const rejected = async (args: Record<string, unknown>, code: string) => {
      const { isError, body } = await compare(args);
      expect(isError).toBe(true);
      expect(body.error.code).toBe(code);
      expect(JSON.stringify(body)).not.toContain("private");
    };
    await rejected({ from_revision: 2 }, "invalid_request");
    await rejected({ from_revision: 2, to_revision: 1 }, "invalid_request");
    await rejected({ to_revision: 5 }, "not_found");
    const another = store.createBrain(actor, { project: "Notes" });
    await rejected({ reference: another.reference }, "not_found");
    store.deleteDocument(actor, reference, { id, baseRevision: 2 });
    await rejected({}, "not_found");
    store.closeBrain(actor, reference, false);
    await rejected({}, "brain_closed");
  });

  it("requires read access and ownership even with a correct pair and document ID", async () => {
    const { store, pair, fetch, apiKeys } = await setup("private v1", "private v2");
    const other = store.upsertUser("another@example.test", "unused");
    const { key } = await apiKeys.create(other, { name: "Own work", access: "read" });
    const grant = await signIn(fetch, "Write only", "brain:write");
    for (const [token, code] of [[key, "forbidden"], [grant.access_token, "insufficient_scope"]] as const) {
      const { call } = await connect(fetch, token);
      const { body, isError } = await call("compare_document", pair);
      expect(isError).toBe(true);
      expect(body.error.code).toBe(code);
      expect(JSON.stringify(body)).not.toContain("private");
    }
  });

  it("bounds both inputs using the same byte and line limits as the website", async () => {
    const limits = { LIMIT_DOCUMENT_BYTES: "180000" };
    for (const [before, after] of [["a\0" + "🌿".repeat(32768), "later"], ["old", "\n".repeat(2000)]] as const) {
      const { compare } = await setup(before, after, limits);
      const { body, isError } = await compare();
      expect(isError).toBe(true);
      expect(body.error).toMatchObject({ code: "limit_exceeded", maxBytes: 131072, maxLines: 2000 });
      expect(body.error.message).toContain("document_history");
      expect(JSON.stringify(body)).not.toContain("🌿");
    }
    const { compare } = await setup("🌿".repeat(32768), "\n".repeat(1999), limits);
    const { body } = await compare();
    expect(body).toMatchObject({ removedLines: 1, addedLines: 2000, hasMore: true });
  });
});
