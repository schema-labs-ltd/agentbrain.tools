import { describe, expect, it } from "vitest";
import { checkMcpScenarios } from "../scripts/mcp-scenarios.js";
import { BASE, OWNER, testInstance } from "./helpers.js";

describe("MCP scenarios", () => {
  it("checks the guide, references, concurrent writes, limits and closure", async () => {
    const { fetch, sql } = testInstance({ LIMIT_DOCUMENT_BYTES: "1000" });
    await checkMcpScenarios({ base: BASE, fetch }, OWNER);
    expect(sql.all("SELECT status FROM brains")).toEqual([{ status: "closed" }, { status: "closed" }]);
    expect(sql.all("SELECT kind FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
  });

  it.each(["tools/list", "resources/read", "update_brain", "list_projects", "list_brains", "list_activity", "list_requests", "list_requests.compact", "list_requests.omit_results", "list_requests.oldest", "read_index.compact", "read_requests", "read_requests.refresh", "search_brains", "read_documents", "patch_document", "patch_documents", "document_history", "document_outline", "find_links", "check_links", "compare_document", "restore_document", "rotate_image_url"])("detects a broken %s and cleans up its grants and work", async (fault) => {
    const t = testInstance({ LIMIT_DOCUMENT_BYTES: "1000" });
    let injected = false;
    const check = checkMcpScenarios({
      base: BASE,
      async fetch(input, init) {
        const request = new Request(input, init);
        if (injected || request.url !== BASE + "/mcp" || request.method !== "POST") return t.fetch(request);
        const rpc = await request.clone().json();
        const response = await t.fetch(request);
        const compact = fault === rpc.params?.name + ".compact" && rpc.params.arguments.compact;
        const omit = fault === "list_requests.omit_results" && rpc.params?.name === "list_requests" && rpc.params.arguments.omit_results;
        const refresh = fault === "read_requests.refresh" && rpc.params?.name === "read_requests" && rpc.params.arguments.known_revisions;
        const ordered = fault === "list_requests.oldest" && rpc.params?.name === "list_requests" && rpc.params.arguments.order === "oldest";
        if (!response.ok || (!refresh && !ordered && !compact && !omit && rpc.method !== fault && rpc.params?.name !== fault)) return response;
        if (fault === "read_documents" && !rpc.params?.arguments?.known_revisions) return response;
        const data = await response.json();
        injected = true;
        if (compact || omit) {
          const body = JSON.parse(data.result.content[0].text);
          if (fault === "read_index.compact") body.images[0].url = "unexpected";
          else body.requests[0].result = "Unexpected details";
          data.result.content[0].text = JSON.stringify(body);
        }
        if (ordered) data.result.content[0].text = '{"requests":[{"id":"wrong order"}]}';
        if (refresh) data.result.content[0].text = '{"requests":[],"missing":[]}';
        if (fault === "tools/list") data.result.tools.pop();
        if (fault === "read_documents") data.result.content[0].text = JSON.stringify({ documents: [], missing: [] });
        if (fault === "resources/read") data.result.contents[0].text += "Unpublished changes";
        if (["list_projects", "list_brains", "list_activity", "list_requests", "read_requests", "search_brains", "document_history", "document_outline", "find_links", "check_links", "compare_document"].includes(fault)) data.result = { isError: true, content: [{ type: "text", text: '{"error":{"code":"forbidden"}}' }] };
        if (["update_brain", "patch_document", "patch_documents", "restore_document", "rotate_image_url"].includes(fault)) data.result = { isError: true, content: [{ type: "text", text: '{"error":{"code":"conflict"}}' }] };
        return Response.json(data);
      },
    }, OWNER);
    await expect(check).rejects.toThrow(/tool inventory|guide resource|update_brain|list_projects|list_brains|list_activity|list_requests|read_index|read_requests|search_brains|read_documents|document_history|document_outline|find_links|check_links|compare_document|patch_documents?|restore_document|rotate_image_url/);
    expect(injected).toBe(true);
    if (fault === "patch_document" || fault === "patch_documents") expect(t.sql.all("SELECT status FROM brains")).toEqual([{ status: "closed" }]);
    expect(t.sql.all("SELECT id FROM brains WHERE status = 'active'")).toEqual([]);
    expect(t.sql.all("SELECT kind FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
  });
});
