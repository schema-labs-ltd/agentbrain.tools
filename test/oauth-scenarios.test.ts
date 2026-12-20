import { describe, expect, it } from "vitest";
import { checkOAuthScenarios } from "../scripts/oauth-scenarios.js";
import { BASE, OWNER, testInstance } from "./helpers.js";

describe("OAuth scenarios on a disposable instance", () => {
  it("checks consent, PKCE, scopes, resource binding, rotation and immediate revocation", async () => {
    const { fetch, sql } = testInstance();
    await checkOAuthScenarios({ base: BASE, fetch }, OWNER);
    expect(sql.all("SELECT kind FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
    expect(sql.all("SELECT id FROM oauth_requests")).toEqual([]);
    expect(sql.all("SELECT client_id FROM oauth_codes")).toEqual([]);
    expect(sql.all("SELECT id FROM brains")).toEqual([]);
  });

  it("detects a revocation that had no effect and still cleans up without exposing tokens", async () => {
    const t = testInstance();
    const secrets: string[] = [];
    let dropped = false;
    const check = checkOAuthScenarios({
      base: BASE,
      async fetch(input, init) {
        const request = new Request(input, init);
        if (!dropped && request.url === BASE + "/revoke") {
          dropped = true;
          return new Response(null, { status: 200 });
        }
        const res = await t.fetch(request);
        if (request.url === BASE + "/token" && res.ok) {
          const { access_token, refresh_token } = await res.clone().json();
          secrets.push(access_token, refresh_token);
        }
        return res;
      },
    }, OWNER);
    await expect(check).rejects.toThrow(/immediate revocation/);
    const message = await check.catch((error: Error) => error.stack ?? error.message);
    expect(dropped).toBe(true);
    expect(secrets.length).toBeGreaterThan(0);
    expect(secrets.some((s) => String(message).includes(s))).toBe(false);
    expect(t.sql.all("SELECT kind FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
  });
});
