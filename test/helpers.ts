import * as http from "../scripts/test-client.js";
import { createInstance, type InstanceDeps } from "../src/core/instance.js";
import { openSqlite } from "../src/node/sqlite.js";

export const BASE = "https://brain.test";
export const OWNER = { email: "owner@example.com", password: "correct horse battery" };

export function testInstance(extra: Record<string, string> = {}, deps: InstanceDeps = {}) {
  const sql = openSqlite(":memory:");
  const instance = createInstance(sql, { PUBLIC_URL: BASE, OWNER_EMAIL: OWNER.email, OWNER_PASSWORD: OWNER.password, ...extra }, deps);
  const fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(instance.app.fetch(new Request(input, init)));
  return { ...instance, sql, fetch };
}

function target(fetch: http.Fetch) {
  return { base: BASE, fetch };
}

export function registerClient(fetch: http.Fetch, name: string, redirect?: string) {
  return http.registerClient(target(fetch), name, redirect);
}

export function authorize(fetch: http.Fetch, clientId: string, opts: Partial<Parameters<typeof http.authorize>[2]> = {}) {
  return http.authorize(target(fetch), clientId, { ...OWNER, ...opts });
}

export function signIn(fetch: http.Fetch, name: string, scope?: string, clientIdOverride?: { clientId: string; redirect: string }) {
  return http.signIn(target(fetch), name, OWNER, scope, clientIdOverride);
}

export function connect(fetch: http.Fetch, accessToken: string) {
  return http.connect(target(fetch), accessToken);
}
