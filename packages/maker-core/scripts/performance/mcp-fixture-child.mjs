/** Isolated loopback MCP fixture. Synthetic wait is the complete tool workload. */
import http from "node:http";

const waitMs = Number(process.argv[2]);
if (!Number.isInteger(waitMs) || waitMs < 1 || waitMs > 200)
  throw new Error("Invalid fixture wait");
const token = "synthetic-local-token";
let active = 0;
let maxActive = 0;
const methods = [];
const server = http.createServer(async (req, res) => {
  if (
    req.method !== "POST" ||
    req.headers.authorization !== `Bearer ${token}`
  ) {
    res.writeHead(401).end();
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  methods.push(message.method);
  res.setHeader("mcp-session-id", "synthetic-session");
  if (message.method === "notifications/initialized") {
    res.writeHead(202).end();
    return;
  }
  if (message.method === "tools/call") {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    active--;
  }
  const result =
    message.method === "initialize"
      ? {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "synthetic", version: "1" },
        }
      : message.method === "tools/list"
        ? {
            tools: [
              {
                name: "wait",
                description: "Fixed synthetic wait",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          }
        : { content: [{ type: "text", text: "done" }] };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture TCP address unavailable");
  process.send?.({ type: "ready", port: address.port });
});
process.on("message", (message) => {
  if (message?.type === "snapshot")
    process.send?.({ type: "snapshot", maxActive, methods });
  if (message?.type === "close") server.close(() => process.exit(0));
});
