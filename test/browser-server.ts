/** A disposable copy of the built Node service behind a loopback TLS endpoint. */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { liveTarget, withCleanup, type Owner, type Target } from "../scripts/test-client.js";
import { WebsiteResponses } from "./browser-policy.js";

const host = "127.0.0.1";
// This key and certificate never leave the test worker.
const pem = execFileSync("openssl", [
  "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", "-", "-out", "-",
], { stdio: ["ignore", "pipe", "ignore"] });

async function start(base: string, data: string, owner: Owner) {
  const child = spawn(process.execPath, ["dist/node/main.js"], {
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      HOST: host, PORT: "0", PUBLIC_URL: base, DATA_DIR: data, ACCESS_LOG: "off",
      OWNER_EMAIL: owner.email, OWNER_PASSWORD: owner.password,
    },
  });
  const closed = once(child, "close").then(([code]) => code, () => null);
  async function stop() {
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    child.kill("SIGTERM");
    const code = await closed;
    clearTimeout(timer);
    if (code !== 0) throw new Error("The test server did not stop cleanly.");
  }

  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(15_000) }),
      closed.then(() => { throw new Error("The built server exited before listening."); }),
    ]);
    const { msg, publicUrl, port } = JSON.parse(line);
    if (msg !== "listening" || publicUrl !== base || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("The built server did not report its loopback port.");
    }
    return { port: port as number, stop };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  } finally {
    lines.close();
  }
}

export async function withBrowserServer(
  owner: Owner, use: (target: Target, restart: () => Promise<void>, databaseFile: string) => Promise<void>,
) {
  await withCleanup(async (defer) => {
    const data = mkdtempSync(join(tmpdir(), "agentbrain-browser-"));
    defer(async () => rmSync(data, { recursive: true, force: true }));
    const edge = createServer({ cert: pem, key: pem });
    defer(async () => {
      edge.close();
      edge.closeAllConnections();
    });
    edge.listen(0, host);
    await once(edge, "listening");
    const address = edge.address();
    if (!address || typeof address === "string") throw new Error("Missing HTTPS listener.");
    const base = `https://${host}:${address.port}`;
    let app = await start(base, data, owner);
    defer(() => app.stop());

    // Inspect both browser navigations and page.request calls, including sign-in errors.
    const responses = new WebsiteResponses();
    // As in production, terminate TLS before Node, preserve Host and supply the peer address.
    edge.on("request", (incoming, outgoing) => {
      const upstream = request({
        host, port: app.port, method: incoming.method, path: incoming.url, agent: false,
        headers: { ...incoming.headers, "x-real-ip": incoming.socket.remoteAddress, "x-forwarded-proto": "https" },
      }, (res) => {
        const status = res.statusCode ?? 502;
        const path = incoming.url?.split("?", 1)[0] ?? "";
        const reading = /^\/brains\/[^/]+\/[^/]+(?:\/(documents|requests)\/[^/]+)?$/.test(path);
        const localImages = status === 200 && reading && incoming.headers.cookie?.split(";").some(c => c.trim() === "__Host-agentbrain_images=block");
        const inspect = responses.inspect(incoming.method, status, res.headers, path === "/authorize", localImages);
        if (inspect) res.on("data", inspect);
        outgoing.writeHead(status, res.headers);
        res.pipe(outgoing);
      });
      upstream.on("error", () => outgoing.destroy());
      outgoing.on("close", () => upstream.destroy());
      incoming.pipe(upstream);
    });

    // Keep the public OAuth resource while seeding over the same private HTTP socket.
    const target = liveTarget(base);
    await use({
      base,
      fetch(input, init) {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== base) throw new Error("Only the local test origin is allowed.");
        const local = `http://${host}:${app.port}${url.pathname}${url.search}`;
        return target.fetch(input instanceof Request ? new Request(local, input) : local, init);
      },
    }, async () => {
      await app.stop();
      app = await start(base, data, owner);
    }, join(data, "agentbrain.db"));
    responses.verify();
  });
}
