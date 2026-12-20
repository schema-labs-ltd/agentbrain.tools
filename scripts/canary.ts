/**
 * Public checks only. No cookies, credentials, redirects or MCP tool calls.
 * Runs with Node alone so a post-deploy check needs no package installation.
 */
import { pathToFileURL } from "node:url";

type Send = (request: Request) => Promise<Response>;

const MAX_RESPONSE_BYTES = 256 * 1024;

/** Discard error pages and count decoded bytes even when the server omits or understates the length. */
async function readPage(response: Response, expected: number): Promise<string | null> {
  if (response.status !== expected || Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function checkDeployment(target: string, send: Send = fetch): Promise<string> {
  const url = URL.parse(target);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.href !== url.origin + "/") {
    throw new Error("AGENTBRAIN_URL must be an HTTP(S) origin without credentials, a path or a query.");
  }
  const base = url.origin;

  async function check(path: string, expected = 200, method = "GET") {
    const route = method + " " + path;
    const require = (condition: unknown, message: string) => {
      if (!condition) throw new Error(route + " — " + message);
    };
    const request = new Request(base + path, {
      method,
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
    });
    let response: Response;
    let text: string | null;
    try {
      response = await send(request);
      text = await readPage(response, expected);
    } catch {
      throw new Error(route + (request.signal.aborted ? " — timed out" : " — request failed"));
    }
    require(response.status === expected, "expected HTTP " + expected + ", got HTTP " + response.status);
    if (text === null) throw new Error(route + " — response exceeds 256 KiB");
    const json = (): Record<string, unknown> => {
      try {
        const value: unknown = JSON.parse(text);
        if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
      } catch {
        // Native JSON errors can include the response body. Keep it out of CI logs.
      }
      throw new Error(route + " — expected a JSON object");
    };
    return { require, text, json, headers: response.headers };
  }

  const health = await check("/healthz");
  const { ok, version } = health.json();
  health.require(ok === true, "service is unhealthy");
  health.require(typeof version === "string" && version.length <= 128 && /^\d+\.\d+\.\d+([+-][\w.-]+)?$/.test(version), "missing or invalid version");

  const protectedResource = "/.well-known/oauth-protected-resource";
  for (const path of [protectedResource, protectedResource + "/mcp"]) {
    const response = await check(path);
    const data = response.json();
    response.require(data.resource === base + "/mcp", "wrong resource URL");
    response.require(Array.isArray(data.authorization_servers) && data.authorization_servers.includes(base), "wrong authorisation server");
  }

  const auth = await check("/.well-known/oauth-authorization-server");
  const metadata = auth.json();
  auth.require(metadata.issuer === base, "wrong issuer");
  auth.require(metadata.authorization_endpoint === base + "/authorize" && metadata.token_endpoint === base + "/token", "wrong OAuth endpoints");
  auth.require(metadata.client_id_metadata_document_supported === true, "missing client ID metadata support");
  for (const [field, values] of Object.entries({
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["private_key_jwt"],
    token_endpoint_auth_signing_alg_values_supported: ["ES256", "RS256"],
  })) {
    const supported = metadata[field];
    auth.require(Array.isArray(supported) && values.every((value) => supported.includes(value)), "unexpected " + field);
  }

  const challenge = await check("/mcp", 401, "POST");
  const bearer = challenge.headers.get("www-authenticate") ?? "";
  challenge.require(/^Bearer /i.test(bearer) && bearer.includes('resource_metadata="' + base + protectedResource + '/mcp"'), "invalid Bearer challenge");
  const method = await check("/mcp", 405);
  method.require(method.headers.get("allow") === "POST", "expected Allow: POST");

  const root = await check("/");
  root.require(root.headers.get("content-type")?.startsWith("text/plain") && root.text.includes(base + "/mcp"), "missing plain-text MCP address");
  const login = await check("/login");
  login.require(login.headers.get("content-type")?.startsWith("text/html") && login.text.includes('action="/login"'), "missing sign-in form");
  login.require(login.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"), "missing Content-Security-Policy frame protection");
  login.require(login.headers.get("cache-control")?.includes("no-store"), "sign-in page must be no-store");
  const news = await check("/whats-new");
  news.require(news.headers.get("content-type")?.startsWith("text/html") && news.text.includes("<h1>What’s new</h1>") &&
    news.text.includes("<article "), "missing public release notes");
  news.require(news.headers.get("content-security-policy")?.includes("default-src 'none'"), "missing Content-Security-Policy");
  const latest = news.text.match(/<article id="([a-z0-9-]+)"/)?.[1];
  news.require(latest && news.text.includes('href="/whats-new.xml"'), "missing latest update or RSS link");
  const feed = await check("/whats-new.xml");
  feed.require(feed.headers.get("content-type")?.startsWith("application/rss+xml") && feed.text.includes('<rss version="2.0"'), "missing public RSS feed");
  feed.require(feed.text.match(/<item>\s*<title>[^<]+<\/title>\s*<link>([^<]+)<\/link>/)?.[1] === base + "/whats-new#" + latest,
    "RSS link does not match the latest update");
  return version as string;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = await checkDeployment(process.env.AGENTBRAIN_URL ?? "http://localhost:8787");
  console.log("Anonymous checks passed for Agent Brain " + version);
}
