// Runs via node --eval in the disposable container, alongside its compiled server.
// All callback traffic stays inside this container. No port is published for the receiver.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { startServer } from "./dist/node/server.js";

const boot = randomUUID();
const file = "/data/test-deliveries.jsonl";
const firstBoot = !existsSync(file);
appendFileSync(file, "");
let busy = true;

const receiver = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/callback") return res.writeHead(404).end();
  let body = "";
  for await (const part of req.setEncoding("utf8")) body += part;
  const event = JSON.parse(body);
  const title = event.data?.documentTitle;
  let status = 204;
  if (event.type === "verification") status = 200;
  if (title === "Busy" && busy) {
    busy = false;
    status = 500;
  }
  if (title === "Pending" && firstBoot) status = 500;
  if (title === "Gone") status = 410;

  // The host verifies each signature against these exact bytes using a development dependency.
  const hit = { boot, uptime: process.uptime(), status, headers: req.headers, body };
  appendFileSync(file, JSON.stringify(hit) + "\n");
  res.writeHead(status, { "content-type": "application/json" });
  res.end(status === 200 ? JSON.stringify({ challenge: event.challenge }) : undefined);
});

await new Promise((resolve, reject) => receiver.once("error", reject).listen(8788, "127.0.0.1", resolve));

// Keep the normal HTTPS URL validation. Map just one reserved test URL to the listener.
const endpoint = "https://receiver.example.test/callback";
await startServer({
  async checkCallbackUrl(url) {
    if (url.href !== endpoint) throw new Error("Only the test receiver is available.");
  },
  async fetch(input, init) {
    if (input !== endpoint) throw new Error("Unexpected outbound request.");
    return fetch("http://127.0.0.1:8788/callback", init);
  },
});
