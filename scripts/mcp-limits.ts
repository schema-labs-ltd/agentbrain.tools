/** The MCP HTTP envelope and the decoded file have different byte limits. */
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { connect, temporarySignIn, withCleanup, type Owner, type Target } from "./test-client.js";

const IMAGE_BYTES = 5 * 1024 * 1024;
const BODY_BYTES = 8 * 1024 * 1024;

/** A single pixel with a PNG text chunk sized to land exactly on the boundary. */
function png(size: number) {
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const chunk = Buffer.alloc(size - pixel.length, 0x61);
  chunk.writeUInt32BE(chunk.length - 12, 0);
  chunk.write("tEXtComment\0", 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([pixel.subarray(0, -12), chunk, pixel.subarray(-12)]);
}

async function checkBody(server: Target, token: string, size: number, stream: boolean) {
  const bytes = new Uint8Array(size).fill(32);
  bytes.set(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 })));
  const body = stream ? new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < size; i += 65_536) controller.enqueue(bytes.subarray(i, i + 65_536));
      controller.close();
    },
  }) : bytes;
  const earlyRejection = !stream && size > BODY_BYTES;
  const init: RequestInit & { duplex: "half" } = {
    method: "POST", body, duplex: "half",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token,
      ...(stream ? {} : { "content-length": String(size) }),
      // The server can reject a declared size before reading any bytes. Forcing
      // the socket closed can surface EPIPE instead of that response in fetch.
      ...(earlyRejection ? { connection: "keep-alive" } : {}),
    },
  };
  const response = await server.fetch(server.base + "/mcp", init);
  const expected = size > BODY_BYTES ? 413 : 200;
  assert.equal(response.status, expected, `${size} bytes, ${stream ? "streamed" : "declared"}`);
  if (expected === 200) assert.deepEqual(await response.json(), { jsonrpc: "2.0", result: {}, id: 1 });
  else if (earlyRejection) assert.deepEqual(await response.json(), { error: "payload_too_large" });
  else await response.body?.cancel();
}

/** Run only with synthetic credentials and the default image limits on a disposable target. */
export async function checkMcpLimits(server: Target, owner: Owner) {
  await withCleanup(async (defer) => {
    const grant = await temporarySignIn(server, "MCP limits", owner, defer);
    const { client, call } = await connect(server, grant.access_token);
    defer(() => client.close());
    const project = "MCP limits " + (process.env.GITHUB_RUN_ID ?? crypto.randomUUID());
    const { reference } = (await call("create_brain", { project, title: "Inline images" })).body;
    assert(reference);
    defer(async () => {
      const closed = await call("close_brain", { reference, export: true });
      assert.equal(closed.body.export?.reference, reference);
    });

    const upload = (bytes: Buffer) => call("upload_image", { reference, title: "Pixel", data_base64: bytes.toString("base64") });
    const picture = png(IMAGE_BYTES);
    const result = await upload(picture);
    assert(!result.isError);
    const { id, bytes, revision } = result.body.image;
    assert.equal(bytes, IMAGE_BYTES);
    assert.equal(revision, 1);
    const read = await call("read_image", { reference, image_id: id, as: "url" });
    const downloaded = await server.fetch(read.body.downloadUrl);
    assert.equal(downloaded.status, 200);
    assert(Buffer.from(await downloaded.arrayBuffer()).equals(picture), "Stored bytes did not match the upload.");

    const over = await upload(png(IMAGE_BYTES + 1));
    assert.equal(over.body.error?.code, "limit_exceeded");
    const index = (await call("read_index", { reference })).body;
    assert.equal(index.usage.imageBytes, IMAGE_BYTES);
    assert.equal(index.images.length, 1);
    assert.equal(index.images[0].id, id);
    assert.equal(index.images[0].revision, revision);

    for (const stream of [false, true]) {
      await checkBody(server, grant.access_token, BODY_BYTES, stream);
      await checkBody(server, grant.access_token, BODY_BYTES + 1, stream);
    }
  });
}
