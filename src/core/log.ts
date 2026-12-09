/**
 * Structured logs: one JSON object per line, so CloudWatch keeps each entry
 * (stack traces included) as a single event and metric filters can match fields.
 *
 * Never pass secrets, tokens, cookies, query strings, request bodies or
 * document contents to these functions.
 */

export type LogLevel = "info" | "warn" | "error";
export type LogEntry = { level: LogLevel; msg: string } & Record<string, unknown>;
/** `svc` tells app entries from Caddy's (which share the CloudWatch log group) in metric filters. */
export type LogSink = (entry: LogEntry & { time: string; svc: string }) => void;

const consoleSink: LogSink = (entry) => {
  const line = JSON.stringify(entry);
  if (entry.level === "error") console.error(line);
  else console.log(line);
};

let sink: LogSink = consoleSink;

/** Replace where log entries go (tests capture them). Returns the previous sink. */
export function setLogSink(next: LogSink): LogSink {
  const previous = sink;
  sink = next;
  return previous;
}

export function log(entry: LogEntry): void {
  try {
    sink({ time: new Date().toISOString(), svc: "agentbrain", ...entry });
  } catch {
    // Logging must never break a request.
  }
}

/** Name, message and stack of an error, on one line. */
export function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { error: { name: error.name, message: error.message, stack: error.stack } };
  }
  return { error: { message: String(error) } };
}

export function logError(msg: string, error: unknown, fields: Record<string, unknown> = {}): void {
  log({ level: "error", msg, ...fields, ...describeError(error) });
}

// ------------------------------------------------------------------ requests

/** Security tags on request logs, matched by CloudWatch metric filters. */
export type SecurityTag = "auth_failed" | "forbidden" | "throttled" | "probe";

/**
 * Paths that only vulnerability scanners ask for: other platforms' admin pages,
 * dotfiles and server-side script extensions. /.well-known is a real route here.
 */
const PROBE_PATH =
  /(^\/(?!\.well-known\/)\.[^/]|\.(php\d?|asp|aspx|jsp|cgi|pl|env|ini|bak|old|sql|sqlite|db|git|svn|ds_store|yml|yaml|config|conf|swp)(\/|$)|\/(wp-[a-z-]+|wordpress|xmlrpc|phpmyadmin|pma|cgi-bin|actuator|vendor|owa|ecp|boaform|hnap1|solr|jenkins|manager\/html|server-status|console|_ignition|telescope|debug)(\/|$)|\.\.)/i;

export function isProbePath(path: string): boolean {
  return PROBE_PATH.test(path);
}

/** Path segments this long are IDs or capability tokens (image links, upload links): never log them. */
const TOKEN_SEGMENT = /[A-Za-z0-9_-]{16,}/g;

export function redactPath(path: string): string {
  const redacted = path.replace(TOKEN_SEGMENT, "*");
  return redacted.length > 200 ? `${redacted.slice(0, 200)}…` : redacted;
}

/** OAuth token errors that mean a guessed, stolen or replayed code, refresh token or client credential. */
const OAUTH_AUTH_ERRORS = new Set(["invalid_grant", "invalid_client"]);

/** Pages that take an email and password or a Clerk sign-in. */
const SIGN_IN_FORMS = new Set(["/login", "/authorize"]);

export function securityTag(req: {
  method: string;
  path: string;
  status: number;
  /** The request carried an Authorization header. */
  credentials: boolean;
  /** The OAuth error code, when the response is an OAuth error. */
  oauthError?: string;
}): SecurityTag | undefined {
  const { method, path, status, credentials, oauthError } = req;
  if (oauthError && OAUTH_AUTH_ERRORS.has(oauthError)) return "auth_failed";
  // A 401 without credentials is the normal first step of an OAuth sign-in, not an attack.
  // A posted sign-in form (website or consent page) that fails is.
  if (status === 401 && (credentials || (method === "POST" && SIGN_IN_FORMS.has(path)))) return "auth_failed";
  if (status === 403) return "forbidden";
  if (status === 429) return "throttled";
  if ((status === 404 || status === 405) && isProbePath(path)) return "probe";
  return undefined;
}

export function truncate(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
