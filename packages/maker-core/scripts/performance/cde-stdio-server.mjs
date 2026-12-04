// A newline-delimited MCP fixture. Only successful workload calls wait 30 ms.
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
const events = [];
const inFlight = new Map();
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
function record(method, id, label, stage) {
  events.push({
    method,
    id,
    label,
    stage,
    serverMs: performance.now(),
    inFlight: inFlight.size,
  });
}
async function handle({ method, id, params }) {
  if (method === "notifications/cancelled") {
    const requestId = params.requestId;
    const label = inFlight.get(requestId);
    inFlight.delete(requestId);
    record(method, requestId, label, "cancelled");
    return;
  }
  if (id === undefined) return;
  const label = params?.arguments?.label ?? method;
  if (label === "audit") {
    send({
      id,
      result: {
        content: [
          { type: "text", text: JSON.stringify({ pid: process.pid, events }) },
        ],
      },
    });
    return;
  }
  if (method === "tools/call") inFlight.set(id, label);
  record(method, id, label, "received");
  function reply(fields) {
    inFlight.delete(id);
    record(method, id, label, "sent");
    send({ id, ...fields });
  }
  if (method === "initialize")
    return reply({
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      },
    });
  if (method === "tools/list")
    return reply({
      result: { tools: [{ name: "fixture", inputSchema: { type: "object" } }] },
    });
  if (method !== "tools/call")
    return reply({ error: { code: -32601, message: "unknown method" } });
  if (label === "cancel") {
    send({
      method: "notifications/progress",
      params: {
        progressToken: params._meta.progressToken,
        progress: 1,
        total: 2,
      },
    });
    return;
  }
  if (label === "error")
    return reply({
      error: { code: -32602, message: "fixture", data: { id, label } },
    });
  await delay(30);
  reply({
    result: {
      content: [{ type: "text", text: JSON.stringify({ label, id }) }],
    },
  });
}
createInterface({ input: process.stdin }).on(
  "line",
  (line) => void handle(JSON.parse(line)),
);
