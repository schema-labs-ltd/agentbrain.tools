import { describe, expect, it } from "vitest";
import { sha256Base64Url } from "../src/core/crypto.js";
import { ALL_SCOPES, parseScopes } from "../src/core/oauth.js";
import { BASE, OWNER, connect, registerClient, testInstance } from "./helpers.js";

const redirect = "http://127.0.0.1:9999/callback";
const verifier = "v".repeat(43);
const full = ALL_SCOPES.join(" ");

async function fixture() {
  let now = 1_800_000_000_000;
  const t = testInstance({}, { now: () => now });
  const { client_id } = await registerClient(t.fetch, "Review <app>");
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const { reference } = t.store.createBrain({ userId, clientId: "writer" }, { project: "Archive" });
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
  return { ...t, open, userId, reference, redeem, clientId: client_id, advance: () => { now += 15 * 60_000; } };
}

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
