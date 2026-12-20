/** HTTP and MCP clients for the in-process tests and live deployment checks. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sha256Base64Url } from "../src/core/crypto.js";
import { newSecret } from "../src/core/ids.js";

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type Target = { base: string; fetch: Fetch };
export type Owner = { email: string; password: string };

/** Synthetic PNG header with distinct bytes on either side of the 1 MiB chunk boundary. */
export function testPicture(): Uint8Array<ArrayBuffer> {
  const picture = new Uint8Array(1_500_000);
  picture.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 0, 0, 0, 0, 200]);
  for (let i = 24; i < picture.length; i++) picture[i] = (i * 31 + (i >>> 20)) & 0xff;
  return picture;
}

/** Bound each live request, including cleanup. Never follow a sign-in redirect with credentials. */
export function liveTarget(base: string): Target {
  return {
    base,
    fetch(input, init) {
      const timeout = AbortSignal.timeout(30_000);
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return fetch(input, { redirect: "error", ...init, signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    },
  };
}

export async function registerClient({ base, fetch }: Target, name: string, redirect = "http://127.0.0.1:9999/callback") {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  });
  if (res.status !== 201) throw new Error(`register failed: ${res.status}`);
  return (await res.json()) as { client_id: string; redirect_uris: string[] };
}

/** Run the whole browser part of the OAuth flow and return the redirect URL. */
export async function authorize(
  { base, fetch }: Target,
  clientId: string,
  opts: { email: string; password: string; scope?: string; decision?: string; grant?: string; redirect?: string; clerkToken?: string; resource?: string },
) {
  const verifier = newSecret();
  const challenge = await sha256Base64Url(verifier);
  const redirect = opts.redirect ?? "http://127.0.0.1:9999/callback";
  const url = new URL(`${base}/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: opts.resource ?? `${base}/mcp`,
    ...(opts.scope ? { scope: opts.scope } : {}),
  }).toString();
  const page = await fetch(url);
  const html = await page.text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
  if (!requestId) throw new Error(`no consent form: ${page.status}`);
  const res = await fetch(`${base}/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      request_id: requestId,
      decision: opts.decision ?? (opts.grant === undefined ? "allow" : "allow-selected"),
      ...(opts.grant === undefined ? {} : { grant: opts.grant }),
      ...(opts.clerkToken !== undefined ? { clerk_token: opts.clerkToken } : { email: opts.email, password: opts.password }),
    }).toString(),
    redirect: "manual",
  });
  return { res, verifier, redirect, requestId };
}

export async function signIn(target: Target, name: string, owner: Owner, scope?: string, clientIdOverride?: { clientId: string; redirect: string }) {
  const { base, fetch } = target;
  const client = clientIdOverride ? { client_id: clientIdOverride.clientId } : await registerClient(target, name);
  const { res, verifier, redirect } = await authorize(target, client.client_id, { ...owner, scope, redirect: clientIdOverride?.redirect });
  const location = res.headers.get("location");
  const code = location && new URL(location).searchParams.get("code");
  if (!code) throw new Error(`no code: ${res.status}`);
  const tokenRes = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      client_id: client.client_id,
      resource: `${base}/mcp`,
    }).toString(),
  });
  if (!tokenRes.ok) throw new Error(`token exchange failed: ${tokenRes.status}`);
  const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string; scope: string };
  if (!tokens.access_token || !tokens.refresh_token) throw new Error("Missing OAuth tokens.");
  return { clientId: client.client_id, ...tokens };
}

export async function connect({ base, fetch }: Target, accessToken: string, name = "test-agent") {
  const client = new Client({ name, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    fetch,
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
    const body = JSON.parse(result.content[0]!.text);
    return { isError: !!result.isError, body };
  };
  return { client, call };
}

export type Defer = (cleanup: () => Promise<void>) => void;

/** Release in reverse order and attempt every step, even if an earlier step failed. */
export async function withCleanup(run: (defer: Defer) => Promise<void>): Promise<void> {
  const steps: (() => Promise<void>)[] = [];
  const errors: unknown[] = [];
  try {
    await run((step) => steps.push(step));
  } catch (e) {
    errors.push(e);
  }
  for (const step of steps.reverse()) {
    try {
      await step();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Multiple checks failed during the run or cleanup.");
}

/** Register revocation as soon as a grant exists, before connecting a client. */
export async function temporarySignIn(target: Target, name: string, owner: Owner, defer: Defer) {
  const grant = await signIn(target, name, owner);
  trackGrant(target, name, grant, defer);
  return grant;
}

/** Create the only API key in a disposable account through the website, with cleanup on failure. */
export async function temporaryKey(
  { base, fetch }: Target, owner: Owner, defer: Defer, fields: { name: string; access: "read" | "write"; projects?: string },
) {
  if (base !== "https://brain.test" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error("Use a disposable test server.");
  const post = async (path: string, values: Record<string, string>, status: number, cookie = "") => {
    const response = await fetch(base + path, {
      method: "POST", headers: { origin: base, cookie }, body: new URLSearchParams(values), redirect: "manual",
    });
    if (response.status !== status) throw new Error(`Test account form returned ${response.status}, expected ${status}.`);
    return response;
  };
  const login = await post("/login", { ...owner, next: "/" }, 303);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Missing browser session.");
  defer(async () => { await post("/logout", {}, 303, cookie); });
  const keys = await (await post("/keys", fields, 201, cookie)).text();
  const key = /id="new-key">([^<]+)<\/code>/.exec(keys)?.[1];
  const actions = [...keys.matchAll(/action="(\/keys\/[^/"]+\/revoke)"/g)];
  const path = actions[0]?.[1];
  if (!key || !path || actions.length !== 1) throw new Error("Expected exactly one disposable API key.");
  let revoked = false;
  const revoke = async () => {
    if (revoked) return;
    await post(path, {}, 303, cookie);
    revoked = true;
  };
  defer(revoke);
  return { cookie, key, revoke };
}

/** Also register rotated or directly exchanged grants before attempting further checks. */
export function trackGrant(
  target: Target, name: string, grant: Awaited<ReturnType<typeof signIn>>, defer: Defer,
  assertion?: () => Promise<Record<string, string>>,
) {
  defer(async () => {
    const probe = await target.fetch(target.base + "/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${grant.access_token}`, "content-type": "application/json" },
      body: "{}",
    });
    if (probe.status !== 401) throw new Error(`Expected HTTP 401 for ${name} after revocation, got ${probe.status}.`);
  });
  for (const token of [grant.access_token, grant.refresh_token]) {
    defer(async () => {
      const response = await target.fetch(target.base + "/revoke", {
        method: "POST",
        body: new URLSearchParams({ client_id: grant.clientId, token, ...await assertion?.() }),
      });
      if (!response.ok) throw new Error(`Revoking ${name} token failed with HTTP ${response.status}.`);
    });
  }
}
