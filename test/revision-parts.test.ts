import { describe, expect, it, vi } from "vitest";
import { renderDocument, renderMarkdown, taskMarkdown } from "../src/core/markdown.js";
import { connect, OWNER, signIn, testInstance } from "./helpers.js";

async function setup(markdown: string, revisions = 50, maxBytes = 65536) {
  const t = testInstance({ LIMIT_REVISIONS_PER_DOCUMENT: String(revisions), LIMIT_DOCUMENT_BYTES: String(maxBytes) });
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "author" };
  const { reference, project } = t.store.createBrain(actor, { project: "Tides" });
  const { id } = t.store.createDocument(actor, reference, { title: "Log", description: "Draft", markdown }).document;
  const { key } = await t.apiKeys.create(userId, { name: "Reader", access: "read", projects: [project.token] });
  const { call, client } = await connect(t.fetch, key);
  const doc = { reference, document_id: id };
  const read = (args: Record<string, unknown>) => call("document_history", { ...doc, ...args });
  const outline = (args: Record<string, unknown> = {}) => call("document_outline", { ...doc, revision: 1, ...args });
  return { ...t, doc, actor, userId, reference, id, read, outline, client };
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

  it("stops exactly at an exclusive end even across page boundaries", async () => {
    const markdown = "一a🌊⚓z Next heading";
    const { read, sql } = await setup(markdown);
    const args = { revision: 1, end_offset: 11 };
    const info = { bytes: Buffer.byteLength(markdown), endOffset: 11 };
    expect((await read(args)).body).toMatchObject({ ...info, offset: 0, markdown: "一a🌊⚓", hasMore: false });
    const part = (await read({ ...args, offset: 3, max_bytes: 4 })).body;
    expect(part).toMatchObject({ ...info, markdown: "a", nextOffset: 4, hasMore: true });
    const reads = vi.spyOn(sql, "all");
    const last = (await read({ ...args, offset: part.nextOffset })).body;
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    reads.mockRestore();
    expect(rows.find(row => row.part)?.part).toHaveLength(8);
    expect(last).toMatchObject({ ...info, offset: 4, markdown: "🌊⚓", hasMore: false });
    expect(last.nextOffset).toBeUndefined();
    expect((await read({ revision: 1, end_offset: 3 })).body.markdown).toBe("一");
    expect((await read({ revision: 1, end_offset: info.bytes })).body.markdown).toBe(markdown);
  });

  it("validates both ends against the saved revision even beyond the first part", async () => {
    const { read, doc, client } = await setup("1234567🌊A");
    for (const args of [{ end_offset: 5 }, { revision: 1, offset: 1, end_offset: 1 },
      { revision: 1, offset: 2, end_offset: 1 }, { revision: 1, offset: 8, end_offset: 12 },
      ...[8, 9, 10, 13, Number.MAX_SAFE_INTEGER].map(end_offset => ({ revision: 1, max_bytes: 4, end_offset }))]) {
      expect((await read(args)).body.error.code).toBe("invalid_request");
    }
    for (const end_offset of [-1, 0, 2.5]) {
      const result = await client.callTool({ name: "document_history", arguments: { ...doc, revision: 1, end_offset } });
      expect(result.isError).toBe(true);
    }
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
    const { read, outline, store, id, reference, actor } = await setup("Private old draft", 2);
    const part = (await read({ revision: 1, max_bytes: 5 })).body;
    expect(part.markdown).toBe("Priva");
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "Private middle draft" });
    store.replaceDocument(actor, reference, { id, baseRevision: 2, markdown: "Private new draft" });
    const denied = async (revision: number, code = "not_found") => {
      const { body, isError } = await read({ revision, offset: part.nextOffset });
      expect(isError).toBe(true);
      expect(body.error.code).toBe(code);
      expect(JSON.stringify(body)).not.toContain("draft");
      const page = await outline({ revision });
      expect(page.body.error.code).toBe(code);
      expect(page.body.sections).toBeUndefined();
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
      const result = await call("document_outline", { ...doc, revision: 1 });
      expect(result.body.error.code).toBe(code);
      expect(result.body.sections).toBeUndefined();
    }
    const { token } = store.openProject(actor.userId, "Other", true);
    const limited = await apiKeys.create(actor.userId, { name: "Other project", access: "read", projects: [token] });
    const { call } = await connect(fetch, limited.key);
    await expect(call("document_history", args)).rejects.toMatchObject({ code: 403 });
    await expect(call("document_outline", { ...doc, revision: 1 })).rejects.toMatchObject({ code: 403 });
  });
});

describe("document_outline", () => {
  it("uses website targets and original source ranges across Markdown blocks and edits", async () => {
    const preface = "\uFEFFLead 🌱\r\n\n[reef]: https://example.org\r\n\r\n" +
      "~~~text\n# Plan\n~~~\n\n> # Plan\r\n\r\n- # Plan\n\n";
    const first = "# Plan\r\nKeep the budget private.\r";
    const child = "  ## *Cost* [🌊](#plan)\n£30\r\n\n### Week\rNotes\r\n\r\n";
    const second = "Plan-1\r\n======\r\nLook at [reef].\n\n";
    const third = "# Plan\n## 日本語\n";
    const markdown = preface + first + child + second + third + "# Z";
    const { outline, read, store, userId, actor, id, reference } = await setup(markdown);
    const before = store.getIndex(userId, reference);
    const { body, isError } = await outline();
    expect(isError).toBe(false);
    expect(store.getIndex(userId, reference)).toEqual(before);
    expect(body).toMatchObject({ id, reference, revision: 1, bytes: Buffer.byteLength(markdown), hasMore: false });
    expect(body.nextPage).toBeUndefined();
    expect(JSON.stringify(body)).not.toMatch(/budget|£30|Notes|example\.org/);
    const options = taskMarkdown("/task");
    const page = renderDocument(markdown, options);
    expect(page.sections).toHaveLength(9);
    expect(body.sections).toHaveLength(7);
    const sources = [first + child, child, "### Week\rNotes\r\n\r\n", second, third, "## 日本語\n", "# Z"];
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "# Changed" });
    expect((await outline()).body).toEqual(body);
    expect((await outline({ revision: 2 })).body.sections[0].label).toBe("Changed");
    for (const [i, source] of sources.entries()) {
      const section = body.sections[i];
      const { offset, endOffset, target } = section;
      const heading = page.sections[i + 2]!;
      expect(section).toMatchObject(heading);
      expect(target).toBe(`document:${id}?revision=1#${heading.id}`);
      expect(renderMarkdown(`[Read](${target})`, options)).toContain(`href="/task/documents/${id}?revision=1#${heading.id}"`);
      expect(page.html).toContain(`id="${heading.id}"`);
      expect(endOffset - offset).toBe(Buffer.byteLength(source));
      const part = (await read({ revision: 1, offset, end_offset: endOffset })).body;
      expect(part).toMatchObject({ markdown: source, hasMore: false, revision: 1, offset, endOffset });
    }
  });

  it("pages named headings with stable duplicates, short labels and ends outside the page", async () => {
    const repeated = "## Stop\nCheck.\n".repeat(19);
    const long = "😀".repeat(1000);
    const markdown = repeated + "# Main\n## " + long + "\n\n# End\n## Stop\n";
    const { outline, read, client, doc } = await setup(markdown);
    const first = (await outline()).body;
    expect(first).toMatchObject({ hasMore: true, nextPage: 2 });
    expect(first.sections).toHaveLength(20);
    expect(first.sections[0]).toMatchObject({ id: "h-stop", label: "Stop", occurrence: "1 of 20", offset: 0 });
    const main = first.sections[19];
    expect((await read({ revision: 1, offset: main.offset, end_offset: main.endOffset })).body.markdown)
      .toBe("# Main\n## " + long + "\n\n");
    const last = (await outline({ page: first.nextPage })).body;
    expect(last.hasMore).toBe(false);
    expect(last.sections).toHaveLength(3);
    expect(last.sections[0].label).toBe("😀".repeat(119) + "…");
    expect(last.sections[2]).toMatchObject({ occurrence: "20 of 20", endOffset: first.bytes });
    expect((await outline({ page: 3 })).body.error.code).toBe("invalid_request");
    for (const args of [{}, { revision: 0 }, { revision: 1, page: 0 }, { revision: 1, page: 1.5 }]) {
      expect((await client.callTool({ name: "document_outline", arguments: { ...doc, ...args } })).isError).toBe(true);
    }
  });

  it("handles an empty outline and preserves a large section while reading in parts", async () => {
    const { outline, read, store, reference, id, actor } = await setup("No title\n\n#\n\n    # sample\n");
    expect((await outline()).body).toMatchObject({ sections: [], hasMore: false });
    const source = "Line 1\r\nLine 2\r\n------\r\n" + "字💡\r".repeat(4500);
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "Intro\r\n\r\n" + source + "# Done" });
    const section = (await outline({ revision: 2 })).body.sections[0];
    expect(section).toMatchObject({ label: "Line 1 Line 2", depth: 2, offset: 9 });
    let text = "", offset = section.offset;
    for (let n = 0; n < 15; n++) {
      const { body } = await read({ revision: 2, offset, end_offset: section.endOffset });
      expect(body.markdown.length).toBeGreaterThan(0);
      text += body.markdown;
      if (!body.hasMore) break;
      offset = body.nextOffset;
    }
    expect(text).toBe(source);
  });

  it("keeps oversized bodies out of the outline query and offers a partial read", async () => {
    const { sql, outline, read } = await setup("# Huge\n" + "あ".repeat(44000), 50, 180000);
    const reads = vi.spyOn(sql, "all");
    const { body } = await outline();
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    reads.mockRestore();
    expect(body.error).toMatchObject({ code: "limit_exceeded", maxBytes: 131072 });
    expect(body.error.message).toContain("document_history");
    expect(rows.some(row => row.body)).toBe(false);
    expect((await read({ revision: 1, max_bytes: 7 })).body.markdown).toBe("# Huge\n");
  });
});
