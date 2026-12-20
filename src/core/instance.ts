import type { Hono } from "hono";
import { AccountService } from "./accounts.js";
import { ApiKeyService } from "./apikeys.js";
import { createApp } from "./app.js";
import { ClerkAuth } from "./clerk.js";
import { hashPassword, verifyPassword } from "./crypto.js";
import { EventService, type EventOptions } from "./events.js";
import { OAuthService, type FetchFn } from "./oauth.js";
import { migrate } from "./schema.js";
import { log } from "./log.js";
import type { Sql } from "./sql.js";
import { BrainStore, DEFAULT_LIMITS, type Limits } from "./store.js";
import { WebSessionService } from "./websession.js";

/** Server configuration read from environment variables. */
export interface InstanceConfig {
  PUBLIC_URL?: string;
  OWNER_EMAIL?: string;
  OWNER_PASSWORD?: string;
  /** Clerk sign-in. Set both keys to let people sign in through Clerk instead of the owner password. */
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_SECRET_KEY?: string;
  /** Clerk Backend API base URL, for tests. Defaults to https://api.clerk.com. */
  CLERK_API_URL?: string;
  LIMIT_DOCUMENT_BYTES?: string;
  LIMIT_BRAIN_DOCUMENTS?: string;
  LIMIT_BRAIN_BYTES?: string;
  LIMIT_REVISIONS_PER_DOCUMENT?: string;
  LIMIT_EVENTS_PER_BRAIN?: string;
  LIMIT_IMAGE_BYTES?: string;
  LIMIT_BRAIN_IMAGES?: string;
  LIMIT_BRAIN_IMAGE_BYTES?: string;
  LIMIT_BRAIN_REQUESTS?: string;
}

function intOr(value: string | undefined, fallback: number): number {
  const n = value ? Number(value) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function limitsFrom(config: InstanceConfig): Limits {
  return {
    documentBytes: intOr(config.LIMIT_DOCUMENT_BYTES, DEFAULT_LIMITS.documentBytes),
    brainDocuments: intOr(config.LIMIT_BRAIN_DOCUMENTS, DEFAULT_LIMITS.brainDocuments),
    brainBytes: intOr(config.LIMIT_BRAIN_BYTES, DEFAULT_LIMITS.brainBytes),
    revisionsPerDocument: intOr(config.LIMIT_REVISIONS_PER_DOCUMENT, DEFAULT_LIMITS.revisionsPerDocument),
    eventsPerBrain: intOr(config.LIMIT_EVENTS_PER_BRAIN, DEFAULT_LIMITS.eventsPerBrain),
    imageBytes: intOr(config.LIMIT_IMAGE_BYTES, DEFAULT_LIMITS.imageBytes),
    brainImages: intOr(config.LIMIT_BRAIN_IMAGES, DEFAULT_LIMITS.brainImages),
    brainImageBytes: intOr(config.LIMIT_BRAIN_IMAGE_BYTES, DEFAULT_LIMITS.brainImageBytes),
    brainRequests: intOr(config.LIMIT_BRAIN_REQUESTS, DEFAULT_LIMITS.brainRequests),
  };
}

/**
 * Make sure the owner account from OWNER_EMAIL / OWNER_PASSWORD exists and
 * matches the configured password. Changing the secret and restarting resets it.
 * Changing OWNER_EMAIL moves the existing owner account (and its data) to the new email.
 */
export async function ensureOwner(store: BrainStore, email: string | undefined, password: string | undefined, clerk = false): Promise<void> {
  if (!email || !password) {
    if (!clerk) log({ level: "warn", msg: "OWNER_EMAIL and OWNER_PASSWORD are not set: nobody can sign in." });
    return;
  }
  if (password.length < 12) throw new Error("OWNER_PASSWORD must be at least 12 characters.");
  store.moveOwnerEmail(email);
  const existing = store.findUserByEmail(email);
  if (existing && (await verifyPassword(password, existing.password_hash))) return;
  store.upsertUser(email, await hashPassword(password));
}

/** Clerk sign-in when both keys are set; neither means password sign-in for the owner. */
export function clerkFrom(config: InstanceConfig, fetchFn: FetchFn, now: () => number): ClerkAuth | undefined {
  const pk = config.CLERK_PUBLISHABLE_KEY?.trim();
  const sk = config.CLERK_SECRET_KEY?.trim();
  if (!pk && !sk) return undefined;
  if (!pk || !sk) throw new Error("Set both CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY, or neither.");
  return new ClerkAuth(
    { publishableKey: pk, secretKey: sk, apiUrl: config.CLERK_API_URL, authorizedParties: [new URL(config.PUBLIC_URL!).origin] },
    fetchFn,
    now,
  );
}

export interface InstanceDeps {
  /** Outbound fetch, for client metadata documents and event webhooks. */
  fetch?: FetchFn;
  now?: () => number;
  events?: EventOptions;
  /** Called after MCP requests; the runtime decides how to run delivery in the background. */
  afterMcpRequest?: () => void;
  /** Log every request as structured JSON (production); see log.ts. */
  accessLog?: boolean;
}

export function createInstance(
  sql: Sql,
  config: InstanceConfig,
  deps: InstanceDeps = {},
): { app: Hono; ready: () => Promise<void>; store: BrainStore; oauth: OAuthService; events: EventService; accounts: AccountService; apiKeys: ApiKeyService } {
  if (!config.PUBLIC_URL) throw new Error("PUBLIC_URL must be set to the server's public base URL.");
  migrate(sql);
  const now = deps.now ?? Date.now;
  const base = config.PUBLIC_URL.replace(/\/+$/, "");
  const store = new BrainStore(sql, limitsFrom(config), now, base);
  const oauth = new OAuthService(sql, base, now, deps.fetch);
  const clerk = clerkFrom(config, deps.fetch ?? ((input, init) => fetch(input, init)), now);
  const accounts = new AccountService(sql, clerk, now);
  let setup: Promise<void> | undefined;
  const ready = () => (setup ??= ensureOwner(store, config.OWNER_EMAIL, config.OWNER_PASSWORD, !!clerk).catch((e) => {
    setup = undefined;
    throw e;
  }));
  const sessions = new WebSessionService(sql, now);
  const apiKeys = new ApiKeyService(sql, now);
  const events = new EventService(sql, store, { accounts, apiKeys, base }, deps.fetch, now, deps.events);
  const app = createApp({ publicUrl: config.PUBLIC_URL, store, oauth, events, sessions, ready, afterMcpRequest: deps.afterMcpRequest, fetch: deps.fetch, accounts, apiKeys, accessLog: deps.accessLog });
  return { app, ready, store, oauth, events, accounts, apiKeys };
}
