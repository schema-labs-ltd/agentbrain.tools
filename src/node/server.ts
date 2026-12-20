import { serve } from "@hono/node-server";
import { lookup } from "node:dns/promises";
import { mkdirSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import type { EventService } from "../core/events.js";
import { createInstance } from "../core/instance.js";
import { log, logError } from "../core/log.js";
import { privateHost, type FetchFn } from "../core/oauth.js";
import { openSqlite } from "./sqlite.js";

/** Webhook callbacks must resolve only to public addresses. */
async function checkCallbackUrl(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  for (const { address } of addresses) {
    if (privateHost(address.includes(":") ? `[${address}]` : address)) throw new Error("delivery.url resolves to a private address.");
  }
}

interface LocalReceiver {
  fetch: FetchFn;
  checkCallbackUrl: (url: URL) => Promise<void>;
}

/** Only the disposable integration runner supplies a receiver. The normal entry point always uses public DNS. */
export function callbackTransport(env: NodeJS.ProcessEnv, receiver?: LocalReceiver) {
  const optIn = env.EVENTS_ALLOW_INSECURE_CALLBACKS === "1";
  if (!receiver && !optIn) return { events: { checkCallbackUrl } };
  const origin = env.PUBLIC_URL ?? "";
  if (!receiver || !optIn || env.NODE_ENV !== "test" ||
    !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(origin) || !URL.canParse(origin)) {
    throw new Error("EVENTS_ALLOW_INSECURE_CALLBACKS=1 requires the local test receiver and an HTTP loopback PUBLIC_URL.");
  }
  return { events: { checkCallbackUrl: receiver.checkCallbackUrl }, fetch: receiver.fetch };
}

export async function startServer(receiver?: LocalReceiver) {
  const env = process.env;
  const transport = callbackTransport(env, receiver);
  const dataDir = env.DATA_DIR ?? "./data";
  mkdirSync(dataDir, { recursive: true });
  const port = Number(env.PORT ?? 8787);
  const publicUrl = env.PUBLIC_URL ?? `http://localhost:${port}`;

  let events: EventService | undefined;
  let timer: NodeJS.Timeout | undefined;
  const deliver = () => {
    if (!events) return;
    events
      .deliver()
      .then((next) => {
        clearTimeout(timer);
        if (next) timer = setTimeout(deliver, Math.max(next - Date.now(), 100));
      })
      .catch((e) => logError("event delivery failed", e));
  };

  const sql = openSqlite(join(dataDir, "agentbrain.db"));
  const instance = createInstance(sql, { ...env, PUBLIC_URL: publicUrl }, { ...transport, afterMcpRequest: () => setImmediate(deliver), accessLog: env.ACCESS_LOG !== "off" });
  // Fail an invalid configuration before accepting traffic or delivering events.
  try {
    await instance.ready();
  } catch (error) {
    logError("startup failed", error);
    process.exit(1);
  }
  events = instance.events;
  const { app } = instance;
  // Catch up on anything left from before a restart, and keep a slow safety sweep.
  setImmediate(deliver);
  const sweep = setInterval(deliver, 60_000);

  const server = serve({ fetch: app.fetch, port, hostname: env.HOST ?? "0.0.0.0" }, (info) => {
    log({ level: "info", msg: "listening", port: info.port, publicUrl });
  });

  // One JSON line per crash, so alarms see it; then exit and let the service restart the container.
  process.on("uncaughtException", (e) => {
    logError("uncaught exception", e);
    process.exit(1);
  });
  process.on("unhandledRejection", (e) => logError("unhandled rejection", e));

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      clearInterval(sweep);
      clearTimeout(timer);
      server.close(() => process.exit(0));
    });
  }
}
