// Run through docker exec in the disposable container. TLS material arrives on stdin only.
import { createServer } from "node:https";

let input = "";
for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
const { pem, documents, port } = JSON.parse(input);
const listener = createServer({ key: pem, cert: pem }, (request, response) => {
  const path = request.url;
  if (request.method !== "GET" || !Object.hasOwn(documents, path)) return response.writeHead(404).end();
  console.log(path);
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(documents[path]));
});
listener.listen(port, "127.0.0.1", () => console.log("ready"));
