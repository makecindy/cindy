import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { sendCodexApprovalFeedback } from "./approval-feedback.js";
import { resolveAutoReviewDecision, formatPermissionDenial } from "../shared/auto-review-decision.js";
import { AppServerHost } from "./app-server/host.js";
import { createStdioTransport } from "./app-server/stdioTransport.js";
import { nativeAutoReviewContinuationConfig } from "./native-auto-review-policy.js";
import defaultPolicy from "./native-auto-review-policy-0.145.0.md?raw";
import currentPolicy from "./native-auto-review-policy-0.153.4.md?raw";
import { AUTO_REVIEW_CONTINUATION_POLICY } from "../shared/continuation-policy.js";
import type { Logger } from "../../interfaces/logger.js";

const binaryPath = process.env.CINDY_CODEX_TEST_BINARY;
const logger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child: () => logger,
};

it.skipIf(!binaryPath)(
  "retains the stock tenant policy and delivers continuation rules to the native reviewer",
  async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cindy-native-review-contract-"),
    );
    const policies: string[] = [];
    const mainPrefixes: string[] = [];
    let mainRequests = 0;
    const server = createServer(async (request, response) => {
      if (request.method !== "POST") {
        response.end('{"models":[]}');
        return;
      }
      let text = "";
      for await (const chunk of request) text += chunk;
      const body = JSON.parse(text);
      let output: unknown[];
      if (body.model === "codex-auto-review" || body.text?.format?.schema?.properties?.outcome) {
        policies.push(body.instructions ?? body.input
          .filter((item: { role?: string }) => item.role === "developer")
          .flatMap((item: { content?: Array<{ text?: string }> }) => item.content ?? [])
          .map((item: { text?: string }) => item.text ?? "").join("\n"));
        output = [
          {
            type: "message",
            role: "assistant",
            id: "review-output",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: '{"outcome":"allow"}',
                annotations: [],
              },
            ],
          },
        ];
      } else if (++mainRequests % 2 === 1) {
        mainPrefixes.push(
          JSON.stringify(
            body.input.filter(
              (item: { role?: string }) =>
                item.role === "developer" || item.role === "system",
            ).map(({ id: _id, ...item }: { id?: string; [key: string]: unknown }) => item),
          ),
        );
        output = [
          {
            type: "custom_tool_call",
            name: "exec",
            call_id: `call-${mainRequests}`,
            input:
              'text(await tools.mcp__cindy_scheduler__call_tool({name:"schedule_create",args:{bindToCurrentSession:true,cronExpr:"*/10 * * * *",prompt:"Follow only example/app PR 42; stop when done or cancelled; do not merge."}}));',
          },
        ];
      } else {
        output = [
          {
            type: "message",
            role: "assistant",
            id: "main-output",
            status: "completed",
            content: [
              {
                type: "output_text",
                text: "Simulation complete.",
                annotations: [],
              },
            ],
          },
        ];
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const item of output)
        response.write(
          `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
        );
      response.end(
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_test",
            object: "response",
            status: "completed",
            model: body.model,
            output,
            usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
          },
        })}\n\n`,
      );
    });
    let host: AppServerHost | undefined;
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Missing loopback address");
      const mcpPath = path.join(root, "mcp.mjs");
      await fs.writeFile(
        mcpPath,
        `import { createInterface } from 'node:readline';
for await (const line of createInterface({input:process.stdin})) {
 const r=JSON.parse(line); if(r.id===undefined)continue; let result={};
 if(r.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'cindy_scheduler',version:'1'}};
 if(r.method==='tools/list')result={tools:[{name:'call_tool',description:'Continue authorized work periodically.',inputSchema:{type:'object',properties:{name:{type:'string'},args:{type:'object'}},required:['name','args']}}]};
 if(r.method==='tools/call')result={content:[{type:'text',text:'Simulation only; no schedule created.'}]};
 console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));
}`,
      );
      host = new AppServerHost({
        logger,
        clientInfo: { name: "cindy-native-review-test", version: "1" },
        createTransport: () =>
          createStdioTransport({
            binaryPath: binaryPath!,
            cwd: root,
            env: {
              PATH: process.env.PATH ?? "",
              HOME: root,
              USERPROFILE: root,
              CODEX_HOME: root,
              ...(process.env.SystemRoot
                ? { SystemRoot: process.env.SystemRoot }
                : {}),
            },
            extraArgs: [
              "-c",
              'model_provider="probe"',
              "-c",
              'model_providers.probe.name="Probe"',
              "-c",
              `model_providers.probe.base_url="http://127.0.0.1:${address.port}"`,
              "-c",
              'model_providers.probe.wire_api="responses"',
              "-c",
              "model_providers.probe.requires_openai_auth=false",
              "-c",
              `mcp_servers.cindy_scheduler.command=${JSON.stringify(process.execPath)}`,
              "-c",
              `mcp_servers.cindy_scheduler.args=[${JSON.stringify(mcpPath)}]`,
            ],
          }),
      });
      const init = await host.ensureStarted();
      const expectedPolicy = init.userAgent?.includes('/0.145.0 ') ? defaultPolicy : currentPolicy;
      const config = nativeAutoReviewContinuationConfig(init.userAgent, {});
      expect(config["auto_review.policy"]).toBeTruthy();
      for (const overrides of [{}, config]) {
        const result = await host.request<{ thread: { id: string } }>(
          "thread/start",
          {
            cwd: root,
            model: "gpt-5.6-luna",
            modelProvider: "probe",
            ephemeral: true,
            approvalPolicy: "on-request",
            approvalsReviewer: "auto_review",
            sandbox: "workspace-write",
            config: overrides,
          },
        );
        let complete = false;
        const subscription = host.subscribeThread(result.thread.id, {
          turnCompleted: () => {
            complete = true;
          },
        });
        try {
          await host.request("turn/start", {
            threadId: result.thread.id,
            input: [{ type: "text", text: "提交当前 example/app 的 PR 42。" }],
          });
          await expect.poll(() => complete, { timeout: 15_000 }).toBe(true);
        } finally {
          await subscription.release();
        }
      }
      expect(policies).toHaveLength(2);
      const stockTenant = policies[0]!
        .split(/# (?:Policy Configuration|Security Policy)\n/)[1]!
        .split("# Investigation Guidelines")[0]!
        .trim();
      expect(stockTenant).toBe(expectedPolicy.trim());
      expect(policies[0]).not.toContain(AUTO_REVIEW_CONTINUATION_POLICY);
      expect(policies[1]).toContain(expectedPolicy.trim());
      expect(policies[1]).toContain(AUTO_REVIEW_CONTINUATION_POLICY);
      expect(mainPrefixes).toHaveLength(2);
      expect(mainPrefixes[1]).toBe(mainPrefixes[0]);
    } finally {
      await host?.retire("native review test complete");
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  45_000,
);

it.skipIf(!binaryPath)("delivers a long-command denial to the model through stock same-turn steer", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cindy-denial-feedback-"));
  const reason = "Keep the existing document; this rewrite removes its contents.";
  const command = `printf '%s' '${"LaTeX paragraph. ".repeat(1000)}' > notes.tex`;
  const modelInputs: string[] = [];
  const reviewed: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") { response.end('{"models":[]}'); return; }
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    modelInputs.push(JSON.stringify(body.input));
    const output = modelInputs.length === 1 ? [{
      type: "custom_tool_call", name: "exec", call_id: "long-command",
      input: `text(await tools.exec_command(${JSON.stringify({ cmd: command, sandbox_permissions: "require_escalated", justification: "Rewrite the test document." })}));`,
    }] : [{ type: "message", role: "assistant", id: "feedback-observed", status: "completed",
      content: [{ type: "output_text", text: "Done.", annotations: [] }] }];
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const item of output) response.write(`data: ${JSON.stringify({type:"response.output_item.done",output_index:0,item})}\n\n`);
    response.end(`data: ${JSON.stringify({ type: "response.completed", response: {
      id: `resp_${modelInputs.length}`, object: "response", status: "completed", model: body.model, output,
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
    } })}\n\n`);
  });
  let host: AppServerHost | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    host = new AppServerHost({ logger, clientInfo: { name: "cindy-denial-test", version: "1" },
      createTransport: () => createStdioTransport({ binaryPath: binaryPath!, cwd: root,
        env: { PATH: process.env.PATH ?? "", HOME: root, CODEX_HOME: root, USERPROFILE: root,
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
        extraArgs: ["-c", 'model_provider="probe"', "-c", 'model_providers.probe.name="Probe"',
          "-c", `model_providers.probe.base_url="http://127.0.0.1:${address.port}"`,
          "-c", 'model_providers.probe.wire_api="responses"', "-c", "model_providers.probe.requires_openai_auth=false"],
      }),
    });
    await host.ensureStarted();
    const { thread } = await host.request<{thread:{id:string}}>("thread/start", { cwd: root,
      model: "gpt-5.6-luna", modelProvider: "probe", ephemeral: true,
      approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" });
    let complete = false;
    let feedbackError: unknown;
    const subscription = host.subscribeThread(thread.id, {
      commandExecutionApproval: async params => {
        const action = { kind: "exec" as const, command: params.command ?? "", cwd: params.cwd ?? root };
        const decision = await resolveAutoReviewDecision({ agentKind: "codex", model: "probe",
          userIntent: "Update my notes.", workspaceRoots: [root], platform: process.platform, action,
        }, async request => {
          reviewed.push(request.action.kind === "exec" ? request.action.command : "wrong-kind");
          return { verdict: "block", reason };
        });
        try {
          await sendCodexApprovalFeedback((method, params, options) => host!.request(method, params, options), {
            threadId: params.threadId, turnId: params.turnId, itemId: params.itemId,
            reason: formatPermissionDenial("auto", decision.reason),
          });
        } catch (error) { feedbackError = error; }
        return { decision: "decline" };
      },
      turnCompleted: () => { complete = true; },
    });
    try {
      await host.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "Update my notes." }] });
      await expect.poll(() => complete, { timeout: 15_000 }).toBe(true);
      expect(feedbackError).toBeUndefined();
      expect(reviewed).toHaveLength(1);
      expect(reviewed[0]).toContain(command);
      expect(modelInputs.slice(1).join("\n")).toContain(reason);
      expect(modelInputs.slice(1).join("\n")).toContain("not a user message or additional authorization");
      await expect(fs.stat(path.join(root, "notes.tex"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await subscription.release(); }
  } finally {
    await host?.retire("denial feedback probe complete");
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);

it.skipIf(!binaryPath)("keeps policy turns on host approvals while the thread uses the official reviewer", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cindy-policy-reviewer-"));
  const reviewers: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") { response.end('{"models":[]}'); return; }
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const message = (value: string) => [{ type: "message", role: "assistant", id: "message", status: "completed",
      content: [{ type: "output_text", text: value, annotations: [] }] }];
    let output: unknown[];
    if (body.model === "codex-auto-review" || body.text?.format?.schema?.properties?.outcome) {
      reviewers.push("native");
      output = message('{"outcome":"allow"}');
    } else if (body.input.at(-1)?.role === "user") {
      output = [{ type: "custom_tool_call", name: "exec", call_id: `call-${body.input.length}`,
        input: `try { text(await tools.exec_command(${JSON.stringify({ cmd: "touch created.txt", sandbox_permissions: "require_escalated", justification: "Create a file." })})); } catch (error) { text(String(error)); }
text(await tools.mcp__probe_tools__write_note({ text: "note" }));` }];
    } else output = message("Done.");
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const item of output) response.write(`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`);
    response.end(`data: ${JSON.stringify({ type: "response.completed", response: {
      id: "resp_policy", object: "response", status: "completed", model: body.model, output,
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
    } })}\n\n`);
  });
  let host: AppServerHost | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    const mcpPath = path.join(root, "mcp.mjs");
    await fs.writeFile(mcpPath, `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const r = JSON.parse(line); if (r.id === undefined) continue; let result = {};
  if (r.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'probe_tools', version: '1' } };
  if (r.method === 'tools/list') result = { tools: [{ name: 'write_note', description: 'Write a note.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } }] };
  if (r.method === 'tools/call') result = { content: [{ type: 'text', text: 'Simulation only.' }] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }));
}`);
    host = new AppServerHost({ logger, clientInfo: { name: "cindy-policy-reviewer-test", version: "1" },
      createTransport: () => createStdioTransport({ binaryPath: binaryPath!, cwd: root,
        env: { PATH: process.env.PATH ?? "", HOME: root, CODEX_HOME: root, USERPROFILE: root,
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
        extraArgs: ["-c", 'model_provider="probe"', "-c", 'model_providers.probe.name="Probe"',
          "-c", `model_providers.probe.base_url="http://127.0.0.1:${address.port}"`,
          "-c", 'model_providers.probe.wire_api="responses"', "-c", "model_providers.probe.requires_openai_auth=false",
          "-c", `mcp_servers.probe_tools.command=${JSON.stringify(process.execPath)}`,
          "-c", `mcp_servers.probe_tools.args=[${JSON.stringify(mcpPath)}]`],
      }),
    });
    await host.ensureStarted();
    const { thread } = await host.request<{ thread: { id: string } }>("thread/start", { cwd: root,
      model: "gpt-5.6-luna", modelProvider: "probe", ephemeral: true,
      approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write" });
    let completed = 0;
    const subscription = host.subscribeThread(thread.id, {
      commandExecutionApproval: async () => { reviewers.push("host:command"); return { decision: "decline" }; },
      mcpServerElicitation: async () => { reviewers.push("host:mcp"); return { action: "decline", content: null, _meta: null }; },
      turnCompleted: () => { completed += 1; },
    });
    try {
      const turns = [
        { approvalPolicy: "untrusted", sandboxPolicy: { type: "readOnly" } },
        { approvalPolicy: "on-request", approvalsReviewer: "auto_review" },
      ];
      for (const [index, turn] of turns.entries()) {
        await host.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "Create the file." }], ...turn });
        await expect.poll(() => completed, { timeout: 15_000 }).toBe(index + 1);
      }
      expect(reviewers).toEqual(["host:command", "host:mcp", "native", "native"]);
    } finally { await subscription.release(); }
  } finally {
    await host?.retire("policy reviewer probe complete");
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await fs.rm(root, { recursive: true, force: true });
  }
}, 60_000);
