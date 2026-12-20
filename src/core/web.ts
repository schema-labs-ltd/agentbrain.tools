import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { CLERK_SIGN_IN_ERRORS, type AccountService } from "./accounts.js";
import { ACTIVITY_TYPES, activityPosition, type ActivityQuery } from "./activity.js";
import type { ApiKeyService, KeyAccess } from "./apikeys.js";
import { historyArchive, taskArchive } from "./archive.js";
import { clerkCsp, clerkPage } from "./clerkui.js";
import { SPECULATION_RULES_URL } from "./assets.js";
import { sha256Hex, verifyPassword } from "./crypto.js";
import { imageFilename, imageHeaders } from "./images.js";
import { BrainError } from "./errors.js";
import type { EventService } from "./events.js";
import { newOpaqueId, parseReference } from "./ids.js";
import { renderDocument, taskMarkdown } from "./markdown.js";
import { SERVER_VERSION } from "./mcp.js";
import type { OAuthService } from "./oauth.js";
import { COMPARISON_BYTES, compareLines } from "./revisions.js";
import { NEWS_FEED, releaseFeed } from "./rss.js";
import { SEARCH_MAX_LENGTH, SEARCH_TYPES } from "./search.js";
import {
  accountActivityPage,
  activityPage,
  agentRequestsPage,
  apiKeysPage,
  type ApiKeysView,
  backlinksPage,
  linkCheckPage,
  brainPage,
  browserSessionsPage,
  closedBrainPage,
  comparisonPage,
  type ComparisonView,
  connectionsPage,
  webhooksPage,
  documentPage,
  imagePage,
  imageSettingsPage,
  landingPage,
  loginPage,
  messagePage,
  projectPage,
  projectsPage,
  readingHeaders,
  renameKeyPage,
  requestPage,
  searchPage,
  SITE_HEADERS,
  type SiteUser,
  whatsNewPage,
} from "./site.js";
import { REQUEST_LIMITS, REQUEST_STATUSES, type AgentRequestQuery, type BrainStore } from "./store.js";
import { WEB_SESSION_TTL_MS, type WebSessionService } from "./websession.js";

function positiveInteger(values: string[]): number | undefined {
  const n = Number(values[0]);
  return values.length === 1 && Number.isSafeInteger(n) && n > 0 && String(n) === values[0] ? n : undefined;
}

// Search positions count UTF-8 bytes. Convert only complete characters to
// string indices, keeping any leading BOM as part of the source.
function sourceRange(markdown: string, values: string[]) {
  const range = values.length === 1 && /^(0|[1-9]\d{0,15})\.([1-9]\d{0,2})$/.exec(values[0]!);
  if (!range) return;
  const offset = Number(range[1]);
  const bytes = Number(range[2]);
  if (bytes > 3 * SEARCH_MAX_LENGTH) return;
  const source = new TextEncoder().encode(markdown);
  if (offset + bytes > source.length) return;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    const length = decoder.decode(source.subarray(offset, offset + bytes)).length;
    if (length > SEARCH_MAX_LENGTH) return;
    const start = decoder.decode(source.subarray(0, offset)).length;
    return { start, end: start + length };
  } catch {
    return; // The range splits a UTF-8 character.
  }
}

function listQuery<S extends "inactive" | "closed">(url: string, other: S) {
  const params = new URL(url).searchParams;
  const raw = params.get("status") ?? "all";
  const status = (["all", "active", other] as const).find(value => value === raw);
  const page = params.has("page") ? positiveInteger(params.getAll("page")) : 1;
  if (params.getAll("status").length > 1 || !status || !page || page > 1_000_000) return undefined;
  return { status, page };
}

function download(bytes: Uint8Array, contentType: string, filename: string): Response {
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    headers: {
      "content-type": contentType,
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}

function activityQuery<T>(params: URLSearchParams, cursor: (values: string[]) => T | undefined): ActivityQuery<T> | undefined {
  const type = ACTIVITY_TYPES.find(value => value === params.get("type"));
  const before = cursor(params.getAll("before"));
  const after = cursor(params.getAll("after"));
  if (params.getAll("type").length > 1 || (params.has("type") && !type) ||
      (params.has("before") && !before) || (params.has("after") && !after) || (before && after)) return undefined;
  return { type, before, after };
}

/**
 * The read-only website: each person signs in (through Clerk, or with the owner
 * password when Clerk is not configured) and browses their own projects, brains and documents.
 * Nothing here changes a brain. POSTs handle sign-in, sign-out, downloads, connections, webhooks and API keys.
 */
export function registerWebsite(
  app: Hono,
  opts: {
    base: string; store: BrainStore; sessions: WebSessionService; accounts: AccountService; oauth: OAuthService;
    apiKeys?: ApiKeyService; events?: EventService;
  },
): void {
  const { base, store, sessions, accounts, oauth, apiKeys, events } = opts;
  const clerkUi = accounts.clerk ? clerkPage(accounts.clerk) : undefined;
  // The sign-in page is never kept: it carries a one-off form and, with Clerk, a fresh sign-in widget.
  const loginHeaders = clerkUi
    ? { ...SITE_HEADERS, "cache-control": "no-store", "content-security-policy": clerkCsp(clerkUi.frontendApi, "form-action 'self'") }
    : { ...SITE_HEADERS, "cache-control": "no-store" };
  const loginHtml = (body: string, status = 200) => new Response(body, { status, headers: loginHeaders });
  const secure = base.startsWith("https://");
  // __Host- cookies must be Secure, host-only and Path=/, which also stops subdomains from setting them.
  const cookieName = secure ? "__Host-agentbrain_session" : "agentbrain_session";
  const imagePreference = secure ? "__Host-agentbrain_images" : "agentbrain_images";
  const origin = new URL(base).origin;

  const html = (body: string, status = 200) => new Response(body, { status, headers: SITE_HEADERS });
  const redirect = (location: string, headers: Record<string, string> = {}) =>
    new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...headers } });

  // A new instance can have different templates, styles and Markdown extensions.
  // Only the generation persists between requests, never any of the page inputs.
  const documentGeneration = newOpaqueId();
  const validatedHtml = async (
    c: Context, source: string, render: () => string, status = 200, initial: HeadersInit = SITE_HEADERS,
  ) => {
    const etag = `W/"${(await sha256Hex(source)).slice(0, 32)}"`;
    const headers = new Headers(initial);
    headers.set("etag", etag);
    headers.set("vary", "Cookie");
    headers.set("speculation-rules", `"${SPECULATION_RULES_URL}"`);
    if (status === 200 && etagMatches(c.req.header("if-none-match"), etag)) {
      headers.delete("content-type");
      headers.delete("content-length");
      return new Response(null, { status: 304, headers });
    }
    return new Response(render(), { status, headers });
  };

  // Most validators cover the final HTML. Document GETs can check the inputs
  // before rendering. Both paths run after sign-in and access checks.
  app.use("*", async (c, next) => {
    await next();
    const res = c.res;
    if (res.headers.get("cache-control") !== SITE_HEADERS["cache-control"]) return;
    if (c.req.method === "GET" && res.headers.has("etag")) return;
    // Search terms and locations stay private, including on a missing or forbidden scope.
    if (c.req.method !== "GET" || c.req.path === "/search" || res.status >= 500 || !res.body) {
      res.headers.set("cache-control", "no-store");
      return;
    }
    const body = await res.text();
    c.res = await validatedHtml(c, body, () => body, res.status, res.headers);
  });

  /** The signed-in user, if the session is valid and the account is still allowed in. */
  const currentUser = async (c: Context) => {
    const user = await sessions.verify(getCookie(c, cookieName));
    if (!user) return undefined;
    if (!(await accounts.isActive(user.userId))) {
      await sessions.destroy(getCookie(c, cookieName));
      return undefined;
    }
    return { ...user, blockExternalImages: getCookie(c, imagePreference) === "block" };
  };

  /** Only same-site paths may be used after sign-in, so the form cannot redirect elsewhere. */
  const safeNext = (next: unknown): string => {
    const s = typeof next === "string" ? next : "";
    return s.startsWith("/") && !s.startsWith("//") && !s.startsWith("/\\") && !s.startsWith("/login") ? s : "/";
  };

  /** Reject cross-site form posts. Browsers send Origin on POST; Sec-Fetch-Site covers the rest. */
  const sameOrigin = (c: Context, requireSource = false): boolean => {
    const o = c.req.header("origin");
    if (o && o !== "null") return o === origin;
    if (o === "null") return false;
    const site = c.req.header("sec-fetch-site");
    return site === "same-origin" || (!requireSource && (!site || site === "none"));
  };

  const clientKey = (c: Context) => c.req.header("x-real-ip") ?? "direct";

  type Handler = (c: Context, user: SiteUser & { userId: string }) => Response | Promise<Response>;
  const signedIn = (handler: Handler) => async (c: Context) => {
    const user = await currentUser(c);
    if (!user) {
      const url = new URL(c.req.url);
      // Keep private search terms, recipients and activity positions out of the sign-in URL.
      const privateQuery = ["/search", "/requests", "/activity", "/sessions", "/webhooks"].includes(url.pathname) ||
        /^\/projects\/[^/]+\/(?:activity|requests)$/.test(url.pathname) ||
        /^\/brains\/[^/]+\/[^/]+\/links$/.test(url.pathname);
      let next = privateQuery ? url.pathname : url.pathname + url.search;
      // Resume at the page the user was reading. A download always takes a fresh button press.
      if (c.req.method === "POST" && url.pathname.endsWith("/archive")) next = url.pathname.slice(0, -"/archive".length);
      if (c.req.method === "POST" && url.pathname.endsWith("/download")) {
        const revision = url.pathname.includes("/documents/") && positiveInteger(url.searchParams.getAll("revision"));
        next = url.pathname.slice(0, -"/download".length) + (revision ? "?revision=" + revision : "");
      }
      return redirect(`/login?next=${encodeURIComponent(next)}`);
    }
    try {
      return await handler(c, user);
    } catch (e) {
      if (e instanceof BrainError && e.code === "forbidden") {
        return html(messagePage("Belongs to another account", e.message, user), 403);
      }
      if (e instanceof BrainError && e.code === "brain_closed") {
        // An embedded image or download can be requested after the task was closed.
        return new Response(messagePage("Task closed", e.message, user), {
          status: 410, headers: { ...SITE_HEADERS, "cache-control": "private, no-store" },
        });
      }
      if (e instanceof BrainError && (e.code === "not_found" || e.code === "invalid_request")) {
        return html(messagePage("Not found", "There is nothing at this address, or it is not available to you.", user), 404);
      }
      throw e;
    }
  };

  // ---------------------------------------------------------------- home and sign-in

  app.get("/", async (c) => {
    const user = await currentUser(c);
    if (user) {
      const query = listQuery(c.req.url, "inactive");
      if (!query) {
        return html(messagePage("Invalid project list", "Open Projects again to choose a filter and page.", user), 400);
      }
      const { projects, total } = store.projectsOverview(user.userId, query);
      return html(projectsPage(user, projects, total, query));
    }
    // Agents and scripts that fetch the root still get the short plain-text answer.
    if (!(c.req.header("accept") ?? "").includes("text/html")) {
      return c.text(`Agent Brain ${SERVER_VERSION}\n\nThis is an MCP server. Connect your agent to ${base}/mcp\n`);
    }
    return html(landingPage(`${base}/mcp`));
  });

  app.get("/login", async (c) => {
    const next = safeNext(c.req.query("next"));
    if (await currentUser(c)) return redirect(next);
    return loginHtml(loginPage({ next, clerk: clerkUi, signedOut: c.req.query("signed_out") === "1" }));
  });

  app.post("/login", async (c) => {
    if (!sameOrigin(c)) return html(messagePage("Sign-in blocked", "That sign-in came from another site."), 403);
    const form = await c.req.parseBody();
    const next = safeNext(form.next);
    const key = clientKey(c);
    if (clerkUi) {
      if (!sessions.canAttempt(key)) {
        return loginHtml(loginPage({ next, clerk: clerkUi, error: "Too many failed attempts. Wait 15 minutes and try again." }), 429);
      }
      const result = await accounts.signInWithClerk(String(form.clerk_token ?? ""));
      if (!result.ok) {
        if (result.reason !== "unavailable") sessions.recordFailure(key);
        // Sign out of Clerk too, so the page does not loop straight back into the refused account.
        return loginHtml(loginPage({ next, clerk: clerkUi, signedOut: true, error: CLERK_SIGN_IN_ERRORS[result.reason] }), result.reason === "unavailable" ? 503 : 401);
      }
      sessions.clearFailures(key);
      return startSession(c, result.userId, next);
    }
    const email = String(form.email ?? "").slice(0, 320);
    const password = String(form.password ?? "").slice(0, 1024);
    if (!sessions.canAttempt(key)) {
      return html(loginPage({ next, email, error: "Too many failed attempts. Wait 15 minutes and try again." }), 429);
    }
    const user = store.findUserByEmail(email);
    // Always run a hash comparison so response time does not reveal whether the email exists.
    const valid = await verifyPassword(password, user?.password_hash ?? "pbkdf2-sha256$100000$00$00");
    if (!user || !valid) {
      sessions.recordFailure(key);
      return html(loginPage({ next, email, error: "That email and password do not match." }), 401);
    }
    sessions.clearFailures(key);
    return startSession(c, user.id, next);
  });

  const startSession = async (c: Context, userId: string, next: string) => {
    const session = await sessions.create(userId);
    setCookie(c, cookieName, session.token, {
      path: "/",
      httpOnly: true,
      secure,
      sameSite: "Lax",
      maxAge: Math.floor(WEB_SESSION_TTL_MS / 1000),
    });
    c.header("cache-control", "no-store");
    return c.redirect(next, 303);
  };

  app.post("/logout", async (c) => {
    if (!sameOrigin(c)) return html(messagePage("Sign-out blocked", "That request came from another site."), 403);
    await sessions.destroy(getCookie(c, cookieName));
    deleteCookie(c, cookieName, { path: "/", secure });
    c.header("cache-control", "no-store");
    // Drop every page this browser kept while signed in, so nobody can go back to them.
    c.header("clear-site-data", '"cache"');
    // With Clerk, the login page also signs the browser out of Clerk, so it does not sign straight back in.
    return c.redirect(clerkUi ? "/login?signed_out=1" : "/login", 303);
  });

  // ---------------------------------------------------------------- browsing

  app.get("/whats-new", async (c) => {
    const user = await currentUser(c);
    const params = new URL(c.req.url).searchParams;
    const type = params.get("type") ?? undefined;
    const terms = params.getAll("q");
    if (!terms.length) return html(whatsNewPage(user, type));
    // Public release notes only. Never send these terms to account search or cache the results.
    const invalid = terms.length > 1 || terms[0]!.length > SEARCH_MAX_LENGTH;
    return new Response(whatsNewPage(user, type, { query: invalid ? "" : terms[0]!.trim(), invalid }), {
      status: invalid ? 400 : 200,
      headers: { ...SITE_HEADERS, "cache-control": "private, no-store" },
    });
  });

  const feed = releaseFeed(origin);
  const feedHash = sha256Hex(feed);
  app.get(NEWS_FEED, async (c) => {
    const etag = `W/"${(await feedHash).slice(0, 32)}"`;
    const headers = { ...SITE_HEADERS, "content-type": "application/rss+xml; charset=utf-8", "cache-control": "public, no-cache", etag };
    if (etagMatches(c.req.header("if-none-match"), etag)) return new Response(null, { status: 304, headers });
    return new Response(feed, { headers });
  });

  app.get(
    "/search",
    signedIn((c, user) => {
      const params = new URL(c.req.url).searchParams;
      const projects = params.getAll("project");
      const references = params.getAll("reference");
      const scopes = [...projects, ...references];
      const types = params.getAll("type");
      const type = types.length ? SEARCH_TYPES.find(value => value === types[0]) : "work";
      if (!type || types.length > 1) return html(messagePage("Invalid search", "Choose one search category.", user), 400);
      if (scopes.length > 1 || scopes.some(s => !s.trim()) || params.getAll("q").length > 1) {
        return html(messagePage("Invalid search", "Choose one project or task and enter one search phrase.", user), 400);
      }
      const task = references[0] ? store.describeBrain(user.userId, references[0]) : undefined;
      if (task && task.status !== "active") return html(closedBrainPage(user, task), 410);
      const location = task ? { project: task.project, task }
        : projects[0] ? { project: store.describeProject(user.userId, projects[0]) } : undefined;
      const query = (params.get("q") ?? "").trim();
      const n = Number(params.get("page"));
      const page = Number.isSafeInteger(n) && n > 0 && n <= 1_000_000 ? n : 1;
      const tooLong = query.length > SEARCH_MAX_LENGTH;
      const results = query && !tooLong ? store.search(user.userId, query, page, location, type) : undefined;
      return html(searchPage(user, { query, number: page, results, location, type }), tooLong ? 400 : 200);
    }),
  );

  const showRequests = signedIn((c, user) => {
    const token = c.req.param("token");
    const project = token === undefined ? undefined : store.describeProject(user.userId, token);
    const params = new URL(c.req.url).searchParams;
    const raw = params.get("status");
    const status = raw === "all" ? "all" : REQUEST_STATUSES.find((s) => s === raw);
    const to = params.get("to") ?? "";
    const order = params.get("order") ?? "newest";
    const before = positiveInteger(params.getAll("before"));
    const after = positiveInteger(params.getAll("after"));
    const headers = { ...SITE_HEADERS, "cache-control": "private, no-store" };
    if (params.getAll("status").length > 1 || (raw && !status) || params.getAll("to").length > 1 ||
        params.getAll("order").length > 1 || (order !== "newest" && order !== "oldest") ||
        to.length > REQUEST_LIMITS.to || (params.has("before") && !before) || (params.has("after") && !after) || (before && after)) {
      return new Response(agentRequestsPage(user, {}, undefined, project), { status: 400, headers });
    }
    const query: AgentRequestQuery = { status, to: to.trim().replace(/\s+/g, " "), oldest: order === "oldest", before, after };
    return new Response(agentRequestsPage(user, query, store.agentRequests(user.userId, query, project?.token), project), { headers });
  });
  app.get("/requests", showRequests);
  app.get("/projects/:token/requests", showRequests);

  const showActivity = signedIn((c, user) => {
    const token = c.req.param("token");
    const project = token === undefined ? undefined : store.describeProject(user.userId, token);
    const query = activityQuery(new URL(c.req.url).searchParams, activityPosition);
    const headers = { ...SITE_HEADERS, "cache-control": "private, no-store" };
    if (!query) {
      const hint = project ? "Open Project activity from the project to start again." : "Choose Recent activity on Projects to start again.";
      return new Response(messagePage("Invalid activity link", hint, user), { status: 400, headers });
    }
    const history = store.accountActivity(user.userId, query, project?.token);
    return new Response(accountActivityPage(user, history, query, project), { headers });
  });
  app.get("/activity", showActivity);
  app.get("/projects/:token/activity", showActivity);

  app.get(
    "/projects/:token",
    signedIn((c, user) => {
      const query = listQuery(c.req.url, "closed");
      if (!query) {
        return html(messagePage("Invalid task list", "Open the project again to choose a task status and page.", user), 400);
      }
      const { project, brains } = store.projectWithBrains(user.userId, c.req.param("token")!, query);
      return html(projectPage(user, project, brains, query));
    }),
  );

  const referenceOf = (c: Context) => `agentBrain:${c.req.param("project")}.${c.req.param("brain")}`;

  app.get(
    "/brains/:project/:brain",
    signedIn((c, user) => {
      const task = store.taskForWebsite(user.userId, referenceOf(c));
      const body = task.closed ? closedBrainPage(user, task.brain) : brainPage(user, task.brain, task.activity, task.requests);
      return new Response(body, { headers: readingHeaders(user) });
    }),
  );

  app.get(
    "/brains/:project/:brain/requests/:id",
    signedIn((c, user) => {
      const { brain, request } = store.requestForWebsite(user.userId, referenceOf(c), c.req.param("id")!);
      const headers = { ...SITE_HEADERS, "cache-control": "private, no-store" };
      if (brain.status !== "active") return new Response(closedBrainPage(user, brain), { status: 410, headers });
      if (!request) return new Response(messagePage("Not found", "This request is unavailable.", user), { status: 404, headers });
      return new Response(requestPage(user, brain, request), {
        headers: { ...readingHeaders(user), "cache-control": "private, no-store" },
      });
    }),
  );

  app.get(
    "/brains/:project/:brain/links",
    signedIn((c, user) => {
      const { pathname, searchParams } = new URL(c.req.url);
      const page = searchParams.has("page") ? positiveInteger(searchParams.getAll("page")) : 1;
      const cursors = searchParams.getAll("cursor");
      const cursor = cursors[0];
      const headers = { ...SITE_HEADERS, "cache-control": "private, no-store" };
      const back = { href: pathname, label: "Start again" };
      const invalid = () => new Response(messagePage("Invalid link check", "Follow the page links from the first check.", user, back), { status: 400, headers });
      if (!page || cursors.length > 1 ||
          (cursor !== undefined && (!/^(0|[1-9]\d{0,15})$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))) return invalid();
      try {
        const result = store.taskLinks(user.userId, referenceOf(c), page, cursor);
        return new Response(linkCheckPage(user, result.brain, result.check, result.cursor), { headers });
      } catch (e) {
        if (e instanceof BrainError && e.code === "conflict") {
          return new Response(messagePage("Task changed", e.message, user, back), { status: 409, headers });
        }
        if (e instanceof BrainError && e.code === "invalid_request") return invalid();
        throw e;
      }
    }),
  );

  app.get(
    "/brains/:project/:brain/:collection/:item/links",
    signedIn((c, user) => {
      const collection = c.req.param("collection");
      const headers = { ...SITE_HEADERS, "cache-control": "private, no-store" };
      if (collection !== "documents" && collection !== "images" && collection !== "requests") {
        return new Response(messagePage("Not found", "This item is unavailable.", user), { status: 404, headers });
      }
      const params = new URL(c.req.url).searchParams;
      const page = params.has("page") ? positiveInteger(params.getAll("page")) : 1;
      if (!page || page > 1_000_000) {
        return new Response(messagePage("Invalid page", "Open the item again and follow its links.", user), { status: 400, headers });
      }
      const { brain, links } = store.itemLinks(user.userId, referenceOf(c), collection, c.req.param("item")!.toLowerCase(), page);
      return new Response(backlinksPage(user, brain, links), { headers });
    }),
  );

  app.get(
    "/brains/:project/:brain/activity",
    signedIn((c, user) => {
      const reference = referenceOf(c);
      const brain = store.describeBrain(user.userId, reference);
      if (brain.status !== "active") return html(closedBrainPage(user, brain));
      const query = activityQuery(new URL(c.req.url).searchParams, positiveInteger);
      const headers = { ...SITE_HEADERS, "cache-control": "private, no-store" };
      if (!query) {
        return new Response(messagePage("Invalid activity link", "Open the task and choose View all activity to start again.", user), {
          status: 400, headers,
        });
      }
      const history = store.activityHistory(user.userId, reference, query);
      return new Response(activityPage(user, brain, history, query), { headers });
    }),
  );

  app.post(
    "/brains/:project/:brain/archive",
    signedIn(async (c, user) => {
      if (!sameOrigin(c, true)) return html(messagePage("Download blocked", "Start the download from the task page.", user), 403);
      const { reader } = await c.req.parseBody({ all: true });
      const back = { href: new URL(c.req.url).pathname.slice(0, -"/archive".length), label: "Return to the task" };
      if (reader !== undefined && reader !== "1") {
        return html(messagePage("Invalid download", "Choose whether to include the offline reader.", user, back), 400);
      }
      try {
        const data = store.archiveSnapshot(user.userId, referenceOf(c));
        const { reference, finalCursor } = data.snapshot;
        const filename = `agentbrain-${parseReference(reference)!.brainId}-${finalCursor}${reader ? "-reader" : ""}.zip`;
        return download(taskArchive(data, reader === "1"), "application/zip", filename);
      } catch (e) {
        if (e instanceof BrainError && e.code === "limit_exceeded") return html(messagePage("Task too large to download", e.message, user, back), 413);
        throw e;
      }
    }),
  );

  app.post(
    "/brains/:project/:brain/documents/:doc/archive",
    signedIn((c, user) => {
      if (!sameOrigin(c, true)) return html(messagePage("Download blocked", "Start the download from the document page.", user), 403);
      const { pathname, searchParams: params } = new URL(c.req.url);
      const from = positiveInteger(params.getAll("from")), to = positiveInteger(params.getAll("to"));
      if (!from || !to || from >= to) return html(messagePage("Invalid history", "Check the saved revisions on the document page.", user), 400);
      const id = c.req.param("doc")!;
      try {
        const saved = store.historySnapshot(user.userId, referenceOf(c), id, from, to);
        const label = /^[0-9a-z]{16}$/.test(id) ? id : "document";
        return download(historyArchive(saved), "application/zip", `agentbrain-${label}-r${from}-r${to}.zip`);
      } catch (e) {
        const back = { href: pathname.slice(0, -"/archive".length) + "#history", label: "Review history" };
        if (e instanceof BrainError && e.code === "conflict") return html(messagePage("History changed", e.message, user, back), 409);
        if (e instanceof BrainError && e.code === "limit_exceeded") {
          return html(messagePage("History too large to download",
            "A history ZIP can contain up to 1,000 revisions and 64 MiB including the index and manifest. Download individual revisions instead.", user, back), 413);
        }
        throw e;
      }
    }),
  );

  app.post(
    "/brains/:project/:brain/documents/:doc/download",
    signedIn((c, user) => {
      if (!sameOrigin(c, true)) return html(messagePage("Download blocked", "Start the download from the document page.", user), 403);
      const revision = positiveInteger(new URL(c.req.url).searchParams.getAll("revision"));
      if (!revision) return html(messagePage("Invalid revision", "Choose one revision from the document history.", user), 400);
      const id = c.req.param("doc")!;
      try {
        const source = store.documentSource(user.userId, referenceOf(c), id, revision);
        // Only server-generated IDs and a validated revision go in the attachment header.
        const label = /^[0-9a-z]{16}$/.test(id) ? id : "document";
        return download(source, "text/markdown; charset=utf-8", `agentbrain-${label}-r${revision}.md`);
      } catch (e) {
        if (e instanceof BrainError && e.code === "not_found") {
          return html(messagePage("Revision unavailable", "This revision is unavailable. Return to the task to check the current document.", user), 404);
        }
        throw e;
      }
    }),
  );

  app.get(
    "/brains/:project/:brain/documents/:doc/compare",
    signedIn((c, user) => {
      const reference = referenceOf(c);
      const brain = store.describeBrain(user.userId, reference);
      if (brain.status !== "active") return html(closedBrainPage(user, brain));
      const id = c.req.param("doc")!;
      const history = store.documentHistory(user.userId, reference, id).revisions;
      const query = new URL(c.req.url).searchParams;
      const from = positiveInteger(query.getAll("from"));
      const to = positiveInteger(query.getAll("to"));
      const before = history.find((h) => h.revision === from);
      const after = history.find((h) => h.revision === to);
      const show = (status: number, result: ComparisonView["result"]) =>
        new Response(comparisonPage(user, { brain, id, history, before, after, result }), {
          status, headers: { ...SITE_HEADERS, "cache-control": "private, no-store" },
        });
      if (!from || !to || from >= to) return show(400, "invalid");
      if (!before || !after) return show(404, "missing");
      if (Math.max(before.bytes, after.bytes) > COMPARISON_BYTES) return show(413, "large");
      const a = store.readRevision(user.userId, reference, id, from);
      const b = store.readRevision(user.userId, reference, id, to);
      const lines = compareLines(a.markdown, b.markdown);
      return lines ? show(200, { lines, fromDescription: a.description, toDescription: b.description }) : show(413, "large");
    }),
  );

  app.get(
    "/brains/:project/:brain/documents/:doc",
    signedIn((c, user) => {
      const params = new URL(c.req.url).searchParams;
      const values = params.getAll("revision");
      const revision = positiveInteger(values);
      const { brain, document } = store.documentForWebsite(user.userId, referenceOf(c), c.req.param("doc")!, revision);
      if (brain.status !== "active") return html(closedBrainPage(user, brain));
      if (!document) return html(messagePage("Not found", "That document does not exist or was deleted.", user), 404);
      const match = revision && params.has("match") ? sourceRange(document.markdown, params.getAll("match")) : undefined;
      if (params.has("match") && !match) {
        return new Response(messagePage("Invalid passage", "Open the match again from the search results.", user), {
          status: 400, headers: { ...SITE_HEADERS, "cache-control": "private, no-store" },
        });
      }
      if (values.length && !revision) return html(messagePage("Invalid revision", "Choose one revision number from the document history.", user), 400);
      const options = taskMarkdown(`/brains/${c.req.param("project")}/${c.req.param("brain")}`, user.blockExternalImages);
      // Include everything the page renders, including the current title and
      // history on an old draft. An unrelated edit elsewhere in the task need
      // not invalidate this document.
      const task = { reference: brain.reference, project: brain.project, title: brain.title };
      const render = () => documentPage(user, { brain: task, ...document, match, ...renderDocument(document.markdown, options) });
      if (c.req.method !== "GET") return new Response(render(), { headers: readingHeaders(user) });
      const source = JSON.stringify([documentGeneration, user, task, document, options, match]);
      return validatedHtml(c, source, render, 200, readingHeaders(user));
    }),
  );

  app.get(
    "/brains/:project/:brain/images/:image",
    signedIn((c, user) => {
      const { brain, image } = store.imageDetailsForWebsite(user.userId, referenceOf(c), c.req.param("image")!.toLowerCase());
      if (brain.status !== "active") return html(closedBrainPage(user, brain));
      if (!image) return html(messagePage("Not found", "That image does not exist or was deleted.", user), 404);
      return html(imagePage(user, brain, image));
    }),
  );

  app.post(
    "/brains/:project/:brain/images/:image/download",
    signedIn((c, user) => {
      if (!sameOrigin(c, true)) return html(messagePage("Download blocked", "Start the download from the image page.", user), 403);
      // Image bytes are immutable, even if the title or public address changes.
      const { image, data } = store.imageForWebsite(user.userId, referenceOf(c), c.req.param("image")!.toLowerCase());
      return download(data, image.mimeType, imageFilename(image.mimeType, image.title));
    }),
  );

  // The image bytes, for <img> tags on these pages. Signed-out requests get a redirect, never the bytes.
  app.get(
    "/brains/:project/:brain/images/:image/raw",
    signedIn((c, user) => {
      const { image, data } = store.imageForWebsite(user.userId, referenceOf(c), c.req.param("image")!.toLowerCase());
      return new Response(data as Uint8Array<ArrayBuffer>, { headers: imageHeaders(image.mimeType, image.title) });
    }),
  );

  app.get(
    "/image-settings",
    signedIn((_c, user) => new Response(imageSettingsPage(user), {
      headers: { ...SITE_HEADERS, "cache-control": "private, no-store" },
    })),
  );

  app.post(
    "/image-settings",
    signedIn(async (c, user) => {
      if (!sameOrigin(c, true)) return html(messagePage("Request blocked", "Choose External images from Projects.", user), 403);
      const { images } = await c.req.parseBody({ all: true });
      if (images !== "allow" && images !== "block") {
        return html(messagePage("Invalid choice", "Choose whether to load external images.", user, {
          href: "/image-settings", label: "Back to external images",
        }), 400);
      }
      setCookie(c, imagePreference, images === "block" ? "block" : "", {
        path: "/", httpOnly: true, secure, sameSite: "Lax", maxAge: images === "block" ? 180 * 86400 : 0,
      });
      c.header("cache-control", "no-store");
      return c.redirect("/image-settings", 303);
    }),
  );

  // ---------------------------------------------------------------- website sessions

  app.get(
    "/sessions",
    signedIn(async (c, user) => {
      const summary = await sessions.describe(user.userId, getCookie(c, cookieName));
      if (!summary) return redirect("/login?next=%2Fsessions");
      return new Response(browserSessionsPage(user, summary, !!clerkUi, c.req.query("ended") === "1"), {
        headers: { ...SITE_HEADERS, "cache-control": "private, no-store" },
      });
    }),
  );

  app.post(
    "/sessions",
    signedIn(async (c, user) => {
      if (!sameOrigin(c, true)) return html(messagePage("Request blocked", "Sign out other browsers from Browser sessions.", user), 403);
      const { confirm } = await c.req.parseBody({ all: true });
      if (confirm !== "others") return html(messagePage("Confirmation required", "Review your sessions before signing out other browsers.", user), 400);
      const ended = await sessions.endOthers(user.userId, getCookie(c, cookieName));
      return redirect(ended ? "/sessions?ended=1" : "/login?next=%2Fsessions");
    }),
  );

  // ---------------------------------------------------------------- webhook subscriptions

  if (events) {
    const headers = { ...SITE_HEADERS, "cache-control": "private, no-store" };
    app.get("/webhooks", signedIn((c, user) => {
      const requested = Number(c.req.query("page"));
      const page = Number.isSafeInteger(requested) && requested > 0 && requested <= 1_000_000 ? requested : 1;
      const list = events.listWebhooks(user.userId, page);
      return new Response(webhooksPage(user, list, page, c.req.query("stopped") === "1" ? "stopped" : undefined), { headers });
    }));

    app.post("/webhooks", signedIn(async (c, user) => {
      if (!sameOrigin(c, true)) {
        return new Response(messagePage("Request blocked", "Open Webhook subscriptions to review your notifications.", user), { status: 403, headers });
      }
      const { review, confirm } = await c.req.parseBody({ all: true });
      if (typeof review !== "string" || !/^[a-f0-9]{32}$/.test(review) || confirm !== "stop") {
        return new Response(messagePage("Confirmation required", "Review one webhook subscription before stopping it.", user), { status: 400, headers });
      }
      if (!events.stopWebhook(user.userId, review)) {
        return new Response(webhooksPage(user, events.listWebhooks(user.userId), 1, "changed"), { status: 409, headers });
      }
      return redirect("/webhooks?stopped=1");
    }));
  }

  // ---------------------------------------------------------------- agent sign-ins

  app.get(
    "/connections",
    signedIn((c, user) => {
      const requested = Number(c.req.query("page"));
      const page = Number.isSafeInteger(requested) && requested > 0 && requested <= 1_000_000 ? requested : 1;
      const list = oauth.listConnections(user.userId, page);
      return new Response(connectionsPage(user, list, page, c.req.query("disconnected") === "1", !!events), {
        headers: { ...SITE_HEADERS, "cache-control": "private, no-store" },
      });
    }),
  );

  app.post(
    "/connections",
    signedIn(async (c, user) => {
      if (!sameOrigin(c, true)) return html(messagePage("Request blocked", "Disconnect an agent from your account page.", user), 403);
      const { connection } = await c.req.parseBody({ all: true });
      if (typeof connection !== "string" || !connection) return html(messagePage("Choose one sign-in", "Select one connection to disconnect.", user), 400);
      if (!oauth.disconnect(user.userId, connection)) {
        return html(messagePage("Sign-in unavailable", "This sign-in is no longer available to you.", user), 404);
      }
      return redirect("/connections?disconnected=1");
    }),
  );

  // ---------------------------------------------------------------- API keys

  if (!apiKeys) return;
  const keysView = (userId: string, extra: Partial<ApiKeysView> = {}): ApiKeysView => ({
    ...apiKeys.listWithProjects(userId),
    webhooks: !!events,
    mcpUrl: `${base}/mcp`,
    ...extra,
  });

  app.get(
    "/keys",
    signedIn((c, user) => html(apiKeysPage(user, keysView(user.userId, {
      renamed: c.req.query("renamed"),
      notice: c.req.query("revoked") === "1" ? "The key was revoked. Requests that use it are now refused." : undefined,
    })))),
  );

  app.post(
    "/keys",
    signedIn(async (c, user) => {
      if (!sameOrigin(c)) return html(messagePage("Request blocked", "That request came from another site.", user), 403);
      const form = await c.req.parseBody({ all: true });
      const raw = form.projects;
      // An omitted checkbox group means all projects. An empty or unavailable token does not.
      const projects = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(String);
      const requireProject = form.require_project !== undefined;
      const name = typeof form.name === "string" ? form.name : "";
      const access = typeof form.access === "string" ? form.access : "";
      const lifetime = form.lifetime === undefined ? "never" : typeof form.lifetime === "string" ? form.lifetime : "";
      try {
        if (requireProject && !projects.length) throw new BrainError("invalid_request", "Select at least one project or start again.");
        const created = await apiKeys.create(user.userId, { name, access: access as KeyAccess, projects, lifetime });
        return html(apiKeysPage(user, keysView(user.userId, { created })), 201);
      } catch (e) {
        if (e instanceof BrainError) {
          const draft = { name, access, lifetime, projects, requireProject };
          return html(apiKeysPage(user, keysView(user.userId, { error: e.message, draft })), 400);
        }
        throw e;
      }
    }),
  );

  app.on(
    ["GET", "POST"], "/keys/:id/rename",
    signedIn(async (c, user) => {
      const submit = c.req.method === "POST";
      if (submit && !sameOrigin(c, true)) return html(messagePage("Request blocked", "That request came from another site.", user), 403);
      const form = submit ? await c.req.parseBody({ all: true }) : undefined;
      const key = apiKeys.find(user.userId, c.req.param("id")!);
      if (!key) return html(messagePage("Not found", "That key does not exist, has expired or was already revoked.", user), 404);
      if (!form) return html(renameKeyPage(user, key));
      if (typeof form.name !== "string" || typeof form.previous !== "string") {
        return html(renameKeyPage(user, key, "Submit one name using the form below."), 400);
      }
      try {
        if (!apiKeys.rename(user.userId, key.id, form.previous, form.name)) {
          return html(renameKeyPage(user, key, "This key has changed. Check its current name before saving again."), 409);
        }
        return redirect(`/keys?renamed=${key.id}#key-${key.id}`);
      } catch (e) {
        if (!(e instanceof BrainError) || e.code !== "invalid_request") throw e;
        return html(renameKeyPage(user, key, e.message), 400);
      }
    }),
  );

  app.post(
    "/keys/:id/revoke",
    signedIn(async (c, user) => {
      if (!sameOrigin(c)) return html(messagePage("Request blocked", "That request came from another site.", user), 403);
      if (!apiKeys.revoke(user.userId, c.req.param("id")!)) {
        return html(messagePage("Not found", "That key does not exist, has expired or was already revoked.", user), 404);
      }
      return redirect("/keys?revoked=1");
    }),
  );
}

/** Weak comparison of an If-None-Match header against one ETag (RFC 9110 section 13.1.2). */
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const bare = (t: string) => t.trim().replace(/^W\//, "");
  if (ifNoneMatch.trim() === "*") return true;
  return ifNoneMatch.split(",").some((t) => bare(t) === bare(etag));
}
