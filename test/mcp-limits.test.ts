import { expect, it, vi } from "vitest";
import { target } from "../scripts/compose.js";
import { checkMcpLimits } from "../scripts/mcp-limits.js";
import { BASE, OWNER, testInstance } from "./helpers.js";

it("accepts the default inline image limit and enforces 8 MiB on both declared and streamed JSON", async () => {
  const { fetch, sql } = testInstance();
  await checkMcpLimits({ base: BASE, fetch }, OWNER);
  expect(sql.all("SELECT id FROM brains WHERE status = 'active'")).toEqual([]);
  expect(sql.all("SELECT kind FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
});

it("challenges a signed-out request before checking the size of its body", async () => {
  const { fetch } = testInstance();
  const response = await fetch(BASE + "/mcp", { method: "POST", headers: { "content-length": String(8 * 1024 * 1024 + 1) } });
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
});

it("lets the declared 413 reach the Docker client while keeping restart traffic on fresh connections", async () => {
  const app = testInstance({ PUBLIC_URL: target.base });
  const limit = 8 * 1024 * 1024;
  const boundaries: [string, string | null, number][] = [];
  const http = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const headers = new Headers(init?.headers);
    const length = Number(headers.get("content-length"));
    const connection = headers.get("connection");
    const response = await app.fetch(input, init);
    if (length >= limit || init?.body instanceof ReadableStream) {
      boundaries.push([length ? String(length) : "stream", connection, response.status]);
    } else {
      expect(connection).toBe("close");
    }
    return response;
  });
  try {
    await checkMcpLimits(target, OWNER);
    expect(boundaries).toEqual([
      [String(limit), "close", 200], [String(limit + 1), "keep-alive", 413],
      ["stream", "close", 200], ["stream", "close", 413],
    ]);
  } finally {
    http.mockRestore();
  }
});
