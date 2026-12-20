/** OAuth metadata interoperability against a disposable server. */
import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { authorize, connect, trackGrant, withCleanup, type Owner, type Target } from "./test-client.js";

export const origin = "https://client.example.test:8789";
const clientId = origin + "/client.json";
const redirect = origin + "/callback";

/** Only the public documents go to the HTTPS listener. Keep each signer on the test client. */
export async function metadataFixture() {
  const clients = await Promise.all(["ES256", "RS256"].map(async (alg) => {
    const { publicKey, privateKey } = await generateKeyPair(alg);
    const key = { ...await exportJWK(publicKey), kid: crypto.randomUUID(), alg, use: "sig" };
    async function authenticate(audience: string, seconds = 120) {
      const assertion = await new SignJWT({})
        .setProtectedHeader({ alg, kid: key.kid, typ: "JWT" })
        .setIssuer(clientId).setSubject(clientId).setAudience(audience)
        .setExpirationTime(Math.floor(Date.now() / 1000) + seconds).setJti(crypto.randomUUID())
        .sign(privateKey);
      return {
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
      };
    }
    return { key, authenticate };
  }));
  const documents: Record<string, unknown> = {
    "/client.json": {
      client_id: clientId, client_name: "Metadata checks", redirect_uris: [redirect],
      token_endpoint_auth_method: "private_key_jwt", jwks_uri: origin + "/keys.json",
    },
    "/keys.json": { keys: clients.map((c) => c.key) },
  };
  return { clients, documents };
}

export async function checkMetadata(server: Target, owner: Owner, fixture: Awaited<ReturnType<typeof metadataFixture>>) {
  const { base, fetch } = server;
  assert(base === "https://brain.test" || /^http:\/\/127\.0\.0\.1:\d+$/.test(base), "Use a disposable test server.");
  for (const { key, authenticate } of fixture.clients) {
    await withCleanup(async (defer) => {
      const { res, verifier } = await authorize(server, clientId, { ...owner, scope: "brain:read", redirect });
      const location = res.headers.get("location");
      assert(location && location.startsWith(redirect + "?"), "Missing metadata client redirect.");
      const params = new URL(location).searchParams;
      const code = params.get("code");
      assert(code && params.get("state") === "xyz", "Missing code or consent state.");
      const endpoint = base + "/token";
      const fields = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect };

      async function exchange(grant: Record<string, string>, auth: Record<string, string>, invalid = false) {
        // Identify this client by its assertion, including during refresh.
        const response = await fetch(endpoint, { method: "POST", body: new URLSearchParams({ ...grant, ...auth }) });
        const data = await response.json() as { access_token: string; refresh_token: string; scope: string; error?: string };
        if (data.access_token && data.refresh_token) {
          trackGrant(server, key.alg, { ...data, clientId }, defer, () => authenticate(base + "/revoke"));
        }
        assert.equal(response.status, invalid ? 401 : 200, key.alg + " metadata exchange");
        if (invalid) {
          assert.equal(data.error, "invalid_client");
          assert(!data.access_token && !data.refresh_token);
        } else {
          assert(data.access_token && data.refresh_token, "Missing tokens.");
          assert.equal(data.scope, "brain:read");
        }
        return data;
      }

      await exchange(fields, await authenticate(endpoint, -600), true);
      await exchange(fields, await authenticate("https://other.example.test/token"), true);
      async function checkRead(token: string) {
        const { client, call } = await connect(server, token);
        defer(() => client.close());
        assert(!(await call("list_projects")).isError);
      }
      const first = await exchange(fields, await authenticate(endpoint));
      await checkRead(first.access_token);
      const rotated = await exchange({ grant_type: "refresh_token", refresh_token: first.refresh_token }, await authenticate(base));
      assert(first.access_token !== rotated.access_token && first.refresh_token !== rotated.refresh_token, "Expected rotation.");
      await checkRead(rotated.access_token);
    });
  }
}
