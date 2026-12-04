// Synthetic read-only stdio MCP business tool. No real resources or credentials.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
const [evidence] = process.argv.slice(2);
const send = (value) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
createInterface({ input: process.stdin }).on(
  "line",
  (line) =>
    void (async () => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      if (method === "initialize")
        return send({
          id,
          result: {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "cde-stdio", version: "1" },
          },
        });
      if (method === "tools/list")
        return send({
          id,
          result: {
            tools: [
              {
                name: "fixture",
                description: "Synthetic read-only fixture",
                annotations: { readOnlyHint: true },
                inputSchema: {
                  type: "object",
                  properties: {
                    callId: { type: "string" },
                    scenario: { type: "string", enum: ["success", "failure"] },
                  },
                  required: ["callId", "scenario"],
                },
              },
            ],
          },
        });
      if (method !== "tools/call")
        return send({ id, error: { code: -32601, message: "fixture method" } });
      const { callId, scenario } = params.arguments;
      appendFileSync(
        evidence,
        JSON.stringify({
          stage: "received",
          callId,
          scenario,
          rpcId: id,
          pid: process.pid,
          childMs: performance.now(),
        }) + "\n",
      );
      await delay(30);
      const result = {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              callId,
              scenario,
              stdioRpcId: id,
              fixture: true,
            }),
          },
        ],
        isError: scenario === "failure",
      };
      appendFileSync(
        evidence,
        JSON.stringify({
          stage: "sent",
          callId,
          scenario,
          rpcId: id,
          pid: process.pid,
          childMs: performance.now(),
          isError: result.isError,
        }) + "\n",
      );
      send({ id, result });
    })(),
);
