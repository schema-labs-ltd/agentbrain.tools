import { describe, expect, it } from "vitest";
import { testPicture } from "../scripts/test-client.js";
import { sha256Base64Url, sha256Hex } from "../src/core/crypto.js";
import { ALL_SCOPES, parseScopes } from "../src/core/oauth.js";
import { BASE, OWNER, connect, registerClient, testInstance } from "./helpers.js";

const redirect = "http://127.0.0.1:9999/callback";
const verifier = "v".repeat(43);
const full = ALL_SCOPES.join(" ");

async function setup() {
  let now = 1_800_000_000_000;
  const t = testInstance({}, { now: () => now });
  const { client_id } = await registerClient(t.fetch, "Review <app>");
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const open = async (scope = full) => {
    const params = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: redirect, code_challenge: await sha256Base64Url(verifier),
      code_challenge_method: "S256", state: "review", scope,
    });
    const res = await t.fetch(BASE + "/authorize?" + params, { redirect: "manual" });
    const html = await res.text();
    const request_id = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
    if (!request_id) throw new Error("Expected a consent page");
    const post = (grant?: string, decision = "allow-selected", password = OWNER.password, duplicate?: [string, string]) => {
      const body = new URLSearchParams({ request_id, decision, email: OWNER.email, password });
      if (grant !== undefined) body.set("grant", grant);
      if (duplicate) body.append(...duplicate);
      return t.fetch(BASE + "/authorize", { method: "POST", body, redirect: "manual" });
    };
    return { html, post, request_id };
  };
  const redeem = async (response: Response) => {
    expect(response.status).toBe(302);
    const params = new URL(response.headers.get("location")!).searchParams;
    expect(params.get("state")).toBe("review");
    expect(params.has("code")).toBe(true);
    return t.oauth.exchangeCode(client_id, params.get("code")!, verifier, redirect, null);
  };
  const choose = async (grant = "read", scope = full) => {
    const form = await open(scope);
    const response = await form.post(scope === "brain:read" ? undefined : grant, "choose-project");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const html = await response.text();
    const choice_id = /name="choice_id" value="([^"]+)"/.exec(html)?.[1];
    if (!choice_id) throw new Error("Missing project choice");
    const decide = (project?: string, decision = "approve-project", extras: [string, string][] = []) => {
      const body = new URLSearchParams({ choice_id, decision });
      if (project !== undefined) body.set("project", project);
      for (const [key, value] of extras) body.append(key, value);
      return t.fetch(BASE + "/authorize/project", { method: "POST", body, redirect: "manual" });
    };
    return { html, form, decide, choice_id };
  };
  return { ...t, open, choose, userId, redeem, clientId: client_id, advance: () => { now += 15 * 60_000; } };
}

async function fixture() {
  const t = await setup();
  const { reference } = t.store.createBrain({ userId: t.userId, clientId: "writer" }, { project: "Archive" });
  return { ...t, reference };
}

describe("project choice during OAuth sign-in", () => {
  it("offers cancellation only when the owner has no projects", async () => {
    const { choose, sql } = await setup();
    const { html, decide } = await choose();
    expect(html).toContain("You have no projects yet");
    expect(html).not.toMatch(/<select|approve-project/);
    const denied = await decide(undefined, "deny");
    expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    expect(sql.all("SELECT * FROM oauth_codes")).toEqual([]);
  });

  it("keeps limited codes, tokens, transfers and read grants out of older servers' account-wide lookups", async () => {
    const { userId, clientId, reference, choose, store, oauth, sql, redeem } = await fixture();
    const { token } = store.listProjects(userId)[0]!;
    const response = await (await choose("edit")).decide(token);
    const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
    expect(sql.all("SELECT 1 FROM oauth_codes WHERE code_hash = ?", await sha256Hex(code))).toEqual([]);
    const pair = await redeem(response);
    for (const value of [pair.access_token, pair.refresh_token]) {
      expect(sql.all("SELECT 1 FROM oauth_tokens WHERE token_hash = ?", await sha256Hex(value))).toEqual([]);
    }
    expect(sql.all("SELECT 1 FROM oauth_tokens WHERE instr(' ' || scopes || ' ', ' brain:read ') > 0")).toEqual([]);
    const grant = await oauth.verifyAccessToken(pair.access_token);
    const hash = await sha256Hex("upload");
    store.createUploadLink({ userId, clientId, projectGrant: grant!.connectionId! }, reference, hash, { title: "Photo" });
    expect(sql.all("SELECT 1 FROM image_links WHERE token_hash = ?", hash)).toEqual([]);
    const pending = await choose();
    sql.run("UPDATE users SET disabled = 1 WHERE id = ?", userId);
    expect((await pending.decide(token)).status).toBe(400);
    expect(() => store.uploadWithLink(hash, testPicture().slice(0, 128))).toThrow(/invalid/);
    expect(sql.all("SELECT * FROM oauth_codes")).toEqual([]);
  });

  it("binds private transfers to the selected project and issuing sign-in only", async () => {
    const { choose, store, userId, reference, oauth, redeem, clientId, fetch } = await fixture();
    const { token } = store.listProjects(userId)[0]!;
    const data = testPicture().slice(0, 128);
    const image = store.createImage({ userId, clientId }, reference, { title: "Scale", data }).image;
    if (!("url" in image)) throw new Error("Missing public link");
    const access = async () => {
      const tokens = await redeem(await (await choose("edit")).decide(token));
      const { call } = await connect(fetch, tokens.access_token);
      const download = await call("read_image", { reference, image_id: image.id, as: "url" });
      const upload = await call("create_image_upload", { reference, title: "New" });
      expect((await fetch(download.body.downloadUrl)).status).toBe(200);
      return { tokens, download: download.body.downloadUrl, upload: upload.body.uploadUrl };
    };
    const a = await access();
    const b = await access();
    const grant = await oauth.verifyAccessToken(a.tokens.access_token);
    expect(oauth.disconnect(userId, grant!.connectionId!)).toBe(true);
    expect((await fetch(a.download)).status).toBe(404);
    expect((await fetch(a.upload, { method: "PUT", body: data })).status).toBe(404);
    expect((await fetch(b.download)).status).toBe(200);
    expect((await fetch(b.upload, { method: "PUT", body: data })).status).toBe(201);
    expect((await fetch(b.upload, { method: "PUT", body: data })).status).toBe(404);
    expect((await fetch(image.url)).status).toBe(200);
    await oauth.revoke(clientId, b.tokens.refresh_token);
    expect((await fetch(b.download)).status).toBe(404);
  });

  it("restricts MCP tools and follows one grant through refresh, narrowing, replay and revocation", async () => {
    const { open, choose, store, userId, reference, oauth, redeem, clientId, fetch } = await fixture();
    const actor = { userId, clientId };
    const project = store.listProjects(userId)[0]!;
    const other = store.createBrain(actor, { project: "Out of scope", title: "Measured" });
    const image = { title: "Measured", data: testPicture().slice(0, 128) };
    const first = store.createImage(actor, reference, image).image;
    const second = store.createImage(actor, other.reference, image).image;
    for (const ref of [reference, other.reference]) {
      store.createRequest(actor, ref, { title: "Measured", to: "Planner" });
      store.createDocument(actor, ref, { title: "Measured", markdown: "Notes" });
    }
    const broad = await redeem(await (await open()).post("requested"));
    const limited = await redeem(await (await choose("requested")).decide(project.token));
    expect(limited.scope).toBe(full);
    const { call } = await connect(fetch, limited.access_token);
    const allowed = store.getIndex(userId, reference);
    const hidden = store.getIndex(userId, other.reference);
    expect((await call("list_projects")).body.projects).toEqual([project]);
    expect((await call("list_projects", { limit: 1 })).body).toEqual({ projects: [project], hasMore: false, nextCursor: null });
    expect((await call("list_projects", { query: "Out of scope" })).body.projects).toEqual([]);
    expect((await call("list_projects", { cursor: other.project.token })).body.error.code).toBe("invalid_request");
    expect((await call("list_brains")).body.brains).toMatchObject([{ reference }]);
    expect((await call("open_project", { name: "archive" })).body.brains).toMatchObject([{ reference }]);
    expect((await call("list_requests")).body.requests).toMatchObject([{ reference }]);
    expect((await call("list_requests", { order: "oldest", limit: 1, compact: true })).body)
      .toMatchObject({ requests: [{ reference, id: allowed.requests[0]!.id }], hasMore: false, nextCursor: null });
    const timeline = (await call("list_activity", { type: "document" })).body;
    expect(timeline).toMatchObject({ events: [{ reference, documentTitle: "Measured" }], hasMore: false, nextCursor: null });
    expect((await call("list_activity", { type: "document", project: project.token })).body).toEqual(timeline);
    expect((await call("list_requests", { project: project.token })).body.requests).toMatchObject([{ reference }]);
    for (const type of ["work", "images", "requests"]) {
      expect((await call("search_brains", { type, query: "Measured" })).body.hits).toMatchObject([{ reference }]);
    }
    expect((await call("search_brains", { query: other.reference })).body.hits).toEqual([]);
    const legacy = (ref: string) => "agentBrain:" + ref.split(".")[1];
    expect((await call("read_index", { reference: legacy(reference) })).body.reference).toBe(reference);
    const refreshArgs = (document_id: string) => ({ document_ids: [document_id], known_revisions: [{ document_id, revision: 1 }] });
    const requestRefresh = (request_id: string) => ({ request_ids: [request_id], known_revisions: [{ request_id, revision: 1 }] });
    const requestId = allowed.requests[0]!.id;
    expect((await call("read_requests", { reference: legacy(reference), ...requestRefresh(requestId) })).body)
      .toEqual({ requests: [], unchanged: [requestId], missing: [], brainTitle: allowed.title });
    const current = allowed.documents[0]!.id;
    expect((await call("read_index", { reference: legacy(reference), compact: true })).body)
      .toMatchObject({ reference, cursor: allowed.cursor, documents: [{ id: current }] });
    expect((await call("read_documents", { reference, ...refreshArgs(current) })).body)
      .toEqual({ documents: [], unchanged: [current], missing: [] });
    expect((await call("read_image", { reference, image_id: first.id })).body.image.title).toBe(image.title);
    const outside = { reference: other.reference };
    for (const [name, args] of [
      ["open_project", { name: "Out of scope" }], ["create_brain", { project: "New project" }],
      ["create_brain", { project: other.project.token }], ["list_brains", { project: "Out of scope" }],
      ["document_outline", { ...outside, document_id: hidden.documents[0]!.id, revision: 1 }],
      ["find_links", { ...outside, type: "document", id: hidden.documents[0]!.id }],
      ["check_links", { ...outside, page: 2, expected_cursor: "1" }],
      ["compare_document", { ...outside, document_id: hidden.documents[0]!.id, from_revision: 1, to_revision: 2 }],
      ["patch_documents", { ...outside, patches: ["one", "two"].map(document_id => ({
        document_id, base_revision: 1, edits: [{ find: "a", replace: "b" }],
      })) }],
      ["read_index", { ...outside, compact: true }], ["read_index", outside], ["read_index", { reference: legacy(other.reference) }],
      ["read_documents", { ...outside, ...refreshArgs(hidden.documents[0]!.id) }],
      ["read_requests", { ...outside, ...requestRefresh(hidden.requests[0]!.id) }],
      ["search_brains", { query: "Measured", project: other.project.token }],
      ["search_brains", { query: "Measured", type: "images", ...outside }],
      ["read_image", { ...outside, image_id: second.id, as: "url" }],
      ["rotate_image_url", { ...outside, image_id: second.id, base_revision: 1 }],
      ["create_image_upload", { ...outside, title: "Plan" }],
      ["create_document", { ...outside, title: "New", markdown: "Text" }],
      ["create_request", { ...outside, title: "Review", to: "Editor" }],
      ["list_activity", { project: other.project.token }], ["list_activity", outside],
      ["list_requests", { project: other.project.token }], ["list_requests", outside], ["close_brain", { ...outside, export: true }],
      ["list_requests", { order: "oldest", project: other.project.token }],
    ] as const) await expect(call(name, args), name).rejects.toMatchObject({ code: 403 });
    expect(store.getIndex(userId, other.reference)).toEqual(hidden);
    expect(store.getIndex(userId, reference)).toEqual(allowed);
    expect(store.listProjects(userId)).toHaveLength(2);

    const refresh = await oauth.refresh(clientId, limited.refresh_token, null, null);
    const writer = await connect(fetch, refresh.access_token);
    const created = await writer.call("create_brain", { project: project.token, title: "Another task" });
    expect(created.body.project.token).toBe(project.token);
    expect((await writer.call("close_brain", { reference: created.body.reference, export: false })).isError).toBe(false);
    const narrow = await oauth.refresh(clientId, refresh.refresh_token, "brain:read", null);
    expect(narrow.scope).toBe("brain:read");
    const reader = await connect(fetch, narrow.access_token);
    expect((await reader.call("list_projects")).body.projects).toEqual([project]);
    expect((await reader.call("list_brains", { limit: 1 })).body).toMatchObject({
      brains: [{ reference }], hasMore: false, nextCursor: null,
    });
    expect((await reader.call("open_project", { name: project.token, include_brains: false })).body)
      .toEqual({ name: project.name, token: project.token, created: false });
    await expect(reader.call("list_brains", { project: other.project.token, limit: 1 })).rejects.toMatchObject({ code: 403 });
    await expect(reader.call("open_project", { name: "Out of scope", include_brains: false })).rejects.toMatchObject({ code: 403 });
    const id = allowed.documents[0]!.id;
    store.replaceDocument(actor, reference, { id, baseRevision: 1, markdown: "Notes\nUpdated" });
    const outline = await reader.call("document_outline", { reference, document_id: id, revision: 1 });
    expect(outline.body).toMatchObject({ reference, id, revision: 1, sections: [] });
    const links = await reader.call("find_links", { reference: legacy(reference), type: "document", id });
    expect(links.body).toMatchObject({ reference, target: { id, revision: 2 }, sources: [] });
    const checked = await reader.call("check_links", { reference: legacy(reference) });
    expect(checked.body).toMatchObject({ reference, checked: 0, reports: [], partial: false, hasMore: false, nextPage: null });
    const diff = await reader.call("compare_document", { reference, document_id: id, from_revision: 1, to_revision: 2 });
    expect(diff.body.changes).toEqual([{ after: 2, text: "Updated" }]);
    expect((await reader.call("create_brain", { project: project.token })).body.error.code).toBe("insufficient_scope");
    await expect(oauth.refresh(clientId, narrow.refresh_token, full, null)).rejects.toMatchObject({ error: "invalid_scope" });
    await expect(oauth.refresh(clientId, limited.refresh_token, null, null)).rejects.toMatchObject({ error: "invalid_grant" });
    for (const pair of [limited, refresh, narrow]) expect(await oauth.verifyAccessToken(pair.access_token)).toBeUndefined();
    const replacement = await redeem(await (await choose()).decide(other.project.token));
    await oauth.revoke(clientId, replacement.access_token);
    expect(await oauth.verifyAccessToken(replacement.access_token)).toBeUndefined();
    const fullClient = await connect(fetch, broad.access_token);
    expect((await fullClient.call("list_projects")).body.projects).toHaveLength(2);
  });

  it("shows only the verified owner's projects and keeps the reviewed permissions on the new connection", async () => {
    const { open, choose, store, userId, oauth, sql, redeem, clientId } = await fixture();
    const project = store.openProject(userId, "Ship <&> survey", true);
    store.openProject(store.upsertUser("other@example.test", "unused"), "Other owner", true);
    const start = await open();
    expect(start.html).toContain('value="choose-project"');
    expect(start.html).not.toMatch(/Ship|Other owner|Archive/);
    const denied = await start.post("read", "choose-project", "wrong");
    expect(denied.status).toBe(401);
    const retry = await denied.text();
    expect(retry).toContain('name="grant" value="read" checked');
    expect(retry).not.toMatch(/Ship|Other owner|Archive|value="allow-selected"/);
    const broad = await redeem(await (await open()).post("requested"));
    const { html, form, decide, choice_id } = await choose();
    expect(html).toContain("Ship &lt;&amp;&gt; survey");
    expect(html).toContain("Archive");
    expect(html).toContain("Review &lt;app&gt;");
    expect(html).toContain("127.0.0.1:9999");
    for (const value of ["Other owner", OWNER.password, form.request_id, 'name="grant"', "clerk_token"]) expect(html).not.toContain(value);
    expect((await form.post("requested")).status).toBe(400);
    expect(JSON.stringify(sql.all("SELECT * FROM oauth_project_choices"))).not.toContain(choice_id);
    const confirmed = await decide(project.token);
    const location = confirmed.headers.get("location")!;
    for (const value of [choice_id, project.token, "Ship", userId]) expect(location).not.toContain(value);
    const pair = await redeem(confirmed);
    expect(pair.scope).toBe("brain:read");
    expect(JSON.stringify(pair)).not.toContain(project.token);
    const limited = await oauth.verifyAccessToken(pair.access_token);
    expect(limited).toMatchObject({ projectId: project.token, clientId, userId, scopes: ["brain:read"] });
    expect(oauth.listConnections(userId).items).toContainEqual(expect.objectContaining({
      id: limited!.connectionId, project: { token: project.token, name: project.name }, scopes: ["brain:read"],
    }));
    expect((await decide(project.token)).status).toBe(400);
    expect(sql.all("SELECT * FROM oauth_project_choices")).toEqual([]);
    expect((await oauth.verifyAccessToken(broad.access_token))?.projectId).toBeUndefined();
  });

  it("rejects stale, foreign, missing, conflicting and repeated choices without granting wider access", async () => {
    const { userId, store, open, choose, advance, sql } = await fixture();
    const { token } = store.listProjects(userId)[0]!;
    const foreign = store.openProject(store.upsertUser("other@example.test", "unused"), "Other owner", true).token;
    expect((await (await open()).post(undefined, "choose-project")).status).toBe(400);
    expect((await (await open()).post("read", "choose-project", OWNER.password, ["grant", "requested"])).status).toBe(400);
    const attempts: Parameters<Awaited<ReturnType<typeof choose>>["decide"]>[] = [
      [], [""], ["all"], ["Archive"], [foreign], [token, "allow"], [token, "approve-project", [["project", token]]],
      [token, "approve-project", [["grant", "requested"]]], [token, "approve-project", [["decision", "deny"]]],
      [token, "approve-project", [["choice_id", "other"]]],
    ];
    for (const args of attempts) {
      const { decide } = await choose();
      const res = await decide(...args);
      expect(res.status).toBe(400);
      expect(res.headers.has("location")).toBe(false);
    }
    const expired = await choose();
    advance();
    expect((await expired.decide(token)).status).toBe(400);
    await open();
    expect(sql.all("SELECT * FROM oauth_project_choices")).toEqual([]);
    expect(sql.all("SELECT * FROM oauth_codes")).toEqual([]);
    expect(sql.all("SELECT * FROM oauth_tokens")).toEqual([]);
  });

  it("honours denial and accepts only the first project decision, including a read-only client", async () => {
    const { choose, userId, store, redeem, oauth, sql } = await fixture();
    const { token } = store.listProjects(userId)[0]!;
    const denied = await choose("requested");
    const end = await denied.decide(undefined, "deny");
    expect(end.status).toBe(302);
    expect(new URL(end.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    expect((await denied.decide(token)).status).toBe(400);
    const { decide } = await choose("read", "brain:read");
    const answers = await Promise.all([decide(token), decide(token)]);
    expect(answers.map(r => r.status).sort()).toEqual([302, 400]);
    expect(sql.all("SELECT * FROM oauth_codes")).toHaveLength(1);
    const tokens = await redeem(answers.find(r => r.status === 302)!);
    expect(await oauth.verifyAccessToken(tokens.access_token)).toMatchObject({ projectId: token, scopes: ["brain:read"] });
  });
});

describe("choosing a narrower OAuth grant", () => {
  it("offers only explicitly supported permissions", () => {
    for (const scope of ["unknown", "toString", "brain:read constructor"]) {
      expect(() => parseScopes(scope)).toThrow("Unknown scope");
    }
    expect(parseScopes("brain:read brain:read")).toEqual(["brain:read"]);
  });

  it("keeps read-only after a sign-in retry, code exchange and refresh, independently of another sign-in", async () => {
    const { open, redeem, userId, oauth, clientId, fetch, store, reference } = await fixture();
    const broad = await redeem(await (await open()).post("requested"));
    const { html, post } = await open();
    expect(html).toContain("Review &lt;app&gt;");
    expect(html).toContain('name="grant" value="requested" checked');
    expect(html).toContain('name="decision" value="allow-selected"');
    const denied = await post("read", "allow-selected", "mistyped");
    expect(denied.status).toBe(401);
    const retry = await denied.text();
    expect(retry).toContain('name="grant" value="read" checked');
    expect(retry).not.toContain('name="grant" value="requested" checked');
    const pair = await redeem(await post("read"));
    expect(pair.scope).toBe("brain:read");
    expect((await post("requested")).status).toBe(400);
    await expect(oauth.refresh(clientId, pair.refresh_token, full, null)).rejects.toMatchObject({ error: "invalid_scope" });
    const rotated = await oauth.refresh(clientId, pair.refresh_token, null, null);
    expect(rotated.scope).toBe("brain:read");
    const { call } = await connect(fetch, rotated.access_token);
    expect((await call("read_index", { reference })).isError).toBe(false);
    const write = await call("create_document", { reference, title: "No", markdown: "No" });
    expect(write.body.error.code).toBe("insufficient_scope");
    expect((await call("close_brain", { reference, export: false })).body.error.code).toBe("insufficient_scope");
    expect(store.getIndex(userId, reference).documents).toEqual([]);
    const grants = oauth.listConnections(userId).items;
    expect(grants).toHaveLength(2);
    expect(grants.map(g => g.scopes)).toEqual(expect.arrayContaining([ALL_SCOPES, ["brain:read"]]));
    expect((await oauth.verifyAccessToken(broad.access_token))?.scopes).toEqual(ALL_SCOPES);
  });

  it("allows editing without permanent closure and never adds read access to a write-only request", async () => {
    const { open, redeem, fetch, store, reference, userId } = await fixture();
    const editor = await redeem(await (await open()).post("edit"));
    expect(editor.scope).toBe("brain:read brain:write");
    const { call } = await connect(fetch, editor.access_token);
    expect((await call("create_document", { reference, title: "Field notes", markdown: "OK" })).isError).toBe(false);
    expect((await call("close_brain", { reference, export: false })).body.error.code).toBe("insufficient_scope");
    expect(store.getIndex(userId, reference).documents).toHaveLength(1);
    const form = await open("brain:write brain:close");
    expect(form.html).not.toContain('name="grant" value="read"');
    expect((await redeem(await form.post("edit"))).scope).toBe("brain:write");
  });

  it("offers only meaningful reductions and keeps old forms compatible", async () => {
    const { open, redeem } = await fixture();
    const read = await open("brain:read");
    expect(read.html).not.toContain('name="grant"');
    expect((await read.post("requested")).status).toBe(400);
    expect((await redeem(await read.post(undefined, "allow"))).scope).toBe("brain:read");
    const limited = await open("brain:read brain:write");
    expect(limited.html).not.toContain('name="grant" value="edit"');
    expect(limited.html).toContain('name="grant" value="read"');
    expect((await redeem(await limited.post("read"))).scope).toBe("brain:read");
    expect((await redeem(await (await open()).post(undefined, "allow"))).scope).toBe(full);
  });

  it("refuses ambiguous, missing or unavailable choices without issuing a code", async () => {
    const { open, sql } = await fixture();
    const { post } = await open("brain:read brain:write");
    const attempts: Parameters<typeof post>[] = [
      [undefined], [""], ["all"], ["edit"], ["read", "allow"], ["requested", "allow-selected", OWNER.password, ["grant", "read"]],
      ["read", "allow-selected", OWNER.password, ["decision", "allow"]],
    ];
    for (const args of attempts) {
      const result = await post(...args);
      expect(result.status).toBe(400);
      expect(result.headers.get("location")).toBeNull();
    }
    expect((await (await open("brain:write brain:close")).post("read")).status).toBe(400);
    expect(sql.all("SELECT client_id FROM oauth_codes")).toEqual([]);
  });

  it("keeps denial, expiry and one-decision semantics with two different choices", async () => {
    const { open, advance, redeem, sql } = await fixture();
    const { post } = await open();
    const denied = await post("requested", "deny");
    expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    expect((await post("read")).status).toBe(400);
    const stale = await open();
    advance();
    expect((await stale.post("edit")).status).toBe(400);
    const competing = await open();
    const decisions = await Promise.all([competing.post("read"), competing.post("edit")]);
    expect(decisions.map(r => r.status).sort()).toEqual([302, 400]);
    const index = decisions.findIndex(r => r.status === 302);
    expect((await redeem(decisions[index]!)).scope).toBe(index === 0 ? "brain:read" : "brain:read brain:write");
    expect(sql.all("SELECT client_id FROM oauth_codes")).toEqual([]);
  });
});
