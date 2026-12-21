/** Write scenarios for an isolated server configured with LIMIT_DOCUMENT_BYTES=1000. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connect, temporarySignIn, withCleanup, type Owner, type Target } from "./test-client.js";

type Agent = Awaited<ReturnType<typeof connect>>;

const tools = [
  "read_guide", "open_project", "list_projects", "list_brains", "search_brains", "find_links", "check_links", "create_brain", "read_index", "update_brain",
  "read_documents", "create_document", "replace_document", "patch_document", "patch_documents", "rename_document", "delete_document",
  "document_history", "document_outline", "compare_document", "restore_document", "list_activity", "get_changes", "upload_image", "create_image_upload", "read_image", "update_image", "rotate_image_url", "delete_image",
  "create_request", "list_requests", "read_requests", "update_request", "close_brain",
];

async function checkGuide({ client }: Agent) {
  const inventory = await client.listTools();
  assert.deepEqual(inventory.tools.map((t) => t.name).sort(), [...tools].sort(), "Unexpected MCP tool inventory.");
  const projects = inventory.tools.find(t => t.name === "list_projects")!;
  assert.equal(projects.annotations?.readOnlyHint, true);
  assert(projects.inputSchema.properties?.query && projects.inputSchema.properties.limit && projects.inputSchema.properties.cursor);
  assert(!projects.inputSchema.required?.length);
  const tasks = inventory.tools.find(t => t.name === "list_brains")!;
  assert.equal(tasks.annotations?.readOnlyHint, true);
  assert(tasks.inputSchema.properties?.limit && tasks.inputSchema.properties?.cursor);
  assert(!tasks.inputSchema.required?.length);
  const activity = inventory.tools.find(t => t.name === "list_activity")!;
  assert.equal(activity.annotations?.readOnlyHint, true);
  assert.deepEqual(Object.keys(activity.inputSchema.properties ?? {}).sort(), ["cursor", "limit", "project", "reference", "type"]);
  assert(!activity.inputSchema.required?.length);
  const open = inventory.tools.find(t => t.name === "open_project")!;
  assert(open.inputSchema.properties?.include_brains);
  assert.deepEqual(open.inputSchema.required, ["name"]);
  const search = inventory.tools.find((t) => t.name === "search_brains")!;
  assert.equal(search.annotations?.readOnlyHint, true);
  assert.deepEqual(search.inputSchema.required, ["query"]);
  assert(search.inputSchema.properties?.type, "Clients need to discover the optional search categories.");
  assert(search.inputSchema.properties?.include_location, "Clients need to discover search locations.");
  const requests = inventory.tools.find(t => t.name === "list_requests")!;
  assert.equal(requests.annotations?.readOnlyHint, true);
  assert(requests.inputSchema.properties?.compact, "Clients need to discover compact request lists.");
  assert(requests.inputSchema.properties?.omit_results, "Clients need to discover list_requests without result text.");
  assert(requests.inputSchema.properties?.order, "Clients need to discover the list_requests order.");
  assert(!requests.inputSchema.required?.length);
  const readRequests = inventory.tools.find(t => t.name === "read_requests")!;
  assert.equal(readRequests.annotations?.readOnlyHint, true);
  assert.deepEqual(readRequests.inputSchema.required, ["reference", "request_ids"]);
  assert(readRequests.inputSchema.properties?.known_revisions, "Clients need to discover request refresh.");
  const index = inventory.tools.find(t => t.name === "read_index")!;
  assert.equal(index.annotations?.readOnlyHint, true);
  assert.deepEqual(index.inputSchema.required, ["reference"]);
  assert(index.inputSchema.properties?.compact);
  const documents = inventory.tools.find(t => t.name === "read_documents")!;
  assert.equal(documents.annotations?.readOnlyHint, true);
  assert.deepEqual(documents.inputSchema.required, ["reference", "document_ids"]);
  assert(documents.inputSchema.properties?.known_revisions, "Clients need to discover document refresh.");
  const history = inventory.tools.find(t => t.name === "document_history")!;
  assert.equal(history.annotations?.readOnlyHint, true);
  assert.deepEqual(history.inputSchema.required, ["reference", "document_id"]);
  assert(history.inputSchema.properties?.offset && history.inputSchema.properties?.max_bytes);
  assert(history.inputSchema.properties.end_offset);
  const outline = inventory.tools.find(t => t.name === "document_outline")!;
  assert.equal(outline.annotations?.readOnlyHint, true);
  assert.deepEqual(outline.inputSchema.required, ["reference", "document_id", "revision"]);
  assert(outline.inputSchema.properties?.page);
  const links = inventory.tools.find(t => t.name === "find_links")!;
  assert.equal(links.annotations?.readOnlyHint, true);
  assert.deepEqual(links.inputSchema.required, ["reference", "type", "id"]);
  assert(links.inputSchema.properties?.page && links.inputSchema.properties.expected_cursor);
  const checkLinks = inventory.tools.find(t => t.name === "check_links")!;
  assert.equal(checkLinks.annotations?.readOnlyHint, true);
  assert.deepEqual(checkLinks.inputSchema.required, ["reference"]);
  assert(checkLinks.inputSchema.properties?.page && checkLinks.inputSchema.properties.expected_cursor && checkLinks.inputSchema.properties.max_pages);
  const compare = inventory.tools.find(t => t.name === "compare_document")!;
  assert.equal(compare.annotations?.readOnlyHint, true);
  assert.deepEqual(compare.inputSchema.required, ["reference", "document_id", "from_revision", "to_revision"]);
  assert(compare.inputSchema.properties?.offset);
  const batch = inventory.tools.find(t => t.name === "patch_documents")!;
  assert.deepEqual(batch.inputSchema.required, ["reference", "patches"]);
  assert(batch.inputSchema.properties?.idempotency_key);
  assert(!batch.annotations?.readOnlyHint);
  const restore = inventory.tools.find((t) => t.name === "restore_document")!;
  assert.equal(restore.annotations?.destructiveHint, true);
  assert.deepEqual(restore.inputSchema.required, ["reference", "document_id", "source_revision", "base_revision"]);
  const replaceUrl = inventory.tools.find(t => t.name === "rotate_image_url")!;
  assert.equal(replaceUrl.annotations?.destructiveHint, true);
  assert.deepEqual(replaceUrl.inputSchema.required, ["reference", "image_id", "base_revision"]);
  assert(replaceUrl.inputSchema.properties?.idempotency_key);
  const edit = inventory.tools.find(t => t.name === "update_brain")!;
  assert(edit.inputSchema.properties?.expected_cursor);
  assert.deepEqual(edit.inputSchema.required, ["reference"]);
  const close = inventory.tools.find((t) => t.name === "close_brain")!;
  assert(close.inputSchema.properties?.expected_cursor, "The server must advertise the close guard before clients use it.");
  assert(!close.inputSchema.required?.includes("expected_cursor"));
  assert((await client.listPrompts()).prompts.some((p) => p.name === "agent-brain"));
  assert((await client.listResources()).resources.some((r) => r.uri === "agentbrain://guide"));

  const path = new URL("../plugins/agentbrain/skills/agent-brain/SKILL.md", import.meta.url);
  const skill = readFileSync(path, "utf8").replace(/^---\n[\s\S]*?\n---\n+/, "");
  const tool = await client.callTool({ name: "read_guide", arguments: {} });
  const first = (tool.content as { type: string; text?: string }[])[0];
  assert(first?.type === "text" && first.text === skill, "The guide tool differs from the packaged skill.");
  const prompt = (await client.getPrompt({ name: "agent-brain" })).messages[0]?.content;
  assert(prompt?.type === "text" && prompt.text.endsWith(skill), "The guide prompt differs from the packaged skill.");
  const resource = (await client.readResource({ uri: "agentbrain://guide" })).contents[0];
  assert(resource && "text" in resource && resource.text === skill, "The guide resource differs from the packaged skill.");
}

async function required(agent: Agent, name: string, args: Record<string, unknown>) {
  const result = await agent.call(name, args);
  assert(!result.isError, `${name} failed: ${result.body.error?.code}`);
  return result.body;
}

async function checkRelatedEdits(a: Agent, b: Agent, reference: string) {
  const ids: string[] = [];
  for (const title of ["Decisions", "Handover"]) {
    const result = await required(a, "create_document", { reference, title, markdown: "Friday" });
    ids.push(result.document.id);
  }
  const patches = ids.map(document_id => ({ document_id, base_revision: 1, edits: [{ find: "Friday", replace: "Monday" }] }));
  const args = { reference, patches, idempotency_key: crypto.randomUUID() };
  const changed = await required(b, "replace_document", { reference, document_id: ids[1], base_revision: 1, markdown: "Friday afternoon" });
  const stale = await a.call("patch_documents", args);
  assert.equal(stale.body.error?.code, "conflict");
  assert.equal(stale.body.error?.documentId, ids[1], "patch_documents must identify the stale document");
  assert.equal((await required(b, "read_index", { reference })).cursor, changed.cursor);
  patches[1]!.base_revision = changed.document.revision;
  const saved = await required(a, "patch_documents", args);
  assert.deepEqual(await required(a, "patch_documents", args), { ...saved, replayed: true });
  const current = await required(b, "read_documents", { reference, document_ids: ids });
  assert.deepEqual(current.documents.map((d: { markdown: string }) => d.markdown), ["Monday", "Monday afternoon"]);
  assert(!("unchanged" in current));
  const known_revisions = ids.map((document_id, i) => ({ document_id, revision: i === 0 ? current.documents[0].revision : 1 }));
  const refreshed = await required(a, "read_documents", { reference, document_ids: ids, known_revisions });
  assert.deepEqual(refreshed, { documents: [current.documents[1]], unchanged: [ids[0]], missing: [] }, "read_documents must skip only matching revisions");
  assert.equal((await required(b, "read_index", { reference })).cursor, saved.cursor);
  assert.equal(saved.documents.length, 2);
  for (const doc of saved.documents) {
    await required(a, "delete_document", { reference, document_id: doc.id, base_revision: doc.revision });
  }
  assert.deepEqual(await required(b, "read_documents", { reference, document_ids: ids, known_revisions }),
    { documents: [], unchanged: [], missing: ids }, "read_documents must discard deleted copies");
}

async function raceEdits(a: Agent, b: Agent, reference: string, document_id: string, cursor: string) {
  const doc = { reference, document_id };
  // Wait for all attempts, even on transport failure, before cleanup can close the brain.
  const writes = await Promise.allSettled(Array.from({ length: 10 }, async (_, index) => {
    const agent = index % 2 === 0 ? a : b;
    const markdown = "Measurement " + index;
    const result = await agent.call("replace_document", { ...doc, base_revision: 1, markdown });
    return { ...result, markdown, agent };
  }));
  const results = writes.map((attempt) => {
    if (attempt.status === "rejected") throw attempt.reason;
    return attempt.value;
  });
  const winners = results.filter((r) => !r.isError);
  const conflicts = results.filter((r) => r.isError && r.body.error?.code === "conflict");
  assert.equal(winners.length, 1, "Exactly one replacement should commit.");
  assert.equal(conflicts.length, 9);
  assert(conflicts.every((r) => r.body.error.current.revision === 2));
  const winner = winners[0]!;
  assert.equal(winner.body.document.revision, 2);
  const other = winner.agent === a ? b : a;
  const merged = winner.markdown + "\nChecked";
  const patch = await required(other, "patch_document", {
    ...doc, base_revision: 2, edits: [{ find: winner.markdown, replace: merged }],
  });
  assert.equal(patch.document.revision, 3);
  const history = await required(a, "document_history", doc);
  assert.deepEqual(history.revisions.map((r: { revision: number }) => r.revision), [3, 2, 1]);
  assert.equal((await required(b, "document_history", { ...doc, revision: 2 })).markdown, winner.markdown);
  const diff = await required(b, "compare_document", { ...doc, from_revision: 2, to_revision: 3 });
  assert.deepEqual(diff.changes, [{ after: 2, text: "Checked" }]);
  assert.equal(diff.addedLines, 1);
  assert.equal(diff.removedLines, 0);
  assert.equal(diff.hasMore, false);
  const changes = await required(a, "get_changes", { reference, cursor });
  assert.deepEqual(changes.events.map((e: { type: string; revision: number }) => [e.type, e.revision]),
    [["document.updated", 2], ["document.updated", 3]]);
  assert.equal(changes.hasMore, false);
  const args = { reference, document_ids: [document_id] };
  for (const agent of [a, b]) assert.equal((await required(agent, "read_documents", args)).documents[0].markdown, merged);
  return merged;
}

export async function checkMcpScenarios(server: Target, owner: Owner) {
  for (const method of ["GET", "DELETE"]) {
    const response = await server.fetch(server.base + "/mcp", { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
    await response.body?.cancel();
  }

  await withCleanup(async (defer) => {
    async function agent(name: string) {
      const grant = await temporarySignIn(server, name, owner, defer);
      const connection = await connect(server, grant.access_token, name);
      defer(() => connection.client.close());
      return connection;
    }
    const a = await agent("MCP writer A");
    const b = await agent("MCP writer B");
    await checkGuide(a);

    const project = `MCP checks ${process.env.GITHUB_RUN_ID ?? "local"}-${crypto.randomUUID()}`;
    const create = { project, title: "Survey", idempotency_key: crypto.randomUUID() };
    const active = new Set<string>();
    async function createBrain(input: Record<string, unknown>) {
      const brain = await required(a, "create_brain", input);
      const ref = brain.reference;
      assert(ref);
      if (!active.has(ref)) {
        active.add(ref);
        defer(async () => {
          if (!active.has(ref)) return;
          const cleanup = await required(a, "close_brain", { reference: ref, export: true });
          assert.equal(cleanup.export?.reference, ref);
        });
      }
      return brain;
    }
    const brain = await createBrain(create);
    const { reference, project: { token } } = brain;
    assert.deepEqual(await createBrain(create), { ...brain, replayed: true });
    const reopened = await required(b, "open_project", { name: "  " + project.toUpperCase() + "  " });
    assert.equal(reopened.token, token);
    assert.equal(reopened.brains.length, 1);
    assert.deepEqual(await required(b, "open_project", { name: token, include_brains: false }), { name: project, token, created: false });
    assert.deepEqual(await required(a, "list_brains", { project: token, limit: 1 }), {
      brains: reopened.brains, hasMore: false, nextCursor: null,
    });
    assert.match(reference, /^agentBrain:[a-z0-9]{26}\.[a-z0-9]{26}$/);
    const task = reference.split(".")[1];
    assert.equal(reference, `agentBrain:${token}.${task}`);
    assert.equal((await required(b, "read_index", { reference: "agentBrain:" + task })).reference, reference);
    const other = await required(a, "open_project", { name: project + " other" });
    const lookup = { query: project.toUpperCase(), limit: 1 };
    const found = await required(b, "list_projects", lookup);
    assert.deepEqual(found.projects, [{ name: project, token, activeBrains: 1 }]);
    assert(found.hasMore && found.nextCursor);
    assert.deepEqual(await required(b, "list_projects", { ...lookup, cursor: found.nextCursor }), {
      projects: [{ name: other.name, token: other.token, activeBrains: 0 }], hasMore: false, nextCursor: null,
    });
    const wrong = await b.call("read_index", { reference: `agentBrain:${other.token}.${task}` });
    assert.equal(wrong.body.error?.code, "not_found");

    // An older title edit must not overwrite work reviewed by the other client.
    const rename = { reference, title: "Survey results", expected_cursor: brain.cursor, idempotency_key: crypto.randomUUID() };
    const renamed = await required(a, "update_brain", rename);
    assert.equal(renamed.title, rename.title);
    const outdated = await b.call("update_brain", { reference, title: "Old draft", expected_cursor: brain.cursor });
    assert(outdated.isError);
    assert.equal(outdated.body.error?.code, "conflict");
    assert.equal(outdated.body.error.latestCursor, renamed.cursor);
    assert.deepEqual(await required(b, "read_index", { reference }), renamed);

    const browse = { project: token, type: "brain", limit: 1 };
    const newest = await required(b, "list_activity", browse);
    assert(newest.hasMore && newest.nextCursor, "list_activity must offer a continuation");
    assert.equal(newest.events.length, 1);
    assert.equal(newest.events[0].reference, reference);
    assert.equal(newest.events[0].brainTitle, rename.title);
    assert.equal(newest.events[0].type, "brain.updated");
    const prior = await required(b, "list_activity", { ...browse, cursor: newest.nextCursor });
    assert.equal(prior.events[0].type, "brain.created");
    assert.equal(prior.hasMore, false);
    assert.equal(prior.nextCursor, null);
    assert.deepEqual((await required(a, "list_activity", { reference })).events, [...newest.events, ...prior.events]);
    assert.deepEqual(await required(b, "list_activity", { project: other.token }), { events: [], hasMore: false, nextCursor: null });
    assert.equal((await required(a, "read_index", { reference })).cursor, renamed.cursor);

    const input = { reference, title: "Measurements", description: "Sizes", markdown: ("x".repeat(700) + "\n\n# Size\n3 m\n# Weight\n").padEnd(800, "y"), idempotency_key: crypto.randomUUID() };
    const created = await required(a, "create_document", input);
    assert(created.warnings.some((warning: string) => warning.includes("800 of 1000")));
    assert.deepEqual(await required(a, "create_document", input), { ...created, replayed: true });
    assert.deepEqual(await required(a, "update_brain", rename), { ...renamed, replayed: true });
    const document_id = created.document.id;
    const matches = await required(b, "search_brains", { project: token, query: "x".repeat(30) });
    assert.equal(matches.hits.length, 1);
    assert.equal(matches.hits[0].reference, reference);
    assert.equal(matches.hits[0].documentId, document_id);
    assert.equal(matches.hasMore, false);
    assert(!("match" in matches.hits[0]));
    const located = await required(b, "search_brains", { reference, query: "X".repeat(30), include_location: true });
    const { match } = located.hits[0];
    assert.deepEqual(match, { field: "markdown", revision: 1, offset: 0 });
    const tooLarge = await b.call("replace_document", { reference, document_id, base_revision: 1, markdown: "x".repeat(1001) });
    assert.equal(tooLarge.body.error?.code, "limit_exceeded");
    const before = await required(b, "read_index", { reference });
    assert.equal(before.cursor, created.cursor);
    assert.deepEqual(before.documents, [created.document]);
    const merged = await raceEdits(a, b, reference, document_id, created.cursor);
    const doc = { reference, document_id };
    const passage = await required(a, "document_history", { ...doc, revision: match.revision, offset: match.offset, max_bytes: 30 });
    assert.equal(passage.markdown, input.markdown.slice(0, 30));
    const saved = await required(b, "document_history", { ...doc, revision: 1 });
    assert.equal(saved.description, input.description);
    const part = { ...doc, revision: 1, max_bytes: 500 };
    const start = await required(a, "document_history", part);
    assert(start.hasMore);
    assert.equal(start.nextOffset, 500);
    const end = await required(b, "document_history", { ...part, offset: start.nextOffset });
    assert.equal(end.hasMore, false);
    assert.equal(end.bytes, input.markdown.length);
    assert.equal(start.markdown + end.markdown, input.markdown);
    const outline = await required(a, "document_outline", { ...doc, revision: 1 });
    assert.equal(outline.hasMore, false);
    assert.equal(outline.sections.length, 2);
    const { target, offset, endOffset } = outline.sections[0];
    assert.equal(target, `document:${document_id}?revision=1#h-size`);
    const section = await required(b, "document_history", { ...doc, revision: 1, offset, end_offset: endOffset });
    assert.equal(section.markdown, "# Size\n3 m\n");
    assert.equal(section.hasMore, false);
    const restore = { ...doc, source_revision: 1, base_revision: 3, idempotency_key: crypto.randomUUID() };
    const restored = await required(b, "restore_document", restore);
    assert.equal(restored.document.revision, 4);
    assert.deepEqual(await required(b, "restore_document", restore), { ...restored, replayed: true });
    const read = await required(a, "read_documents", { reference, document_ids: [document_id] });
    assert.equal(read.documents[0].markdown, input.markdown);
    assert.equal((await required(a, "document_history", { ...doc, revision: 3 })).markdown, merged);
    await required(a, "restore_document", { ...doc, source_revision: 3, base_revision: 4 });
    await checkRelatedEdits(a, b, reference);

    const photo = await required(a, "upload_image", {
      reference, title: "Scale", description: "Reference drawing",
      data_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    });
    const pictures = await required(b, "search_brains", { type: "images", query: "drawing", project: token });
    assert.equal(pictures.hits.length, 1);
    assert.equal(pictures.hits[0].imageId, photo.image.id);
    const replaceUrl = { reference, image_id: photo.image.id, base_revision: 1, idempotency_key: crypto.randomUUID() };
    const rotated = await required(b, "rotate_image_url", replaceUrl);
    assert.equal(rotated.image.id, photo.image.id);
    assert.notEqual(rotated.image.url, photo.image.url);
    assert.deepEqual(await required(b, "rotate_image_url", replaceUrl), { ...rotated, replayed: true });
    assert.equal((await required(a, "read_index", { reference })).images[0].url, rotated.image.url);
    for (const [url, status] of [[photo.image.url, 404], [rotated.image.url, 200]] as const) {
      const path = new URL(url).pathname;
      assert.match(path, /^\/i\/[0-9a-z]{26}\.png$/);
      const response = await server.fetch(server.base + path);
      await response.body?.cancel();
      assert.equal(response.status, status, "rotate_image_url must replace the public link");
    }

    const request = { reference, to: "Reviewer", details: `Read [Measurements](document:${document_id}).` };
    const older = await required(a, "create_request", {
      ...request, title: "Check units", details: request.details + " ![Chart](image:0123456789abcdef)",
    });
    const newer = await required(a, "create_request", { ...request, title: "Check totals", deliver_to: "Field notebook" });
    const incoming = await required(b, "find_links", { reference, type: "document", id: document_id, expected_cursor: newer.cursor });
    const report = await required(b, "check_links", { reference, expected_cursor: newer.cursor, max_pages: 3 });
    assert.deepEqual(report, {
      reference, cursor: newer.cursor, checked: 3, partial: false, throughPage: 1, hasMore: false, nextPage: null,
      reports: [{
        id: older.request.id, revision: 1, title: "Check units", field: "details",
        findings: [{ issue: "missing_image", destination: "image:0123456789abcdef", count: 1 }],
      }],
    }, "check_links must identify the source of the missing picture");
    assert.equal(incoming.cursor, newer.cursor);
    assert.equal(incoming.hasMore, false);
    assert.deepEqual(incoming.sources.map((s: { id: string }) => s.id).sort(), [older.request.id, newer.request.id].sort());
    for (const source of incoming.sources) {
      assert.equal(source.field, "details");
      assert.equal(source.count, 1);
      assert(!("details" in source));
    }
    const requests = await required(b, "search_brains", { type: "requests", query: "totals", reference });
    assert.equal(requests.hits.length, 1);
    assert.equal(requests.hits[0].requestId, newer.request.id);
    const filters = { reference, to: "reviewer", limit: 1 };
    const page = await required(b, "list_requests", filters);
    assert(page.hasMore && page.nextCursor);
    assert.equal(page.requests.length, 1);
    assert.equal(page.requests[0].id, newer.request.id);
    assert(!("details" in page.requests[0]));
    const metadata = await required(b, "list_requests", { ...filters, omit_results: true });
    const { result: progress, ...notice } = page.requests[0];
    assert.deepEqual(metadata, {
      ...page, requests: [{ ...notice, hasResult: progress !== null }],
    }, "list_requests must omit result text and preserve delivery metadata");
    const compact = await required(b, "list_requests", { ...filters, compact: true });
    const { id, brainTitle, to, title, status, revision, updatedAt } = page.requests[0];
    assert.deepEqual(compact, {
      ...page, requests: [{ id, reference, brainTitle, to, title, status, revision, updatedAt, hasResult: false }],
    }, "list_requests must respect compact and preserve paging");
    const short = await required(b, "read_index", { reference, compact: true });
    assert.equal(short.cursor, newer.cursor, "read_index must return the same task cursor");
    assert.equal(short.images[0].id, rotated.image.id);
    assert.equal(short.images[0].revision, rotated.image.revision);
    assert(!("url" in short.images[0]), "read_index must omit public image links in compact mode");
    assert.equal(short.documents[0].id, document_id);
    assert(!("description" in short.documents[0]));
    assert.deepEqual(short.requests.map((r: { id: string }) => r.id), [older.request.id, newer.request.id]);
    assert.deepEqual(short.requests[1], { id, to, title, status, revision, updatedAt, hasResult: false }, "read_index must omit request text");
    const selected = await required(b, "read_requests", { reference, request_ids: [compact.requests[0].id] });
    assert.deepEqual(selected.requests, [newer.request], "read_requests must return the selected request in full");
    assert.equal(selected.requests[0].deliverTo, "Field notebook");
    assert.equal(selected.requests[0].details, request.details);
    const refreshed = await required(b, "read_requests", {
      reference, request_ids: [id, older.request.id], known_revisions: [{ request_id: id, revision }],
    });
    assert.deepEqual(refreshed, { requests: [older.request], unchanged: [id], missing: [], brainTitle },
      "read_requests must skip only matching copies and give the latest task title");
    const last = await required(b, "list_requests", { ...filters, cursor: page.nextCursor });
    assert.equal(last.hasMore, false);
    assert.equal(last.requests[0].id, older.request.id);
    const ascending = { ...filters, order: "oldest", compact: true };
    const earliest = await required(b, "list_requests", ascending);
    assert.equal(earliest.requests[0].id, older.request.id, "list_requests must start at the oldest matching request");
    assert(earliest.hasMore && earliest.nextCursor, "list_requests must supply the next position in oldest-first order");
    assert.deepEqual(await required(b, "list_requests", { ...ascending, cursor: earliest.nextCursor }),
      { ...compact, hasMore: false, nextCursor: null }, "list_requests must continue toward newer requests");
    assert.deepEqual(await required(b, "list_requests", { project: token, to: "reviewer", limit: 1 }), page);
    assert.deepEqual(await required(b, "list_requests", { project: other.token }), { requests: [], hasMore: false, nextCursor: null });

    // The second request arrived after the first review. Closing must protect the newer work.
    const stale = await b.call("close_brain", { reference, export: true, expected_cursor: older.cursor });
    assert(stale.isError);
    assert.equal(stale.body.error.code, "conflict");
    assert.equal(stale.body.error.latestCursor, newer.cursor);
    const reviewed = await required(a, "read_index", { reference });
    assert.equal(reviewed.cursor, newer.cursor);
    assert.equal(reviewed.requests.length, 2);
    const result = await required(b, "close_brain", { reference, export: true, expected_cursor: reviewed.cursor });
    active.delete(reference);
    assert.equal(result.export.reference, reference);
    assert.equal(result.export.finalCursor, reviewed.cursor);
    assert.equal(result.export.documents.length, 1);
    assert.equal(result.export.documents[0].markdown, merged);
    assert.equal(result.export.requests.length, 2);
    assert.equal((await a.call("read_index", { reference })).body.error?.code, "brain_closed");

    // Exercise deliberate closure without an export only on a fresh, empty task.
    const empty = await createBrain({ project, title: "Empty" });
    const discard = await required(a, "close_brain", { reference: empty.reference, export: false, expected_cursor: empty.cursor });
    active.delete(empty.reference);
    assert.equal(discard.export, null);
    assert.equal((await b.call("read_index", { reference: empty.reference })).body.error?.code, "brain_closed");
  });
}
