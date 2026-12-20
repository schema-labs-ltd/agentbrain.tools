/** Exercise OAuth exclusively with a disposable server's synthetic owner. */
import assert from "node:assert/strict";
import { authorize, connect, registerClient, trackGrant, withCleanup, type Owner, type Target } from "./test-client.js";

async function checkConsent(server: Target, clientId: string, owner: Owner) {
  const denied = await authorize(server, clientId, { ...owner, decision: "deny" });
  const location = new URL(denied.res.headers.get("location")!);
  assert(location.origin + location.pathname === denied.redirect);
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(location.searchParams.get("state"), "xyz");
  assert(!location.searchParams.has("code"));

  // Exercise the limit on a single consent form. A new form should still work.
  const invalid = { email: owner.email, password: "wrong" };
  const { res, requestId } = await authorize(server, clientId, invalid);
  assert.equal(res.status, 401);
  assert(!res.headers.has("location"));
  for (const status of [401, 401, 401, 429, 400]) {
    const response = await server.fetch(server.base + "/authorize", {
      method: "POST", redirect: "manual",
      body: new URLSearchParams({ ...(status === 400 ? owner : invalid), decision: "allow", request_id: requestId }),
    });
    assert.equal(response.status, status, "Unexpected consent retry status.");
    assert(!response.headers.has("location"));
    await response.body?.cancel();
  }
}

async function checkAccess(server: Target, token: string, expected: number, label: string) {
  const response = await server.fetch(server.base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
  });
  assert.equal(response.status, expected, label);
  if (expected === 401) assert(response.headers.get("www-authenticate")?.includes('error="invalid_token"'));
  else assert("result" in await response.json());
}

/** This check creates local registrations, exercises consent and revokes all issued grants. */
export async function checkOAuthScenarios(server: Target, owner: Owner) {
  assert(server.base === "https://brain.test" || /^http:\/\/127\.0\.0\.1:\d+$/.test(server.base), "Use a disposable test server.");
  const { base, fetch } = server;
  const { client_id } = await registerClient(server, "OAuth checks");
  await checkConsent(server, client_id, owner);
  await withCleanup(async (defer) => {
    async function codeRequest(resource = base + "/mcp", grant?: string) {
      const scope = grant ? "brain:read brain:write brain:close" : "brain:read";
      const { res, verifier, redirect } = await authorize(server, client_id, { ...owner, scope, resource, grant });
      const location = res.headers.get("location");
      assert(location && location.startsWith(redirect + "?"), "Expected a redirect to the registered client.");
      const params = new URL(location).searchParams;
      const code = params.get("code");
      assert(code && params.get("state") === "xyz", "Missing code or consent state.");
      return { grant_type: "authorization_code", client_id, code, code_verifier: verifier, redirect_uri: redirect, resource };
    }

    async function exchange(fields: Record<string, string>, expectedError?: string) {
      const response = await fetch(base + "/token", { method: "POST", body: new URLSearchParams(fields) });
      const data = await response.json() as { access_token: string; refresh_token: string; scope: string; error?: string };
      const grant = { clientId: client_id, ...data };
      if (data.access_token && data.refresh_token) trackGrant(server, "OAuth checks", grant, defer);
      if (expectedError) {
        assert.equal(response.status, 400);
        assert.equal(data.error, expectedError);
        assert(!data.access_token && !data.refresh_token);
      } else {
        assert.equal(response.status, 200);
        assert(data.access_token && data.refresh_token, "Expected both tokens.");
        assert.equal(data.scope, "brain:read");
      }
      return grant;
    }

    // Submit the corrected form twice as two overlapping requests to the shipped handler.
    const retry = await authorize(server, client_id, { ...owner, password: "mistyped", scope: "brain:read" });
    assert.equal(retry.res.status, 401);
    await retry.res.body?.cancel();
    const submit = () => fetch(base + "/authorize", {
      method: "POST", redirect: "manual",
      body: new URLSearchParams({ ...owner, decision: "allow", request_id: retry.requestId }),
    });
    const decisions = await Promise.all([submit(), submit()]);
    assert.deepEqual(decisions.map((r) => r.status).sort(), [302, 400], "One form must produce one decision.");
    const stale = decisions.find((r) => r.status === 400)!;
    assert(!stale.headers.has("location"));
    assert((await stale.text()).includes("Start again from your agent"));
    const location = decisions.find((r) => r.status === 302)!.headers.get("location");
    assert(location && location.startsWith(retry.redirect + "?"));
    const params = new URL(location).searchParams;
    const code = params.get("code");
    assert(code && params.get("state") === "xyz");
    const corrected = await exchange({
      grant_type: "authorization_code", client_id, code, code_verifier: retry.verifier,
      redirect_uri: retry.redirect, resource: base + "/mcp",
    });
    await checkAccess(server, corrected.access_token, 200, "Accepted decision after a repeated submit");

    const mismatch = await codeRequest();
    await exchange({ ...mismatch, code_verifier: "z".repeat(43) }, "invalid_grant");
    await exchange(mismatch, "invalid_grant");

    const foreign = await exchange(await codeRequest("https://other.invalid/mcp"));
    await checkAccess(server, foreign.access_token, 401, "Token issued to another resource");

    // The client requested all permissions. Approval grants only read access,
    // including on the next refresh and throughout the MCP calls below.
    const read = await codeRequest(base + "/mcp", "read");
    const original = await exchange(read);
    await exchange(read, "invalid_grant");
    const reader = await connect(server, original.access_token);
    defer(() => reader.client.close());
    assert(!(await reader.call("list_projects")).isError);
    const write = await reader.call("update_brain", { reference: "agentBrain:" + "0".repeat(26), title: "Out of scope" });
    assert.equal(write.body.error?.code, "insufficient_scope");

    const independent = await exchange(await codeRequest());
    const refresh = { client_id, grant_type: "refresh_token", refresh_token: original.refresh_token };
    await exchange({ ...refresh, scope: "brain:read brain:write" }, "invalid_scope");
    const rotated = await exchange(refresh);
    assert(rotated.refresh_token !== original.refresh_token && rotated.access_token !== original.access_token, "Rotation must issue a fresh pair.");
    await checkAccess(server, rotated.access_token, 200, "Rotated grant");
    await exchange(refresh, "invalid_grant");
    await checkAccess(server, original.access_token, 401, "Original grant after refresh reuse");
    await checkAccess(server, rotated.access_token, 401, "Rotated grant after refresh reuse");
    await checkAccess(server, independent.access_token, 200, "Unrelated grant after refresh reuse");

    const revoked = await fetch(base + "/revoke", { method: "POST", body: new URLSearchParams({ client_id, token: independent.access_token }) });
    assert.equal(revoked.status, 200);
    await checkAccess(server, independent.access_token, 401, "Expected immediate revocation.");
    await exchange({ ...refresh, refresh_token: independent.refresh_token }, "invalid_grant");
  });
}
