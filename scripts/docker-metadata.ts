/** Test the shipped OAuth client metadata fetcher over real HTTPS. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { runDockerCheck } from "./ci-reports.js";
import { owner, project, target } from "./compose.js";
import { checkMetadata, metadataFixture, origin } from "./oauth-metadata.js";

const { hostname, port } = new URL(origin);
// Never attach OpenSSL output (which may contain a partial private key) to an error.
const generated = spawnSync("openssl", [
  "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=" + hostname,
  "-addext", "subjectAltName=DNS:" + hostname, "-keyout", "-", "-out", "-",
], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 });
if (generated.status !== 0) throw new Error("OpenSSL could not create the temporary test certificate.");
const pem = generated.stdout;
const certificate = new X509Certificate(pem);
assert.equal(certificate.checkHost(hostname), hostname);

const { compose, start } = project({
  loopbackAlias: hostname,
  // Only the public certificate is added to the trust store of this server process.
  environment: { FIXTURE_CERT: certificate.toString(), NODE_EXTRA_CA_CERTS: "/tmp/metadata-ca.pem" },
  command: ["sh", "-ec", 'printf "%s\\n" "$FIXTURE_CERT" > "$NODE_EXTRA_CA_CERTS"\nexec node dist/node/main.js'],
});

async function serveDocuments(id: string, documents: Record<string, unknown>) {
  const script = readFileSync("scripts/metadata-server.mjs", "utf8");
  const listener = spawn("docker", ["exec", "-i", id, "node", "--input-type=module", "--eval", script], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const downloads: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer);
      reject(new Error("Could not start the disposable HTTPS listener."));
    };
    const timer = setTimeout(fail, 10_000);
    listener.once("error", fail);
    listener.once("close", fail);
    listener.stdin.once("error", fail);
    createInterface({ input: listener.stdout }).on("line", (line) => {
      if (line === "ready") {
        clearTimeout(timer);
        resolve();
      } else if (Object.hasOwn(documents, line)) downloads.push(line);
    });
    listener.stdin.end(JSON.stringify({ pem, documents, port: Number(port) }));
  });
  // The listener is bound to the container's loopback and exits with the container.
  return downloads;
}

await runDockerCheck("docker-metadata", compose, async () => {
  const fixture = await metadataFixture();
  const id = start(process.argv[2] ?? "agentbrain:ci");
  const downloads = await serveDocuments(id, fixture.documents);
  await checkMetadata(target, owner, fixture);
  assert.deepEqual(downloads, ["/client.json", "/keys.json"]);
  console.log("HTTPS client metadata, public keys, ES256 and RS256 exchange, MCP reads, refresh and revocation passed.");
});
