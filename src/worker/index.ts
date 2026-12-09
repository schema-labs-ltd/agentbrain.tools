import { DurableObject } from "cloudflare:workers";
import type { Hono } from "hono";
import type { EventService } from "../core/events.js";
import { dumpLines } from "../core/dump.js";
import { createInstance, type InstanceConfig } from "../core/instance.js";
import type { Row, Sql, SqlValue } from "../core/sql.js";

export interface Env extends InstanceConfig {
  AGENT_BRAIN: DurableObjectNamespace<AgentBrainStore>;
  /** One-off secret that enables the /__migration endpoints used to move the instance to another host. */
  MIGRATION_TOKEN?: string;
}

const FROZEN_KEY = "migration_frozen_at";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Durable Object SQLite binds BLOBs from ArrayBuffer, not from typed-array views. */
function bindable(params: SqlValue[]): (string | number | null | ArrayBuffer)[] {
  return params.map((p) => (p instanceof Uint8Array ? (p.buffer.slice(p.byteOffset, p.byteOffset + p.byteLength) as ArrayBuffer) : p));
}

/** Sql adapter over Durable Object SQLite storage. Nested transactions join the outer one. */
function durableObjectSql(storage: DurableObjectStorage): Sql {
  let depth = 0;
  return {
    all<T extends Row = Row>(sql: string, ...params: SqlValue[]): T[] {
      return storage.sql.exec(sql, ...bindable(params)).toArray() as unknown as T[];
    },
    run(sql: string, ...params: SqlValue[]): number {
      return storage.sql.exec(sql, ...bindable(params)).rowsWritten;
    },
    transaction<T>(fn: () => T): T {
      if (depth > 0) return fn();
      depth++;
      try {
        return storage.transactionSync(fn);
      } finally {
        depth--;
      }
    },
  };
}

/**
 * All state for a small private instance lives in one SQLite-backed Durable
 * Object, so every write is serialised and transactional, exactly as in Docker.
 */
export class AgentBrainStore extends DurableObject<Env> {
  private readonly app: Hono;
  private readonly events: EventService;
  private frozenAt: string | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const instance = createInstance(durableObjectSql(ctx.storage), env, {
      afterMcpRequest: () => this.ctx.waitUntil(this.deliver()),
    });
    this.app = instance.app;
    this.events = instance.events;
    ctx.blockConcurrencyWhile(async () => {
      this.frozenAt = await ctx.storage.get<string>(FROZEN_KEY);
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__migration/")) return this.migration(request, url);
    // While the instance is being moved, changes are refused so none are lost; reads still work.
    if (this.frozenAt && request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS") {
      return json({ error: "Agent Brain is moving to new hosting. Try again in a few minutes." }, 503, { "retry-after": "300" });
    }
    return this.app.fetch(request);
  }

  /**
   * One-off endpoints for moving the instance, enabled only while the
   * MIGRATION_TOKEN secret is set:
   *   POST /__migration/freeze    refuse changes from now on
   *   POST /__migration/unfreeze  accept changes again
   *   GET  /__migration/export    the whole database as an agentbrain-dump/1 stream
   *   GET  /__migration/config    the instance's secrets, to copy to the new host
   */
  private async migration(request: Request, url: URL): Promise<Response> {
    const token = this.env.MIGRATION_TOKEN;
    const given = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    if (!token || token.length < 32) return new Response("Not found", { status: 404 });
    if (!sameSecret(given, token)) return json({ error: "Unauthorized" }, 401);
    const route = `${request.method} ${url.pathname}`;
    if (route === "POST /__migration/freeze") {
      this.frozenAt ??= new Date().toISOString();
      await this.ctx.storage.put(FROZEN_KEY, this.frozenAt);
      return json({ frozen_at: this.frozenAt });
    }
    if (route === "POST /__migration/unfreeze") {
      this.frozenAt = undefined;
      await this.ctx.storage.delete(FROZEN_KEY);
      return json({ frozen_at: null });
    }
    if (route === "GET /__migration/config") {
      const { OWNER_EMAIL, OWNER_PASSWORD, CLERK_PUBLISHABLE_KEY, CLERK_SECRET_KEY } = this.env;
      return json({ OWNER_EMAIL, OWNER_PASSWORD, CLERK_PUBLISHABLE_KEY, CLERK_SECRET_KEY });
    }
    if (route === "GET /__migration/export") {
      const lines = dumpLines(durableObjectSql(this.ctx.storage), { frozen_at: this.frozenAt ?? null, source: "durable-object" });
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = lines.next();
          if (next.done) controller.close();
          else controller.enqueue(encoder.encode(next.value));
        },
      });
      return new Response(body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
    }
    return json({ error: "Not found" }, 404);
  }

  /** Retries wake the object through its alarm. */
  override async alarm(): Promise<void> {
    await this.deliver();
  }

  private async deliver(): Promise<void> {
    try {
      const next = await this.events.deliver();
      if (next) {
        const current = await this.ctx.storage.getAlarm();
        if (!current || current > next) await this.ctx.storage.setAlarm(next);
      }
    } catch (e) {
      console.error("event delivery failed", e);
    }
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const stub = env.AGENT_BRAIN.get(env.AGENT_BRAIN.idFromName("instance"));
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
