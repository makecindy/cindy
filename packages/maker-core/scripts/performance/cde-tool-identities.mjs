// Translator-contract validation from synthetic native events. No tool execution is timed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
const [outArg] = process.argv.slice(2);
assert(outArg, "NEW_OUTPUT");
const out = path.resolve(outArg);
await mkdir(out);
const root = process.cwd(),
  log = {
    info() {},
    warn() {},
    debug() {},
    error() {},
    trace() {},
    fatal() {},
    child() {
      return log;
    },
  };
const files = {
  probe: fileURLToPath(import.meta.url),
  codex: "packages/maker-core/src/agents/codex/translator.ts",
  pi: "packages/maker-core/src/agents/pi/translator.ts",
  claude: "packages/maker-core/src/agents/claude-code/translator.ts",
};
async function fingerprints() {
  const result = {};
  for (const [key, file] of Object.entries(files))
    result[key] = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  return result;
}
const report = {
  purpose: "synthetic-native-event-contract",
  hashBefore: await fingerprints(),
  scenarios: [],
  actualAgentExecution: false,
  upstreamHttpRequestIdentity: null,
  toolRoundtripMs: null,
  mcpInitializeMs: null,
};
const vite = await createViteServer({
  root,
  configFile: false,
  cacheDir: path.join(out, "vite-cache"),
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  ssr: { noExternal: [/^@cindy\//] },
});
try {
  const codex = await vite.ssrLoadModule(
    "/packages/maker-core/src/agents/codex/translator.ts",
  );
  const pi = await vite.ssrLoadModule(
    "/packages/maker-core/src/agents/pi/translator.ts",
  );
  const claude = await vite.ssrLoadModule(
    "/packages/maker-core/src/agents/claude-code/translator.ts",
  );
  const { UsageTracker } = await vite.ssrLoadModule(
    "/packages/maker-core/src/agents/shared/usage-tracker.ts",
  );
  for (const engine of ["codex", "pi", "claude-code"]) {
    // Same-runtime report association only; the normalized event remains untouched.
    // A disabled callback fixture proves absence stays unknown even with a failed input.
    const fixtures = [
      { failed: false, observeCallback: true },
      { failed: true, observeCallback: true },
      ...(engine === "claude-code"
        ? [{ failed: true, observeCallback: false }]
        : []),
    ];
    for (const { failed, observeCallback } of fixtures) {
      const callId = engine + "-fixture-" + (failed ? "error" : "success")
        + (observeCallback ? "" : "-no-callback");
      const events = [],
        callbackResults = [];
      const queue = { push: (event) => events.push(event), end() {} };
      if (engine === "codex") {
        const context = { rt: codex.newCodexRuntimeState(), log };
        const item = {
          type: "mcpToolCall",
          id: callId,
          server: "fixture",
          tool: "read_fixture",
          arguments: { callId },
          status: "inProgress",
        };
        codex.translateItemNotification(
          "started",
          { threadId: "fixture-thread", turnId: "fixture-turn", item },
          queue,
          context,
        );
        codex.translateItemNotification(
          "completed",
          {
            threadId: "fixture-thread",
            turnId: "fixture-turn",
            item: {
              ...item,
              status: failed ? "failed" : "completed",
              ...(failed
                ? { error: { message: "synthetic failure" } }
                : {
                    result: {
                      content: [{ type: "text", text: "synthetic result" }],
                    },
                  }),
            },
          },
          queue,
          context,
        );
      } else if (engine === "pi") {
        const context = pi.createPiTranslateContext(log);
        pi.translatePiEvent(
          {
            type: "tool_execution_start",
            toolCallId: callId,
            toolName: "cindy_mcp_call_tool",
            args: { server: "fixture", tool: "read_fixture", args: { callId } },
          },
          queue,
          context,
        );
        pi.translatePiEvent(
          {
            type: "tool_execution_end",
            toolCallId: callId,
            toolName: "cindy_mcp_call_tool",
            isError: failed,
            result: {
              content: [
                {
                  type: "text",
                  text: failed ? "synthetic failure" : "synthetic result",
                },
              ],
            },
          },
          queue,
          context,
        );
        pi.disposePiTranslateContext(context);
      } else {
        const context = {
          rt: claude.newRuntimeState(),
          turn: {
            text: "",
            toolUses: 0,
            apiCalls: 0,
            sawCompactBoundary: false,
            hasEmittedText: false,
            uiEmittedText: "",
            pendingApiError: null,
            interruptRequested: false,
            generation: 0,
            interruptGeneration: 0,
            lastAssistantMsgHadSubstance: true,
          },
          log,
          getModel: () => "claude-sonnet-4.5",
          getEffort: () => "medium",
          getPermissionMode: () => "auto",
          onSessionId() {},
          getSdkSessionId: () => undefined,
          getLogTitle: () => undefined,
          tracker: new UsageTracker(),
          ...(observeCallback ? {
            onToolResultDone: (id, _text, parentToolUseId, isError) =>
              callbackResults.push({
                callId: id,
                parentToolUseId: parentToolUseId ?? null,
                isError,
              }),
          } : {}),
        };
        claude.translateSdkMessage(
          {
            type: "assistant",
            message: {
              id: "fixture-message-id",
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: callId,
                  name: "read_fixture",
                  input: { callId },
                },
              ],
            },
          },
          queue,
          context,
        );
        claude.translateSdkMessage(
          {
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: callId,
                  is_error: failed,
                  content: failed ? "synthetic failure" : "synthetic result",
                },
              ],
            },
          },
          queue,
          context,
        );
        const meta = claude.extractAssistantMeta({
          message: { id: "fixture-message-id" },
        });
        assert.equal(meta.requestId, "fixture-message-id");
      }
      const use = events.filter(
        (e) => e.type === "tool_use" && e.data.toolUseId === callId,
      );
      const result = events.filter(
        (e) => e.type === "tool_result_full" && e.data.toolUseId === callId,
      );
      assert.equal(use.length, 1);
      assert.equal(result.length, 1);
      let callbackOutcome = null;
      if (engine === "claude-code") {
        assert.deepEqual(callbackResults, observeCallback
          ? [{ callId, parentToolUseId: null, isError: failed }] : []);
        const parentToolUseId = result[0].agentMeta?.parentUuid ?? null;
        const matches = callbackResults.filter(row =>
          row.callId === result[0].data.toolUseId
          && row.parentToolUseId === parentToolUseId);
        const direct = matches.length === 1 && typeof matches[0].isError === "boolean";
        callbackOutcome = {
          toolUseId: result[0].data.toolUseId,
          parentToolUseId,
          source: direct ? "onToolResultDone.isError" : null,
          matchCount: matches.length,
          isError: direct ? matches[0].isError : null,
          unknownReason: direct ? null : matches.length === 0
            ? "no-matching-callback" : "ambiguous-or-nonboolean-callback",
          scope: "same-translator-invocation; report-only; no-event-mutation",
        };
        assert.equal(callbackOutcome.isError, observeCallback ? failed : null);
      }
      // All three adapters preserve the native outcome, including when nobody
      // subscribed to Claude's independent completion callback.
      assert.equal(result[0].data.isError, failed);
      report.scenarios.push({
        engine,
        callId,
        fixtureFailure: failed,
        nativeIdentitySource:
          engine === "codex"
            ? "mcpToolCall.item.id"
            : engine === "pi"
              ? "tool_execution_*.toolCallId"
              : "tool_use.id / tool_result.tool_use_id",
        normalizedResultIsError:
          typeof result[0].data.isError === "boolean"
            ? result[0].data.isError
            : null,
        callbackResults,
        callbackOutcome,
        events,
      });
    }
  }
} finally {
  await vite.close();
  report.hashAfter = await fingerprints();
  await writeFile(
    path.join(out, "report.json"),
    JSON.stringify(report, null, 2),
  );
  assert.deepEqual(report.hashBefore, report.hashAfter);
}
