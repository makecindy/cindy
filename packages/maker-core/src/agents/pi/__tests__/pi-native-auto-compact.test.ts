import fsSync, { promises as fs, existsSync, mkdtempSync, mkdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertPiSpawnArgvFitsPlatform } from '../project-resource-cli.js';
import { preparePinnedPiSkillInvocation } from '../runtime-capabilities.js';
import { estimatePiContext, estimatePiContextCoverage } from '../context-estimate.js';

const knobs = vi.hoisted(() => ({
  spawnArgs: [] as string[],
  compactCalls: [] as Array<Record<string, unknown>>,
  compactHold: null as null | Promise<void>,
  compactResult: { success: true, data: {} } as { success: boolean; data?: unknown; error?: string },
  compactContextTokens: null as number | null,
  compactClearsUsage: false,
  outputLimited: undefined as boolean | undefined,
  rpcCalls: [] as Array<Record<string, unknown>>,
  sentMessages: [] as Array<Record<string, unknown>>,
  switchSessionSuccess: true,
  bridgeAckSuccess: true,
  runtimeVersion: '1.0.0',
  nativeSettings: null as null | { compaction?: Record<string, unknown> },
  configHome: '',
  autoCompactionSuccess: true,
  runtimeProvider: "cindy",
  runtimeModel: "m",
  runtimeContextWindow: 200_000,
  contextTokens: null as number | null,
  contextMessages: undefined as unknown,
  contextTree: undefined as unknown,
  contextStatsFailure: false,
  targetRuntimeContextWindow: 100_000,
  setModelReportsContextWindow: true,
  verifiedContextWindows: [] as number[],
  closeCalls: 0,
  stateModelOverride: null as null | string,
  onEvent: null as
    null | ((event: { type: string; [key: string]: unknown }) => void),
}));

vi.mock("../transport.js", () => ({
  createPiStdioTransport: (opts: {
    args?: string[];
    env?: Record<string, string>;
    onProcessSpawned?: (pid: number) => void | (() => void);
  }) => {
    knobs.spawnArgs = opts.args ?? [];
    knobs.configHome = opts.env?.PI_CODING_AGENT_DIR ?? '';
    knobs.nativeSettings = JSON.parse(readFileSync(path.join(knobs.configHome, 'settings.json'), 'utf8'));
    opts.onProcessSpawned?.(1234);
    return {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 1234,
      isClosed: () => false,
    };
  },
  attachJsonlReader: () => {},
}));

vi.mock("../rpc-client.js", () => ({
  PiRpcProcess: class {
    isClosed = false;
    constructor(opts: {
      onEvent?: (event: { type: string; [key: string]: unknown }) => void;
    }) {
      knobs.onEvent = opts.onEvent ?? null;
    }
    async request(cmd: Record<string, unknown>): Promise<{
      success: boolean;
      data?: unknown;
      error?: string;
    }> {
      knobs.rpcCalls.push(cmd);
      if (cmd.type === 'get_messages') return { success: true, data: { messages: knobs.contextMessages } };
      if (cmd.type === 'get_tree') return { success: true, data: knobs.contextTree };
      if (cmd.type === 'get_commands') return { success: true, data: { commands: [
        { name: 'cindy-native-provider-refresh', source: 'extension', sourceInfo: { path: '/mock/bridge.ts' } },
        { name: 'cindy-runtime-settings-reload', source: 'extension', sourceInfo: { path: '/mock/bridge.ts' } },
        ...(knobs.outputLimited !== undefined ? [{ name: 'cindy-retry-history', source: 'extension', sourceInfo: { path: '/mock/bridge.ts' } }] : []),
      ] } };
      if (cmd.type === 'prompt' && cmd.message === '/cindy-runtime-settings-reload') {
        knobs.nativeSettings = JSON.parse(readFileSync(path.join(knobs.configHome, 'settings.json'), 'utf8')) as typeof knobs.nativeSettings;
        return { success: true, data: {} };
      }
      if (cmd.type === 'prompt' && typeof cmd.message === 'string' && cmd.message.startsWith('/cindy-retry-history ')) {
        const { nonce } = JSON.parse(decodeURIComponent(cmd.message.split(' ')[1]!));
        knobs.onEvent?.({ type: 'extension_ui_request', method: 'notify',
          message: `cindy:retry-history:${nonce}:${JSON.stringify({ leafId: null, branch: null,
            outputLimited: knobs.outputLimited, contextUsage: {
              tokens: knobs.contextTokens, contextWindow: knobs.runtimeContextWindow,
            } })}` });
        return { success: true };
      }
      if (cmd.type === 'prompt' && typeof cmd.message === 'string' && cmd.message.startsWith('/cindy-native-provider-refresh ')) {
        const nonce = cmd.message.split(' ')[1];
        knobs.onEvent?.({ type: 'extension_ui_request', method: 'input',
          title: 'cindy:provider-refresh-ack', id: 'refresh-ack', placeholder: JSON.stringify({
            nonce, ok: knobs.bridgeAckSuccess, code: knobs.bridgeAckSuccess ? undefined : 'APPLY_FAILED',
            runtimeSettings: { version: knobs.runtimeVersion, compaction: knobs.nativeSettings?.compaction ?? {} },
          }) });
        return { success: true, data: {} };
      }
      if (cmd.type === 'get_available_models') {
        const config = JSON.parse(readFileSync(path.join(knobs.configHome, 'models.json'), 'utf8')) as {
          providers: Record<string, { models?: Array<{ id: string }> }>;
        };
        return { success: true, data: { models: Object.entries(config.providers).flatMap(
          ([provider, spec]) => (spec.models ?? []).map(model => ({ provider, id: model.id }))) } };
      }
      if (cmd.type === 'get_session_stats' && knobs.contextStatsFailure) return { success: false, error: 'stats unavailable' };
      if (cmd.type === "get_session_stats" && knobs.contextTokens !== null) {
        return { success: true, data: { contextUsage: {
          tokens: knobs.contextTokens, contextWindow: knobs.runtimeContextWindow,
        } } };
      }
      if (cmd.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: {
              provider: knobs.runtimeProvider,
              id: knobs.stateModelOverride ?? knobs.runtimeModel,
              contextWindow: knobs.verifiedContextWindows.shift() ?? knobs.runtimeContextWindow,
            },
          },
        };
      }
      if (cmd.type === "compact") {
        knobs.compactCalls.push(cmd);
        if (knobs.compactHold) await knobs.compactHold;
        if (knobs.compactContextTokens !== null) knobs.contextTokens = knobs.compactContextTokens;
        if (knobs.compactClearsUsage) knobs.contextTokens = null;
        return knobs.compactResult;
      }
      if (cmd.type === "set_auto_compaction") {
        return knobs.autoCompactionSuccess
          ? { success: true, data: {} }
          : { success: false, error: "runtime rejected" };
      }
      if (cmd.type === "set_compaction_reserve_tokens") {
        return { success: false, error: "Unknown command: set_compaction_reserve_tokens" };
      }
      if (cmd.type === "set_model") {
        knobs.runtimeProvider = String(cmd.provider);
        knobs.runtimeModel = String(cmd.modelId);
        knobs.runtimeContextWindow = knobs.runtimeModel === "n"
          ? knobs.targetRuntimeContextWindow
          : 200_000;
        return {
          success: true,
          data: knobs.setModelReportsContextWindow
            ? { contextWindow: knobs.runtimeContextWindow }
            : {},
        };
      }
      if (cmd.type === "switch_session") {
        if (!knobs.switchSessionSuccess) {
          return { success: false, error: "reload denied" };
        }
        knobs.runtimeProvider = "cindy";
        knobs.runtimeModel = "m";
        knobs.runtimeContextWindow = 200_000;
        return { success: true, data: {} };
      }
      return { success: true, data: { entries: [] } };
    }
    send(msg: Record<string, unknown>): void {
      knobs.sentMessages.push(msg);
    }
    async close(): Promise<void> {
      knobs.closeCalls += 1;
      this.isClosed = true;
    }
  },
}));

import { buildPiSettingsJsonContent, PiAgent } from "../index.js";
import type { AgentDeps, AgentSessionHandle } from "../../base-agent.js";
import { AgentStartupStoppedError, MODEL_REQUEST_CONTROL, TurnDispatchRejectedError } from "../../base-agent.js";
import type { Logger } from "../../../interfaces/logger.js";

const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => noopLogger,
};

describe("Pi native settings", () => {
  it.each([1_000, 32_000, 200_000])('uses budget %s for compaction without shrinking request capacity', (budget) => {
    const settings = JSON.parse(buildPiSettingsJsonContent(200_000, 90, [], budget));
    expect(200_000 - settings.compaction.reserveTokens).toBe(budget * 0.9);
  });
  it("maps the configured percentage to Pi reserve tokens", () => {
    const retry = {
      enabled: true,
      maxRetries: 6,
      baseDelayMs: 2000,
      provider: { maxRetries: 0 },
    };
    expect(JSON.parse(buildPiSettingsJsonContent(128_000, 75))).toEqual({
      transport: "sse",
      retry,
      compaction: { reserveTokens: 32_000 },
    });
    expect(JSON.parse(buildPiSettingsJsonContent(200_000, 75))).toEqual({
      transport: "sse",
      retry,
      compaction: { reserveTokens: 50_000 },
    });
    expect(JSON.parse(buildPiSettingsJsonContent(100_000, 75))).toEqual({
      transport: "sse",
      retry,
      compaction: { reserveTokens: 25_000 },
    });
    expect(JSON.parse(buildPiSettingsJsonContent(128_000))).toEqual({ transport: "sse", retry });
    expect(JSON.parse(buildPiSettingsJsonContent(200_000))).toEqual({ transport: "sse", retry });
    expect(JSON.parse(buildPiSettingsJsonContent(65_536)).compaction).toEqual({ reserveTokens: 6_554 });
    expect(JSON.parse(buildPiSettingsJsonContent(32_768, 75)).compaction).toEqual({ reserveTokens: 8_192 });
    expect(JSON.parse(buildPiSettingsJsonContent(8_192))).toEqual({
      transport: "sse",
      retry,
      compaction: { reserveTokens: 820 },
    });
    expect(JSON.parse(buildPiSettingsJsonContent(16_384))).toEqual({
      transport: "sse",
      retry,
      compaction: { reserveTokens: 1_639 },
    });
  });
});

describe("PiAgent native auto-compaction ownership", () => {
  let agentHome = "";
  let cwd = "";

  beforeEach(() => {
    knobs.spawnArgs = [];
    knobs.compactCalls = [];
    knobs.compactHold = null;
    knobs.compactResult = { success: true, data: {} };
    knobs.compactContextTokens = null;
    knobs.compactClearsUsage = false;
    knobs.outputLimited = undefined;
    knobs.rpcCalls = [];
    knobs.sentMessages = [];
    knobs.switchSessionSuccess = true;
    knobs.bridgeAckSuccess = true;
    knobs.runtimeVersion = '1.0.0';
    knobs.nativeSettings = null;
    knobs.autoCompactionSuccess = true;
    knobs.runtimeProvider = "cindy";
    knobs.runtimeModel = "m";
    knobs.runtimeContextWindow = 200_000;
    knobs.contextTokens = null;
    knobs.contextMessages = undefined;
    knobs.contextTree = undefined;
    knobs.contextStatsFailure = false;
    knobs.targetRuntimeContextWindow = 100_000;
    knobs.setModelReportsContextWindow = true;
    knobs.verifiedContextWindows = [];
    knobs.closeCalls = 0;
    knobs.stateModelOverride = null;
    knobs.onEvent = null;
    agentHome = mkdtempSync(path.join(tmpdir(), "pi-native-ac-home-"));
    cwd = mkdtempSync(path.join(tmpdir(), "pi-native-ac-cwd-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(agentHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it.each([
    { historicalTokens: 180_000, expectedTokens: 180_000, errorMessage: undefined },
    { historicalTokens: 33_375, expectedTokens: 47_011,
      errorMessage: 'request (47011 tokens) exceeds the available context size (40960 tokens)' },
  ])('restores $expectedTokens native usage before a failed resumed turn and recovers missing live stats', async ({ historicalTokens, expectedTokens, errorMessage }) => {
    const resumeFile = path.join(cwd, 'resume.jsonl');
    writeFileSync(resumeFile, '{}');
    const failed = { entry: { id: 'failed', parentId: 'valid', type: 'message',
      message: { role: 'assistant', stopReason: 'error', errorMessage, usage: { input: 0 } } }, children: [] };
    knobs.contextTree = { leafId: 'failed', tree: [{ entry: { id: 'valid', parentId: null, type: 'message',
      message: { role: 'assistant', usage: { input: historicalTokens } } }, children: [failed] }] };
    const handle = await new PiAgent(buildDeps()).startSession({
      sessionId: 'recover-usage', workingDir: cwd, model: 'm', providerId: 'xd', resumeSessionId: resumeFile,
    });
    try {
      expect(handle.getUsageSnapshot().contextTokens).toBe(expectedTokens);
      knobs.onEvent?.({ type: 'agent_start' });
      knobs.onEvent?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'error',
        errorMessage: '410 Gone', content: [], usage: { input: 0, output: 0 } } });
      knobs.onEvent?.({ type: 'agent_end', messages: [] });
      expect(handle.getUsageSnapshot().contextTokens).toBe(expectedTokens);
      expect((await handle.getContextUsage!()).totalTokens).toBe(expectedTokens);
      expect(handle.getUsageSnapshot().contextTokens).toBe(expectedTokens);
      knobs.contextStatsFailure = true;
      expect((await handle.getContextUsage!()).totalTokens).toBe(expectedTokens);
      knobs.contextStatsFailure = false;
      knobs.contextTokens = 12_000;
      expect((await handle.getContextUsage!()).totalTokens).toBe(12_000);
      expect(handle.getUsageSnapshot().contextTokens).toBe(12_000);
      knobs.contextTokens = 0;
      expect((await handle.getContextUsage!()).totalTokens).toBe(0);
    } finally { await handle.close(); }
  });

  it.each(['rejection', 'compaction'] as const)('keeps the newer %s measurement when native stats omit usage', async (measurement) => {
    knobs.contextTree = { leafId: 'valid', tree: [{ entry: { id: 'valid', parentId: null, type: 'message',
      message: { role: 'assistant', usage: { input: 33_375 } } }, children: [] }] };
    const handle = await new PiAgent(buildDeps()).startSession({
      sessionId: 'newer-usage', workingDir: cwd, model: 'm', providerId: 'xd',
    });
    try {
      expect((await handle.getContextUsage!()).totalTokens).toBe(33_375);
      const measuredTokens = measurement === 'rejection' ? 47_011 : 12_000;
      if (measurement === 'rejection') {
        knobs.onEvent?.({ type: 'agent_start' });
        knobs.onEvent?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', content: [],
          errorMessage: 'request (47011 tokens) exceeds the available context size (40960 tokens)' } });
        knobs.onEvent?.({ type: 'agent_settled' });
      } else {
        knobs.onEvent?.({ type: 'compaction_start', reason: 'manual' });
        knobs.onEvent?.({ type: 'compaction_end', reason: 'manual', result: { estimatedTokensAfter: measuredTokens } });
      }
      expect(handle.getUsageSnapshot().contextTokens).toBe(measuredTokens);
      knobs.rpcCalls = [];
      expect((await handle.getContextUsage!()).totalTokens).toBe(measuredTokens);
      expect(handle.getUsageSnapshot().contextTokens).toBe(measuredTokens);
      expect(knobs.rpcCalls.some(call => call.type === 'get_tree')).toBe(false);
      knobs.contextStatsFailure = true;
      expect((await handle.getContextUsage!()).totalTokens).toBe(measuredTokens);
    } finally { await handle.close(); }
  });

  it('diagnoses a send without model request control after a controlled turn', async () => {
    const info = vi.fn();
    const deps = buildDeps();
    const handle = await new PiAgent({
      ...deps,
      logger: { ...noopLogger, info },
    }).startSession({ sessionId: 'control-diagnostic', workingDir: cwd, model: 'm', providerId: 'xd' });
    try {
      knobs.rpcCalls.length = 0;
      await handle.send(
        { type: 'user', content: 'first prompt' },
        { [MODEL_REQUEST_CONTROL]: async () => ({}) } as never,
      );
      const prompts = () => knobs.rpcCalls
        .filter((call) => call.type === 'prompt')
        .map((call) => String(call.message));
      const firstPrompt = prompts().find((message) => message.includes('first prompt'));
      expect(firstPrompt).toMatch(/^\[CINDY_MODEL_REQUEST\]:/);
      info.mockClear();
      knobs.rpcCalls.length = 0;
      await handle.send({ type: 'user', content: 'continuation prompt' });
      const continuationPrompt = prompts().find((message) => message.includes('continuation prompt'));
      expect(continuationPrompt).toContain('continuation prompt');
      expect(continuationPrompt).not.toContain('[CINDY_MODEL_REQUEST]');
      expect(info).toHaveBeenCalledWith('model request plugin diagnostic', {
        stage: 'send',
        reason: 'request-control-not-attached',
      });
      const diagnostics = info.mock.calls.filter(([event]) => event === 'model request plugin diagnostic');
      expect(diagnostics).toHaveLength(1);
      expect(Object.keys(diagnostics[0]![1] as Record<string, unknown>)).toEqual(['stage', 'reason']);
      expect(JSON.stringify(diagnostics)).not.toContain('control-diagnostic');
      info.mockClear();
      await handle.send({ type: 'user', content: 'another continuation' });
      expect(info.mock.calls.filter(([event]) => event === 'model request plugin diagnostic')).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  it('keeps the applied small budget until native settings are reloaded', async () => {
    let budget: number | null = 1_000;
    const deps = buildDeps();
    deps.resolveModelContextLimit = () => budget;
    const handle = await new PiAgent(deps).startSession({ sessionId: 'small-budget', workingDir: cwd, model: 'm', providerId: 'xd' });
    try {
      expect(handle.getUsageSnapshot().contextWindow).toBe(1_000);
      expect((await handle.getContextUsage!()).maxTokens).toBe(1_000);
      knobs.contextTokens = 6_000;
      knobs.contextMessages = [{ role: 'system', content: '', sections: { preamble: 'abcd' } }];
      expect(await handle.getContextUsage!()).toMatchObject({
        totalTokens: 6_000, maxTokens: 1_000, rawMaxTokens: 1_000, percentage: 100,
        categories: [],
        textEstimate: { method: 'text-heuristic', items: [{ source: 'native', tokens: 1 }] },
      });
      expect(await handle.requiresModelSwitchRebuild?.('m', { providerId: 'xd' })).toBe(false);
      budget = 32_000;
      expect(handle.getUsageSnapshot().contextWindow).toBe(1_000);
      expect(await handle.requiresModelSwitchRebuild?.('m', { providerId: 'xd' })).toBe(true);
      budget = null;
      expect(await handle.requiresModelSwitchRebuild?.('m', { providerId: 'xd' })).toBe(true);
    } finally { await handle.close(); }
  });

  it('measures the full UTF-8 snapshot only for complete Pi histories with zero usage', async () => {
    const handle = await start();
    try {
      const messages = [
        { role: 'system', sections: { preamble: 'abcd' } },
        { role: 'user', content: '1234567890'.repeat(42_000) },
        { role: 'assistant', content: [{ type: 'text', text: '你好🙂' }] },
        { role: 'user', content: ' '.repeat(1_000) },
      ];
      knobs.contextTokens = 0;
      knobs.contextMessages = messages;
      knobs.rpcCalls = [];
      const usage = await handle.getModelSwitchContextUsage!();
      expect(knobs.rpcCalls.map(call => call.type)).toEqual(['get_session_stats', 'get_messages']);
      expect(usage.totalTokens).toBe(0);
      expect(usage.textEstimate?.items).toContainEqual({ source: 'messages', tokens: 105_003 });
      expect(usage.textEstimate?.coversAllMessageContent).toBe(true);
      expect(usage.textEstimate?.serializedMessageBytes).toBe(Buffer.byteLength(JSON.stringify(messages)));
      const ipcUsage = await handle.getContextUsage!();
      expect(ipcUsage.textEstimate).toEqual({ method: 'text-heuristic', items: usage.textEstimate?.items });
      knobs.contextTokens = 42;
      expect((await handle.getModelSwitchContextUsage!()).textEstimate?.serializedMessageBytes).toBeUndefined();
      knobs.contextTokens = 0;
      knobs.contextMessages = [...messages, { role: 'user', content: [{ type: 'image', data: 'abc' }] }];
      const partial = await handle.getModelSwitchContextUsage!();
      expect(partial.textEstimate?.coversAllMessageContent).toBe(false);
      expect(partial.textEstimate?.serializedMessageBytes).toBeUndefined();
      expect(partial.textEstimate?.items).toEqual(usage.textEstimate?.items);
    } finally { await handle.close(); }
  });

  it('requests a fresh native runtime to clear a startup narrow budget', async () => {
    let budget: number | null = 1_000;
    const deps = buildDeps();
    deps.runtimeConfig = { ...deps.runtimeConfig, piAutoCompactThresholdPct: undefined };
    deps.resolveModelContextLimit = () => budget;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'clear-budget', workingDir: cwd, model: 'm', providerId: 'xd',
    });
    budget = null;
    knobs.rpcCalls = [];
    expect(await handle.previewModelSwitch?.('m', { providerId: 'xd' })).toMatchObject({ action: 'rebuild' });
    await expect(handle.setModel!('m', { providerId: 'xd' })).rejects.toThrow(/load the changed native compaction/);
    expect(knobs.rpcCalls.some(call => call.type === 'set_model')).toBe(false);
    expect(readLatestPiSettings().compaction?.reserveTokens).toBe(199_100);
    await handle.close();
  });

  it('requires native settings reload for a new narrow budget without partially changing the route', async () => {
    let budget: number | null = null;
    const deps = buildDeps();
    deps.runtimeConfig = { ...deps.runtimeConfig, piAutoCompactThresholdPct: undefined };
    deps.resolveModelContextLimit = () => budget;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'add-budget', workingDir: cwd, model: 'm', providerId: 'xd',
    });
    expect(readLatestPiSettings().compaction?.reserveTokens).toBeUndefined();
    budget = 1_000;
    knobs.rpcCalls = [];
    expect(await handle.previewModelSwitch?.('m', { providerId: 'xd' })).toMatchObject({ action: 'rebuild' });
    await expect(handle.setModel!('m', { providerId: 'xd' })).rejects.toThrow(/load the changed native compaction/);
    expect(readLatestPiSettings().compaction?.reserveTokens).toBeUndefined();
    expect(handle.getUsageSnapshot().contextWindow).toBe(200_000);
    await handle.close();
  });

  it.each([null, 'xd', 'cindy'] as const)('refreshes gateway aliases from a %s source without changing routes', async (providerId) => {
    let window = 200_000;
    const deps = buildDeps();
    deps.resolveModelContextLimit = () => window;
    const handle = await new PiAgent(deps).startSession({ sessionId: 'context-alias', workingDir: cwd, model: 'm', providerId });
    try {
      for (const target of [null, 'xd', 'cindy']) {
        expect(await handle.requiresModelSwitchRebuild?.('m', { providerId: target })).toBe(false);
      }
      window = 100_000;
      for (const target of [null, 'xd', 'cindy']) {
        expect(await handle.requiresModelSwitchRebuild?.('m', { providerId: target })).toBe(true);
      }
      expect(await handle.requiresModelSwitchRebuild?.('m', { providerId: 'other-source' })).toBe(false);
      expect(await handle.requiresModelSwitchRebuild?.('n', { providerId: 'xd' })).toBe(false);
    } finally {
      await handle.close();
    }
  });

  function buildDeps(): AgentDeps {
    return {
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "t",
          authSource: "api-key" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: {
        endpoint: "http://127.0.0.1:9",
        autoCompactThresholdPct: 75,
        piAutoCompactThresholdPct: 75,
      },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "m",
            displayName: "M",
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "n",
            displayName: "N",
            contextWindow: 100_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "p",
            displayName: "P",
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiGatewayModelApi: () => "openai-responses",
      resolvePiAgentHome: () => agentHome,
    };
  }

  async function start(deps = buildDeps()): Promise<AgentSessionHandle> {
    return new PiAgent(deps).startSession({
      sessionId: "s1",
      workingDir: cwd,
      model: "m",
    });
  }

  function settleWithUsage(input: number, stopReason = 'stop'): void {
    knobs.onEvent?.({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason,
        usage: { input, cacheRead: 0, cacheWrite: 0, output: 8 },
      },
    });
    knobs.onEvent?.({ type: "agent_settled" });
  }

  it('does not inspect retry history on a fresh ordinary send', async () => {
    knobs.outputLimited = false;
    const handle = await start();
    try {
      knobs.rpcCalls = [];
      await handle.send({ type: 'user', content: 'Hello' });
      expect(knobs.rpcCalls.map(call => call.type)).toEqual(['prompt']);
    } finally { await handle.close(); }
  });

  it.each([16_384, 29_490, 29_491])('checks the default 32K output-limit retry threshold at %i tokens', async tokens => {
    const deps = buildDeps();
    deps.runtimeConfig = { ...deps.runtimeConfig, piAutoCompactThresholdPct: undefined };
    deps.resolveModelContextLimit = () => 32_768;
    deps.resolvePiNativeProviders = async () => ({
      providers: [{
        id: 'pi-local', sourceProviderId: 'local', name: 'Local', baseUrl: 'http://127.0.0.1:9',
        api: 'openai-completions', models: [{ id: 'small', contextWindow: 16_384 }],
      }],
      env: {},
    });
    knobs.runtimeContextWindow = 32_768;
    knobs.outputLimited = true;
    knobs.contextTokens = tokens;
    knobs.compactResult = { success: false, error: 'Nothing to compact' };
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'retry-32k', workingDir: cwd, model: 'small', providerId: 'local',
    });
    try {
      settleWithUsage(tokens - 8, 'length');
      const retry = handle.send({ type: 'user', content: 'Continue' });
      const saturated = tokens === 29_491;
      if (saturated) {
        await expect(retry).rejects.toBeInstanceOf(TurnDispatchRejectedError);
      } else {
        await retry;
      }
      expect(knobs.compactCalls).toHaveLength(saturated ? 1 : 0);
      expect(knobs.rpcCalls.filter(call => call.type === 'prompt' && call.message === 'Continue')).toHaveLength(saturated ? 0 : 1);
      const compaction = readLatestPiSettings().compaction;
      const expected = { reserveTokens: 3_277, keepRecentTokens: 14_745 };
      expect(compaction?.reserveTokens).toBe(3_277);
      expect(compaction?.modelOverrides?.['pi-local/small']).toEqual(expected);
      expect(compaction?.modelOverrides?.['cindy-runtime-router/selected-task']).toEqual(expected);
    } finally { await handle.close(); }
  });

  it.each([false, true])('compacts a saturated output-limit continuation before dispatch (restored=%s)', async (restored) => {
    knobs.outputLimited = true;
    knobs.contextTokens = 199_000;
    knobs.compactContextTokens = 30_000;
    const handle = await new PiAgent(buildDeps()).startSession({
      sessionId: 'saturated', workingDir: cwd, model: 'm', ...(restored ? { resumeSessionId: '/mock/s.jsonl' } : {}),
    });
    try {
      if (!restored) settleWithUsage(199_000, 'length');
      knobs.rpcCalls = [];
      await handle.send({ type: 'user', content: 'Continue the incomplete task' });
      expect(knobs.compactCalls).toHaveLength(1);
      const compact = knobs.rpcCalls.findIndex(call => call.type === 'compact');
      const prompt = knobs.rpcCalls.findIndex(call => call.type === 'prompt' && String(call.message).includes('Continue the incomplete task'));
      expect(compact).toBeGreaterThan(-1);
      expect(prompt).toBeGreaterThan(compact);
      expect(knobs.rpcCalls.slice(compact + 1, prompt).some(call => call.type === 'get_session_stats')).toBe(true);
      expect(knobs.rpcCalls.some(call => call.type === 'switch_session')).toBe(false);
    } finally { await handle.close(); }
  });

  it.each([
    ['normal output exhaustion', true, 20_000],
    ['normal full context', false, 199_000],
  ] as const)('preserves %s without a forced recovery compact', async (_label, limited, tokens) => {
    knobs.outputLimited = limited;
    knobs.contextTokens = tokens;
    const handle = await start();
    try {
      settleWithUsage(tokens, limited ? 'length' : 'stop');
      await handle.send({ type: 'user', content: 'Continue' });
      expect(knobs.compactCalls).toEqual([]);
      expect(knobs.rpcCalls.some(call => call.type === 'prompt' && call.message === 'Continue')).toBe(true);
    } finally { await handle.close(); }
  });

  it('uses the native post-compaction estimate until live usage is available', async () => {
    knobs.outputLimited = true;
    knobs.contextTokens = 199_000;
    knobs.compactResult = { success: true, data: { tokensBefore: 199_000, estimatedTokensAfter: 30_000 } };
    const handle = await start();
    try {
      settleWithUsage(199_000, 'length');
      knobs.compactClearsUsage = true;
      await handle.send({ type: 'user', content: 'Continue' });
      expect(knobs.compactCalls).toHaveLength(1);
      expect(knobs.rpcCalls.some(call => call.type === 'prompt' && call.message === 'Continue')).toBe(true);
    } finally { await handle.close(); }
  });

  it.each(['noop', 'failed', 'unchanged', 'still-full', 'unknown-before', 'unknown-after'])(
    'does not resend saturated output-limit context when compaction is %s', async (mode) => {
      knobs.outputLimited = true;
      knobs.contextTokens = mode === 'unknown-before' ? null : 199_000;
      if (mode === 'noop') knobs.compactResult = { success: false, error: 'Nothing to compact' };
      if (mode === 'failed') knobs.compactResult = { success: false, error: 'compaction provider unavailable' };
      if (mode === 'still-full') knobs.compactContextTokens = 195_000;
      const handle = await start();
      const warn = vi.spyOn(noopLogger, 'warn');
      try {
        settleWithUsage(199_000, 'length');
        if (mode === 'unknown-after') {
          knobs.compactClearsUsage = true;
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          const error = await handle.send({ type: 'user', content: 'Retry' }).then(() => null, cause => cause);
          expect(error).toMatchObject({
            diagnostic: mode === 'noop' ? 'pi-retry-context-compaction-noop' : 'pi-retry-context-unavailable',
          });
          expect(error).not.toHaveProperty('cause');
          expect(String(error)).not.toContain('compaction provider unavailable');
        }
        expect(knobs.rpcCalls.some(call => call.type === 'prompt' && call.message === 'Retry')).toBe(false);
        expect(knobs.rpcCalls.some(call => call.type === 'switch_session')).toBe(false);
        expect(warn.mock.calls).toEqual(mode === 'failed' ? Array.from({ length: 2 }, () => [
          'pi context retry recovery failed',
          { operation: 'retry-context', stage: 'compact', diagnostic: 'pi-retry-context-unavailable' },
        ]) : []);
      } finally { await handle.close(); }
    },
  );

  it.each([false, true])('does not dispatch a cancelled retry after native compaction finishes (failed=%s)', async (failed) => {
    knobs.outputLimited = true;
    knobs.contextTokens = 199_000;
    knobs.compactContextTokens = 30_000;
    let release!: () => void;
    knobs.compactHold = new Promise<void>(resolve => { release = resolve; });
    const handle = await start();
    const controller = new AbortController();
    const warn = vi.spyOn(noopLogger, 'warn');
    if (failed) knobs.compactResult = { success: false, error: 'private compaction response' };
    try {
      settleWithUsage(199_000, 'length');
      const send = handle.send({ type: 'user', content: 'Retry after compact' }, { signal: controller.signal })
        .then(() => null, error => error);
      await vi.waitFor(() => expect(knobs.compactCalls).toHaveLength(1));
      controller.abort();
      release();
      expect(await send).toBeInstanceOf(Error);
      expect(warn).not.toHaveBeenCalled();
      expect(knobs.rpcCalls.some(call => call.type === 'prompt' && call.message === 'Retry after compact')).toBe(false);
    } finally { release(); await handle.close(); }
  });

  it.each(['ordinary', 'disabled', 'bot-allow', 'bot-deny', 'bot-failed', 'bot-disabled', 'bot-missing', 'bot-user-collision', 'bot-global-disabled'] as const)('loads managed skills through explicit paths: %s', async (mode) => {
    const skill = path.join(agentHome, 'managed', 'learn', 'SKILL.md');
    mkdirSync(path.dirname(skill), {recursive:true}); writeFileSync(skill, '---\nname: learn\ndescription: fixture\n---\nLearn');
    const deps = buildDeps();
    deps.getManagedSkills = async () => [{kind:'agent-skill', name:'learn', source:'skill', path:skill,
      claudeCommandName:'cindy:learn'}];
    if(mode === 'disabled' || mode === 'bot-global-disabled') deps.getDisabledSkillPaths = () => [path.dirname(skill)];
    const bot = mode.startsWith('bot');
    const handle = await new PiAgent(deps).startSession({ sessionId:'managed-skills', workingDir:cwd, model:'m',
      ...(bot ? {botRuntimeProfile:{botId:'fixture',profileVersion:1,
        skillPolicy:{mode:'allowlist' as const, configured:mode === 'bot-deny' ? [] : ['skill:learn'],
          catalog: mode === 'bot-missing' ? [] : [
            { name: 'learn', runtimeCommandName: 'skill:learn', path: skill,
              enabled: mode !== 'bot-disabled', runtimeStatus: mode === 'bot-failed' ? 'failed' as const : 'loaded' as const },
            ...(mode === 'bot-user-collision' ? [{ name: 'learn', runtimeCommandName: 'skill:learn',
              path: path.join(agentHome, 'user-learn', 'SKILL.md'), enabled: true }] : []),
          ]},
        mcpPolicy:{mode:'inherit' as const,configured:[],catalog:[]},
        toolsetPolicy:{mode:'inherit' as const,configured:[],catalog:[]}}} : {})});
    try {
      const projection = knobs.spawnArgs.find((arg) => path.basename(arg) === 'cindy-managed-skills');
      expect(!!projection).toBe(mode === 'ordinary' || mode === 'bot-allow');
      expect(knobs.spawnArgs).not.toContain(realpathSync(skill));
      if (projection) {
        const entries = readdirSync(projection);
        expect(entries).toHaveLength(1);
        const projectedFile = path.join(projection, entries[0]!, 'SKILL.md');
        expect(realpathSync(projectedFile)).toBe(realpathSync(skill));
        expect(preparePinnedPiSkillInvocation('/learn', { name: 'learn', path: skill }, {
          capturedAt: '2026-10-01T00:00:00.000Z', generation: 1, status: 'loaded', source: 'pi:get_commands',
          commands: [{ name: 'skill:learn', source: 'skill', sourceInfo: { path: projectedFile, baseDir: path.dirname(projectedFile) } }],
        })).toBe('/skill:learn');
      }
      if(bot) expect(knobs.spawnArgs).toContain('--no-skills');
      if(mode === 'bot-allow') expect(knobs.spawnArgs.filter((arg) => arg === '--skill')).toHaveLength(1);
    } finally {await handle.close();}
  });

  it('keeps hundreds of long managed skill paths out of Windows argv and cleans only session links', {
    timeout: process.platform === 'win32' ? 30_000 : 5_000,
  }, async () => {
    const skills = Array.from({ length: 350 }, (_, index) => {
      const file = path.join(agentHome, 'approved', 'revision-'.repeat(12), String(index), 'SKILL.md');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `---\nname: fixture-${index}\ndescription: fixture\n---\nBody`);
      return { kind: 'agent-skill' as const, name: `fixture-${index}`, source: 'skill' as const,
        path: file, claudeCommandName: `cindy-plugin-example:fixture-${index}` };
    });
    expect(() => assertPiSpawnArgvFitsPlatform(skills.flatMap((skill) => ['--skill', skill.path]), 'win32')).toThrow();
    const deps = buildDeps();
    deps.getManagedSkills = async () => skills;
    const handle = await new PiAgent(deps).startSession({ sessionId: 'many-skills', workingDir: cwd, model: 'm' });
    const projection = knobs.spawnArgs.find((arg) => path.basename(arg) === 'cindy-managed-skills')!;
    try {
      expect(() => assertPiSpawnArgvFitsPlatform(knobs.spawnArgs, 'win32')).not.toThrow();
      expect(knobs.spawnArgs.filter((arg) => arg === '--skill')).toHaveLength(1);
      expect(knobs.spawnArgs.some((arg) => skills.some((skill) => arg === skill.path))).toBe(false);
      const entries = readdirSync(projection).sort();
      expect(entries).toHaveLength(skills.length);
      expect(entries.map((entry) => realpathSync(path.join(projection, entry, 'SKILL.md'))))
        .toEqual(skills.map((skill) => realpathSync(skill.path)));
    } finally { await handle.close(); }
    await vi.waitFor(() => expect(existsSync(projection)).toBe(false));
    expect(skills.every((skill) => existsSync(skill.path))).toBe(true);
  });

  it.each(['discovery', 'realpath', 'mkdir', 'symlink'] as const)('cleans startup resources when managed Skill %s fails', async (operation) => {
    const skill = path.join(agentHome, 'managed', 'learn', 'SKILL.md');
    mkdirSync(path.dirname(skill), { recursive: true });
    writeFileSync(skill, '---\nname: learn\ndescription: fixture\n---\nLearn');
    const deps = buildDeps();
    const disposeSessionCtx = vi.fn();
    deps.preparePiExtraSpawnConfig = async () => ({ disposeSessionCtx });
    deps.getManagedSkills = async () => [{ kind: 'agent-skill', name: 'learn', source: 'skill',
      path: skill, claudeCommandName: 'cindy:learn' }];
    const failure = Object.assign(new Error('managed projection I/O failed'), { code: 'EACCES' });
    const originalMkdir = fs.mkdir;
    const originalSymlink = fs.symlink;
    let failedPath = '';
    if (operation === 'discovery') {
      deps.getManagedSkills = async () => { failedPath = skill; throw failure; };
    } else if (operation === 'realpath') {
      const originalRealpath = fsSync.realpathSync;
      vi.spyOn(fsSync, 'realpathSync').mockImplementation(((target: string, options: unknown) => {
        if (String(target) === skill) { failedPath = skill; throw failure; }
        return originalRealpath(target, options as never);
      }) as typeof fsSync.realpathSync);
    } else if (operation === 'mkdir') {
      vi.spyOn(fs, 'mkdir').mockImplementation((async (target: string, options: unknown) => {
        if (String(target).endsWith('cindy-managed-skills')) { failedPath = String(target); throw failure; }
        return originalMkdir(target, options as never);
      }) as typeof fs.mkdir);
    } else {
      vi.spyOn(fs, 'symlink').mockImplementation(async (target, link, type) => {
        if (String(link).includes('cindy-managed-skills')) { failedPath = String(link); throw failure; }
        return originalSymlink(target, link, type);
      });
    }
    const startupFailure = await new PiAgent(deps).startSession({ sessionId: 'failed-skill', workingDir: cwd, model: 'm' })
      .catch((error: unknown) => error);
    expect(startupFailure).toBeInstanceOf(AgentStartupStoppedError);
    expect((startupFailure as AgentStartupStoppedError).cause).toBe(failure);
    expect(failedPath).not.toBe('');
    expect(disposeSessionCtx).toHaveBeenCalledTimes(1);
    expect(knobs.spawnArgs).toEqual([]);
    await vi.waitFor(() => {
      expect(readdirSync(path.join(agentHome, 'run-tmp'))).toEqual([]);
      expect(readdirSync(path.join(agentHome, 'runtime')).filter(name => /^(perm|subagent)-/.test(name))).toEqual([]);
    });
    expect(existsSync(skill)).toBe(true);
  });

  it("enables Pi native auto-compaction during startup", async () => {
    const handle = await start();
    expect(knobs.rpcCalls).toContainEqual({
      type: "set_auto_compaction",
      enabled: true,
    });
    await handle.close();
  });

  it("refuses to start when native auto-compaction cannot be enabled", async () => {
    knobs.autoCompactionSuccess = false;
    await expect(start()).rejects.toThrow(/refusing to start without native auto-compaction/);
  });

  it("does not issue host compact RPCs at the shared threshold or a full window", async () => {
    const handle = await start();
    settleWithUsage(160_000);
    settleWithUsage(200_000);
    await Promise.resolve();
    expect(knobs.compactCalls).toEqual([]);
    await handle.close();
  });

  it("accepts a successful native threshold boundary and updates context usage", async () => {
    const handle = await start();
    settleWithUsage(200_000);
    knobs.onEvent?.({ type: "compaction_start", reason: "threshold" });
    knobs.onEvent?.({
      type: "compaction_end",
      reason: "threshold",
      result: { tokensBefore: 200_000, estimatedTokensAfter: 20_000 },
      aborted: false,
    });
    expect(handle.getUsageSnapshot()).toMatchObject({
      contextTokens: 20_000,
      contextWindow: 200_000,
    });
    expect(handle.getUsageSnapshot().needsRollover).toBeUndefined();
    expect(knobs.compactCalls).toEqual([]);
    await handle.close();
  });

  it("reconciles a drifted live model after native compaction and restores the reselected model", async () => {
    const handle = await start();
    try {
      await handle.setModel!("p");
      expect(handle.model).toBe("p");
      knobs.runtimeModel = "m";
      knobs.rpcCalls = [];
      knobs.onEvent?.({ type: "compaction_start", reason: "threshold" });
      knobs.onEvent?.({
        type: "compaction_end",
        reason: "threshold",
        result: { tokensBefore: 200_000, estimatedTokensAfter: 20_000 },
        aborted: false,
      });
      await vi.waitFor(() => expect(handle.model).toBe("m"));
      expect(knobs.rpcCalls.filter((call) => call.type === "set_model")).toEqual([]);
      knobs.rpcCalls = [];
      await handle.setModel!("p");
      expect(knobs.rpcCalls.filter((call) => call.type === "set_model")).toEqual([
        { type: "set_model", provider: "cindy", modelId: "p" },
      ]);
      expect(handle.model).toBe("p");
    } finally {
      await handle.close();
    }
  });

  it("sends set_model when reselecting the current model while Pi runs a different model", async () => {
    const handle = await start();
    try {
      await handle.setModel!("p");
      knobs.runtimeModel = "m";
      knobs.rpcCalls = [];
      await handle.setModel!("p");
      expect(knobs.rpcCalls.filter((call) => call.type === "set_model")).toEqual([
        { type: "set_model", provider: "cindy", modelId: "p" },
      ]);
      expect(handle.model).toBe("p");
    } finally {
      await handle.close();
    }
  });

  it("skips set_model when reselecting the current model and Pi already matches", async () => {
    const handle = await start();
    try {
      await handle.setModel!("p");
      knobs.rpcCalls = [];
      await handle.setModel!("p");
      expect(handle.model).toBe("p");
      expect(knobs.rpcCalls.some((call) => call.type === "get_state")).toBe(true);
      expect(knobs.rpcCalls.some((call) => call.type === "set_model")).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it("reconciles a native wire model drift to its catalog model", async () => {
    const deps = buildDeps();
    deps.resolvePiNativeProviders = async () => ({
      providers: [{
        id: "pi-native", sourceProviderId: "native-account", name: "Native",
        baseUrl: "http://a.test", api: "openai-responses",
        models: [
          { id: "first-model", wireId: "first-wire", contextWindow: 200_000, api: "openai-responses" },
          { id: "second-model", wireId: "second-wire", contextWindow: 200_000, api: "openai-responses" },
        ],
      }],
      env: {},
    });
    knobs.runtimeProvider = "pi-native";
    knobs.runtimeModel = "first-wire";
    knobs.runtimeContextWindow = 200_000;
    const handle = await new PiAgent(deps).startSession({
      sessionId: "native-model-drift", workingDir: cwd, model: "first-model", providerId: "native-account",
    });
    try {
      await handle.setModel!("second-model");
      expect(handle.model).toBe("second-model");
      knobs.runtimeModel = "first-wire";
      knobs.rpcCalls = [];
      knobs.onEvent?.({
        type: "compaction_end",
        reason: "threshold",
        result: { tokensBefore: 200_000, estimatedTokensAfter: 20_000 },
        aborted: false,
      });
      await vi.waitFor(() => expect(handle.model).toBe("first-model"));
      knobs.rpcCalls = [];
      await handle.setModel!("second-model");
      expect(knobs.rpcCalls.filter((call) => call.type === "set_model")).toEqual([
        { type: "set_model", provider: "pi-native", modelId: "second-wire" },
      ]);
      expect(handle.model).toBe("second-model");
    } finally {
      await handle.close();
    }
  });

  it("reconciles the model from an assistant message carrying the real model", async () => {
    const handle = await start();
    try {
      await handle.setModel!("p");
      knobs.onEvent?.({ type: "message_start", message: { role: "assistant", provider: "cindy", model: "m" } });
      expect(handle.model).toBe("m");
    } finally {
      await handle.close();
    }
  });

  it("reports a route listener failure without exposing messages or skipping later listeners", async () => {
    const handle = await start();
    try {
      await handle.setModel!("p");
      const warn = vi.spyOn(noopLogger, "warn");
      const next = vi.fn();
      handle.onModelRouteReconciled!(() => {
        const cause = Object.assign(new Error("private cause"), { code: "EIO", errno: -5 });
        const branch = Object.assign(new Error("private branch"), { code: "invalid code" });
        throw new AggregateError([branch], "private message", { cause });
      });
      handle.onModelRouteReconciled!(next);
      knobs.onEvent?.({ type: "message_start", message: { role: "assistant", provider: "cindy", model: "m" } });

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ model: "m" }));
      expect(warn.mock.calls.filter(([message]) => message === "pi: model route reconciliation listener failed"))
        .toEqual([["pi: model route reconciliation listener failed", {
          errorName: "AggregateError",
          causeChain: [{ name: "Error", code: "EIO", errno: -5 }],
          aggregateErrors: [{ name: "Error", code: "UNKNOWN" }],
        }]]);
    } finally {
      await handle.close();
    }
  });

  it("atomically reconciles model and providerId across providers without leaking stale BYOM providerId", async () => {
    const deps = buildDeps();
    deps.resolvePiNativeProviders = async () => ({
      providers: [
        {
          id: "pi-native-a",
          sourceProviderId: "account-a",
          name: "Native A",
          baseUrl: "http://a.test",
          api: "openai-responses",
          models: [{ id: "model-a", wireId: "wire-a", contextWindow: 200_000, api: "openai-responses" }],
        },
        {
          id: "pi-native-b",
          sourceProviderId: "account-b",
          name: "Native B",
          baseUrl: "http://b.test",
          api: "openai-responses",
          models: [{ id: "model-b", wireId: "wire-b", contextWindow: 200_000, api: "openai-responses" }],
        },
      ],
      env: {},
    });
    knobs.runtimeProvider = "pi-native-b";
    knobs.runtimeModel = "wire-b";
    knobs.runtimeContextWindow = 200_000;
    const handle = await new PiAgent(deps).startSession({
      sessionId: "cross-provider-reconcile",
      workingDir: cwd,
      model: "model-b",
      providerId: "account-b",
    });
    try {
      const updates: Array<{ model: string; providerId: string | null }> = [];
      const dispose = handle.onModelRouteReconciled?.((route) => {
        updates.push(route);
      });
      expect(dispose).toBeTypeOf("function");
      expect(handle.getProviderId?.()).toBe("account-b");

      knobs.onEvent?.({
        type: "message_start",
        message: { role: "assistant", provider: "pi-native-a", model: "wire-a" },
      });
      expect(handle.model).toBe("model-a");
      expect(handle.getProviderId?.()).toBe("account-a");
      expect(updates).toEqual([{ model: "model-a", providerId: "account-a" }]);

      knobs.onEvent?.({
        type: "message_start",
        message: { role: "assistant", provider: "cindy", model: "m" },
      });
      expect(handle.model).toBe("m");
      expect(handle.getProviderId?.()).toBeNull();
      expect(updates.at(-1)).toEqual({ model: "m", providerId: null });

      knobs.runtimeProvider = "pi-native-b";
      knobs.runtimeModel = "wire-b";
      await handle.setModel!("model-b", { providerId: "account-b" });
      knobs.runtimeProvider = "pi-native-a";
      knobs.runtimeModel = "wire-a";
      await handle.setModel!("model-b", { providerId: "account-b" });
      expect(handle.model).toBe("model-b");
      expect(handle.getProviderId?.()).toBe("account-b");
      expect(updates.at(-1)).toEqual({ model: "model-b", providerId: "account-b" });
      dispose?.();
    } finally {
      await handle.close();
    }
  });

  it("refreshes model limits on message-only reconciliation instead of reusing the prior 32k context window", async () => {
    const collectTurnError = async (
      handle: AgentSessionHandle,
      provider: string,
      driftedModel: string,
    ): Promise<unknown> => {
      const eventsPromise = (async () => {
        const collected: Array<{ type: string; data?: unknown }> = [];
        for await (const event of handle.events()) {
          collected.push(event);
          if (event.type === "done") return collected;
        }
        return collected;
      })();
      knobs.onEvent?.({ type: "agent_start" });
      knobs.onEvent?.({
        type: "message_start",
        message: { role: "assistant", provider, model: driftedModel, api: "openai-completions" },
      });
      knobs.onEvent?.({
        type: "message_end",
        message: {
          role: "assistant",
          provider,
          model: driftedModel,
          api: "openai-completions",
          stopReason: "length",
          content: [{ type: "text", text: "partial drifted reply" }],
          usage: { input: 32_256, output: 1_024, reasoning: 0 },
        },
      });
      knobs.onEvent?.({ type: "agent_settled" });
      const events = await eventsPromise;
      return events.find((event) => event.type === "error")?.data;
    };

    const deps = buildDeps();
    deps.resolvePiNativeProviders = async () => ({
      providers: [{
        id: "pi-drift",
        sourceProviderId: "drift-account",
        name: "Drift",
        baseUrl: "http://a.test",
        api: "openai-completions",
        inheritModels: true,
        models: [
          { id: "small-32k", contextWindow: 32_768, maxTokens: 8_192, api: "openai-completions" },
          { id: "large-128k-1k", contextWindow: 128_000, maxTokens: 1_024, api: "openai-completions" },
        ],
      }],
      env: {},
    });
    knobs.runtimeProvider = "pi-drift";
    knobs.runtimeModel = "small-32k";
    knobs.runtimeContextWindow = 32_768;
    const handle = await new PiAgent(deps).startSession({
      sessionId: "message-only-reconcile-limits-known",
      workingDir: cwd,
      model: "small-32k",
      providerId: "drift-account",
    });
    try {
      const knownError = await collectTurnError(handle, "pi-drift", "large-128k-1k");
      expect(handle.model).toBe("large-128k-1k");
      expect(knownError).toMatchObject({
        reason: "output-limit",
        isTerminal: true,
        outputLimit: { outputTokens: 1_024, reasoningTokens: 0 },
      });
      expect(handle.getUsageSnapshot().contextWindow).toBe(128_000);
    } finally {
      await handle.close();
    }

    knobs.runtimeProvider = "pi-drift";
    knobs.runtimeModel = "small-32k";
    knobs.runtimeContextWindow = 32_768;
    const unknownHandle = await new PiAgent(deps).startSession({
      sessionId: "message-only-reconcile-limits-unknown",
      workingDir: cwd,
      model: "small-32k",
      providerId: "drift-account",
    });
    try {
      const unknownError = await collectTurnError(unknownHandle, "pi-drift", "inherited-unlisted-model");
      expect(unknownHandle.model).toBe("inherited-unlisted-model");
      expect(unknownError).toMatchObject({
        reason: "output-limit",
        isTerminal: true,
        outputLimit: { outputTokens: 1_024, reasoningTokens: 0 },
      });
    } finally {
      await unknownHandle.close();
    }
  });

  it.each(["threshold", "overflow"])(
    "latches a deterministic native %s compaction failure for local rollover",
    async (reason) => {
      const handle = await start();
      settleWithUsage(190_000);
      knobs.onEvent?.({
        type: "compaction_end",
        reason,
        result: null,
        aborted: false,
        errorMessage: "summarization produced empty response",
      });
      expect(handle.getUsageSnapshot().needsRollover).toBe(true);
      expect(knobs.compactCalls).toEqual([]);
      await handle.close();
    },
  );

  it("does not latch manual, aborted, or transient native compaction failures", async () => {
    const cases = [
      {
        reason: "manual",
        aborted: false,
        errorMessage: "summarization produced empty response",
      },
      {
        reason: "threshold",
        aborted: true,
        errorMessage: "summarization produced empty response",
      },
      { reason: "threshold", aborted: false, errorMessage: "gateway 500" },
    ];
    for (const testCase of cases) {
      const handle = await start();
      settleWithUsage(190_000);
      knobs.onEvent?.({ type: "compaction_end", result: null, ...testCase });
      expect(handle.getUsageSnapshot().needsRollover).toBeUndefined();
      await handle.close();
    }
  });

  async function startHeldManualCompact(handle: AgentSessionHandle): Promise<{
    release: () => void;
    compactDone: Promise<unknown>;
  }> {
    let release!: () => void;
    knobs.compactHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const compactDone = handle.compactSession!();
    await vi.waitFor(() => expect(knobs.compactCalls).toHaveLength(1));
    return { release, compactDone };
  }

  it("keeps manual compact serialized before model controls", async () => {
    const handle = await start();
    const { release, compactDone } = await startHeldManualCompact(handle);
    const setModelDone = handle.setModel!("p");
    await Promise.resolve();
    expect(knobs.rpcCalls.some((call) => call.type === "set_model")).toBe(
      false,
    );
    release();
    await Promise.all([compactDone, setModelDone]);
    const types = knobs.rpcCalls.map((call) => call.type);
    expect(types.lastIndexOf("set_model")).toBeGreaterThan(
      types.lastIndexOf("compact"),
    );
    await handle.close();
  });

  it.each([
    [
      "prompt",
      (handle: AgentSessionHandle) =>
        handle.send({
          type: "user",
          content: "hi",
        }),
    ],
    [
      "steer",
      (handle: AgentSessionHandle) =>
        handle.steer!({
          type: "user",
          content: "steer now",
        }),
    ],
  ] as const)(
    "keeps manual compact serialized before %s",
    async (rpcType, run) => {
      const handle = await start();
      const { release, compactDone } = await startHeldManualCompact(handle);
      const controlDone = run(handle);
      await Promise.resolve();
      await Promise.resolve();
      expect(knobs.rpcCalls.some((call) => call.type === rpcType)).toBe(false);
      release();
      await Promise.all([compactDone, controlDone]);
      const types = knobs.rpcCalls.map((call) => call.type);
      expect(types.lastIndexOf(rpcType)).toBeGreaterThan(
        types.lastIndexOf("compact"),
      );
      await handle.close();
    },
  );

  function readLatestPiSettings(): { compaction?: { reserveTokens?: number; modelOverrides?: Record<string, { reserveTokens?: number }> }; skills?: string[]; packages?: Array<{ source: string; skills?: string[] }> } {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const next = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(next);
        else if (entry.name === "settings.json") files.push(next);
      }
    };
    walk(agentHome);
    expect(files.length).toBeGreaterThan(0);
    return JSON.parse(readFileSync(files[files.length - 1]!, "utf8")) as {
      compaction?: { reserveTokens?: number; modelOverrides?: Record<string, { reserveTokens?: number }> };
    };
  }

  it("writes the local override into the native model file and compression reserve", async () => {
    const deps = buildDeps();
    deps.resolveModelContextLimit = (_provider, model) => model === "m" ? 500_000 : null;
    const handle = await new PiAgent(deps).startSession({ sessionId: "budget", workingDir: cwd, model: "m" });
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const next = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(next);
        else if (entry.name === "models.json") files.push(next);
      }
    };
    walk(agentHome);
    const models = files.flatMap((file) => {
      const data = JSON.parse(readFileSync(file, "utf8")) as { providers: Record<string, { models?: Array<{ id: string; contextWindow: number }> }> };
      return Object.values(data.providers).flatMap((provider) => provider.models ?? []);
    });
    expect(models.find((model) => model.id === "m")?.contextWindow).toBe(500_000);
    expect(models.find((model) => model.id === "n")?.contextWindow).toBe(100_000);
    expect(readLatestPiSettings().compaction?.reserveTokens).toBe(125_000);
    await handle.close();
  });

  it("keeps a cross-window router switch hot and reloads live compaction settings before the routed turn", async () => {
    const handle = await start();
    try {
      expect(readLatestPiSettings().compaction?.reserveTokens).toBe(50_000);
      expect(readLatestPiSettings().compaction?.modelOverrides?.["cindy-runtime-router/selected-task"]?.reserveTokens).toBe(50_000);
      expect(knobs.nativeSettings?.compaction?.modelOverrides).toMatchObject({
        'cindy/m': { reserveTokens: 50_000 }, 'cindy/n': { reserveTokens: 25_000 },
        'cindy-runtime-router/selected-task': { reserveTokens: 50_000 },
      });
      expect(await handle.previewModelSwitch!("n")).toMatchObject({ action: "hot" });
      expect(await handle.requiresModelSwitchRebuild?.("n")).toBe(false);
      expect(await handle.requiresModelSwitchRebuild?.("p")).toBe(false);
      await handle.setModel!("n");
      expect(handle.getUsageSnapshot().contextWindow).toBe(100_000);
      expect(readLatestPiSettings().compaction?.modelOverrides?.["cindy-runtime-router/selected-task"]?.reserveTokens).toBe(25_000);
      expect(knobs.nativeSettings?.compaction?.modelOverrides).toMatchObject({
        'cindy-runtime-router/selected-task': { reserveTokens: 50_000 },
      });
      knobs.rpcCalls = [];
      await handle.send(
        { type: "user", content: "Hello" },
        { [MODEL_REQUEST_CONTROL]: async () => ({}) } as never,
      );
      const commands = knobs.rpcCalls.filter((call) => call.type === "prompt").map((call) => call.message);
      expect(commands.indexOf("/cindy-runtime-settings-reload"))
        .toBeLessThan(commands.findIndex((message) => String(message).includes("Hello")));
      expect(knobs.nativeSettings?.compaction?.modelOverrides).toMatchObject({
        'cindy-runtime-router/selected-task': { reserveTokens: 25_000 },
      });
      expect(knobs.rpcCalls.some((call) => call.type === "switch_session")).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it("never depends on the non-official reserve RPC when a task budget changes", async () => {
    const handle = await start();
    knobs.rpcCalls = [];
    await handle.setModel!("n", { contextWindowBudget: 32_000 }).catch(() => undefined);
    expect(knobs.rpcCalls.some((call) => call.type === "set_compaction_reserve_tokens")).toBe(false);
    expect(knobs.rpcCalls.some((call) => call.type === "refresh_models")).toBe(false);
    await handle.close();
  });

  it("treats null and xd gateway provider aliases as the same verified route in previewModelSwitch", async () => {
    const defaultGateway = await new PiAgent(buildDeps()).startSession({
      sessionId: "gw-null",
      workingDir: cwd,
      model: "m",
    });
    try {
      expect(await defaultGateway.previewModelSwitch!("m", { providerId: "xd" })).toMatchObject({
        action: "hot",
        targetContextWindow: 200_000,
        windowVerified: true,
      });
      expect(await defaultGateway.previewModelSwitch!("n", { providerId: "xd" })).toMatchObject({
        action: "hot",
        targetContextWindow: 100_000,
        windowVerified: false,
      });
    } finally {
      await defaultGateway.close();
    }

    const explicitGateway = await new PiAgent(buildDeps()).startSession({
      sessionId: "gw-xd",
      workingDir: cwd,
      model: "m",
      providerId: "xd",
    });
    try {
      expect(await explicitGateway.previewModelSwitch!("m", { providerId: null })).toMatchObject({
        action: "hot",
        targetContextWindow: 200_000,
        windowVerified: true,
      });
    } finally {
      await explicitGateway.close();
    }
  });

  const budgetReserve = (window: number, budget: number): number =>
    Math.ceil(window - budget * 0.75);

  async function startWithBudget(budget: number): Promise<AgentSessionHandle> {
    return new PiAgent(buildDeps()).startSession({
      sessionId: "budgeted",
      workingDir: cwd,
      model: "m",
      contextWindowBudget: budget,
    });
  }

  it("bounds recent history per model when the full working threshold fits inside Pi's default retention", async () => {
    const deps = buildDeps();
    deps.resolveModelContextLimit = (_provider, model) => model === 'm' ? 32_768 : null;
    deps.resolveModelCompactionPct = (_provider, model) => model === 'm' ? 60 : null;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'small-budget', workingDir: cwd, model: 'm',
    });
    try {
      const overrides = readLatestPiSettings().compaction?.modelOverrides;
      expect(overrides?.['cindy/m']).toEqual({ reserveTokens: 180_340, keepRecentTokens: 9_830 });
      expect(overrides?.['cindy/n']).toEqual({ reserveTokens: 25_000 });
      expect(knobs.compactCalls).toHaveLength(0);
    } finally {
      await handle.close();
    }
  });

  it("bounds keepRecentTokens to half the compaction threshold when threshold is between 20k and 40k", async () => {
    const deps = buildDeps();
    deps.resolveModelContextLimit = (_provider, model) => model === 'm' ? 30_000 : null;
    deps.resolveModelCompactionPct = (_provider, model) => model === 'm' ? 90 : null;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'local-30k-budget', workingDir: cwd, model: 'm',
    });
    try {
      const overrides = readLatestPiSettings().compaction?.modelOverrides;
      expect(overrides?.['cindy/m']).toEqual({ reserveTokens: 173_000, keepRecentTokens: 13_500 });
      expect(overrides?.['cindy/n']).toEqual({ reserveTokens: 25_000 });
    } finally {
      await handle.close();
    }
  });

  it("writes the task budget into every selectable model's reserve at startup", async () => {
    const handle = await startWithBudget(50_000);
    try {
      expect(knobs.nativeSettings?.compaction?.modelOverrides).toMatchObject({
        "cindy/m": { reserveTokens: budgetReserve(200_000, 50_000) },
        "cindy/n": { reserveTokens: budgetReserve(100_000, 50_000) },
        "cindy-runtime-router/selected-task": { reserveTokens: budgetReserve(200_000, 50_000) },
      });
      expect(readLatestPiSettings().compaction?.reserveTokens).toBe(budgetReserve(200_000, 50_000));
    } finally {
      await handle.close();
    }
  });

  it("keeps a task-budgeted cross-window switch hot and reloads its routed reserve", async () => {
    const handle = await startWithBudget(50_000);
    try {
      expect(await handle.previewModelSwitch?.("n")).toMatchObject({ action: "hot" });
      expect(await handle.requiresModelSwitchRebuild?.("n")).toBe(false);
      await handle.setModel!("n");
      expect(handle.getUsageSnapshot().contextWindow).toBe(50_000);
      expect(readLatestPiSettings().compaction?.reserveTokens).toBe(budgetReserve(100_000, 50_000));
      expect(readLatestPiSettings().compaction?.modelOverrides?.["cindy-runtime-router/selected-task"]?.reserveTokens)
        .toBe(budgetReserve(100_000, 50_000));
      knobs.rpcCalls = [];
      await handle.send(
        { type: "user", content: "Hello" },
        { [MODEL_REQUEST_CONTROL]: async () => ({}) } as never,
      );
      expect(knobs.nativeSettings?.compaction?.modelOverrides).toMatchObject({
        "cindy-runtime-router/selected-task": { reserveTokens: budgetReserve(100_000, 50_000) },
      });
      expect(knobs.rpcCalls.some((call) => call.type === "switch_session")).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it("persists the verified router reserve before reloading runtime settings", async () => {
    const deps = buildDeps();
    deps.resolvePiNativeProviders = async () => ({
      providers: [{
        id: "pi-native", sourceProviderId: "native-account", name: "Inherited",
        baseUrl: "http://a.test", inheritModels: true, api: "openai-completions",
        models: [{ id: "inherited-model", wireId: "inherited-wire" }],
      }],
      env: {},
    });
    knobs.runtimeProvider = "pi-native";
    knobs.runtimeModel = "inherited-wire";
    knobs.runtimeContextWindow = 200_000;
    const handle = await new PiAgent(deps).startSession({
      sessionId: "inherited-router-reserve",
      workingDir: cwd,
      model: "inherited-model",
      providerId: "native-account",
    });
    try {
      expect(readLatestPiSettings().compaction?.modelOverrides).not.toHaveProperty("pi-native/inherited-wire");
      expect(readLatestPiSettings().compaction?.modelOverrides?.["cindy-runtime-router/selected-task"]?.reserveTokens)
        .toBe(32_000);
      expect(knobs.nativeSettings?.compaction?.modelOverrides).toMatchObject({
        "cindy-runtime-router/selected-task": { reserveTokens: 32_000 },
      });
      knobs.rpcCalls = [];
      await handle.send(
        { type: "user", content: "Hello" },
        { [MODEL_REQUEST_CONTROL]: async () => ({}) } as never,
      );
      expect(readLatestPiSettings().compaction?.reserveTokens).toBe(50_000);
      expect(readLatestPiSettings().compaction?.modelOverrides?.["cindy-runtime-router/selected-task"]?.reserveTokens)
        .toBe(50_000);
      expect(knobs.nativeSettings?.compaction?.modelOverrides).toMatchObject({
        "cindy-runtime-router/selected-task": { reserveTokens: 50_000 },
      });
      const commands = knobs.rpcCalls.filter((call) => call.type === "prompt").map((call) => call.message);
      expect(commands.indexOf("/cindy-runtime-settings-reload"))
        .toBeLessThan(commands.findIndex((message) => String(message).includes("Hello")));
    } finally {
      await handle.close();
    }
  });

  it("keeps a second same-budget switch hot after the post-switch settings write", async () => {
    const handle = await startWithBudget(50_000);
    try {
      await handle.setModel!("p");
      expect(readLatestPiSettings().compaction?.modelOverrides).toMatchObject({
        "cindy/m": { reserveTokens: budgetReserve(200_000, 50_000) },
        "cindy/p": { reserveTokens: budgetReserve(200_000, 50_000) },
      });
      const second = await handle.previewModelSwitch?.("m");
      expect(["hot", "refresh"]).toContain(second?.action);
      await handle.setModel!("m");
      expect(handle.getUsageSnapshot().contextWindow).toBe(50_000);
    } finally {
      await handle.close();
    }
  });

  it("previews a rebuild when the live reserve does not match the required one", async () => {
    const handle = await startWithBudget(50_000);
    try {
      knobs.nativeSettings = {
        ...(knobs.nativeSettings as { compaction?: Record<string, unknown> }),
        compaction: {
          ...(knobs.nativeSettings?.compaction as Record<string, unknown>),
          modelOverrides: { "cindy/n": { reserveTokens: 1 } },
        },
      };
      expect(await handle.previewModelSwitch?.("n")).toMatchObject({
        action: "rebuild",
        reason: expect.stringMatching(/native compaction settings/),
      });
    } finally {
      await handle.close();
    }
  });

  it("previews a rebuild when the task budget changes mid-session", async () => {
    const handle = await startWithBudget(50_000);
    try {
      expect(await handle.previewModelSwitch?.("p")).toMatchObject({ action: expect.any(String) });
      expect(["hot", "refresh"]).toContain((await handle.previewModelSwitch?.("p"))?.action);
      await expect(
        handle.setModel!("p", { contextWindowBudget: 10_000 }),
      ).rejects.toThrow(/native compaction settings/);
      expect(knobs.rpcCalls.some((call) => call.type === "set_model")).toBe(false);
      expect(["hot", "refresh"]).toContain((await handle.previewModelSwitch?.("p"))?.action);
    } finally {
      await handle.close();
    }
  });

  it("rejects an unexpected runtime window rather than claiming an unapplied reserve", async () => {
    const deps = buildDeps();
    deps.runtimeConfig = {
      ...deps.runtimeConfig,
      autoCompactThresholdPct: 90,
      piAutoCompactThresholdPct: 90,
    };
    const handle = await new PiAgent(deps).startSession({
      sessionId: "s1",
      workingDir: cwd,
      model: "m",
    });
    expect(readLatestPiSettings().compaction?.reserveTokens).toBe(20_000);

    knobs.verifiedContextWindows = [1_000_000];
    knobs.setModelReportsContextWindow = false;
    knobs.rpcCalls = [];
    await expect(handle.setModel!("p")).rejects.toThrow(/PI_CATALOG_RELOAD_UNCONFIRMED/);
    expect(readLatestPiSettings().compaction?.reserveTokens).toBe(20_000);
    expect(knobs.rpcCalls.filter((call) => call.type === "switch_session")).toHaveLength(0);
    expect(knobs.rpcCalls.filter((call) => call.type === "set_model")).toHaveLength(1);
    expect(knobs.rpcCalls.filter((call) => call.type === "get_state")).toHaveLength(1);
    expect(knobs.closeCalls).toBe(1);
    await handle.close();
  });

  it("verifies a missing set_model window even when the catalog estimate is unchanged", async () => {
    const deps = buildDeps();
    deps.runtimeConfig = {
      ...deps.runtimeConfig,
      autoCompactThresholdPct: 90,
      piAutoCompactThresholdPct: 90,
    };
    deps.capabilityAdditions = {
      availableModels: deps.capabilityAdditions!.availableModels!.map((model) =>
        model.id === "n" ? { ...model, contextWindow: 200_000 } : model,
      ),
    };
    const handle = await new PiAgent(deps).startSession({
      sessionId: "s1",
      workingDir: cwd,
      model: "m",
    });
    expect(readLatestPiSettings().compaction?.reserveTokens).toBe(20_000);

    knobs.setModelReportsContextWindow = false;
    knobs.rpcCalls = [];
    await expect(handle.setModel!("n")).rejects.toThrow(/PI_CATALOG_RELOAD_UNCONFIRMED/);
    expect(readLatestPiSettings().compaction?.reserveTokens).toBe(20_000);
    expect(knobs.rpcCalls.filter((call) => call.type === "switch_session")).toHaveLength(0);
    expect(knobs.rpcCalls.filter((call) => call.type === "set_model")).toHaveLength(1);
    expect(knobs.rpcCalls.filter((call) => call.type === "get_state")).toHaveLength(1);
    expect(knobs.closeCalls).toBe(1);
    await handle.close();
  });

  it("does not fake a live native reserve change after a window mismatch", async () => {
    const handle = await start();
    knobs.setModelReportsContextWindow = false;
    knobs.verifiedContextWindows = [1_000_000];

    await expect(handle.setModel!("p")).rejects.toThrow(/PI_CATALOG_RELOAD_UNCONFIRMED/);
    expect(readLatestPiSettings().compaction?.reserveTokens).toBe(50_000);
    expect(knobs.closeCalls).toBe(1);
    await handle.close();
  });

  it("terminates the session when native Pi does not confirm the target model", async () => {
    const handle = await start();
    knobs.stateModelOverride = "m";
    await expect(handle.setModel!("p")).rejects.toThrow(/PI_CATALOG_RELOAD_UNCONFIRMED/);
    await handle.close();
  });

  it("applies stable-root user shellPath to a brand-new session (#3643 cross-start)", async () => {
    writeFileSync(
      path.join(agentHome, "settings.json"),
      JSON.stringify({ shellPath: "C:/cygwin64/bin/bash.exe" }, null, 2),
    );
    const handle = await start();
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const next = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(next);
        else if (entry.name === "settings.json") files.push(next);
      }
    };
    walk(path.join(agentHome, "run-tmp"));
    expect(files.length).toBeGreaterThan(0);
    const written = JSON.parse(readFileSync(files[files.length - 1]!, "utf8")) as {
      shellPath?: string;
      transport?: string;
    };
    expect(written.shellPath).toBe("C:/cygwin64/bin/bash.exe");
    expect(written.transport).toBe("sse");
    await handle.close();
  });

  it("preserves user shellPath across settings.json rewrites (#3643)", async () => {
    const handle = await start();
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const next = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(next);
        else if (entry.name === "settings.json") files.push(next);
      }
    };
    walk(agentHome);
    expect(files.length).toBeGreaterThan(0);
    const settingsPath = files[files.length - 1]!;
    const current = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      settingsPath,
      JSON.stringify({ ...current, shellPath: "C:/cygwin64/bin/bash.exe" }, null, 2),
    );
    await handle.setModel!("p");
    const rewritten = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      shellPath?: string;
      compaction?: { reserveTokens?: number };
    };
    expect(rewritten.shellPath).toBe("C:/cygwin64/bin/bash.exe");
    expect(rewritten.compaction?.reserveTokens).toBe(50_000);
    await handle.close();
  });

  it.each(["unchanged", "alias", "physical", "startup"])("keeps frozen Skill exclusions across both settings rewrites (%s)", async (change) => {
    const a = path.join(cwd, "a");
    const b = path.join(cwd, "b");
    const alias = path.join(cwd, "alias");
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(path.join(a, "SKILL.md"), "fixture a");
    writeFileSync(path.join(b, "SKILL.md"), "fixture b");
    symlinkSync(a, alias, process.platform === "win32" ? "junction" : "dir");
    const deps = buildDeps();
    deps.getDisabledSkillPaths = () => [a];
    deps.resolvePiNativePackagePaths = async () => [{ source: cwd, skills: ["**/*"] }];
    deps.resolvePiManagedPackageResources = async () => {
      if (change === "startup") {
        renameSync(a, `${a}-moved`);
        symlinkSync(b, a, process.platform === "win32" ? "junction" : "dir");
      }
      return { extensions: [], skills: [{ name: "alias", path: alias }], promptTemplates: [], packageRoots: [cwd] };
    };
    const handle = await new PiAgent(deps).startSession({ sessionId: "frozen-skills", workingDir: cwd, model: "m" });
    try {
      if (change === "startup") expect(readLatestPiSettings().skills ?? []).not.toContain(`-${a}`);
      else expect(readLatestPiSettings().skills).toContain(`-${alias}`);
      if (change === "alias") {
        unlinkSync(alias);
        symlinkSync(b, alias, process.platform === "win32" ? "junction" : "dir");
      } else if (change === "physical") {
        renameSync(a, `${a}-moved`);
        symlinkSync(b, a, process.platform === "win32" ? "junction" : "dir");
      }
      knobs.setModelReportsContextWindow = false;
      knobs.rpcCalls = [];
      await handle.setModel!("p");
      const rewritten = readLatestPiSettings();
      expect(knobs.rpcCalls.filter((call) => call.type === "switch_session")).toHaveLength(0);
      expect(rewritten.packages?.[0]?.source).toBe(cwd);
      expect(rewritten.skills ?? []).not.toContain(`-${b}`);
      expect(rewritten.packages?.[0]?.skills ?? []).not.toContain("-b");
      if (change === "unchanged") expect(rewritten.skills).toContain(`-${alias}`);
      else expect(rewritten.skills ?? []).not.toContain(`-${alias}`);
      if (change === "physical" || change === "startup") expect(rewritten.skills ?? []).not.toContain(`-${a}`);
    } finally { await handle.close(); }
  });

  it("rejects before switching when the native settings inspection fails", async () => {
    const handle = await start();
    knobs.bridgeAckSuccess = false;
    await expect(handle.setModel!("n")).rejects.toThrow(/could not read the live Pi compaction settings/);
    expect(knobs.rpcCalls.filter((call) => call.type === "set_model")).toHaveLength(0);
    expect(knobs.closeCalls).toBe(0);
    await handle.close();
  });

  it("keeps an older official Pi route untouched when a new reserve requires reloading settings", async () => {
    let addNative = false;
    const deps = buildDeps();
    deps.resolvePiNativeProviders = async () => ({
      providers: addNative ? [{ id: "native-added", name: "Added", baseUrl: "http://a.test",
        api: "openai-completions", models: [{ id: "native-model" }] }] : [],
      env: {},
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: "old-pi-no-partial-refresh", workingDir: cwd, model: "m", providerId: "xd",
    });
    addNative = true;
    knobs.runtimeVersion = '0.85.1';
    knobs.rpcCalls = [];
    expect(await handle.previewModelSwitch?.('n', { providerId: 'xd' })).toMatchObject({ action: 'rebuild' });
    await expect(handle.setModel!("n", { providerId: "xd" })).rejects.toThrow(/load the changed native compaction/);
    expect(knobs.rpcCalls.some(call => call.type === 'set_model' || call.type === 'refresh_models' || call.type === 'set_compaction_reserve_tokens')).toBe(false);
    expect(knobs.closeCalls).toBe(0);
    expect(handle.model).toBe("m");
    await handle.close();
  });

  it("keeps the startup Pi percentage after the live setting changes", async () => {
    const runtimeConfig = {
      endpoint: "http://127.0.0.1:9",
      autoCompactThresholdPct: 75,
      piAutoCompactThresholdPct: 75,
    };
    const handle = await new PiAgent({
      ...buildDeps(),
      runtimeConfig,
    }).startSession({
      sessionId: "s1",
      workingDir: cwd,
      model: "m",
    });
    expect(readLatestPiSettings().compaction?.reserveTokens).toBe(50_000);
    runtimeConfig.piAutoCompactThresholdPct = 50;
    await handle.setModel!("p");
    expect(readLatestPiSettings().compaction?.reserveTokens).toBe(50_000);
    await handle.close();
  });

  it.each([
    { aborted: false, result: null, errorMessage: 'compaction failed', expectedSuccess: false },
    { aborted: true, result: null, errorMessage: undefined, expectedSuccess: false },
    { aborted: false, result: { tokensBefore: 200_000, estimatedTokensAfter: 20_000 }, errorMessage: undefined, expectedSuccess: true },
  ])('publishes compaction_end success=$expectedSuccess to nativeRecoveryObserver (aborted=$aborted)', async ({ aborted, result, errorMessage, expectedSuccess }) => {
    const published: Array<{ engine: string; type: string; data: Record<string, unknown> }> = [];
    const deps = buildDeps();
    deps.nativeRecoveryObserver = () => ({
      publish(engine, type, data) {
        published.push({ engine, type, data });
      },
    });
    const handle = await start(deps);
    try {
      knobs.onEvent?.({ type: 'compaction_end', aborted, result, ...(errorMessage ? { errorMessage } : {}) });
      expect(published).toContainEqual({
        engine: 'pi',
        type: 'compaction_end',
        data: { aborted, success: expectedSuccess },
      });
    } finally {
      await handle.close();
    }
  });

  it.each(['block', 'error'] as const)('reports %s rejections from model request control over the bridge', async (kind) => {
    const handle = await start();
    try {
      await handle.send(
        { type: 'user', content: 'Hello' },
        {
          [MODEL_REQUEST_CONTROL]: async () => {
            if (kind === 'block') {
              throw Object.assign(new Error('private block reason'), { action: 'block' });
            }
            throw new Error('private failure');
          },
        },
      );
      knobs.sentMessages = [];
      knobs.onEvent?.({
        type: 'extension_ui_request',
        method: 'input',
        id: 'mrc-1',
        title: 'cindy:model-request-control',
        placeholder: JSON.stringify({ phase: 'payload', provider: 'cindy', model: 'm' }),
      });
      await vi.waitFor(() => {
        expect(knobs.sentMessages.some((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-1')).toBe(true);
      });
      const response = knobs.sentMessages.find((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-1');
      expect(JSON.parse(String(response?.value))).toEqual(
        kind === 'block'
          ? { blocked: true, error: 'Model request blocked by task plugin' }
          : { error: 'Model request control failed' },
      );
    } finally {
      await handle.close();
    }
  });

  it('settles a fresh blocked payload as failed with the generic control error', async () => {
    const handle = await start();
    try {
      const done = (async () => { for await (const event of handle.events()) {
        if (event.type === 'done') return event as { type: string; data?: { status?: string } };
      } })();
      await handle.send(
        { type: 'user', content: 'Turn' },
        {
          [MODEL_REQUEST_CONTROL]: async () => {
            throw Object.assign(new Error('private block reason'), { action: 'block' });
          },
        },
      );
      knobs.onEvent?.({ type: 'agent_start' });
      knobs.onEvent?.({
        type: 'extension_ui_request',
        method: 'input',
        id: 'mrc-blocked',
        title: 'cindy:model-request-control',
        placeholder: JSON.stringify({ phase: 'payload', provider: 'cindy', model: 'm', request: { max_tokens: 1_000 } }),
      });
      await vi.waitFor(() => {
        expect(knobs.sentMessages.some((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-blocked')).toBe(true);
      });
      const blockedResponse = knobs.sentMessages.find((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-blocked');
      expect(JSON.parse(String(blockedResponse?.value))).toEqual({
        blocked: true,
        error: 'Model request blocked by task plugin',
      });
      knobs.onEvent?.({ type: 'agent_settled' });
      const settled = await done;
      expect(settled?.data).toMatchObject({ status: 'failed' });
      expect(JSON.stringify(knobs.sentMessages)).not.toContain('private block reason');
    } finally {
      await handle.close();
    }
  });

  it('keeps a concurrent host stop classified as cancelled even when the payload control blocks', async () => {
    const handle = await start();
    try {
      const done = (async () => { for await (const event of handle.events()) {
        if (event.type === 'done') return event as { type: string; data?: { status?: string } };
      } })();
      await handle.send(
        { type: 'user', content: 'Concurrent stop' },
        {
          [MODEL_REQUEST_CONTROL]: async () => {
            await handle.abort();
            throw Object.assign(new Error('blocked after stop'), { action: 'block' });
          },
        },
      );
      knobs.onEvent?.({ type: 'agent_start' });
      knobs.onEvent?.({
        type: 'extension_ui_request',
        method: 'input',
        id: 'mrc-stop-blocked',
        title: 'cindy:model-request-control',
        placeholder: JSON.stringify({ phase: 'payload', provider: 'cindy', model: 'm', request: { max_tokens: 1_000 } }),
      });
      await vi.waitFor(() => {
        expect(knobs.sentMessages.some((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-stop-blocked')).toBe(true);
      });
      const blockedResponse = knobs.sentMessages.find((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-stop-blocked');
      expect(JSON.parse(String(blockedResponse?.value))).toEqual({
        blocked: true,
        error: 'Model request blocked by task plugin',
      });
      knobs.onEvent?.({ type: 'agent_settled' });
      const settled = await done;
      expect(settled?.data).toMatchObject({ status: 'cancelled' });
      expect(JSON.stringify(knobs.sentMessages)).not.toContain('blocked after stop');
    } finally {
      await handle.close();
    }
  });

  it('classifies a payload block as failed when a cache-recovery resend made the pending identity ambiguous', async () => {
    const handle = await start();
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const draining = (async () => {
      for await (const event of handle.events()) {
        events.push(event as { type: string; data?: Record<string, unknown> });
        if (event.type === 'done') break;
      }
    })();
    try {
      let payloadControls = 0;
      await handle.send(
        { type: 'user', content: 'Resend' },
        {
          [MODEL_REQUEST_CONTROL]: async ({ phase, request }) => {
            if (phase === 'select') return {};
            payloadControls += 1;
            if (payloadControls === 1) return { request };
            throw Object.assign(new Error('blocked after resend'), { action: 'block' });
          },
        },
      );
      knobs.onEvent?.({ type: 'agent_start' });
      const payloadControl = (id: string) => ({
        type: 'extension_ui_request',
        method: 'input',
        id,
        title: 'cindy:model-request-control',
        placeholder: JSON.stringify({ phase: 'payload', provider: 'cindy', model: 'm', request: { max_tokens: 1_000 } }),
      });
      knobs.onEvent?.(payloadControl('mrc-resent-first'));
      await vi.waitFor(() => {
        expect(knobs.sentMessages.some((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-resent-first')).toBe(true);
      });
      knobs.onEvent?.(payloadControl('mrc-resent-second'));
      await vi.waitFor(() => {
        expect(knobs.sentMessages.some((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-resent-second')).toBe(true);
      });
      const blockedResponse = knobs.sentMessages.find((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-resent-second');
      expect(JSON.parse(String(blockedResponse?.value))).toEqual({
        blocked: true,
        error: 'Model request blocked by task plugin',
      });
      knobs.onEvent?.({ type: 'agent_settled' });
      await draining;
      expect(events.find((event) => event.type === 'done')?.data).toMatchObject({ status: 'failed' });
      expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
        message: 'Model request blocked by task plugin',
      });
      expect(JSON.stringify(knobs.sentMessages)).not.toContain('blocked after resend');
    } finally {
      await handle.close();
    }
  });

  it('ignores stale blocked control rejections after a newer turn installs its own control and payload limits', async () => {
    const handle = await start();
    try {
      let rejectStale!: (reason: Error) => void;
      await handle.send(
        { type: 'user', content: 'Turn 1' },
        {
          [MODEL_REQUEST_CONTROL]: () => new Promise((_, reject) => {
            rejectStale = reject;
          }),
        },
      );
      knobs.sentMessages = [];
      knobs.onEvent?.({
        type: 'extension_ui_request',
        method: 'input',
        id: 'mrc-stale',
        title: 'cindy:model-request-control',
        placeholder: JSON.stringify({ phase: 'select', provider: 'cindy', model: 'm' }),
      });
      await vi.waitFor(() => expect(rejectStale).toBeTypeOf('function'));

      await handle.send(
        { type: 'user', content: 'Turn 2' },
        {
          [MODEL_REQUEST_CONTROL]: async ({ request }) => ({ request }),
        },
      );
      knobs.onEvent?.({ type: 'agent_start' });
      knobs.onEvent?.({
        type: 'extension_ui_request',
        method: 'input',
        id: 'mrc-fresh',
        title: 'cindy:model-request-control',
        placeholder: JSON.stringify({
          phase: 'payload',
          provider: 'cindy',
          model: 'm',
          request: { max_tokens: 1_000 },
        }),
      });
      await vi.waitFor(() => {
        expect(knobs.sentMessages.some((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-fresh')).toBe(true);
      });

      rejectStale(Object.assign(new Error('stale block'), { action: 'block' }));
      await vi.waitFor(() => {
        expect(knobs.sentMessages.some((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-stale')).toBe(true);
      });
      const staleResponse = knobs.sentMessages.find((msg) => msg.type === 'extension_ui_response' && msg.id === 'mrc-stale');
      expect(JSON.parse(String(staleResponse?.value))).toEqual({ error: 'Model request control failed' });

      knobs.onEvent?.({
        type: 'message_start',
        message: { role: 'assistant', provider: 'cindy', model: 'm', api: 'openai-completions' },
      });
      knobs.onEvent?.({
        type: 'message_end',
        message: {
          role: 'assistant',
          provider: 'cindy',
          model: 'm',
          api: 'openai-completions',
          stopReason: 'length',
          content: [],
          usage: { input: 199_000, output: 1_000, reasoning: 0 },
        },
      });
      knobs.onEvent?.({ type: 'agent_settled' });
      const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
      for await (const event of handle.events()) {
        events.push(event as { type: string; data?: Record<string, unknown> });
        if (event.type === 'done') break;
      }
      expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
        reason: 'output-limit',
        outputLimit: { outputTokens: 1_000, reasoningTokens: 0 },
      });
    } finally {
      await handle.close();
    }
  });
});

describe('Pi context text diagnostics', () => {
  it('counts effective sections and tools once after updates and removals', () => {
    const tool = { name: 'read', description: 'read', parameters: {} };
    const messages = [
      { role: 'system', content: '', sections: { skills: 'discard', project_context: 'discard', addendum: '<addendum>host\n\nuser</addendum>' }, toolsAdded: [tool, { ...tool, name: 'gone' }] },
      { role: 'system', content: '', sections: { skills: 'abcd', project_context: null }, toolsRemoved: [{ name: 'gone' }], toolsAdded: [{ ...tool, description: 'updated' }] },
      { role: 'user', content: [{ type: 'text', text: '你好' }, { type: 'image', data: 'a'.repeat(10000) }] },
    ];
    const coverage = estimatePiContextCoverage(messages, [{ source: 'host', text: 'host' }, { source: 'user', text: 'user' }]);
    const result = estimatePiContext(messages, [{ source: 'host', text: 'host' }, { source: 'user', text: 'user' }]);
    expect(coverage?.coversAllMessageContent).toBe(false);
    expect(result).toEqual(coverage?.estimate);
    expect(result?.items).toEqual(expect.arrayContaining([
      { source: 'host', tokens: 1 }, { source: 'user', tokens: 1 },
      { source: 'skills', tokens: 1 }, { source: 'messages', tokens: 2 },
    ]));
    expect(result?.items.some(item => item.source === 'project' || item.source === 'other')).toBe(false);
    const onlyCurrentTool = estimatePiContext([{ role: 'system', toolsAdded: [{ ...tool, description: 'updated' }] }], []);
    expect(result?.items.find(item => item.source === 'tools')).toEqual(onlyCurrentTool?.items[0]);
  });

  it('tracks omitted tool output without dropping the text diagnostics', () => {
    const history = [
      { role: 'system', sections: { preamble: 'abcd' } },
      { role: 'compactionSummary', summary: '摘要' },
      { role: 'user', content: 'test' },
      { role: 'assistant', content: [{ type: 'toolCall', name: 'read', arguments: {} }] },
    ];
    const text = { type: 'text', text: 'done' };
    const complete = estimatePiContextCoverage([...history, { role: 'toolResult', content: [text] }], []);
    expect(complete?.coversAllMessageContent).toBe(true);
    for (const omitted of [{ type: 'image', data: 'a' }, { type: 'unknown' }]) {
      const partial = estimatePiContextCoverage([...history, { role: 'toolResult', content: [text, omitted] }], []);
      expect(partial?.coversAllMessageContent).toBe(false);
      expect(partial?.estimate.items).toEqual(complete?.estimate.items);
    }
    expect(estimatePiContextCoverage([...history, { role: 'bashExecution', output: 'unmeasured' }], [])?.coversAllMessageContent).toBe(false);
  });

  it('reports no breakdown without a native system snapshot and keeps checkpoint summaries', () => {
    expect(estimatePiContext([{ role: 'user', content: 'history' }], [])).toBeUndefined();
    expect(estimatePiContext(undefined, [])).toBeUndefined();
    expect(estimatePiContext([
      { role: 'system', sections: { preamble: 'abcd' } },
      { role: 'compactionSummary', summary: '摘要' },
    ], [])?.items).toEqual([{ source: 'native', tokens: 1 }, { source: 'messages', tokens: 2 }]);
  });
});
