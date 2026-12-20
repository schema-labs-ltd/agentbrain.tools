import { describe, expect, it } from "vitest";
import { checkMetadata, metadataFixture, origin } from "../scripts/oauth-metadata.js";
import { BASE, OWNER, testInstance } from "./helpers.js";

describe("OAuth metadata and private_key_jwt", () => {
  it("uses the published keys for both client algorithms and leaves no live grants", async () => {
    const fixture = await metadataFixture();
    const downloads: string[] = [];
    const { fetch, sql } = testInstance({}, {
      fetch: async (url, init) => {
        expect(init?.redirect).toBe("manual");
        expect(new URL(url).origin).toBe(origin);
        const path = new URL(url).pathname;
        downloads.push(path);
        return Response.json(fixture.documents[path]);
      },
    });
    const published = JSON.stringify(fixture.documents);
    expect(published).not.toMatch(/"d":|PRIVATE KEY|client_secret/);
    expect(published).toContain("ES256");
    expect(published).toContain("RS256");
    await checkMetadata({ base: BASE, fetch }, OWNER, fixture);
    expect(downloads).toEqual(["/client.json", "/keys.json"]);
    expect(sql.all("SELECT kind FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
    expect(sql.all("SELECT kind FROM oauth_tokens WHERE kind = 'refresh'").length).toBe(4);
    expect(sql.all("SELECT id FROM brains")).toEqual([]);
  });

  it.each(["/client.json", "/keys.json"])("detects a missing %s and rejects the login", async (missing) => {
    const fixture = await metadataFixture();
    const downloads: string[] = [];
    const { fetch, sql } = testInstance({}, {
      fetch: async (url) => {
        const path = new URL(url).pathname;
        downloads.push(path);
        return path === missing ? new Response(null, { status: 404 }) : Response.json(fixture.documents[path]);
      },
    });
    await expect(checkMetadata({ base: BASE, fetch }, OWNER, fixture)).rejects.toThrow(/consent form|exchange/);
    expect(downloads).toContain(missing);
    expect(sql.all("SELECT kind FROM oauth_tokens")).toEqual([]);
  });

  it("revokes the original grant if the refresh response is unavailable", async () => {
    const fixture = await metadataFixture();
    const server = testInstance({}, {
      fetch: async (url) => Response.json(fixture.documents[new URL(url).pathname]),
    });
    let interrupted = false;
    const check = checkMetadata({
      base: BASE,
      async fetch(input, init) {
        const request = new Request(input, init);
        if (request.url === BASE + "/token" && (await request.clone().formData()).get("grant_type") === "refresh_token") {
          interrupted = true;
          throw new Error("Refresh unavailable.");
        }
        return server.fetch(request);
      },
    }, OWNER, fixture);
    await expect(check).rejects.toThrow("Refresh unavailable.");
    expect(interrupted).toBe(true);
    expect(server.sql.all("SELECT kind FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
  });

  it("refuses a non-test target before sending any request", async () => {
    const fixture = await metadataFixture();
    const fetch = async () => { throw new Error("Unexpected request."); };
    await expect(checkMetadata({ base: "https://other.example", fetch }, OWNER, fixture)).rejects.toThrow(/disposable/);
  });
});
