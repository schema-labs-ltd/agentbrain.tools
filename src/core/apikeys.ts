import { sha256Hex } from "./crypto.js";
import { BrainError } from "./errors.js";
import { newOpaqueId, newSecret } from "./ids.js";
import type { Scope } from "./oauth.js";
import { one, type Sql } from "./sql.js";

/** Every API key starts with this, so the MCP endpoint can tell keys from OAuth access tokens. */
export const API_KEY_PREFIX = "abk_";
/** Only this client identifier, never the bearer key, is used to attribute links and subscriptions. */
export const API_KEY_CLIENT_PREFIX = "apikey:";
export const MAX_KEYS_PER_USER = 50;
export const MAX_KEY_NAME_LENGTH = 100;
/** last_used_at is written at most this often per key, to keep reads cheap. */
const LAST_USED_RESOLUTION_MS = 60 * 1000;
const LIVE_KEY = "revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)";

export const KEY_LIFETIMES = [
  { value: "never", label: "No expiry", hours: null },
  { value: "1h", label: "1 hour", hours: 1 },
  { value: "24h", label: "24 hours", hours: 24 },
  { value: "7d", label: "7 days", hours: 7 * 24 },
  { value: "30d", label: "30 days", hours: 30 * 24 },
  { value: "90d", label: "90 days", hours: 90 * 24 },
] as const;

// Older servers look up the bare digest. A rollback must never give a temporary
// credential permanent access. Keep its SHA-256 digest in a separate namespace.
const TIMED_HASH_PREFIX = "timed:";

export type KeyAccess = "read" | "write";

export const ACCESS_SCOPES: Record<KeyAccess, Scope[]> = {
  read: ["brain:read"],
  write: ["brain:read", "brain:write"],
};

export interface ApiKeySummary {
  id: string;
  name: string;
  /** The first characters of the key, enough to recognise it. Never the whole key. */
  hint: string;
  access: KeyAccess;
  /** Project tokens the key is limited to, or null for every project. */
  projects: { token: string; name: string }[] | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

/** What a verified key may do. */
export interface ApiKeyPrincipal {
  id: string;
  userId: string;
  name: string;
  access: KeyAccess;
  scopes: Scope[];
  projects: string[] | null;
  expiresAt: number | null;
}

type KeyRow = {
  id: string;
  user_id: string;
  name: string;
  hint: string;
  access: KeyAccess;
  projects: string | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  expires_at: number | null;
};

const SUMMARY_FIELDS = "id, name, hint, access, projects, created_at, last_used_at, expires_at";
type SummaryRow = Omit<KeyRow, "user_id" | "revoked_at">;

function summary(row: SummaryRow, names: Map<string, string>): ApiKeySummary {
  return {
    id: row.id,
    name: row.name,
    hint: row.hint,
    access: row.access,
    projects: row.projects ? (JSON.parse(row.projects) as string[]).map(token => ({ token, name: names.get(token) ?? "(deleted project)" })) : null,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: row.expires_at === null ? null : new Date(row.expires_at).toISOString(),
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
  };
}

/** Recheck a key's grant when issuing a transfer link or delivering an event. */
export function keyAccess(sql: Sql, userId: string, id: string, brainId: string, now: number) {
  const row = one<{ access: KeyAccess; projects: string | null; project_id: string | null; expires_at: number | null }>(
    sql,
    `SELECT k.access, k.projects, k.expires_at, b.project_id FROM api_keys k
     LEFT JOIN brains b ON b.id = ? AND b.user_id = k.user_id
     WHERE k.id = ? AND k.user_id = ? AND ${LIVE_KEY}`,
    brainId, id, userId, now,
  );
  if (!row || !ACCESS_SCOPES[row.access]?.includes("brain:read")) return undefined;
  if (row.projects !== null && (!row.project_id || !(JSON.parse(row.projects) as string[]).includes(row.project_id))) return undefined;
  return { access: row.access, expiresAt: row.expires_at };
}

function keyName(value: string): string {
  const name = value.trim().replace(/\s+/g, " ");
  if (!name) throw new BrainError("invalid_request", "Give the key a name, for example the agent that will use it.");
  if (name.length > MAX_KEY_NAME_LENGTH) throw new BrainError("invalid_request", `Key names are limited to ${MAX_KEY_NAME_LENGTH} characters.`);
  return name;
}

/**
 * API keys for agents that cannot complete an OAuth sign-in, such as
 * a server calling the Claude API with a static Authorization header. Only a
 * SHA-256 hash of each key is stored; the key itself is shown once, at creation.
 */
export class ApiKeyService {
  constructor(
    private readonly sql: Sql,
    private readonly now: () => number = Date.now,
  ) {}

  async create(userId: string, input: { name: string; access: KeyAccess; projects?: string[]; lifetime?: string }): Promise<{ key: string; summary: ApiKeySummary }> {
    const name = keyName(input.name);
    const { access } = input;
    if (access !== "read" && access !== "write") throw new BrainError("invalid_request", "Choose read-only or read and write access.");
    const lifetime = KEY_LIFETIMES.find((item) => item.value === (input.lifetime ?? "never"));
    if (!lifetime) throw new BrainError("invalid_request", "Choose a valid key lifetime.");
    const projects = input.projects?.length ? [...new Set(input.projects)] : null;
    const names = projects ? this.projectNames(userId, projects) : new Map<string, string>();
    if (projects && !projects.every(token => names.has(token))) {
      throw new BrainError("invalid_request", "One of the chosen projects does not exist in your account.");
    }
    const key = API_KEY_PREFIX + newSecret();
    const id = newOpaqueId();
    const digest = await sha256Hex(key);
    const now = this.now();
    const expiresAt = lifetime.hours === null ? null : now + lifetime.hours * 3_600_000;
    // Check capacity in the insert itself. Other callers can take the last slot during hashing.
    const inserted = one<SummaryRow>(this.sql,
      `INSERT INTO api_keys (id, user_id, name, key_hash, hint, access, projects, created_at, expires_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM api_keys WHERE user_id = ? AND ${LIVE_KEY}) < ?
       RETURNING ${SUMMARY_FIELDS}`,
      id,
      userId,
      name,
      expiresAt === null ? digest : TIMED_HASH_PREFIX + digest,
      key.slice(0, API_KEY_PREFIX.length + 6),
      access,
      projects ? JSON.stringify(projects) : null,
      now,
      expiresAt,
      userId,
      now,
      MAX_KEYS_PER_USER,
    );
    if (!inserted) throw new BrainError("limit_exceeded", `You can have up to ${MAX_KEYS_PER_USER} keys. Revoke one you no longer use first.`);
    return { key, summary: summary(inserted, names) };
  }

  private projectNames(userId: string, projects?: string[]): Map<string, string> {
    const rows = this.sql.all<{ id: string; name: string }>(
      `SELECT id, name FROM projects WHERE user_id = ?
       ${projects ? "AND id IN (SELECT value FROM json_each(?))" : ""}
       ORDER BY name`,
      userId, ...(projects ? [JSON.stringify(projects)] : []),
    );
    return new Map(rows.map(project => [project.id, project.name]));
  }

  /** The picker and the labels on saved keys share one owner-scoped lookup. */
  listWithProjects(userId: string) {
    const names = this.projectNames(userId);
    return {
      projects: Array.from(names, ([token, name]) => ({ token, name })),
      keys: this.summaries(userId, names),
    };
  }

  /** The user's keys that still work, newest first. */
  list(userId: string): ApiKeySummary[] {
    return this.summaries(userId, this.projectNames(userId));
  }

  private summaries(userId: string, names: Map<string, string>): ApiKeySummary[] {
    return this.sql.all<SummaryRow>(
      `SELECT ${SUMMARY_FIELDS} FROM api_keys WHERE user_id = ? AND ${LIVE_KEY} ORDER BY created_at DESC`,
      userId, this.now(),
    ).map(row => summary(row, names));
  }

  /** Load just the selected live key and the project names it needs. */
  find(userId: string, id: string): ApiKeySummary | undefined {
    const row = one<SummaryRow>(this.sql,
      `SELECT ${SUMMARY_FIELDS} FROM api_keys WHERE user_id = ? AND id = ? AND ${LIVE_KEY}`,
      userId, id, this.now(),
    );
    if (!row) return;
    return summary(row, row.projects ? this.projectNames(userId, JSON.parse(row.projects)) : new Map());
  }

  /** An old form must not overwrite a more recent name or change an inactive key. */
  rename(userId: string, id: string, previous: string, name: string): boolean {
    return this.sql.run(
      `UPDATE api_keys SET name = ? WHERE user_id = ? AND id = ? AND name = ? AND ${LIVE_KEY}`,
      keyName(name), userId, id, previous, this.now(),
    ) === 1;
  }

  /** Revoke one of the user's keys. It stops working on the next request. Returns false if there was nothing to revoke. */
  revoke(userId: string, id: string): boolean {
    return this.sql.transaction(() => {
      const now = this.now();
      const changed = this.sql.run(`UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND ${LIVE_KEY}`,
        now, id, userId, now);
      if (!changed) return false;
      const client = API_KEY_CLIENT_PREFIX + id;
      this.sql.run("DELETE FROM event_subscriptions WHERE user_id = ? AND client_id = ?", userId, client);
      this.sql.run(`DELETE FROM image_links WHERE user_id = ? AND json_extract(actor, '$.client') = ?`, userId, client);
      return true;
    });
  }

  /** Check a presented key on every request, and record when it was last used. */
  async verify(key: string): Promise<ApiKeyPrincipal | undefined> {
    if (!key.startsWith(API_KEY_PREFIX) || key.length > 200) return undefined;
    const digest = await sha256Hex(key);
    const now = this.now();
    const row = one<KeyRow>(this.sql,
      `SELECT * FROM api_keys WHERE revoked_at IS NULL
       AND ((key_hash = ? AND expires_at IS NULL) OR (key_hash = ? AND expires_at > ?))`,
      digest, TIMED_HASH_PREFIX + digest, now);
    if (!row) return undefined;
    if (!row.last_used_at || row.last_used_at + LAST_USED_RESOLUTION_MS <= now) {
      this.sql.run(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`, now, row.id);
    }
    return {
      id: row.id,
      userId: row.user_id,
      name: row.name,
      access: row.access,
      scopes: [...ACCESS_SCOPES[row.access]],
      projects: row.projects ? (JSON.parse(row.projects) as string[]) : null,
      expiresAt: row.expires_at,
    };
  }
}
