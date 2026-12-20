import { describe, expect, it, vi } from "vitest";
import { MAX_KEYS_PER_USER } from "../src/core/apikeys.js";
import { sha256Hex } from "../src/core/crypto.js";
import { BASE, connect, OWNER, signIn, testInstance } from "./helpers.js";

type T = ReturnType<typeof testInstance>;

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function session(t: T): Promise<string> {
  const res = await t.fetch(`${BASE}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
    body: new URLSearchParams({ email: OWNER.email, password: OWNER.password, next: "/" }).toString(),
    redirect: "manual",
  });
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

/** Create a key through the website form, as a signed-in user would. */
async function createKey(t: T, cookie: string, fields: { name: string; access?: string; projects?: string[]; lifetime?: string }, origin = BASE) {
  const body = new URLSearchParams({ name: fields.name, access: fields.access ?? "write" });
  if (fields.lifetime !== undefined) body.set("lifetime", fields.lifetime);
  for (const p of fields.projects ?? []) body.append("projects", p);
  const res = await t.fetch(`${BASE}/keys`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie },
    body: body.toString(),
  });
  const html = await res.text();
  const key = /<code class="ref secret" id="new-key">([^<]+)<\/code>/.exec(html)?.[1];
  return { res, html, key };
}

let rpcId = 0;
/** A raw MCP tools/call, exactly as curl or Anthropic's MCP connector would send it. */
async function call(t: T, key: string, name: string, args: Record<string, unknown> = {}) {
  const res = await t.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  let json: { result?: { isError?: boolean; content: { type: string; text: string }[] }; error?: unknown } | undefined;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  const first = json?.result?.content?.[0];
  return { status: res.status, json, isError: !!json?.result?.isError, body: first?.type === "text" ? JSON.parse(first.text) : undefined, text };
}

async function renameFixture() {
  let now = Date.UTC(2026, 11, 18, 12);
  const t = testInstance({}, { now: () => now });
  const cookie = await session(t);
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "fixture" };
  const { project, reference } = t.store.createBrain(actor, { project: "Orchard survey" });
  const name = 'Gauge "A" & <east>';
  const limited = await t.apiKeys.create(userId, { name, access: "write", projects: [project.token], lifetime: "1h" });
  const other = await t.apiKeys.create(userId, { name, access: "read" });
  const id = limited.summary.id;
  const path = "/keys/" + id + "/rename";
  const get = (url = path) => t.fetch(BASE + url, { headers: { cookie }, redirect: "manual" });
  const form = (label: string) => new URLSearchParams({ previous: name, name: label });
  const post = (body: URLSearchParams, headers: Record<string, string> = { origin: BASE }, url = path) =>
    t.fetch(BASE + url, { method: "POST", headers: { cookie, ...headers }, body, redirect: "manual" });
  return { t, actor, name, userId, get, form, post, path, id, limited, other, reference, expire: () => { now += 3_600_000; } };
}

describe("renaming API keys", () => {
  it("renames just the chosen live API key, preserving its limits, bearer value and earlier attribution", async () => {
    const { t, get, form, post, path, actor, reference, id, name, limited, other } = await renameFixture();
    expect(await (await get("/keys")).text()).toContain('href="' + path + '"');
    const view = await get();
    expect(view.status).toBe(200);
    expect(view.headers.get("cache-control")).toContain("private");
    const html = await view.text();
    expect(html).toContain('name="previous" value="Gauge &quot;A&quot; &amp; &lt;east&gt;"');
    expect(html).toContain(limited.summary.hint + "…");
    expect(html).toContain("Only Orchard survey");
    expect(html).not.toContain(other.summary.hint);
    expect(html.includes(limited.key) || html.includes(other.key)).toBe(false);
    const before = await call(t, limited.key, "create_document", { reference, title: "Gauge", markdown: "One" });
    const document_id = before.body.document.id;
    const rows = () => t.sql.all<{ id: string; name: string }>("SELECT * FROM api_keys ORDER BY id");
    const previous = rows();
    const body = form("  🌊   Rain  &   <water>  ");
    const updated = "🌊 Rain & <water>";
    const res = await post(body);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/keys?renamed=" + id + "#key-" + id);
    expect(rows()).toEqual(previous.map(row => row.id === id ? { ...row, name: updated } : row));
    const list = await (await get("/keys?renamed=" + id)).text();
    expect(list).toContain("🌊 Rain &amp; &lt;water&gt;");
    expect(list).toContain('role="status"');
    expect(list.includes(limited.key) || list.includes(other.key)).toBe(false);
    await call(t, limited.key, "replace_document", { reference, document_id, base_revision: 1, markdown: "Two" });
    const history = await call(t, limited.key, "document_history", { reference, document_id });
    expect(history.body.revisions.map((r: { clientName: string }) => r.clientName)).toEqual([
      'API key "' + updated + '"', 'API key "' + name + '"',
    ]);
    const hidden = t.store.createBrain(actor, { project: "Other" });
    expect((await call(t, limited.key, "read_index", { reference: hidden.reference })).status).toBe(403);
    expect((await call(t, other.key, "read_index", { reference: hidden.reference })).status).toBe(200);
  });

  it("rejects invalid, ambiguous, cross-site and stale edits without overwriting a newer key name", async () => {
    const { t, form, post, path, id, userId, name } = await renameFixture();
    const input = form("New label");
    for (const method of ["GET", "POST"]) {
      const res = await t.fetch(BASE + path, { method, headers: { origin: BASE }, redirect: "manual" });
      expect(res.headers.get("location")).toBe("/login?next=" + encodeURIComponent(path));
    }
    expect((await post(input, {})).status).toBe(403);
    expect((await post(input, { origin: "https://other.example" })).status).toBe(403);
    for (const fields of [form(" "), form("x".repeat(101)), new URLSearchParams({ name: "Change" }),
      new URLSearchParams(input + "&name=Again"), new URLSearchParams(input + "&previous=Again")]) {
      const res = await post(fields);
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toContain('role="alert"');
    }
    expect(t.apiKeys.list(userId).find(k => k.id === id)!.name).toBe(name);
    const valid = "x".repeat(100);
    expect((await post(form(valid), { "sec-fetch-site": "same-origin" })).status).toBe(303);
    const conflict = await post(input);
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain(valid);
    expect(t.apiKeys.list(userId).find(k => k.id === id)!.name).toBe(valid);
  });

  it("keeps other accounts, revoked keys and expired keys out of the rename form and update", async () => {
    const { t, get, form, post, name, path, userId, expire, other, limited } = await renameFixture();
    const foreign = await t.apiKeys.create(t.store.upsertUser("other@example.test", "unused"), { name, access: "read" });
    t.apiKeys.revoke(userId, other.summary.id);
    expire();
    for (const key of [foreign, other, limited]) {
      const target = path.replace(limited.summary.id, key.summary.id);
      for (const res of [await get(target), await post(form("Changed"), { origin: BASE }, target)]) {
        expect(res.status).toBe(404);
        expect(await res.text()).not.toContain(key.summary.hint);
      }
    }
    expect(t.sql.all("SELECT name FROM api_keys WHERE name <> ?", name)).toEqual([]);
  });
});

describe("API keys", () => {
  it("filters restricted listings before pulling unrelated project and task rows into the service", async () => {
    const t = testInstance({}, { now: () => 1_800_000_000_000 });
    await t.ready();
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    const actor = { userId, clientId: "author" };
    const first = t.store.createBrain(actor, { project: "Alpha", title: "First" });
    const second = t.store.createBrain(actor, { project: "Gamma", title: "Last" });
    const closed = t.store.createBrain(actor, { project: "Alpha", title: "Retired" });
    t.store.closeBrain(actor, closed.reference, false);
    const hidden = t.store.createBrain(actor, { project: "Unselected", title: "Hidden", description: "X".repeat(2000) });
    const other = t.store.upsertUser("other@example.test", "unused");
    const foreign = t.store.createBrain({ userId: other, clientId: "other" }, { project: "Separate", title: "Other owner" });
    const projects = [second.project.token, first.project.token];
    const { key } = await t.apiKeys.create(userId, { name: "Limited", access: "read", projects });
    const reads = vi.spyOn(t.sql, "all");
    const list = await call(t, key, "list_projects");
    const tasks = await call(t, key, "list_brains");
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    reads.mockRestore();
    expect(list.body.projects).toEqual([
      { ...first.project, activeBrains: 1 }, { ...second.project, activeBrains: 1 },
    ]);
    expect(tasks.body.brains).toEqual(t.store.listBrains(userId).filter(b => projects.includes(b.project.token)));
    expect(rows.some(row => row.name === "Unselected" || row.title === "Hidden" || row.title === "Retired")).toBe(false);
    expect((await call(t, key, "list_brains", { project: "gamma" })).body.brains).toEqual(t.store.listBrains(userId, second.project.token));
    expect((await call(t, key, "list_brains", { project: hidden.project.token })).status).toBe(403);
    for (const limits of [[], [foreign.project.token]]) {
      expect(t.store.listProjects(userId, limits)).toEqual([]);
      expect(t.store.listBrains(userId, undefined, limits)).toEqual([]);
    }
    expect(t.store.listBrains(userId, hidden.project.token, projects)).toEqual([]);
    expect(t.store.listProjects(userId, null)).toEqual(t.store.listProjects(userId));
    expect(t.store.listBrains(userId, undefined, null)).toEqual(t.store.listBrains(userId));
  });

  it("reads the owner's project names once on the keys page and never counts their tasks", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    const projects = ["Beta", "Alpha", "Delta"].map(name => t.store.openProject(userId, name, true).token);
    const reads = vi.spyOn(t.sql, "all");
    const created = await createKey(t, cookie, { name: "Notebook", projects, access: "read", lifetime: "30d" });
    expect(created.res.status).toBe(201);
    const projectQueries = () => reads.mock.calls.map(([sql]) => sql).filter(sql => /FROM projects\b/i.test(sql));
    expect(projectQueries()).toHaveLength(2); // One validation and one shared list for the page.
    reads.mockClear();
    const response = await t.fetch(BASE + "/keys", { headers: { cookie } });
    const page = await response.text();
    expect(projectQueries()).toHaveLength(1);
    expect(projectQueries()[0]).not.toMatch(/brains|count\(/i);
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    reads.mockRestore();
    expect(rows.some(row => Object.hasOwn(row, "key_hash"))).toBe(false);
    expect(page).toContain("Notebook");
    for (const token of projects) expect(page).toContain('value="' + token + '"');
    expect(page.indexOf('value="' + projects[1] + '"')).toBeLessThan(page.indexOf('value="' + projects[0] + '"'));
    expect(page.includes(created.key!)).toBe(false);
    const [listed] = t.apiKeys.list(userId);
    expect(listed!.projects!.map(p => p.name)).toEqual(["Beta", "Alpha", "Delta"]);
    t.sql.run("DELETE FROM projects WHERE id = ?", projects[0]!);
    expect(t.apiKeys.list(userId)[0]!.projects![0]!.name).toBe("(deleted project)");
  });

  it("ends temporary access at the displayed deadline, leaving other keys active", async () => {
    let now = Date.parse("2026-12-10T15:02:03Z");
    const t = testInstance({}, { now: () => now });
    const cookie = await session(t);
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    const { token } = t.store.openProject(userId, "Orchard", true);
    const page = async () => (await t.fetch(BASE + "/keys", { headers: { cookie } })).text();
    const permanent = await createKey(t, cookie, { name: "Ongoing" });
    const { res, html, key } = await createKey(t, cookie, { name: "Trial", lifetime: "1h", access: "read", projects: [token] });
    expect(res.status).toBe(201);
    const deadline = "2026-12-10T16:02:03.000Z";
    expect(html).toContain(deadline);
    expect(html).toContain("16:02:03 UTC");
    expect(await page()).toContain(deadline);
    expect(await page()).not.toContain(key);
    expect(t.apiKeys.list(userId).find(k => k.name === "Trial")).toMatchObject({ expiresAt: deadline, access: "read", projects: [{ token }] });
    expect((await call(t, key!, "create_brain", { project: "Orchard" })).status).toBe(403);
    expect((await call(t, key!, "list_brains", { project: "Other" })).status).toBe(403);
    now += 3_599_999;
    expect((await call(t, key!, "list_projects")).status).toBe(200);
    now++;
    const expired = await call(t, key!, "list_projects");
    expect(expired.status).toBe(401);
    expect(expired.text).toContain("expired");
    expect(await page()).not.toContain("Trial");
    expect(t.apiKeys.list(userId)).toMatchObject([{ name: "Ongoing", expiresAt: null }]);
    expect((await call(t, permanent.key!, "list_projects")).status).toBe(200);
    // Older servers only look up the bare digest and do not understand deadlines.
    expect(t.sql.all("SELECT id FROM api_keys WHERE key_hash = ?", await sha256Hex(key!))).toEqual([]);
    expect(JSON.stringify(t.sql.all("SELECT * FROM api_keys"))).not.toContain(key);
  });

  it("accepts the offered lifetimes, allows early revocation and rejects ambiguous choices", async () => {
    const now = Date.parse("2026-01-31T23:59:59Z");
    const t = testInstance({}, { now: () => now });
    const cookie = await session(t);
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    for (const [lifetime, days] of [["24h", 1], ["7d", 7], ["30d", 30], ["90d", 90], ["never", 0]] as const) {
      const { res, key } = await createKey(t, cookie, { name: lifetime, lifetime });
      expect(res.status).toBe(201);
      const [active] = t.apiKeys.list(userId);
      expect(active!.expiresAt).toBe(days ? new Date(now + days * 86_400_000).toISOString() : null);
      expect(t.apiKeys.revoke(userId, active!.id)).toBe(true);
      expect(await t.apiKeys.verify(key!)).toBeUndefined();
    }
    for (const values of [[""], ["0"], ["-1"], ["forever"], ["constructor"], ["1h", "never"]]) {
      const body = new URLSearchParams({ name: "Trial", access: "read" });
      for (const value of values) body.append("lifetime", value);
      const res = await t.fetch(BASE + "/keys", { method: "POST", headers: { origin: BASE, cookie }, body });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Choose a valid key lifetime");
    }
    expect(t.apiKeys.list(userId)).toEqual([]);
  });

  it("releases expired slots atomically without relying on a visit or a timer", async () => {
    let now = 1_800_000_000_000;
    const t = testInstance({}, { now: () => now });
    await t.ready();
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    await t.apiKeys.create(userId, { name: "Short", access: "read", lifetime: "1h" });
    const create = () => t.apiKeys.create(userId, { name: "Agent", access: "read" });
    for (let i = 1; i < MAX_KEYS_PER_USER; i++) await create();
    await expect(create()).rejects.toMatchObject({ code: "limit_exceeded" });
    now += 3_600_000;
    const attempts = await Promise.allSettled([create(), create()]);
    expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
    expect(t.apiKeys.list(userId)).toHaveLength(MAX_KEYS_PER_USER);
  });

  it("allows exactly one concurrent create per remaining slot, including after revocation", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const user = t.store.findUserByEmail(OWNER.email)!.id;
    expect(MAX_KEYS_PER_USER).toBe(50);
    for (let i = 1; i < MAX_KEYS_PER_USER; i++) {
      await t.apiKeys.create(user, { name: "Existing " + i, access: "read" });
    }
    const claimLastSlot = async () => {
      const results = await Promise.allSettled(["One", "Two", "Three", "Four"].map((name) =>
        t.apiKeys.create(user, { name, access: "write" }),
      ));
      const failures = results.filter((r) => r.status === "rejected");
      expect(failures.map((r) => r.reason.code)).toEqual(Array(3).fill("limit_exceeded"));
      expect(t.apiKeys.list(user).length).toBe(MAX_KEYS_PER_USER);
    };
    await claimLastSlot();
    const blocked = await createKey(t, cookie, { name: "Extra" });
    expect(blocked.res.status).toBe(400);
    expect(blocked.html).toContain("You can have up to 50 keys");
    expect(blocked.key).toBeUndefined();
    const other = t.store.upsertUser("other@example.test", "unused");
    await t.apiKeys.create(other, { name: "Independent", access: "read" });
    expect(t.apiKeys.revoke(user, t.apiKeys.list(user)[0]!.id)).toBe(true);
    expect(t.apiKeys.list(user).length).toBe(MAX_KEYS_PER_USER - 1);
    await claimLastSlot();
    expect(t.apiKeys.list(other).length).toBe(1);
  });

  it("lets a key created on the website create a brain and a document, and stops working once revoked", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const { res, key, html } = await createKey(t, cookie, { name: "Change Request intake agent" });
    expect(res.status).toBe(201);
    expect(key).toMatch(/^abk_[A-Za-z0-9_-]{43}$/);
    expect(html).toContain("It will not be shown again");

    const brain = await call(t, key!, "create_brain", { project: "Change Requests", title: "CR-1" });
    expect(brain.status).toBe(200);
    expect(brain.isError).toBe(false);
    expect(brain.body.reference).toMatch(/^agentBrain:/);
    const doc = await call(t, key!, "create_document", { reference: brain.body.reference, title: "Overview", markdown: "# CR-1" });
    expect(doc.isError).toBe(false);
    expect(doc.body.document.revision).toBe(1);

    // Changes are attributed to the key in history.
    const history = await call(t, key!, "document_history", { reference: brain.body.reference, document_id: doc.body.document.id });
    expect(history.body.revisions[0].clientName).toBe('API key "Change Request intake agent"');

    // The list shows a hint and the last-used time, never the key.
    const page = await (await t.fetch(`${BASE}/keys`, { headers: { cookie } })).text();
    expect(page).toContain("Change Request intake agent");
    expect(page).not.toContain(key!);
    expect(page).toContain("Last used");
    const id = t.apiKeys.list(t.store.findUserByEmail(OWNER.email)!.id)[0]!.id;

    const revoke = await t.fetch(`${BASE}/keys/${id}/revoke`, { method: "POST", headers: { origin: BASE, cookie }, redirect: "manual" });
    expect(revoke.status).toBe(303);
    const after = await call(t, key!, "create_brain", { project: "Change Requests", title: "CR-2" });
    expect(after.status).toBe(401);
    expect(after.text).toContain("revoked");
  });

  it("stores only a hash of each key", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const { key } = await createKey(t, cookie, { name: "Worker" });
    const rows = t.sql.all<{ key_hash: string; last_used_at: number | null }>(`SELECT * FROM api_keys`);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(key!);
    expect(rows[0]!.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]!.last_used_at).toBeNull();
    await call(t, key!, "list_projects");
    expect(t.sql.all<{ last_used_at: number }>(`SELECT last_used_at FROM api_keys`)[0]!.last_used_at).toBeGreaterThan(0);
  });

  it("supports every tool a headless agent needs through the MCP SDK", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const { key } = await createKey(t, cookie, { name: "SDK agent" });
    const { client, call: sdk } = await connect(t.fetch, key!);
    const guide = (await client.callTool({ name: "read_guide", arguments: {} })) as { content: { text: string }[] };
    expect(guide.content[0]!.text).toContain("Agent Brain");
    expect((await sdk("open_project", { name: "AFX" })).isError).toBe(false);
    expect((await sdk("list_projects")).body.projects.map((p: { name: string }) => p.name)).toEqual(["AFX"]);
    const brain = (await sdk("create_brain", { project: "AFX" })).body;
    expect((await sdk("list_brains", { project: "AFX" })).body.brains).toHaveLength(1);
    const doc = (await sdk("create_document", { reference: brain.reference, title: "Overview", markdown: "one" })).body.document;
    const patched = await sdk("patch_document", { reference: brain.reference, document_id: doc.id, base_revision: 1, edits: [{ find: "one", replace: "two" }] });
    expect(patched.isError).toBe(false);
    expect((await sdk("replace_document", { reference: brain.reference, document_id: doc.id, base_revision: 2, markdown: "three" })).isError).toBe(false);
    expect((await sdk("read_index", { reference: brain.reference })).body.documents).toHaveLength(1);
    expect((await sdk("read_documents", { reference: brain.reference, document_ids: [doc.id] })).body.documents[0].markdown).toBe("three");
    const image = await sdk("upload_image", { reference: brain.reference, title: "Dot", data_base64: PNG_1X1 });
    expect(image.isError).toBe(false);
  });

  it("refuses changes from a read-only key with a clear 403", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const { key: rw } = await createKey(t, cookie, { name: "Writer" });
    const reference = (await call(t, rw!, "create_brain", { project: "AFX" })).body.reference;
    const { key } = await createKey(t, cookie, { name: "Reader", access: "read" });
    expect((await call(t, key!, "read_index", { reference })).status).toBe(200);
    const res = await call(t, key!, "create_document", { reference, title: "Nope", markdown: "x" });
    expect(res.status).toBe(403);
    expect(res.isError).toBe(true);
    expect(res.body.error.code).toBe("forbidden");
    expect(res.body.error.message).toContain('"Reader" is read-only');
    expect((await call(t, key!, "restore_document", { reference, document_id: "x", source_revision: 1, base_revision: 2 })).status).toBe(403);
    // A read-only key cannot create a project through open_project either.
    expect((await call(t, key!, "open_project", { name: "Brand new" })).isError).toBe(true);
  });

  it("checks ownership, project and write access before downloading or replaying a URL upload", async () => {
    let calls = 0;
    const t = testInstance({}, { fetch: async () => {
      calls++;
      return new Response(Buffer.from(PNG_1X1, "base64"));
    } });
    const cookie = await session(t);
    const all = (await createKey(t, cookie, { name: "Writer" })).key!;
    const reader = (await createKey(t, cookie, { name: "Reader", access: "read" })).key!;
    const { reference } = (await call(t, all, "create_brain", { project: "First" })).body;
    const second = (await call(t, all, "create_brain", { project: "Second" })).body;
    const limited = (await createKey(t, cookie, { name: "Limited", projects: [second.project.token] })).key!;
    const other = t.store.upsertUser("other@example.com", "x");
    const { key: theirs } = await t.apiKeys.create(other, { name: "Theirs", access: "write" });
    const request = { reference, title: "Map", source_url: "https://files.example/map", idempotency_key: "map" };
    const created = await call(t, all, "upload_image", request);
    expect(created.isError).toBe(false);
    for (const key of [reader, limited, theirs]) {
      const denied = await call(t, key, "upload_image", request);
      expect(denied.body.error.code).toBe("forbidden");
      expect(denied.body.image).toBeUndefined();
    }
    expect(calls).toBe(1);
    const own = (await call(t, theirs, "create_brain", { project: "First" })).body.reference;
    const independent = await call(t, theirs, "upload_image", { ...request, reference: own });
    expect(independent.body.image.url).not.toBe(created.body.image.url);
    expect(calls).toBe(2);
  });

  it("never lets a key close a brain", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const { key } = await createKey(t, cookie, { name: "Writer" });
    const reference = (await call(t, key!, "create_brain", { project: "AFX" })).body.reference;
    const res = await call(t, key!, "close_brain", { reference, export: false });
    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain("cannot close brains");
    const guarded = await call(t, key!, "close_brain", { reference, export: true, expected_cursor: "0" });
    expect(guarded.status).toBe(403);
    expect(guarded.body.error).not.toHaveProperty("latestCursor");
    expect((await call(t, key!, "read_index", { reference })).isError).toBe(false);
  });

  it("keeps a project-limited key inside its projects", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const { key: all } = await createKey(t, cookie, { name: "Everything" });
    const a = (await call(t, all!, "create_brain", { project: "Alpha" })).body;
    const b = (await call(t, all!, "create_brain", { project: "Beta" })).body;
    const { key, html } = await createKey(t, cookie, { name: "Alpha only", projects: [a.project.token] });
    expect(html).toContain("Only Alpha");

    expect((await call(t, key!, "list_projects")).body.projects.map((p: { name: string }) => p.name)).toEqual(["Alpha"]);
    expect((await call(t, key!, "list_brains")).body.brains.map((x: { reference: string }) => x.reference)).toEqual([a.reference]);
    expect((await call(t, key!, "read_index", { reference: a.reference })).status).toBe(200);
    expect((await call(t, key!, "create_brain", { project: "alpha" })).isError).toBe(false);

    for (const [name, args] of [
      ["read_index", { reference: b.reference }],
      ["update_brain", { reference: b.reference, title: "Out of scope", expected_cursor: "0" }],
      ["create_document", { reference: b.reference, title: "x", markdown: "x" }],
      ["compare_document", { reference: b.reference, document_id: "x", from_revision: 1, to_revision: 2 }],
      ["restore_document", { reference: b.reference, document_id: "x", source_revision: 1, base_revision: 2 }],
      ["read_image", { reference: b.reference, image_id: "x" }],
      ["list_brains", { project: "Beta" }],
      ["search_brains", { query: "needle", project: "Beta" }],
      ["search_brains", { query: "needle", reference: b.reference }],
      ["search_brains", { query: "needle", type: "requests", project: b.project.token }],
      ["search_brains", { query: "needle", type: "requests", reference: b.reference }],
      ["search_brains", { query: "needle", type: "images", project: "Beta" }],
      ["search_brains", { query: "needle", type: "images", reference: b.reference }],
      ["open_project", { name: "Beta" }],
      ["create_brain", { project: "Gamma" }],
    ] as const) {
      const res = await call(t, key!, name, args);
      expect(res.status, name).toBe(403);
      expect(res.body.error.code, name).toBe("forbidden");
      expect(res.body.error.message, name).toContain('"Alpha only" is limited to one project');
    }
    // Nothing was created by the refused calls.
    expect((await call(t, all!, "list_projects")).body.projects.map((p: { name: string }) => p.name)).toEqual(["Alpha", "Beta"]);
  });

  it("keeps intended restrictions on an invalid name and resets only after success", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    const first = t.store.openProject(userId, "First", true);
    const second = t.store.openProject(userId, "Second", true);
    const third = t.store.openProject(userId, "Third", true);
    const fields = { access: "read", lifetime: "1h", projects: [first.token, second.token] };
    const { res, html, key } = await createKey(t, cookie, { ...fields, name: "   " });
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(key).toBeUndefined();
    expect(html).toContain('value="1h" selected');
    expect(html).toContain('value="read" checked');
    expect(html).not.toContain('value="write" checked');
    for (const p of [first, second]) expect(html).toContain(`value="${p.token}" checked`);
    expect(html).not.toContain(`value="${third.token}" checked`);
    expect(t.apiKeys.list(userId)).toEqual([]);
    const fixed = await createKey(t, cookie, { ...fields, name: "Trial" });
    expect(fixed.res.status).toBe(201);
    expect(fixed.html).toContain('value="write" checked');
    expect(fixed.html).not.toContain('value="1h" selected');
    expect(fixed.html).not.toContain(`value="${first.token}" checked`);
    expect(t.apiKeys.list(userId)).toMatchObject([{ access: "read", expiresAt: expect.any(String), projects: [{ token: first.token }, { token: second.token }] }]);
  });

  it("escapes a retained key name and requires valid choices after ambiguous submissions", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const body = new URLSearchParams({ name: 'Weather "A" <B> & C', access: "read", lifetime: "1h" });
    body.append("access", "write");
    body.append("lifetime", "never");
    const res = await t.fetch(BASE + "/keys", { method: "POST", headers: { origin: BASE, cookie }, body });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('value="Weather &quot;A&quot; &lt;B&gt; &amp; C"');
    expect(html).not.toContain('Weather "A" <B>');
    expect(html).not.toMatch(/value="(?:write|read)" checked/);
    expect(html).toContain('<option value="" selected>');
    expect(html).toMatch(/<select [^>]*name="lifetime"[^>]*required/);
    expect(html).toMatch(/<input [^>]*name="access"[^>]*required/);
    expect(t.sql.all("SELECT id FROM api_keys")).toEqual([]);
  });

  it("does not turn an unavailable or blank project into access to every project on retry", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    const other = t.store.upsertUser("other@example.org", "x");
    const foreign = t.store.openProject(other, "Someone else's", true);
    for (const token of [foreign.token, ""]) {
      const { res, html } = await createKey(t, cookie, { access: "read", name: "Trial", projects: [token] });
      expect(res.status).toBe(400);
      expect(html).not.toContain(foreign.token);
      expect(html).toContain('name="require_project" value="1"');
      expect(html).not.toContain("Leave all unticked");
    }
    const body = new URLSearchParams({ name: "Trial", access: "read", require_project: "1" });
    const post = () => t.fetch(BASE + "/keys", { method: "POST", headers: { origin: BASE, cookie }, body });
    const retry = await post();
    expect(retry.status).toBe(400);
    expect(await retry.text()).toContain('name="require_project" value="1"');
    expect(t.apiKeys.list(userId)).toEqual([]);
    const { token } = t.store.openProject(userId, "Allowed", true);
    body.append("projects", token);
    expect((await post()).status).toBe(201);
    expect(t.apiKeys.list(userId)).toMatchObject([{ access: "read", projects: [{ token }] }]);
  });

  it("validates the form and blocks cross-site requests", async () => {
    const t = testInstance();
    const cookie = await session(t);
    expect((await createKey(t, cookie, { name: "  " })).res.status).toBe(400);
    expect((await createKey(t, cookie, { name: "x", access: "admin" })).res.status).toBe(400);
    expect((await createKey(t, cookie, { name: "x", projects: ["0000000000000000000000000z"] })).res.status).toBe(400);
    const cross = await createKey(t, cookie, { name: "x" }, "https://evil.example");
    expect(cross.res.status).toBe(403);
    expect(cross.key).toBeUndefined();
    expect(t.sql.all(`SELECT * FROM api_keys`)).toHaveLength(0);
    const signedOut = await t.fetch(`${BASE}/keys`, { headers: { accept: "text/html" }, redirect: "manual" });
    expect(signedOut.status).toBe(303);
  });

  it("offers a separate confirmation for each key and refuses cross-site revocation", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const name = "Meter <north> & south";
    const { key: first } = await createKey(t, cookie, { name });
    const project = (await call(t, first!, "create_brain", { project: "Alpha" })).body.project;
    const { key: second } = await createKey(t, cookie, { name, projects: [project.token], access: "read" });
    const list = await (await t.fetch(`${BASE}/keys`, { headers: { cookie } })).text();
    const confirmations = [...list.matchAll(/<details class="disconnect" name="revoke">([\s\S]*?)<\/details>/g)].map((m) => m[1]!);
    expect(confirmations.length).toBe(2);
    expect(list).toContain("Only Alpha");
    expect(list).not.toContain("<north>");
    expect(list.includes(first!) || list.includes(second!)).toBe(false);
    for (const key of t.apiKeys.list(t.store.findUserByEmail(OWNER.email)!.id)) {
      const path = `/keys/${key.id}/revoke`;
      const confirmation = confirmations.find((c) => c.includes(`action="${path}"`));
      expect(confirmation).toContain("Meter &lt;north&gt; &amp; south");
      expect(confirmation).toContain(key.hint + "…");
      expect(confirmation).toMatch(/<summary.*Revoke….*Cancel.*<\/summary>/);
      expect(confirmation).toContain("event subscriptions");
      expect(confirmation).toContain("Revoke this key</button>");
      const cross = await t.fetch(BASE + path, { method: "POST", headers: { origin: "https://other.example", cookie } });
      expect(cross.status).toBe(403);
    }
    for (const key of [first, second]) expect((await call(t, key!, "list_projects")).status).toBe(200);
  });

  it("cannot revoke another account's key", async () => {
    const t = testInstance();
    const cookie = await session(t);
    const other = t.store.upsertUser("other@example.com", "x");
    const { key } = await t.apiKeys.create(other, { name: "Theirs", access: "write" });
    const id = t.apiKeys.list(other)[0]!.id;
    const res = await t.fetch(`${BASE}/keys/${id}/revoke`, { method: "POST", headers: { origin: BASE, cookie } });
    expect(res.status).toBe(404);
    expect((await call(t, key, "list_projects")).status).toBe(200);
  });

  it("refuses unknown keys and leaves OAuth tokens working as before", async () => {
    const t = testInstance();
    expect((await call(t, "abk_not-a-real-key", "list_projects")).status).toBe(401);
    const { access_token } = await signIn(t.fetch, "Claude");
    const res = await call(t, access_token, "create_brain", { project: "AFX" });
    expect(res.status).toBe(200);
    expect(res.isError).toBe(false);
    const closed = await call(t, access_token, "close_brain", { reference: res.body.reference, export: false });
    expect(closed.isError).toBe(false);
  });
});
