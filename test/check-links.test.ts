import { describe, expect, it } from "vitest";
import { BASE, connect, OWNER, signIn, testInstance } from "./helpers.js";

async function setup() {
  const t = testInstance({ LIMIT_DOCUMENT_BYTES: "200000" }, { now: () => 1_800_000_000_000 });
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "author" };
  const { reference, project } = t.store.createBrain(actor, { project: "Tides" });
  const add = (markdown: string, title = "Review") => t.store.createDocument(actor, reference, { title, markdown }).document;
  const { key, summary } = await t.apiKeys.create(userId, { name: "Reader", access: "read", projects: [project.token] });
  const { client, call } = await connect(t.fetch, key);
  const check = (options = {}) => call("check_links", { reference, ...options });
  return { ...t, actor, userId, reference, add, client, check, summary, key };
}

describe("check_links", () => {
  it("reports the same source metadata as the private website without reading full documents into the reply", async () => {
    const { store, userId, reference, actor, add, client, check } = await setup();
    const tool = (await client.listTools()).tools.find(x => x.name === "check_links")!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.inputSchema.required).toEqual(["reference"]);
    expect(tool.inputSchema.properties).toHaveProperty("page");
    expect(tool.inputSchema.properties).toHaveProperty("expected_cursor");
    const chart = add("# Tide\n\nPrivate report", "Secret target");
    const { request } = store.createRequest(actor, reference, {
      to: "Reviewer", title: "Verify", details: "[Hidden label](document:" + chart.id + "?revision=2)", deliverTo: "https://private.invalid/",
    });
    const image = "![Hidden chart](image:0123456789abcdef)";
    store.updateRequest(actor, reference, { id: request.id, baseRevision: 1, status: "done", result: image + " " + image });
    const later = store.createRequest(actor, reference, { to: "Writer", title: "Private target" }).request;
    add(["Secret notes", "[Sample](https://example.invalid)", "[Good](document:" + chart.id + "#h-tide)",
      "[Old](document:" + chart.id + "#h-海)", "[Decision](request:" + later.id + "#result)"].join("\n\n"));
    const before = store.getIndex(userId, reference);
    const result = await check({ expected_cursor: before.cursor });
    expect(result.isError).toBe(false);
    const website = store.taskLinks(userId, reference, 1);
    expect(result.body).toEqual({
      reference, cursor: before.cursor, checked: 6, reports: website.check.reports, partial: false, throughPage: 1, hasMore: false, nextPage: null,
    });
    expect(result.body.reports).toHaveLength(3);
    expect(result.body.reports).toContainEqual({
      field: "result", id: request.id, revision: 2, title: "Verify",
      findings: [{ issue: "missing_image", destination: "image:0123456789abcdef", count: 2 }],
    });
    const text = JSON.stringify(result.body);
    expect(text).toContain("missing_heading");
    expect(text).toContain("no_result");
    expect(text).toContain("missing_revision");
    expect(text).not.toMatch(/Secret|Hidden|Private|invalid|deliverTo|issuedBy|markdown/);
    expect(store.getIndex(userId, reference)).toEqual(before);
    await client.close();
  });

  it("continues through clear pages, reports skipped fields and rejects a stale cursor", async () => {
    const { store, actor, reference, add, check } = await setup();
    expect((await check()).body).toMatchObject({ reports: [], checked: 0, partial: false, nextPage: null, hasMore: false });
    const title = "Field notes";
    const docs = Array.from({ length: 11 }, () => add("Example: no links", title)).sort((a, b) => a.id < b.id ? -1 : 1);
    const last = docs.at(-1)!;
    store.replaceDocument(actor, reference, { id: last.id, baseRevision: 1, markdown: "🌊".repeat(33000) });
    const first = (await check()).body;
    expect(first).toMatchObject({ checked: 0, reports: [], partial: false, hasMore: true, nextPage: 2 });
    const page = { page: first.nextPage, expected_cursor: first.cursor };
    const next = (await check(page)).body;
    expect(next).toMatchObject({
      cursor: first.cursor, checked: 0, partial: true, hasMore: false, nextPage: null,
      reports: [{ field: "document", id: last.id, title, revision: 2, skipped: "oversized", findings: [] }],
    });
    expect(JSON.stringify(next)).not.toContain("🌊");
    const { cursor } = store.replaceDocument(actor, reference, { id: last.id, baseRevision: 2, markdown: "# Results" });
    expect((await check(page)).body.error).toMatchObject({ code: "conflict", latestCursor: cursor });
    expect((await check()).body).toMatchObject({ cursor, hasMore: false, reports: [] });
  });

  it("marks a heading that needs manual review and a per-source destination limit as partial", async () => {
    const { add, check } = await setup();
    const target = add("# North\n" + "x".repeat(140000));
    const ref = "(document:" + target.id + "#h-north)";
    const id = add("[Heading]" + ref).id;
    const links = Array.from({ length: 25 }, (_, i) => "[Link](document:" + target.id + "?revision=" + (i + 1) + ")");
    const many = add(links.join("\n\n")).id;
    const { body } = await check();
    expect(body.partial).toBe(true);
    expect(body.reports).toContainEqual(expect.objectContaining({
      id, findings: [expect.objectContaining({ issue: "unchecked_heading" })],
    }));
    expect(body.reports).toContainEqual(expect.objectContaining({ id: many, skipped: "limit" }));
    expect(body.checked).toBe(20);
  });

  it("batches clear pages until a source needs attention, then resumes from the returned page", async () => {
    const { add, reference, actor, store, check, client } = await setup();
    const target = store.createRequest(actor, reference, { title: "Read", to: "Writer" }).request;
    const link = "[Open](request:" + target.id + ")";
    const rows = Array.from({ length: 42 }, () => add(link)).sort((a, b) => a.id < b.id ? -1 : 1);
    const source = rows[23]!;
    store.replaceDocument(actor, reference, { id: source.id, baseRevision: 1, markdown: "[Old](request:0123456789abcdef)" });
    const one = (await check()).body;
    expect(one).toMatchObject({ checked: 10, reports: [], throughPage: 1, nextPage: 2 });
    expect((await check({ max_pages: 2 })).body).toMatchObject({ checked: 20, reports: [], throughPage: 2, nextPage: 3 });
    const batch = (await check({ max_pages: 10 })).body;
    expect(batch).toMatchObject({ checked: 30, reports: [{ id: source.id }], throughPage: 3, nextPage: 4, hasMore: true });
    const rest = await check({ page: batch.nextPage, expected_cursor: batch.cursor, max_pages: 10 });
    expect(rest.body).toMatchObject({ checked: 12, reports: [], throughPage: 5, hasMore: false, nextPage: null });
    for (const max_pages of [0, 11, 1.5, "3", null]) {
      expect((await client.callTool({ name: "check_links", arguments: { reference, max_pages } })).isError).toBe(true);
    }
    await client.close();
  });

  it("stops a batch after a large page even when every link works", async () => {
    const { add, check } = await setup();
    const target = add("# Map");
    for (let i = 0; i < 14; i++) add("x".repeat(60000) + "\n\n[Map](document:" + target.id + "#h-map)");
    const first = (await check({ max_pages: 10 })).body;
    expect(first).toMatchObject({ checked: 10, reports: [], throughPage: 1, nextPage: 2, hasMore: true, partial: false });
  });

  it("requires a current read grant on a continuation", async () => {
    const { reference, key, summary, userId, apiKeys, fetch, check, add, client } = await setup();
    for (let i = 0; i < 11; i++) add("[Open](document:0123456789abcdef)");
    const { body } = await check();
    expect(body.hasMore).toBe(true);
    await client.close();
    expect(apiKeys.revoke(userId, summary.id)).toBe(true);
    const res = await fetch(BASE + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "check_links", arguments: { reference, page: body.nextPage, expected_cursor: body.cursor },
      } }),
    });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("0123456789abcdef");
  });

  it("checks continuations, read scope, account, project access and closure before reporting", async () => {
    const { reference, actor, client, check, store, add, apiKeys, fetch } = await setup();
    add("[Private](request:0123456789abcdef)");
    for (const extra of [{ page: 0 }, { page: 1.2 }, { page: 2 }, { page: 1_000_001 }, { expected_cursor: "01" },
      { page: 2, expected_cursor: "1" }, { expected_cursor: "9007199254740992" }, { expected_cursor: 1 }]) {
      const result = await client.callTool({ name: "check_links", arguments: { reference, ...extra } });
      expect(result.isError, JSON.stringify(extra)).toBe(true);
    }
    const other = store.createBrain(actor, { project: "Outside" });
    await expect(check({ reference: other.reference, page: 2, expected_cursor: "1" })).rejects.toMatchObject({ code: 403 });
    const foreign = store.upsertUser("unrelated@example.test", "unused");
    const { key } = await apiKeys.create(foreign, { name: "Other owner", access: "read" });
    const grant = await signIn(fetch, "Writer", "brain:write");
    for (const [token, code] of [[key, "forbidden"], [grant.access_token, "insufficient_scope"]] as const) {
      const connection = await connect(fetch, token);
      const { body } = await connection.call("check_links", { reference, expected_cursor: "0" });
      expect(body.error.code).toBe(code);
      expect(JSON.stringify(body)).not.toMatch(/reports|latestCursor|Private/);
      await connection.client.close();
    }
    store.closeBrain(actor, reference, false);
    expect((await check()).body.error.code).toBe("brain_closed");
    await client.close();
  });
});
