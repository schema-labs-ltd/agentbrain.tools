import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { testPicture } from "../scripts/test-client.js";
import { taskArchive } from "../src/core/archive.js";
import { OWNER, testInstance } from "./helpers.js";

async function setup() {
  const t = testInstance({ LIMIT_DOCUMENT_BYTES: "200000", LIMIT_BRAIN_BYTES: "4000000" });
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "writer" };
  const { reference } = t.store.createBrain(actor, { project: "Survey & notes", title: '<Field> "🌊"', description: "Keep private" });
  const add = (markdown: string) => t.store.createDocument(actor, reference, { title: "測定 <guide>", markdown }).document;
  const snapshot = () => t.store.archiveSnapshot(userId, reference);
  return { ...t, userId, actor, reference, add, snapshot };
}

describe("offline reading copy", () => {
  it("keeps every original entry and links only to files in this snapshot", async () => {
    const { store, actor, reference, snapshot, add } = await setup();
    const image = store.createImage(actor, reference, { title: "Tidé & 海", data: testPicture().slice(0, 100) }).image;
    const doc = add("# Old measurements");
    const removed = add("Gone");
    store.deleteDocument(actor, reference, { id: removed.id, baseRevision: 1 });
    const request = store.createRequest(actor, reference, {
      to: "Review", title: "Check <notes>", details: "[Open](document:" + doc.id + ")",
    }).request;
    const markdown = [
      "# Report", "[Next](#field-notes)", "## Field notes", "## Field notes",
      "![Map](image:" + image.id + ")", "![Outside](https://example.invalid/a)",
      "[Ask](request:" + request.id + ")", "[Decision](request:" + request.id + "#result)",
      "[Old](document:" + doc.id + "?revision=1)", "[Deleted](document:" + removed.id + ")",
      "[Outside](https://example.invalid/test)", "[Relative](other/file.md)", "[Mail](mailto:a@example.invalid)",
      "<script>Text only</script>", "[Forward][one]", "[one]: DOCUMENT:" + doc.id.toUpperCase() + "?revision=2#h-field-notes-1",
      "~~~ts\nconst value = 1;\n~~~", "A | B\n---|---\n1 | 2",
    ].join("\n\n");
    store.replaceDocument(actor, reference, { id: doc.id, baseRevision: 1, markdown });
    const second = add("Second 🌍\r\n");
    store.updateRequest(actor, reference, {
      id: request.id, baseRevision: 1, status: "done", result: "[Report](document:" + second.id + ")",
    });
    const data = snapshot();
    const original = unzipSync(taskArchive(data));
    const copy = unzipSync(taskArchive(data, true));
    for (const [path, bytes] of Object.entries(original)) expect(copy[path]).toEqual(bytes);
    const additions = Object.keys(copy).filter(name => !(name in original)).sort();
    expect(additions).toEqual(["index.html", "reader/document-001.html", "reader/document-002.html", "reader/request-001.html", "reader/style.css"]);
    const text = (name: string) => strFromU8(copy[name]!);
    const index = text("index.html");
    expect(index).toContain("Survey &amp; notes");
    expect(index).toContain("&lt;Field&gt; &quot;🌊&quot;");
    expect(index).toContain("reader/document-002.html");
    expect(index).toContain("reader/request-001.html");
    const first = text("reader/document-001.html");
    expect(first).toContain('href="#h-field-notes"');
    expect(first).toContain('id="h-field-notes-1"');
    expect(first).toContain('href="document-001.html#h-field-notes-1"');
    expect(first).toContain('href="request-001.html"');
    expect(first).toContain('href="request-001.html#result"');
    expect(first).toContain("Revision 1 unavailable offline");
    expect(first).toContain("Document unavailable offline");
    expect(first).not.toContain("Old measurements");
    expect(first).toContain('src="../images/001-tide.png"');
    expect(first).toContain("&lt;script&gt;Text only&lt;/script&gt;");
    expect(first).toContain("<table>");
    expect(first).toContain("<pre>");
    const handover = text("reader/request-001.html");
    expect(handover).toContain('href="document-001.html"');
    expect(handover).toContain('href="document-002.html"');
    expect(handover).toContain('id="result"');
    for (const file of additions) {
      const body = text(file);
      expect(body).not.toContain(data.snapshot.images[0]!.url);
      expect(body).not.toMatch(/<script[\s>]|<form[\s>]|\/brains\/|example.invalid|@import|url\(/i);
      if (file.endsWith(".html")) {
        expect(body).toContain('http-equiv="Content-Security-Policy"');
        expect(body).toContain("default-src 'none'");
        for (const [, path] of body.matchAll(/(?:href|src)="([^"]*)"/g)) {
          const target = new URL(path!, "file:///example/" + file);
          expect(target.protocol).toBe("file:");
          expect(target.pathname.startsWith("/example/")).toBe(true);
          expect(copy[target.pathname.slice("/example/".length)]).toBeDefined();
        }
      }
    }
  });

  it("handles an empty task and missing pictures, requests and results", async () => {
    const { actor, reference, store, snapshot, add } = await setup();
    const empty = unzipSync(taskArchive(snapshot(), true));
    expect(strFromU8(empty["index.html"]!)).toContain("No documents, images or requests");
    const { request } = store.createRequest(actor, reference, { title: "Check", to: "Review" });
    add("![Gone](image:0123456789abcdef) [Old](request:0123456789abcdef) [Open](request:" + request.id + "#result)");
    const files = unzipSync(taskArchive(snapshot(), true));
    const doc = strFromU8(files["reader/document-001.html"]!);
    expect(doc).toContain("Image unavailable offline");
    expect(doc).toContain("Request unavailable offline");
    expect(strFromU8(files["reader/request-001.html"]!)).toContain("No result recorded");
  });

  it("checks the full Markdown budget before building any reading pages", async () => {
    const { add, snapshot } = await setup();
    for (let i = 0; i < 17; i++) add("🌊".repeat(32768));
    const data = snapshot();
    expect(() => taskArchive(data, true)).toThrow(/2 MiB/);
    expect(() => taskArchive(data)).not.toThrow();
  });

  it("keeps local headings in a request separate from the headings in its result", async () => {
    const { actor, reference, store, snapshot } = await setup();
    const details = "[Read](#update)\n\n# Update\n\nA | B\n---|---:\n1 | 2";
    const { request } = store.createRequest(actor, reference, { title: "Question", to: "Reviewer", details });
    store.updateRequest(actor, reference, {
      id: request.id, baseRevision: 1, status: "done", result: "[See](#h-update)\n\n# Update",
    });
    const page = strFromU8(unzipSync(taskArchive(snapshot(), true))["reader/request-001.html"]!);
    const ids = Array.from(page.matchAll(/ id="([^"]+)"/g), match => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("details-h-update");
    expect(ids).toContain("result-h-update");
    expect(page).toContain('href="#details-h-update">Read');
    expect(page).toContain('href="#result-h-update">See');
    expect(page).toContain('<td class="align-right">2</td>');
    expect(page).not.toContain(' style="');
  });
});
