import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono, type Context } from "hono";
import { CLERK_SIGN_IN_ERRORS, type AccountService } from "./accounts.js";
import { API_KEY_CLIENT_PREFIX, API_KEY_PREFIX, type ApiKeyService } from "./apikeys.js";
import { FAVICON_CACHE, FAVICON_SVG, IMMUTABLE_CACHE, SPECULATION_RULES, SPECULATION_RULES_URL } from "./assets.js";
import { CLERK_SIGNIN_JS, clerkPage } from "./clerkui.js";
import { sha256Hex, verifyPassword } from "./crypto.js";
import { BrainError } from "./errors.js";
import { extensionFor, imageHeaders } from "./images.js";
import { SUPPORTED_SIGNING_ALGS } from "./jwt.js";
import type { EventService } from "./events.js";
import { log, logError, redactPath, securityTag, truncate } from "./log.js";
import { createMcpServer, readLimited, SERVER_VERSION } from "./mcp.js";
import { ALL_SCOPES, consentChoices, OAuthError, type FetchFn, type OAuthService, type Scope, type TokenInfo } from "./oauth.js";
import { clerkPageHeaders, consentPage, errorPage, PAGE_HEADERS, projectChoicePage } from "./pages.js";
import type { BrainStore } from "./store.js";
import { registerWebsite } from "./web.js";
import type { WebSessionService } from "./websession.js";

export interface AppOptions {
  /** Public base URL, for example https://agentbrain.tools (no trailing slash). */
  publicUrl: string;
  store: BrainStore;
  oauth: OAuthService;
  /** MCP events (webhook subscriptions). Omit to leave the extension off. */
  events?: EventService;
  /** Called before each request, for example to finish one-time setup. */
  ready?: () => Promise<void>;
  /** Schedule delivery after a write, linked upload or successful webhook subscription. */
  afterMcpRequest?: () => void;
  /** Browser sessions for the read-only website. Omit to serve only the MCP server and OAuth pages. */
  sessions?: WebSessionService;
  /** Outbound fetch, for images uploaded from a source URL. */
  fetch?: FetchFn;
  /** Accounts, and Clerk sign-in when it is configured. */
  accounts: AccountService;
  /** API keys for agents that cannot complete an OAuth sign-in. Omit to accept only OAuth access tokens. */
  apiKeys?: ApiKeyService;
  /** Write one structured log entry per request (see log.ts). Off by default, so tests stay quiet. */
  accessLog?: boolean;
}

/** Large enough for an inline base64 image at the default 5 MiB limit, plus JSON overhead. */
const MAX_MCP_BODY_BYTES = 8 * 1024 * 1024;


export function createApp(opts: AppOptions): Hono {
  const base = opts.publicUrl.replace(/\/+$/, "");
  const resource = `${base}/mcp`;
  const resourceMetadataUrl = `${base}/.well-known/oauth-protected-resource/mcp`;
  const { store, oauth, accounts } = opts;
  const clerkUi = accounts.clerk ? clerkPage(accounts.clerk) : undefined;
  const app = new Hono();
  // OAuth error codes by request, for the access log.
  const oauthErrors = new WeakMap<Request, string>();

  if (opts.accessLog) {
    // One line per request. Only the method, a redacted path (no query string), status, timing,
    // client address and user agent: never headers, cookies, bodies or tokens.
    app.use("*", async (c, next) => {
      const started = performance.now();
      await next();
      const path = new URL(c.req.url).pathname;
      const status = c.res.status;
      const security = securityTag({
        method: c.req.method,
        path,
        status,
        credentials: !!c.req.header("authorization"),
        oauthError: oauthErrors.get(c.req.raw),
      });
      log({
        level: status >= 500 ? "error" : security ? "warn" : "info",
        msg: "request",
        method: c.req.method,
        path: redactPath(path),
        status,
        ms: Math.round(performance.now() - started),
        ip: c.req.header("x-real-ip") ?? "direct",
        ua: truncate(c.req.header("user-agent"), 200),
        ...(security ? { security } : {}),
        ...(oauthErrors.has(c.req.raw) ? { oauth_error: oauthErrors.get(c.req.raw) } : {}),
      });
    });
  }

  app.use("*", async (c, next) => {
    if (opts.ready) await opts.ready();
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof OAuthError) {
      oauthErrors.set(c.req.raw, err.error);
      return c.json(err.toJSON(), err.status as 400);
    }
    logError("unhandled error", err, { method: c.req.method, path: redactPath(new URL(c.req.url).pathname) });
    return c.json({ error: "server_error", error_description: "Unexpected server error." }, 500);
  });

  // ------------------------------------------------------------------ discovery

  // The sign-in helper for pages that use Clerk. Pages link to a versioned URL, which browsers may keep for a year.
  app.get("/assets/clerk-signin.js", (c) =>
    c.body(CLERK_SIGNIN_JS, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": c.req.query("v") ? IMMUTABLE_CACHE : "public, max-age=300",
      "x-content-type-options": "nosniff",
    }),
  );
  app.get(SPECULATION_RULES_URL, (c) =>
    c.body(SPECULATION_RULES, 200, {
      "content-type": "application/speculationrules+json",
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    }),
  );
  const favicon = (c: Context) =>
    c.body(FAVICON_SVG, 200, { "content-type": "image/svg+xml", "cache-control": FAVICON_CACHE, "x-content-type-options": "nosniff" });
  app.get("/favicon.svg", favicon);
  app.get("/favicon.ico", favicon);

  if (opts.sessions) {
    registerWebsite(app, { base, store, sessions: opts.sessions, accounts, oauth, apiKeys: opts.apiKeys });
  } else {
    app.get("/", (c) =>
      c.text(`Agent Brain ${SERVER_VERSION}\n\nThis is an MCP server. Connect your agent to ${resource}\n`),
    );
  }
  app.get("/healthz", (c) => c.json({ ok: true, version: SERVER_VERSION }));

  const protectedResource = (c: Context) =>
    c.json({
      resource,
      authorization_servers: [base],
      scopes_supported: ALL_SCOPES,
      bearer_methods_supported: ["header"],
      resource_name: "Agent Brain",
    });
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

  const authServerMetadata = (c: Context) =>
    c.json({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      revocation_endpoint: `${base}/revoke`,
      scopes_supported: ALL_SCOPES,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic", "private_key_jwt"],
      token_endpoint_auth_signing_alg_values_supported: SUPPORTED_SIGNING_ALGS,
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic", "private_key_jwt"],
      revocation_endpoint_auth_signing_alg_values_supported: SUPPORTED_SIGNING_ALGS,
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    });
  app.get("/.well-known/oauth-authorization-server", authServerMetadata);
  app.get("/.well-known/oauth-authorization-server/mcp", authServerMetadata);

  // ------------------------------------------------------------------ registration

  app.post("/register", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new OAuthError("invalid_client_metadata", "Expected a JSON body.");
    }
    const client = await oauth.registerClient(body);
    return c.json(client, 201, { "cache-control": "no-store" });
  });

  // ------------------------------------------------------------------ authorization

  const redirectWith = (redirectUri: string, params: Record<string, string | null | undefined>) => {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
    return new Response(null, { status: 302, headers: { location: url.toString(), "cache-control": "no-store" } });
  };

  const html = (body: string, status = 200) =>
    new Response(body, { status, headers: clerkUi ? clerkPageHeaders(clerkUi) : PAGE_HEADERS });

  app.get("/authorize", async (c) => {
    const params = new URL(c.req.url).searchParams;
    try {
      await oauth.resolveClient(params.get("client_id"));
      const { request, clientName, scopes } = oauth.startAuthorization(params);
      return html(
        consentPage({ requestId: request.id, clientName, redirectHost: new URL(request.redirect_uri).host || request.redirect_uri, scopes, clerk: clerkUi }),
      );
    } catch (e) {
      const err = e as OAuthError & { redirectUri?: string; state?: string | null };
      if (err instanceof OAuthError && err.redirectUri) {
        return redirectWith(err.redirectUri, { error: err.error, error_description: err.description, state: err.state, iss: base });
      }
      if (err instanceof OAuthError) return html(errorPage("Cannot connect", err.description), 400);
      throw e;
    }
  });

  app.post("/authorize", async (c) => {
    const form = await c.req.parseBody({ all: true });
    const requestId = typeof form.request_id === "string" ? form.request_id : "";
    const request = oauth.getPendingRequest(requestId);
    const expired = () => html(errorPage("Request expired", "This sign-in request has expired or was already answered. Start again from your agent."), 400);
    if (!request) return expired();
    if (form.decision === "deny") {
      if (!oauth.consumeRequest(request.id)) return expired();
      return redirectWith(request.redirect_uri, { error: "access_denied", error_description: "The user denied access.", state: request.state, iss: base });
    }
    // Older forms sent only "allow". A reviewed form must supply exactly one
    // server-offered choice, even if the password or Clerk session needs a retry.
    const scopes = request.scopes.split(" ") as Scope[];
    const choices = consentChoices(scopes);
    const projectOnly = form.decision === "choose-project";
    const hasOptions = choices.length > 1;
    const implied = form.decision === "allow" || (projectOnly && !hasOptions);
    const explicit = (form.decision === "allow-selected" || projectOnly) && hasOptions;
    let selection: string | undefined;
    if (implied && form.grant === undefined) selection = "requested";
    if (explicit && typeof form.grant === "string") selection = form.grant;
    const grant = choices.find(choice => choice.value === selection);
    if (!grant || form.project !== undefined || form.choice_id !== undefined) {
      return html(errorPage("Invalid access choice", "Start again from your agent and choose which permissions to grant."), 400);
    }
    const retry = (status: number, error: string, email?: string) => {
      const result = oauth.recordFailedAttempt(request.id);
      if (result === "expired") return expired();
      if (result === "exhausted") {
        return html(errorPage("Too many attempts", "Sign-in failed too many times. Start again from your agent."), 429);
      }
      const client = oauth.getClient(request.client_id);
      return html(
        consentPage({
          requestId: request.id,
          clientName: client?.client_name ?? "An unnamed client",
          redirectHost: new URL(request.redirect_uri).host || request.redirect_uri,
          scopes,
          selected: grant.value,
          projectOnly,
          error,
          email,
          clerk: clerkUi,
        }),
        status,
      );
    };
    const approve = async (userId: string) => {
      const reviewed = { ...request, scopes: grant.scopes.join(" ") };
      if (projectOnly) {
        const choiceId = await oauth.startProjectChoice(reviewed, userId);
        if (!choiceId) return expired();
        const page = projectChoicePage({
          choiceId,
          clientName: oauth.getClient(request.client_id)?.client_name ?? "An unnamed client",
          redirectHost: new URL(request.redirect_uri).host || request.redirect_uri,
          scopes: grant.scopes,
          projects: store.projectChoices(userId),
        });
        return new Response(page, { headers: PAGE_HEADERS });
      }
      const code = await oauth.issueCode(reviewed, userId);
      if (!code) return expired();
      return redirectWith(request.redirect_uri, { code, state: request.state, iss: base });
    };
    if (accounts.clerk) {
      const result = await accounts.signInWithClerk(String(form.clerk_token ?? ""));
      if (!result.ok) return retry(result.reason === "unavailable" ? 503 : 401, CLERK_SIGN_IN_ERRORS[result.reason]);
      return approve(result.userId);
    }
    const email = String(form.email ?? "");
    const password = String(form.password ?? "");
    const user = store.findUserByEmail(email);
    // Always run a hash comparison so response time does not reveal whether the email exists.
    const valid = await verifyPassword(password, user?.password_hash ?? "pbkdf2-sha256$100000$00$00");
    if (!user || !valid) return retry(401, "That email and password do not match.", email);
    return approve(user.id);
  });

  app.post("/authorize/project", async (c) => {
    const form = await c.req.parseBody({ all: true });
    const invalid = () => new Response(errorPage("Project unavailable", "Start again from your agent and select one of your projects."),
      { status: 400, headers: PAGE_HEADERS });
    const deny = form.decision === "deny";
    if (typeof form.choice_id !== "string" || !form.choice_id ||
        Object.keys(form).some(key => !["choice_id", "decision", "project"].includes(key)) ||
        (!deny && (form.decision !== "approve-project" || typeof form.project !== "string" || !form.project))) return invalid();
    const result = await oauth.finishProjectChoice(form.choice_id, deny ? null : String(form.project));
    if (!result) return invalid();
    return redirectWith(result.uri, {
      ...(result.code ? { code: result.code } : { error: "access_denied", error_description: "The user denied access." }),
      state: result.state, iss: base,
    });
  });

  // ------------------------------------------------------------------ tokens

  const clientCredentials = (c: Context, form: Record<string, unknown>) => {
    const header = c.req.header("authorization");
    if (header?.startsWith("Basic ")) {
      const decoded = atob(header.slice(6));
      const i = decoded.indexOf(":");
      return { id: decodeURIComponent(decoded.slice(0, i)), secret: decodeURIComponent(decoded.slice(i + 1)) };
    }
    return { id: form.client_id ? String(form.client_id) : null, secret: form.client_secret ? String(form.client_secret) : null };
  };

  const assertionAudiences = [base, `${base}/token`, `${base}/revoke`];
  const str = (v: unknown) => (v == null || v === "" ? null : String(v));

  app.post("/token", async (c) => {
    const form = await c.req.parseBody();
    const creds = clientCredentials(c, form);
    await oauth.resolveClient(creds.id);
    const client = await oauth.authenticateClient(
      creds.id,
      creds.secret,
      { type: str(form.client_assertion_type), value: str(form.client_assertion) },
      assertionAudiences,
    );
    const grant = form.grant_type;
    let tokens;
    if (grant === "authorization_code") {
      if (!form.code) throw new OAuthError("invalid_request", "code is required.");
      tokens = await oauth.exchangeCode(client.client_id, String(form.code), str(form.code_verifier), str(form.redirect_uri), str(form.resource));
    } else if (grant === "refresh_token") {
      if (!form.refresh_token) throw new OAuthError("invalid_request", "refresh_token is required.");
      tokens = await oauth.refresh(client.client_id, String(form.refresh_token), str(form.scope), str(form.resource));
    } else {
      throw new OAuthError("unsupported_grant_type", "Only authorization_code and refresh_token are supported.");
    }
    return c.json(tokens, 200, { "cache-control": "no-store", pragma: "no-cache" });
  });

  app.post("/revoke", async (c) => {
    const form = await c.req.parseBody();
    const creds = clientCredentials(c, form);
    await oauth.resolveClient(creds.id);
    const client = await oauth.authenticateClient(
      creds.id,
      creds.secret,
      { type: str(form.client_assertion_type), value: str(form.client_assertion) },
      assertionAudiences,
    );
    if (form.token) await oauth.revoke(client.client_id, String(form.token));
    return c.body(null, 200);
  });

  // ------------------------------------------------------------------ MCP

  const unauthorized = (error?: string, description?: string) => {
    const parts = [`Bearer resource_metadata="${resourceMetadataUrl}"`];
    if (error) parts.push(`error="${error}"`);
    if (description) parts.push(`error_description="${description}"`);
    return new Response(JSON.stringify({ error: error ?? "unauthorized", error_description: description ?? "Authentication required." }), {
      status: 401,
      headers: { "content-type": "application/json", "www-authenticate": parts.join(", ") },
    });
  };

  const authenticate = async (c: Context): Promise<TokenInfo | Response> => {
    const header = c.req.header("authorization");
    if (!header?.startsWith("Bearer ")) return unauthorized();
    const token = header.slice(7).trim();
    if (token.startsWith(API_KEY_PREFIX)) {
      const key = opts.apiKeys ? await opts.apiKeys.verify(token) : undefined;
      if (!key) return unauthorized("invalid_token", "The API key is invalid, expired or revoked.");
      if (!(await accounts.isActive(key.userId))) {
        return unauthorized("invalid_token", "This Agent Brain account has been removed or suspended.");
      }
      return {
        userId: key.userId,
        clientId: API_KEY_CLIENT_PREFIX + key.id,
        clientName: `API key "${key.name}"`,
        scopes: key.scopes,
        resource: null,
        // The SDK also wants an expiry for this request when the key has no deadline.
        expiresAt: key.expiresAt ?? Date.now() + 60 * 60 * 1000,
        apiKey: { id: key.id, name: key.name, projects: key.projects },
      };
    }
    const info = await oauth.verifyAccessToken(token);
    if (!info) return unauthorized("invalid_token", "The access token is invalid, expired or revoked.");
    if (!(await accounts.isActive(info.userId))) {
      return unauthorized("invalid_token", "This Agent Brain account has been removed or suspended.");
    }
    if (info.resource && info.resource.replace(/\/+$/, "") !== resource && info.resource.replace(/\/+$/, "") !== base) {
      return unauthorized("invalid_token", "The access token was issued for a different resource.");
    }
    return info;
  };

  app.post("/mcp", async (c) => {
    const auth = await authenticate(c);
    if (auth instanceof Response) return auth;
    const length = Number(c.req.header("content-length") ?? 0);
    if (length > MAX_MCP_BODY_BYTES) return c.json({ error: "payload_too_large" }, 413);
    const state = { forbidden: false };
    // Several requests can overlap. Only this transport's operations can request its delivery pass.
    let needsDelivery = false;
    const server = createMcpServer(store, auth, opts.events, {
      base, fetch: opts.fetch, state,
      requestDelivery: opts.afterMcpRequest ? () => { needsDelivery = true; } : undefined,
    });
    // Stateless: a fresh transport per request, with plain JSON responses.
    // Bound the stream as well as Content-Length. The SDK's 4 MiB default
    // rejects a 5 MiB image once the client encodes it as base64.
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: MAX_MCP_BODY_BYTES,
    });
    await server.connect(transport);
    try {
      const res = await transport.handleRequest(c.req.raw, {
        authInfo: { token: "", clientId: auth.clientId, scopes: auth.scopes, expiresAt: Math.floor(auth.expiresAt / 1000) },
      });
      // Keep the JSON-RPC error body for calls outside a key or sign-in's limits.
      if (state.forbidden) return new Response(res.body, { status: 403, headers: res.headers });
      return res;
    } finally {
      // Responses are complete JSON bodies, so the server can be released immediately.
      void server.close();
      if (needsDelivery) opts.afterMcpRequest?.();
    }
  });

  // ------------------------------------------------------------------ image links

  const linkError = (e: unknown) => {
    if (e instanceof BrainError) {
      const status = e.code === "not_found" ? 404 : e.code === "forbidden" ? 403 : e.code === "limit_exceeded" ? 413 : e.code === "brain_closed" ? 410 : 400;
      return new Response(JSON.stringify(e.toJSON()), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    throw e;
  };

  // One-time upload links from create_image_upload. The unguessable token is the credential.
  const upload = async (c: Context) => {
    try {
      const hash = await sha256Hex(c.req.param("token")!);
      const length = Number(c.req.header("content-length") ?? 0);
      if (length > store.limits.imageBytes) {
        throw new BrainError("limit_exceeded", "The image exceeds the per-image size limit. Resize or compress it, then retry.", {
          limit: "imageBytes",
          maximum: store.limits.imageBytes,
          attempted: length,
        });
      }
      const data = await readLimited(c.req.raw, store.limits.imageBytes);
      const result = store.uploadWithLink(hash, data);
      opts.afterMcpRequest?.();
      return c.json(result, 201, { "cache-control": "no-store" });
    } catch (e) {
      return linkError(e);
    }
  };
  app.put("/images/upload/:token", upload);
  app.post("/images/upload/:token", upload);

  // Short-lived download links from read_image with as: "url".
  app.get("/images/download/:token", async (c) => {
    try {
      const { image, data } = store.downloadWithLink(await sha256Hex(c.req.param("token")!));
      return new Response(data as Uint8Array<ArrayBuffer>, { headers: imageHeaders(image.mimeType, `${image.title}.${extensionFor(image.mimeType)}`) });
    } catch (e) {
      return linkError(e);
    }
  });

  // Anyone with this link can view the image until the URL is replaced, the image deleted or its brain closed.
  app.get("/i/:file", (c) => {
    try {
      const token = c.req.param("file")!.replace(/\.[a-z0-9]{1,5}$/i, "");
      const { image, data } = store.publicImage(token);
      return new Response(data as Uint8Array<ArrayBuffer>, {
        headers: {
          ...imageHeaders(image.mimeType, `${image.title}.${extensionFor(image.mimeType)}`),
          "cache-control": "public, max-age=3600",
          "cross-origin-resource-policy": "cross-origin",
          "x-robots-tag": "noindex",
        },
      });
    } catch (e) {
      return linkError(e);
    }
  });

  // No server-initiated streams: events go out as webhooks (ChatGPT) or through the local channel (Claude Code).
  const notAllowed = (c: Context) => c.json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  return app;
}
