import { expect, it } from "vitest";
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
