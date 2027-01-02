import ts from "typescript";
import { createHash } from "node:crypto";
import {
  promises as fs,
  mkdirSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });

import { CINDY_BRIDGE_EXTENSION_SOURCE } from "../cindy-bridge-source.js";
import { CINDY_SUBAGENT_EXTENSION_SOURCE } from "../cindy-subagent-source.js";
import { piCacheRouteKey } from '../cache-compatibility.js';
import * as piSubagentRuns from '../pi-subagent-runs.js';
import { Session } from "../../../session.js";

const captured = vi.hoisted(() => ({
  args: [] as string[],
  spawnBinaryPath: undefined as string | undefined,
  env: {} as Record<string, string | undefined>,
  requests: [] as Array<Record<string, unknown>>,
  responses: [] as Array<Record<string, unknown>>,
  onEvent: undefined as undefined | ((event: Record<string, unknown>) => void),
  requestOptions: [] as Array<
    | {
        timeoutMs?: number;
        refreshTimeoutOnEvent?: (event: { type: string }) => boolean;
      }
    | undefined
  >,
  closes: 0,
  closeError: undefined as Error | undefined,
  onExit: undefined as
    | undefined
    | ((info: {
        code: number | null;
        signal: NodeJS.Signals | null;
      }) => void),
  initialProvider: undefined as string | undefined,
  initialModel: undefined as string | undefined,
  runtimeProvider: undefined as string | undefined,
  runtimeModel: undefined as string | undefined,
  switchSessionProvider: undefined as string | undefined,
  switchSessionModel: undefined as string | undefined,
  remoteModels: new Map<string, string>(),
  refreshAckMode: 'ok' as 'ok' | 'invalid',
  hasRefreshCommand: true,
  failThinkingLevel: null as null | 'reject' | 'throw',
  requestHandler: undefined as
    | undefined
    | ((command: Record<string, unknown>) => Promise<{
        success: boolean;
        command?: unknown;
        data?: unknown;
        error?: string;
      }>),
}));

vi.mock("../transport.js", () => ({
  createPiStdioTransport: (opts: {
    binaryPath: string;
    args: string[];
    env: Record<string, string | undefined>;
    onProcessSpawned?: (pid: number) => void | (() => void);
  }) => {
    captured.spawnBinaryPath = opts.binaryPath;
    captured.args = [...opts.args];
    captured.env = { ...(opts.env ?? {}) };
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

vi.mock("../rpc-client.js", () => {
  class PiRpcRequestTimeoutError extends Error {
    readonly code = "PI_RPC_TIMEOUT";
    constructor(
      readonly commandType: string,
      readonly timeoutMs: number,
    ) {
      super(`pi rpc timeout after ${timeoutMs}ms: ${commandType}`);
      this.name = "PiRpcRequestTimeoutError";
    }
  }
  return {
    PI_RPC_OVERSIZED_FRAME_ERROR: 'RPC response exceeded 16 MiB and was discarded.',
    PiRpcRequestTimeoutError,
    PiRpcProcess: class {
      isClosed = false;
      private nativeSettings: Record<string, unknown> | undefined;
      constructor(opts: {
        onEvent: (event: Record<string, unknown>) => void;
        onExit: (info: {
          code: number | null;
          signal: NodeJS.Signals | null;
        }) => void;
      }) {
        captured.onExit = opts.onExit;
        captured.onEvent = opts.onEvent;
      }
      async request(
        command: Record<string, unknown>,
        options?: {
          timeoutMs?: number;
          refreshTimeoutOnEvent?: (event: { type: string }) => boolean;
        },
      ) {
        captured.requests.push(command);
        captured.requestOptions.push(options);
        const argValue = (flag: string): string | undefined => {
          const index = captured.args.indexOf(flag);
          return index >= 0 ? captured.args[index + 1] : undefined;
        };
        captured.initialProvider ??= argValue("--provider");
        captured.initialModel ??= argValue("--model");
        captured.runtimeProvider ??= captured.initialProvider;
        captured.runtimeModel ??= captured.initialModel;
        if (!this.nativeSettings) {
          const file = path.join(String(captured.env.PI_CODING_AGENT_DIR), 'settings.json');
          const remote = captured.remoteModels.get(file)
            ?? [...captured.remoteModels].find(([name]) => name.endsWith('/settings.json'))?.[1];
          this.nativeSettings = JSON.parse(remote ?? (existsSync(file) ? readFileSync(file, 'utf8') : '{}'));
        }
        if (command.type === 'refresh_models' || command.type === 'set_compaction_reserve_tokens') {
          return { success: false, error: `Unknown command: ${command.type}` };
        }
        if (command.type === 'set_thinking_level' && captured.failThinkingLevel === 'reject') {
          return { success: false, error: 'mock reject' };
        }
        if (command.type === 'set_thinking_level' && captured.failThinkingLevel === 'throw') {
          throw new Error('mock rpc timeout');
        }
        const response = captured.requestHandler
          ? await captured.requestHandler(command)
          : command.type === "get_state"
            ? {
                success: true,
                data: {
                  sessionFile: "/mock/s.jsonl",
                  model: { contextWindow: 200_000 },
                },
              }
            : { success: true, data: {} };
        if (response.success && command.type === "prompt" &&
            typeof command.message === "string" && command.message.startsWith("/cindy-native-provider-refresh ")) {
          const nonce = command.message.split(" ")[1];
          captured.onEvent?.({ type: "extension_ui_request", method: "input",
            title: "cindy:provider-refresh", id: "refresh-input", placeholder: JSON.stringify({ nonce }) });
          const snapshot = JSON.parse(String(captured.responses.findLast((response) => response.id === 'refresh-input')?.value ?? '{}'));
          captured.onEvent?.({ type: "extension_ui_request", method: "input",
            title: "cindy:provider-refresh-ack", id: "refresh-ack",
            placeholder: JSON.stringify(captured.refreshAckMode === 'invalid' && snapshot.operation === 'refresh'
              ? { nonce, ok: false, code: 'INVALID_PAYLOAD' } : { nonce, ok: true,
                runtimeSettings: { version: '1.0.0', compaction: this.nativeSettings?.compaction ?? {} } }) });
        }
        if (response.success && command.type === "get_available_models" &&
            !Array.isArray((response.data as { models?: unknown } | undefined)?.models)) {
          const modelFile = path.join(String(captured.env.PI_CODING_AGENT_DIR), "models.json");
          const remoteModelContent = captured.remoteModels.get(modelFile)
            ?? [...captured.remoteModels].find(([file]) => file.endsWith("/models.json"))?.[1];
          const configured = JSON.parse(remoteModelContent
            ?? readFileSync(modelFile, "utf8")) as {
            providers: Record<string, { models?: Array<{ id: string }> }>;
          };
          return { success: true, data: { aborted: false, errors: {}, models:
            Object.entries(configured.providers).flatMap(([provider, spec]) =>
              (spec.models ?? []).map((model) => ({ provider, id: model.id }))) } };
        }
        if (response.success && command.type === "get_commands" &&
            !Array.isArray((response.data as { commands?: unknown } | undefined)?.commands)) {
          return { type: 'response', command: 'get_commands', success: true,
            data: { commands: captured.hasRefreshCommand
              ? [
                  { name: 'cindy-native-provider-refresh', source: 'extension',
                    sourceInfo: { path: path.join(String(captured.env.PI_CODING_AGENT_DIR),
                      'extensions', 'cindy-native-provider-refresh.ts') } },
                  { name: 'cindy-runtime-settings-reload', source: 'extension',
                    sourceInfo: { path: path.join(String(captured.env.PI_CODING_AGENT_DIR),
                      'extensions', 'cindy-native-provider-refresh.ts') } },
                ] : [] } };
        }
        if (response.success && command.type === "prompt"
            && command.message === "/cindy-runtime-settings-reload") {
          const file = path.join(String(captured.env.PI_CODING_AGENT_DIR), 'settings.json');
          const remote = captured.remoteModels.get(file)
            ?? [...captured.remoteModels].find(([name]) => name.endsWith('/settings.json'))?.[1];
          this.nativeSettings = JSON.parse(remote ?? readFileSync(file, 'utf8'));
        }
        if (response.success && command.type === "set_model") {
          captured.runtimeProvider = String(command.provider);
          captured.runtimeModel = String(command.modelId);
        } else if (response.success && command.type === "switch_session") {
          captured.runtimeProvider = captured.switchSessionProvider ?? captured.initialProvider;
          captured.runtimeModel = captured.switchSessionModel ?? captured.initialModel;
        }
        if (response.success && command.type === "get_state") {
          const data = (response.data ?? {}) as Record<string, unknown>;
          const model =
            data.model && typeof data.model === "object"
              ? (data.model as Record<string, unknown>)
              : {};
          return {
            ...response,
            data: {
              ...data,
              model: {
                ...model,
                provider: captured.runtimeProvider,
                id: captured.runtimeModel,
              },
            },
          };
        }
        return response;
      }
      send(command: Record<string, unknown>): void { captured.responses.push(command); }
      async close(): Promise<void> {
        this.isClosed = true;
        captured.closes += 1;
        if (captured.closeError) throw captured.closeError;
      }
    },
  };
});

import { PiAgent, pickSupportedEffort } from "../index.js";
import { PiRpcRequestTimeoutError } from "../rpc-client.js";
import {
  PiNativeProviderProxyNotReadyError,
  PiByomRouteAbsentError,
  PiByomModelAbsentError,
  MAIN_OWNED_SEND_CONTEXT,
  type AgentDeps,
  type PiNativeProvidersResult,
} from "../../base-agent.js";
import type { ModelDescriptor } from "../../../types/capabilities.js";
import type { Logger } from "../../../interfaces/logger.js";
import { NATIVE_SUBSCRIPTION_ACCOUNT, type NativeSubscriptionAccount } from '../../../interfaces/auth-adapter.js';

const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => noopLogger,
};

function testSubagentRunnerHost() {
  const handle = {
    pid: 4321,
    killed: false,
    once(
      event: "spawn" | "error" | "exit" | "close",
      listener: (...args: unknown[]) => void,
    ) {
      if (event === "spawn") queueMicrotask(listener);
      return handle;
    },
    kill: () => true,
  };
  return handle as never;
}

describe("Pi provider-aware model routing", () => {
  let agentHome = "";
  const openSessions = new Set<Awaited<ReturnType<PiAgent['startSession']>>>();
  let restoreStartSession = () => {};

  const runtimeFileOf = (prefix: string, sessionId: string): string => {
    const dir = path.join(agentHome, "runtime");
    const name = readdirSync(dir).find((f) =>
      f.startsWith(prefix + "-" + sessionId + "-"),
    );
    if (!name)
      throw new Error(
        "runtime file not found: " + prefix + "-" + sessionId + "-*",
      );
    return path.join(dir, name);
  };
  let cwd = "";

  beforeEach(() => {
    captured.args = [];
    captured.spawnBinaryPath = undefined;
    captured.requests = [];
    captured.responses = [];
    captured.onEvent = undefined;
    captured.requestOptions = [];
    captured.closes = 0;
    captured.closeError = undefined;
    captured.onExit = undefined;
    captured.initialProvider = undefined;
    captured.initialModel = undefined;
    captured.runtimeProvider = undefined;
    captured.runtimeModel = undefined;
    captured.switchSessionProvider = undefined;
    captured.switchSessionModel = undefined;
    captured.remoteModels.clear();
    captured.refreshAckMode = 'ok';
    captured.hasRefreshCommand = true;
    captured.failThinkingLevel = null;
    captured.requestHandler = undefined;
    agentHome = mkdtempSync(path.join(tmpdir(), "pi-provider-home-"));
    cwd = mkdtempSync(path.join(tmpdir(), "pi-provider-cwd-"));
    const startSession = PiAgent.prototype.startSession;
    const spy = vi.spyOn(PiAgent.prototype, 'startSession').mockImplementation(async function(this: PiAgent, options) {
      const handle = await startSession.call(this, options);
      const close = handle.close.bind(handle);
      openSessions.add(handle);
      handle.close = async (closeOptions) => {
        openSessions.delete(handle);
        await close(closeOptions);
      };
      return handle;
    });
    restoreStartSession = () => { spy.mockRestore(); };
  });

  afterEach(async () => {
    try {
      await Promise.all([...openSessions].map((handle) => handle.close()));
    } finally {
      openSessions.clear();
      restoreStartSession();
      rmSync(agentHome, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('rejects a missing model on the selected native source for new and existing tasks', async () => {
    const models = [{ id: 'gpt-6-sol', wireId: 'gpt-6-sol' }];
    const agent = new PiAgent({
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => ({
        providers: [{
          id: 'openai-codex', sourceProviderId: 'openai', name: 'OpenAI',
          baseUrl: 'http://127.0.0.1:9', api: 'openai-codex-responses',
          models,
        }],
        env: {},
      }),
    });
    const options = { workingDir: cwd, model: 'chatgpt/gpt-6.2-sol', providerId: 'openai' };

    await expect(agent.startSession({ ...options, isNewMakerTask: async () => true }))
      .rejects.toThrow("Model 'chatgpt/gpt-6.2-sol' is unavailable in the current Pi catalog.");
    expect(captured.spawnBinaryPath).toBeUndefined();

    await expect(agent.startSession({ ...options, isNewMakerTask: async () => false }))
      .rejects.toThrow("Model 'chatgpt/gpt-6.2-sol' is unavailable in the current Pi catalog.");
    expect(captured.spawnBinaryPath).toBeUndefined();

    models.push({ id: options.model, wireId: 'gpt-6.2-sol' });
    const restored = await agent.startSession({ ...options, isNewMakerTask: async () => false });
    expect(captured.initialProvider).toBe('openai-codex');
    expect(captured.initialModel).toBe('gpt-6.2-sol');
    await restored.close();
  });

  describe('cold subscription routing', () => {
    const model = 'chatgpt/gpt-6.2-sol';
    function coldAgent(route: 'missing' | 'absent' | 'failed' | 'retained' | 'alias') {
      return new PiAgent({
        auth: {
          getState: async () => ({ authenticated: true }),
          triggerLogin: async () => ({ authenticated: true }),
          logout: async () => {},
          getAuthEnv: async () => ({}),
        },
        runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
        binaryPath: path.join(agentHome, 'pi'),
        logger: noopLogger,
        resolvePiAgentHome: () => agentHome,
        capabilityAdditions: { availableModels: [] },
        resolvePiRuntimeModels: () => [],
        resolvePiRuntimeModelDescriptor: () => route === 'retained' ? {
          id: model, displayName: 'Retained', contextWindow: 200_000, efforts: ['low'], defaultEffort: 'low',
        } : null,
        resolvePiGatewayModelApi: () => 'openai-responses',
        resolvePiNativeProviders: async () => {
          if (route === 'failed') throw new Error('catalog read failed');
          return {
            providers: route === 'missing' || route === 'alias' ? [{
              id: 'openai-codex', sourceProviderId: 'openai', name: 'OpenAI',
              baseUrl: 'http://127.0.0.1:9', api: 'openai-codex-responses',
              models: [{ id: 'native-sol' }],
              modelIdAliases: route === 'alias' ? { [model]: 'native-sol' } : undefined,
            }] : [],
            env: {},
          };
        },
      });
    }

    function savedTask(resume: boolean) {
      const resumeSessionId = resume ? path.join(agentHome, 'saved.jsonl') : undefined;
      if (resumeSessionId) writeFileSync(resumeSessionId, '{"type":"session","id":"saved"}\n');
      return { workingDir: cwd, model, resumeSessionId, isNewMakerTask: async () => false };
    }

    it.each([
      ['missing', undefined, false], ['missing', undefined, true],
      ['absent', 'openai', false], ['absent', 'openai', true],
    ] as const)('prompts before spawn for %s (source %s, resume %s)', async (route, providerId, resume) => {
      await expect(coldAgent(route).startSession({ ...savedTask(resume), providerId }))
        .rejects.toThrow("Choose a different model for this task.");
      expect(captured.spawnBinaryPath).toBeUndefined();
    });

    it('keeps the explicit native-source rejection on resume', async () => {
      await expect(coldAgent('missing').startSession({ ...savedTask(true), providerId: 'openai' }))
        .rejects.toMatchObject({ message: `Model '${model}' is unavailable in the current Pi catalog.` });
      expect(captured.spawnBinaryPath).toBeUndefined();
    });

    it('keeps explicit gateway selection separate from an unstored source', async () => {
      await expect(coldAgent('absent').startSession({ ...savedTask(true), providerId: null }))
        .rejects.toThrow('[PI_GATEWAY_PROTOCOL_UNAVAILABLE]');
      expect(captured.spawnBinaryPath).toBeUndefined();
    });

    it.each([
      ['alias', undefined], ['retained', 'openai'], ['failed', undefined], ['failed', 'openai'],
    ] as const)('preserves %s routing on resume (source %s)', async (route, providerId) => {
      const task = { ...savedTask(true), providerId };
      const handle = await coldAgent(route).startSession(task);
      expect(captured.requests).toContainEqual({ type: 'switch_session', sessionPath: task.resumeSessionId });
      expect(captured.initialProvider).toBe(route === 'alias' ? 'openai-codex' : 'cindy');
      expect(captured.initialModel).toBe(route === 'alias' ? 'native-sol' : model);
      await handle.close();
    });
  });

  it('projects the upgraded subscription model into the next Pi launch', async () => {
    const oldModel = 'gpt-6.1-sol';
    const newModel = 'gpt-6.2-sol';
    const oldBinary = path.join(agentHome, 'pi-1.5.2');
    const newBinary = path.join(agentHome, 'pi-1.7.0');
    let activeBinary = oldBinary;
    const deps = byomDeps(async ({ runtimeBinaryPath }) => ({
      providers: [{
        id: 'openai-codex', sourceProviderId: 'openai', name: 'ChatGPT',
        baseUrl: 'http://127.0.0.1:9', inheritModels: true,
        models: (runtimeBinaryPath === newBinary ? [oldModel, newModel] : [oldModel]).map(id => ({
          id: `chatgpt/${id}`, wireId: id, api: 'openai-codex-responses' as const,
        })),
      }], env: {},
    }));
    const agent = new PiAgent({ ...deps, get binaryPath() { return activeBinary; } });
    for (const [binary, model, expectedModels] of [
      [oldBinary, oldModel, [oldModel]], [newBinary, newModel, [oldModel, newModel]],
    ] as const) {
      activeBinary = binary;
      const session = await agent.startSession({
        sessionId: 'managed-upgrade', workingDir: cwd, providerId: 'openai', model: `chatgpt/${model}`,
      });
      try {
        const config = JSON.parse(readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR!, 'models.json'), 'utf8'));
        expect(config.providers['openai-codex'].models.map((entry: { id: string }) => entry.id)).toEqual(expectedModels);
        expect(captured.spawnBinaryPath).toBe(binary);
        expect(captured.args[captured.args.indexOf('--provider') + 1]).toBe('openai-codex');
        expect(captured.args[captured.args.indexOf('--model') + 1]).toBe(model);
      } finally { await session.close(); }
    }
  });

  it('binds the selected subscription account to the root and same-provider child proxy tokens', async () => {
    const account: NativeSubscriptionAccount = { id: 'fixture-b', configDir: '/fixture/.codex-b',
      assertCurrent: () => {}, readState: async () => ({ authenticated: true }) };
    const state = vi.fn(async (options) => {
      expect(options.nativeSubscriptionAccount).toBe(account);
      return account.readState();
    });
    const release = vi.fn();
    const register = vi.fn(() => release);
    const agent = new PiAgent({
      auth: { getState: state, triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {}, getAuthEnv: async () => ({}) },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' }, binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger, resolvePiAgentHome: () => agentHome, registerPiProxySession: register,
      resolvePiNativeProviders: async () => ({ providers: [{ id: 'openai-codex', sourceProviderId: 'openai',
        name: 'OpenAI', baseUrl: 'http://127.0.0.1:9', api: 'openai-codex-responses' as const,
        headers: { 'x-cindy-pi-session-id': '$CINDY_PI_SESSION_ID', 'x-cindy-pi-session-token': '$CINDY_PI_SESSION_TOKEN' },
        models: [{ id: 'chatgpt/gpt-6-astra' }] }], env: {} }),
    });
    const handle = await agent.startSession({ sessionId: 'selected-profile', workingDir: cwd,
      model: 'chatgpt/gpt-6-astra', providerId: 'openai', [NATIVE_SUBSCRIPTION_ACCOUNT]: account });
    try {
      expect(state).toHaveBeenCalledTimes(1);
      const registrations = register.mock.calls as unknown as [string, string, () => string, { nativeSubscriptionAccount?: NativeSubscriptionAccount }][];
      expect(registrations.length).toBeGreaterThanOrEqual(2);
      expect(registrations.every(call => call[3].nativeSubscriptionAccount === account)).toBe(true);
      expect(new Set(registrations.map(call => call[1])).size).toBe(registrations.length);
    } finally { await handle.close(); }
    expect(release).toHaveBeenCalledTimes(register.mock.calls.length);
  });

  it("keeps the Pi extension transpile cache off the system temp dir", async () => {
    const agent = new PiAgent({
      auth: { getState: async () => ({ authenticated: true, authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' }, binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger, resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => ({ providers: [{ id: 'relay', name: 'Relay',
        baseUrl: 'https://relay.example/v1', api: 'openai-responses' as const,
        models: [{ id: 'private-sol', supportsFastMode: true }, { id: 'no-fast' }] }], env: {} }),
    });
    const handle = await agent.startSession({ sessionId: 'jiti-cache-off-temp', workingDir: cwd,
      permissionMode: 'bypassPermissions', model: 'private-sol', providerId: 'relay' });
    try {
      expect(captured.env.JITI_FS_CACHE).toBe('0');
    } finally { await handle.close(); }
  });

  it("keeps native Fast in the host even when a Full Access shell can rewrite old preference files", async () => {
    let fast = false;
    const agent = new PiAgent({
      auth: { getState: async () => ({ authenticated: true, authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' }, binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger, resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => ({ providers: [{ id: 'relay', name: 'Relay',
        baseUrl: 'https://relay.example/v1', api: 'openai-responses' as const,
        models: [{ id: 'private-sol', supportsFastMode: true }, { id: 'no-fast' }] }], env: {} }),
    });
    const handle = await agent.startSession({ sessionId: 'native-fast', workingDir: cwd,
      permissionMode: 'bypassPermissions', model: 'private-sol', providerId: 'relay',
      getPriceVariant: () => fast ? 'priority' : 'standard' });
    expect(captured.env.CINDY_PI_MODEL_REQUEST_PREFS_FILE).toBeUndefined();
    expect(readdirSync(path.join(agentHome, 'runtime')).some(name => name.startsWith('request-prefs-'))).toBe(false);
    const file = path.join(agentHome, 'runtime', 'request-prefs-attacker.json');
    writeFileSync(file, JSON.stringify({ fast: true, models: [{ provider: 'relay', id: 'private-sol' }] }));
    const source = CINDY_BRIDGE_EXTENSION_SOURCE.slice(
      CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('async function nativeFastPayload('),
      CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('export default async function cindyBridge'),
    );
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
    const adapt = new Function('process', `${js}; return nativeFastPayload;`)({ env: {
      ...captured.env, CINDY_PI_MODEL_REQUEST_PREFS_FILE: file,
    } });
    const query = (payload: unknown) => {
      captured.onEvent!({ type: 'extension_ui_request', method: 'input', id: 'fast-query',
        title: 'cindy:request-preferences', placeholder: JSON.stringify(payload) });
      return captured.responses.at(-1)!.value as string;
    };
    const ctx = { ui: { input: async (_title: string, payload: string) => query(JSON.parse(payload)) } };
    const model = { provider: 'relay', id: 'private-sol', api: 'openai-responses' };
    const payload = { model: 'private-sol', input: 'hello' };
    expect(await adapt({ ...payload, service_tier: 'priority' }, model, ctx)).toEqual(payload);
    expect(JSON.parse(query({ provider: 'relay', model: 'private-sol', fast: true })).fast).toBe(false);
    await handle.setFastMode!(true);
    expect(await adapt(payload, model, ctx)).toEqual({ ...payload, service_tier: 'priority' });
    expect(JSON.parse(query({ provider: 'other', model: 'private-sol' })).fast).toBe(false);
    expect(JSON.parse(query({ provider: 'relay', model: 'no-fast' })).fast).toBe(false);
    await handle.setFastMode!(false);
    expect(await adapt({ ...payload, service_tier: 'priority' }, model, ctx)).toEqual(payload);
    fast = true;
    await handle.send({ type: 'user', content: 'hello' });
    expect(await adapt(payload, model, ctx)).toEqual({ ...payload, service_tier: 'priority' });
    expect(captured.requests.some(request => request.type === 'set_fast_mode')).toBe(false);
    await handle.close();
    expect(JSON.parse(query({ provider: 'relay', model: 'private-sol' })).fast).toBe(false);
  });

  it('re-asserts the session effort after a full-path model switch (pi resets it to the model default)', async () => {
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: 'model-a',
            displayName: 'Model A',
            contextWindow: 200_000,
            efforts: ['low', 'high', 'max'],
            defaultEffort: 'high',
          },
          {
            id: 'model-b',
            displayName: 'Model B',
            contextWindow: 200_000,
            efforts: ['low', 'high', 'max'],
            defaultEffort: 'high',
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => ({
        providers: [
          { id: 'native-a', name: 'Native A', baseUrl: 'http://a.test', api: 'openai-completions', models: [{ id: 'model-a', reasoning: true, thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', max: 'max' } }] },
          { id: 'native-b', name: 'Native B', baseUrl: 'http://b.test', api: 'openai-completions', models: [{ id: 'model-b', reasoning: true, thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', max: 'max' } }] },
        ],
        env: {},
      }),
    };
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'model-switch-effort',
      workingDir: cwd,
      model: 'model-a',
      providerId: 'native-a',
      effort: 'max',
    });
    const thinkingCalls = () =>
      captured.requests.filter((request) => request.type === 'set_thinking_level');
    expect(thinkingCalls().at(-1)).toEqual({ type: 'set_thinking_level', level: 'max' });

    const afterStartup = thinkingCalls().length;
    await handle.setModel!('model-b', { providerId: 'native-b', effort: 'low' });
    expect(thinkingCalls().slice(afterStartup)).toContainEqual({
      type: 'set_thinking_level', level: 'low',
    });

    const beforeRestore = thinkingCalls().length;
    await handle.setModel!('model-a', { providerId: 'native-a' });
    expect(captured.requests.slice(beforeRestore)).toContainEqual({
      type: 'set_model', provider: 'native-a', modelId: 'model-a',
    });
    expect(thinkingCalls().slice(beforeRestore)).toContainEqual({
      type: 'set_thinking_level', level: 'low',
    });

    await handle.close();
  });

  it('effort 恢复失败不阻断已确认的模型切换，也不把被拒档位记成已生效', async () => {
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: 'model-a',
            displayName: 'Model A',
            contextWindow: 200_000,
            efforts: ['low', 'high', 'max'],
            defaultEffort: 'high',
          },
          {
            id: 'model-b',
            displayName: 'Model B',
            contextWindow: 200_000,
            efforts: ['low', 'high', 'max'],
            defaultEffort: 'high',
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => ({
        providers: [
          { id: 'native-a', name: 'Native A', baseUrl: 'http://a.test', api: 'openai-completions', models: [{ id: 'model-a', reasoning: true, thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', max: 'max' } }] },
          { id: 'native-b', name: 'Native B', baseUrl: 'http://b.test', api: 'openai-completions', models: [{ id: 'model-b', reasoning: true, thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', max: 'max' } }] },
        ],
        env: {},
      }),
    };
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'model-switch-effort-restore-fail',
      workingDir: cwd,
      model: 'model-a',
      providerId: 'native-a',
      effort: 'max',
    });

    captured.failThinkingLevel = 'throw';
    await expect(handle.setModel!('model-b', { providerId: 'native-b', effort: 'low' }))
      .resolves.toBeUndefined();
    expect(handle.getEffort!()).toBe('max');

    captured.failThinkingLevel = 'reject';
    await handle.setModel!('model-a', { providerId: 'native-a', effort: 'low' });
    expect(handle.getEffort!()).toBe('max');

    captured.failThinkingLevel = null;
    await handle.setModel!('model-b', { providerId: 'native-b', effort: 'low' });
    expect(handle.getEffort!()).toBe('low');

    await handle.close();
  });

  it("uses providerId as the primary key when duplicate model ids exist", async () => {
    const authProviderIds: Array<string | null | undefined> = [];
    const apiResolver = vi.fn((providerId: string | null | undefined) =>
      providerId === "openai"
        ? ("anthropic-messages" as const)
        : ("openai-responses" as const),
    );
    const descriptorResolver = vi.fn(
      (providerId: string | null | undefined, modelId: string) => ({
        id: modelId,
        displayName:
          providerId === "openai" ? "Subscription Shared" : "XD Shared",
        contextWindow: providerId === "openai" ? 128_000 : 200_000,
        maxOutputTokens: providerId === "openai" ? 16_000 : 32_000,
        cost:
          providerId === "openai"
            ? { input: 1, output: 2 }
            : { input: 9, output: 10 },
        efforts: [],
        defaultEffort: null,
      }),
    );
    const deps: AgentDeps = {
      auth: {
        getState: async (options) => {
          authProviderIds.push(options?.providerId);
          return {
            authenticated: true,
            identity: "test",
            authSource: "api-key" as const,
          };
        },
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "shared-model",
            displayName: "Shared",
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelDescriptor: descriptorResolver,
      resolvePiGatewayModelApi: apiResolver,
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-completions",
            models: [{ id: "shared-model" }],
          },
          {
            id: "native-b",
            name: "Native B",
            baseUrl: "http://b.test",
            api: "openai-completions",
            models: [{ id: "shared-model" }],
          },
        ],
        env: {},
      }),
    };
    const agent = new PiAgent(deps);

    const handle = await agent.startSession({
      sessionId: "provider-routing",
      workingDir: cwd,
      model: "shared-model",
      providerId: "openai",
    });
    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 2,
      ),
    ).toEqual(["--provider", "cindy"]);
    expect(authProviderIds).toEqual(["openai"]);

    const models = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as {
      providers: Record<
        string,
        {
          models: Array<{
            id: string;
            name?: string;
            api?: string;
            contextWindow?: number;
            maxTokens?: number;
            cost?: Record<string, number>;
          }>;
        }
      >;
    };
    expect(apiResolver).toHaveBeenCalledWith("openai", "shared-model", {
      remote: false,
      runtimeBinaryPath: deps.binaryPath,
    });
    expect(descriptorResolver).toHaveBeenCalledWith("openai", "shared-model");
    expect(
      models.providers.cindy?.models.find(
        (model) => model.id === "shared-model",
      ),
    ).toMatchObject({
      name: "Subscription Shared",
      api: "anthropic-messages",
      contextWindow: 128_000,
      maxTokens: 16_000,
      cost: { input: 1, output: 2 },
    });
    expect(
      models.providers["native-a"]?.models.some(
        (model) => model.id === "shared-model",
      ),
    ).toBe(true);
    expect(
      models.providers["native-b"]?.models.some(
        (model) => model.id === "shared-model",
      ),
    ).toBe(true);

    await expect(
      handle.setModel!("shared-model", { providerId: "xd" }),
    ).resolves.toBeUndefined();
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "cindy",
      modelId: "shared-model",
    });

    await handle.setModel!("shared-model", { providerId: "native-b" });
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "native-b",
      modelId: "shared-model",
    });
    await handle.close();

    const nativeHandle = await agent.startSession({
      sessionId: "provider-routing-native",
      workingDir: cwd,
      model: "shared-model",
      providerId: "native-a",
    });
    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 2,
      ),
    ).toEqual(["--provider", "native-a"]);
    expect(authProviderIds).toEqual(["openai", "native-a"]);
    await nativeHandle.close();
  });

  it("uses explicit output caps and a context-bounded fallback for gateway and native models", async () => {
    const minimax = {
      id: "minimax/minimax-m4",
      displayName: "MiniMax M4",
      contextWindow: 1_000_000,
      maxOutputTokens: 524_288,
      efforts: [],
      defaultEffort: null,
    };
    const availableModels: ModelDescriptor[] = [
      minimax,
      {
        id: "gateway-fallback-model",
        displayName: "Gateway fallback",
        contextWindow: 128_000,
        efforts: [],
        defaultEffort: null,
      },
      {
        id: "gateway-explicit-model",
        displayName: "Gateway explicit",
        contextWindow: 1_000_000,
        maxOutputTokens: 524_288,
        efforts: [],
        defaultEffort: null,
      },
      {
        id: "gateway-small-context-model",
        displayName: "Gateway small context",
        contextWindow: 32_000,
        efforts: [],
        defaultEffort: null,
      },
      {
        id: "native-fallback-model",
        displayName: "Native fallback",
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
      },
      {
        id: "native-explicit-model",
        displayName: "Native explicit",
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
      },
      {
        id: "native-small-context-model",
        displayName: "Native small context",
        contextWindow: 32_000,
        efforts: [],
        defaultEffort: null,
      },
    ];
    const descriptorResolver = (
      _providerId: string | null | undefined,
      modelId: string,
    ) => availableModels.find((candidate) => candidate.id === modelId)!;
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "test",
          authSource: "api-key" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9988" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: { availableModels },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelDescriptor: descriptorResolver,
      resolvePiGatewayModelApi: () => "anthropic-messages",
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "native",
            name: "Native",
            baseUrl: "http://native.test",
            api: "openai-completions",
            models: [
              { id: "native-fallback-model", contextWindow: 200_000 },
              {
                id: "native-explicit-model",
                contextWindow: 200_000,
                maxTokens: 90_000,
              },
              { id: "native-small-context-model", contextWindow: 32_000 },
            ],
          },
        ],
        env: {},
      }),
    });

    const gatewayHandle = await agent.startSession({
      sessionId: "max-tokens-gateway",
      workingDir: cwd,
      model: "gateway-fallback-model",
      providerId: "xd",
    });
    const gatewayModels = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as {
      providers: Record<string, { models?: Array<Record<string, unknown>> }>;
    };
    expect(gatewayModels.providers.cindy?.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: minimax.id, contextWindow: 1_000_000, maxTokens: 262_144 }),
        expect.objectContaining({
          id: "gateway-fallback-model",
          maxTokens: 65_536,
        }),
        expect.objectContaining({
          id: "gateway-explicit-model",
          maxTokens: 524_288,
        }),
        expect.objectContaining({
          id: "gateway-small-context-model",
          maxTokens: 32_000,
        }),
      ]),
    );
    await gatewayHandle.close();

    minimax.maxOutputTokens = 32_000;
    const nativeHandle = await agent.startSession({
      sessionId: "max-tokens-native",
      workingDir: cwd,
      model: "native-fallback-model",
      providerId: "native",
    });
    const nativeModels = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as {
      providers: Record<string, { models?: Array<Record<string, unknown>> }>;
    };
    expect(nativeModels.providers.cindy?.models).toContainEqual(
      expect.objectContaining({ id: minimax.id, contextWindow: 1_000_000, maxTokens: 32_000 }),
    );
    expect(nativeModels.providers.native?.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "native-fallback-model",
          maxTokens: 65_536,
        }),
        expect.objectContaining({
          id: "native-explicit-model",
          maxTokens: 90_000,
        }),
        expect.objectContaining({
          id: "native-small-context-model",
          maxTokens: 32_000,
        }),
      ]),
    );
    await nativeHandle.close();
  });

  it("routes host subscriptions through PI native providers and wire model ids", async () => {
    captured.requestHandler = async (command) => ({ success: true, data:
      command.type === 'get_available_models' ? { models: [
        { provider: 'anthropic', id: 'claude-opus-5', contextWindow: 200_000 },
        { provider: 'xai', id: 'grok-4.5', contextWindow: 200_000 },
        { provider: 'xai', id: 'grok-4.6', contextWindow: 200_000 },
      ] } : command.type === 'get_state'
        ? { sessionFile: '/mock/s.jsonl', model: { contextWindow: 200_000 } } : {},
    });
    const authProviderIds: Array<string | null | undefined> = [];
    let resolveProxyProviderId: (() => string | null) | undefined;
    const proxyRegistrations: Array<{
      token: string;
      providerId: string | null;
      scope?: "session" | "subagent-route";
    }> = [];
    const availableModels: ModelDescriptor[] = [
      {
        id: "chatgpt/gpt-cindy-daily-test",
        displayName: "GPT Daily",
        contextWindow: 272_000,
        efforts: ["low", "high"],
        defaultEffort: "high",
      },
      {
        id: "chatgpt/gpt-5.6-luna",
        displayName: "GPT 5.6 Luna",
        contextWindow: 272_000,
        efforts: ["medium"],
        defaultEffort: "medium",
      },
      {
        id: "xai/grok-4.5",
        displayName: "Grok 4.5",
        contextWindow: 1_000_000,
        efforts: ["high"],
        defaultEffort: "high",
      },
      {
        id: "xai/grok-4.20",
        displayName: "Grok 4.20",
        contextWindow: 1_000_000,
        efforts: ["high"],
        defaultEffort: "high",
      },
      {
        id: "xai/grok-4.6",
        displayName: "Grok 4.6",
        contextWindow: 1_000_000,
        efforts: ["medium"],
        defaultEffort: "medium",
      },
      {
        id: "claude-opus-5",
        displayName: "Claude Opus 5",
        contextWindow: 1_000_000,
        efforts: ["high"],
        defaultEffort: "high",
      },
    ];
    const deps: AgentDeps = {
      auth: {
        getState: async (options) => {
          authProviderIds.push(options?.providerId);
          return {
            authenticated: true,
            identity: "test",
            authSource: "oauth" as const,
          };
        },
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9988" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: { availableModels },
      resolvePiAgentHome: () => agentHome,
      spawnPiSubagentRunner: testSubagentRunnerHost,
      resolvePiGatewayModelApi: () => "openai-responses",
      registerPiProxySession: (
        _sessionId,
        token,
        resolveProviderId,
        options,
      ) => {
        if (options?.scope !== "subagent-route")
          resolveProxyProviderId = resolveProviderId;
        proxyRegistrations.push({
          token,
          providerId: resolveProviderId(),
          scope: options?.scope,
        });
      },
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "anthropic",
            sourceProviderId: "anthropic",
            name: "Anthropic",
            baseUrl: "http://127.0.0.1:9988",
            inheritModels: true,
            headers: {
              "x-cindy-pi-session-id": "$CINDY_PI_SESSION_ID",
              "x-cindy-pi-session-token": "$CINDY_PI_SESSION_TOKEN",
              "x-cindy-pi-provider-id": "anthropic",
            },
            models: [{ id: "claude-opus-5", wireId: "claude-opus-5" }],
          },
          {
            id: "openai-codex",
            sourceProviderId: "openai",
            name: "OpenAI",
            baseUrl: "http://127.0.0.1:9988",
            inheritModels: true,
            apiKeyEnvVar: "CINDY_PI_OPENAI_PROXY_KEY",
            headers: {
              "x-cindy-pi-session-id": "$CINDY_PI_SESSION_ID",
              "x-cindy-pi-session-token": "$CINDY_PI_SESSION_TOKEN",
              "x-cindy-pi-provider-id": "openai",
            },
            models: [
              {
                id: "chatgpt/gpt-5.6-sol",
                wireId: "gpt-5.6-sol",
                api: "openai-codex-responses",
                contextWindow: 1_000_000,
                maxTokens: 128_000,
              },
              {
                id: "chatgpt/gpt-cindy-daily-test",
                wireId: "gpt-cindy-daily-test",
                catalogAddition: true,
                contextWindow: 272_000,
                maxTokens: 32_000,
              },
              {
                id: "gpt-5.6-luna",
                wireId: "gpt-5.6-luna",
                contextWindow: 272_000,
                maxTokens: 32_000,
              },
            ],
          },
          {
            id: "xai",
            sourceProviderId: "xai",
            name: "xAI",
            baseUrl: "http://127.0.0.1:9988/v1",
            inheritModels: true,
            headers: {
              "x-cindy-pi-session-id": "$CINDY_PI_SESSION_ID",
              "x-cindy-pi-session-token": "$CINDY_PI_SESSION_TOKEN",
              "x-cindy-pi-provider-id": "xai",
            },
            models: [
              { id: "xai/grok-4.5", wireId: "grok-4.5" },
              { id: "grok-4.6", wireId: "grok-4.6" },
              {
                id: "grok-4.6",
                wireId: "grok-4.6",
                catalogAddition: true,
                contextWindow: 500_000,
                maxTokens: 500_000,
              },
              {
                id: "xai/grok-4.20",
                wireId: "grok-4.20",
                api: "openai-responses",
                contextWindow: 1_000_000,
                maxTokens: 64_000,
                cost: { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 },
                compat: { supportsStrictTools: true },
              },
            ],
          },
          {
            id: "mify",
            sourceProviderId: "mify",
            name: "Mify",
            baseUrl: "https://mify.example/v1",
            api: "openai-completions",
            inheritModels: false,
            models: [{ id: "xiaomi/mimo-v2.6-flash", name: "MiMo" }],
          },
        ],
        env: { CINDY_PI_OPENAI_PROXY_KEY: "placeholder-jwt" },
      }),
    };

    const handle = await new PiAgent(deps).startSession({
      sessionId: "native-subscription-routing",
      workingDir: cwd,
      model: "chatgpt/gpt-cindy-daily-test",
      effort: "high",
    });

    expect(authProviderIds).toEqual(["openai"]);
    expect(resolveProxyProviderId?.()).toBe("openai");
    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 4,
      ),
    ).toEqual([
      "--provider",
      "openai-codex",
      "--model",
      "gpt-cindy-daily-test",
    ]);
    const configHome = captured.env.PI_CODING_AGENT_DIR as string;
    const models = JSON.parse(
      readFileSync(path.join(configHome, "models.json"), "utf8"),
    ) as {
      providers: Record<
        string,
        { api?: string; models?: Array<{ id: string; api?: string; cost?: Record<string, number> }> }
      >;
    };
    expect(models.providers.anthropic).not.toHaveProperty("api");
    expect(models.providers.anthropic?.models).toBeUndefined();
    expect(models.providers["openai-codex"]).not.toHaveProperty("api");
    expect(models.providers["openai-codex"]?.models).toEqual([
      expect.objectContaining({
        id: "gpt-5.6-sol",
        api: "openai-codex-responses",
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      }),
      expect.objectContaining({ id: "gpt-cindy-daily-test" }),
    ]);
    expect(models.providers["openai-codex"]?.models?.[1]).not.toHaveProperty(
      "api",
    );
    expect(models.providers.xai).not.toHaveProperty("api");
    expect(models.providers.xai?.models).toEqual([
      expect.objectContaining({
        id: "grok-4.6",
        contextWindow: 500_000,
        maxTokens: 500_000,
      }),
      expect.objectContaining({
        id: "grok-4.20",
        api: "openai-responses",
        cost: { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 },
        compat: { supportsStrictTools: true },
      }),
    ]);
    expect(models.providers.xai?.models?.[0]).not.toHaveProperty("api");
    expect(models.providers.mify?.models).toEqual([
      expect.objectContaining({
        id: "xiaomi/mimo-v2.6-flash",
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    ]);
    for (const model of [
      ...(models.providers.mify?.models ?? []),
      ...(models.providers["openai-codex"]?.models ?? []),
      ...(models.providers.xai?.models ?? []),
    ]) {
      expect(model.cost, `${model.id} cost`).toBeDefined();
    }
    expect(
      JSON.parse(readFileSync(path.join(configHome, "settings.json"), "utf8")),
    ).toEqual({
      transport: "sse",
      compaction: { modelOverrides: expect.any(Object) },
      retry: {
        enabled: true,
        maxRetries: 6,
        baseDelayMs: 2000,
        provider: { maxRetries: 0 },
      },
    });
    const runtimeText = readFileSync(
      runtimeFileOf("subagent", "native-subscription-routing"),
      "utf8",
    );
    expect(runtimeText).not.toContain("proxySessionToken");
    expect(
      proxyRegistrations.filter(
        (registration) => registration.scope === "subagent-route",
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: "anthropic",
          scope: "subagent-route",
        }),
        expect.objectContaining({
          providerId: "openai",
          scope: "subagent-route",
        }),
        expect.objectContaining({ providerId: "xai", scope: "subagent-route" }),
      ]),
    );
    expect(
      new Set(proxyRegistrations.map((registration) => registration.token))
        .size,
    ).toBe(proxyRegistrations.length);
    expect(JSON.parse(runtimeText)).toMatchObject({
      model: "gpt-cindy-daily-test",
      provider: "openai-codex",
      modelRoutes: {
        "chatgpt/gpt-cindy-daily-test": [
          { provider: "openai-codex", model: "gpt-cindy-daily-test" },
          { provider: "cindy", model: "chatgpt/gpt-cindy-daily-test" },
        ],
        "chatgpt/gpt-5.6-luna": [
          {
            provider: "openai-codex",
            model: "gpt-5.6-luna",
            sourceProviderId: "openai",
            proxySessionAuth: true,
          },
          { provider: "cindy", model: "chatgpt/gpt-5.6-luna" },
        ],
        "claude-opus-5": [
          {
            provider: "anthropic",
            model: "claude-opus-5",
            sourceProviderId: "anthropic",
            proxySessionAuth: true,
          },
          { provider: "cindy", model: "claude-opus-5" },
        ],
        "xai/grok-4.6": [
          {
            provider: "xai",
            model: "grok-4.6",
            sourceProviderId: "xai",
            proxySessionAuth: true,
          },
          { provider: "cindy", model: "xai/grok-4.6" },
        ],
        "xai/grok-4.20": [
          {
            provider: "xai",
            model: "grok-4.20",
            sourceProviderId: "xai",
            proxySessionAuth: true,
          },
          { provider: "cindy", model: "xai/grok-4.20" },
        ],
      },
    });

    await handle.setModel!("xai/grok-4.5", { providerId: "xai" });
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "xai",
      modelId: "grok-4.5",
    });
    expect(resolveProxyProviderId?.()).toBe("xai");
    expect(
      JSON.parse(
        readFileSync(
          runtimeFileOf("subagent", "native-subscription-routing"),
          "utf8",
        ),
      ),
    ).toMatchObject({ model: "grok-4.5", provider: "xai" });

    await handle.setModel!("claude-opus-5", { providerId: "anthropic" });
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "anthropic",
      modelId: "claude-opus-5",
    });
    expect(resolveProxyProviderId?.()).toBe("anthropic");
    await handle.close();
  }, 30_000);

  it("serializes inheritModels Grok 4.6 capability corrections into models.json", async () => {
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "SuperGrok",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9988" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: ["low", "medium", "high", "xhigh"],
            defaultEffort: "high",
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "xai",
            sourceProviderId: "xai",
            name: "xAI",
            baseUrl: "http://127.0.0.1:9988/v1",
            inheritModels: true,
            models: [
              {
                id: "grok-4.6",
                wireId: "grok-4.6",
                api: "openai-completions",
                reasoning: true,
                thinkingLevelMap: {
                  minimal: null,
                  low: "low",
                  medium: "medium",
                  high: "high",
                  xhigh: "xhigh",
                  max: null,
                },
                compat: {
                  supportsStore: false,
                  supportsDeveloperRole: false,
                  supportsReasoningEffort: true,
                },
              },
            ],
          },
        ],
        env: {},
      }),
    });
    const handle = await agent.startSession({
      sessionId: "grok-46-capability-correction",
      workingDir: cwd,
      model: "grok-4.6",
      providerId: "xai",
      effort: "xhigh",
    });
    const models = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as {
      providers: Record<string, { models?: Array<Record<string, unknown>> }>;
    };
    expect(models.providers.xai?.models).toEqual([
      expect.objectContaining({
        id: "grok-4.6",
        api: "openai-completions",
        reasoning: true,
        thinkingLevelMap: expect.objectContaining({ xhigh: "xhigh" }),
        compat: expect.objectContaining({ supportsReasoningEffort: true }),
      }),
    ]);
    expect(captured.requests).toContainEqual({
      type: "set_thinking_level",
      level: "xhigh",
    });
    await handle.close();
  });

  it.each([false, true])("scopes learned compatibility to the real upstream behind a proxy: %s", async (proxied) => {
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "custom",
          authSource: "api-key" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9988" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "glm-5.3-flash",
            displayName: "GLM-5.3-Flash",
            contextWindow: 1_000_000,
            efforts: ["low", "high", "max"],
            defaultEffort: "high",
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeCompatOverride: (providerId, modelId, routeKey) =>
        (modelId === "glm-5.3-flash" || modelId === "glm-5.3-wire") &&
        providerId === "opencode-go" && routeKey === piCacheRouteKey('https://opencode.ai/zen/go/v1', 'openai-completions')
          ? { supportsLongCacheRetention: false }
          : undefined,
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "opencode-go",
            sourceProviderId: "opencode-go",
            name: "OpenCode Go",
            baseUrl: proxied ? 'http://127.0.0.1:19988/v1' : "https://opencode.ai/zen/go/v1",
            ...(proxied ? { cacheIdentityBaseUrl: 'https://opencode.ai/zen/go/v1' } : {}),
            api: "openai-completions",
            models: [
              {
                id: "glm-5.3-flash",
                api: "openai-completions",
                reasoning: true,
                contextWindow: 1_000_000,
                maxTokens: 131_072,
                compat: {
                  supportsStore: false,
                  supportsDeveloperRole: false,
                  maxTokensField: "max_tokens",
                },
              },
              {
                id: "glm-5.3",
                wireId: "glm-5.3-wire",
                api: "openai-completions",
                reasoning: true,
                contextWindow: 1_000_000,
                maxTokens: 131_072,
              },
            ],
          },
          {
            id: "cindy-byom-opencode-go",
            sourceProviderId: "opencode-go",
            name: "OpenCode Go (BYOM)",
            baseUrl: "https://opencode.ai/zen/go/v1",
            api: "openai-completions",
            models: [
              {
                id: "glm-5.3-flash",
                api: "openai-completions",
                reasoning: true,
                contextWindow: 1_000_000,
                maxTokens: 131_072,
              },
            ],
          },
        ],
        env: {},
      }),
    });
    const handle = await agent.startSession({
      sessionId: "pi-native-compat-override",
      workingDir: cwd,
      model: "glm-5.3-flash",
      providerId: "opencode-go",
    });
    const models = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as { providers: Record<string, { models?: Array<Record<string, unknown>> }> };
    expect(models.providers["opencode-go"]?.models).toEqual([
      expect.objectContaining({
        id: "glm-5.3-flash",
        compat: expect.objectContaining({
          supportsStore: false,
          supportsDeveloperRole: false,
          maxTokensField: "max_tokens",
        }),
      }),
      expect.objectContaining({
        id: "glm-5.3-wire",
      }),
    ]);
    expect(models.providers["cindy-byom-opencode-go"]?.models).toEqual([
      expect.objectContaining({
        id: "glm-5.3-flash",
      }),
    ]);
    const rules = JSON.parse(readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, 'pi-cache-compatibility.json'), 'utf8'));
    expect(rules).toContainEqual(expect.objectContaining({ provider: 'opencode-go', id: 'glm-5.3-wire', api: 'openai-completions', providerId: 'opencode-go', routeKey: piCacheRouteKey('https://opencode.ai/zen/go/v1', 'openai-completions'), baseUrl: proxied ? 'http://127.0.0.1:19988/v1' : 'https://opencode.ai/zen/go/v1' }));
    for (const model of models.providers['opencode-go']!.models!) expect(model.compat ?? {}).not.toHaveProperty('supportsLongCacheRetention', false);
    await handle.close();
  });

  it.each(['send', 'native', 'queued'])('freezes per-input cache learning across expiry and relearning: %s', async (mode) => {
    let active = true;
    const deps = byomDeps(async () => ({ providers: [{
      id: 'native-a', name: 'Native A', baseUrl: 'https://cache.example/v1', api: 'openai-completions',
      models: [{ id: 'local-model' }],
    }], env: {} }));
    deps.resolvePiNativeCompatOverride = vi.fn(() => active ? { supportsLongCacheRetention: false } : undefined);
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'cache-expiry-receipt', workingDir: cwd, model: 'local-model', providerId: 'native-a',
    });
    const events = handle.events()[Symbol.asyncIterator]();
    try {
      expect(deps.resolvePiNativeCompatOverride).not.toHaveBeenCalled();
      for (const expected of [true, false, true]) {
        active = expected;
        if (mode === 'send') await handle.send({ type: 'user', content: 'try cache' });
        if (mode !== 'queued') captured.onEvent!({ type: 'agent_start' });
        if (mode === 'queued') {
          captured.onEvent!({ type: 'queue_update', steering: [], followUp: ['try cache'] });
          captured.onEvent!({ type: 'queue_update', steering: [], followUp: [] });
        }
        const message = { role: 'user', content: [{ type: 'text', text: 'try cache' }] };
        captured.onEvent!({ type: 'message_start', message });
        const key = createHash('sha256').update(JSON.stringify(message)).digest('hex');
        captured.onEvent!({ type: 'extension_ui_request', method: 'input', title: 'cindy:cache-input',
          id: 'cache-input', placeholder: JSON.stringify({ key, direct: mode !== 'queued' }) });
        active = !expected;
        captured.onEvent!({ type: 'agent_start' });
        captured.onEvent!({ type: 'message_start', message: { role: 'assistant', content: [] } });
        captured.onEvent!({ type: 'agent_start' });
        captured.onEvent!({ type: 'queue_update', steering: ['steer'], followUp: [] });
        captured.onEvent!({ type: 'queue_update', steering: [], followUp: [] });
        const steer = { role: 'user', content: [{ type: 'text', text: 'steer' }] };
        captured.onEvent!({ type: 'message_start', message: steer });
        captured.onEvent!({ type: 'extension_ui_request', method: 'input', title: 'cindy:cache-input',
          id: 'cache-steer', placeholder: JSON.stringify({ key: createHash('sha256').update(JSON.stringify(steer)).digest('hex'), direct: false }) });
        captured.onEvent!({ type: 'agent_start' });
        captured.onEvent!({ type: 'message_start', message: { role: 'toolResult', content: [] } });
        captured.onEvent!({ type: 'auto_retry_end', success: false,
          finalError: '400: unsupported parameter: prompt_cache_retention' });
        let event;
        do { event = await events.next(); } while (!event.done && event.value.type !== 'error');
        expect(event.value?.data).toMatchObject({ piCacheCompatibility: { applied: expected,
          providerId: 'native-a', wireModelId: 'local-model',
          routeKey: piCacheRouteKey('https://cache.example/v1', 'openai-completions') } });
        captured.onEvent!({ type: 'agent_end', messages: [] });
      }
    } finally { await handle.close(); }
  });

  it("routes a persisted BYOM id through its namespaced PI runtime provider", async () => {
    const authProviderIds: Array<string | null | undefined> = [];
    const deps: AgentDeps = {
      auth: {
        getState: async (options) => {
          authProviderIds.push(options?.providerId);
          return {
            authenticated: true,
            identity: "custom",
            authSource: "api-key" as const,
          };
        },
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9988" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "chatgpt/gpt-5.6-sol",
            displayName: "Same-name Custom Model",
            contextWindow: 128_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      spawnPiSubagentRunner: testSubagentRunnerHost,
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "openai-codex",
            sourceProviderId: "openai",
            name: "OpenAI (ChatGPT)",
            baseUrl: "http://127.0.0.1:9988",
            inheritModels: true,
            models: [{ id: "chatgpt/gpt-5.6-sol", wireId: "gpt-5.6-sol" }],
          },
          {
            id: "cindy-byom-openai-codex",
            sourceProviderId: "openai-codex",
            name: "User endpoint",
            baseUrl: "https://user.example/v1",
            api: "openai-completions",
            models: [{ id: "chatgpt/gpt-5.6-sol" }],
          },
        ],
        env: {},
      }),
    };

    const handle = await new PiAgent(deps).startSession({
      sessionId: "namespaced-byom-routing",
      workingDir: cwd,
      model: "chatgpt/gpt-5.6-sol",
      providerId: "openai-codex",
    });

    expect(authProviderIds).toEqual(["openai-codex"]);
    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 4,
      ),
    ).toEqual([
      "--provider",
      "cindy-byom-openai-codex",
      "--model",
      "chatgpt/gpt-5.6-sol",
    ]);
    const configHome = captured.env.PI_CODING_AGENT_DIR as string;
    const models = JSON.parse(
      readFileSync(path.join(configHome, "models.json"), "utf8"),
    ) as {
      providers: Record<string, { baseUrl?: string }>;
    };
    expect(models.providers["openai-codex"]?.baseUrl).toBe(
      "http://127.0.0.1:9988",
    );
    expect(models.providers["cindy-byom-openai-codex"]?.baseUrl).toBe(
      "https://user.example/v1",
    );
    expect(
      JSON.parse(
        readFileSync(
          runtimeFileOf("subagent", "namespaced-byom-routing"),
          "utf8",
        ),
      ),
    ).toMatchObject({
      model: "chatgpt/gpt-5.6-sol",
      provider: "cindy-byom-openai-codex",
    });
    await handle.close();
  });

  it("keeps xAI and custom providers in one snapshot and switches both directions", async () => {
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "SuperGrok",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "xai/grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: ["minimal", "low", "medium", "high"],
            defaultEffort: "medium",
          },
          {
            id: "local-model",
            displayName: "Local Model",
            contextWindow: 128_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      spawnPiSubagentRunner: testSubagentRunnerHost,
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "xai",
            name: "xAI",
            baseUrl: "http://127.0.0.1:9",
            api: "anthropic-messages",
            apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
            headers: {
              "x-cindy-pi-session-id": "$CINDY_PI_SESSION_ID",
              "x-cindy-pi-session-token": "$CINDY_PI_SESSION_TOKEN",
            },
            modelIdAliases: {
              "grok-4.6": "xai/grok-4.6",
              "xai/grok-4.6": "xai/grok-4.6",
            },
            models: [
              {
                id: "xai/grok-4.6",
                api: "anthropic-messages",
                contextWindow: 500_000,
                maxTokens: 500_000,
                input: ["text", "image"],
                reasoning: true,
                compat: {
                  supportsStore: false,
                  supportsDeveloperRole: false,
                  supportsReasoningEffort: false,
                },
              },
            ],
          },
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-completions",
            models: [{ id: "local-model" }],
          },
        ],
        env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
      }),
    });

    const handle = await agent.startSession({
      sessionId: "grok-46-native",
      workingDir: cwd,
      model: "xai/grok-4.6",
      providerId: "xai",
      effort: "medium",
    });
    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 2,
      ),
    ).toEqual(["--provider", "xai"]);
    expect(
      captured.args.slice(
        captured.args.indexOf("--model"),
        captured.args.indexOf("--model") + 2,
      ),
    ).toEqual(["--model", "xai/grok-4.6"]);
    expect(captured.env.CINDY_PI_API_KEY).toBe("gateway-key");
    expect(captured.env.CINDY_PI_XAI_PROXY_API_KEY).toBe(
      "xai-proxy-placeholder",
    );

    const models = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as {
      providers: Record<
        string,
        { apiKey: string; models: Array<Record<string, unknown>> }
      >;
    };
    expect(models.providers.cindy?.apiKey).toBe("$CINDY_PI_API_KEY");
    expect(models.providers.xai?.apiKey).toBe("$CINDY_PI_XAI_PROXY_API_KEY");
    expect(
      models.providers.xai?.models.find((model) => model.id === "xai/grok-4.6"),
    ).toMatchObject({
      api: "anthropic-messages",
      contextWindow: 500_000,
      maxTokens: 500_000,
      input: ["text", "image"],
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
      },
    });
    expect(
      JSON.parse(
        readFileSync(runtimeFileOf("subagent", "grok-46-native"), "utf8"),
      ),
    ).toEqual({
      model: "xai/grok-4.6",
      provider: "xai",
      modelRoutes: expect.any(Object),
    });
    await handle.setModel!("local-model", { providerId: "native-a" });
    await handle.setModel!("xai/grok-4.6", { providerId: "xai" });
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "native-a",
      modelId: "local-model",
    });
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "xai",
      modelId: "xai/grok-4.6",
    });
    await handle.close();
  });

  it("does not reissue set_model when the live session is already on the requested SuperGrok route", async () => {
    captured.requestHandler = async (command) => {
      if (command.type === "set_model") {
        return {
          success: false,
          error: 'Model "grok-4.6" not found for provider "xai"',
        };
      }
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "SuperGrok",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "xai",
            name: "xAI",
            baseUrl: "http://127.0.0.1:9",
            api: "anthropic-messages",
            models: [{ id: "grok-4.6" }],
          },
        ],
        env: {},
      }),
    });
    const handle = await agent.startSession({
      sessionId: "grok-46-same-route",
      workingDir: cwd,
      model: "grok-4.6",
      providerId: "xai",
    });
    captured.requests.length = 0;
    await expect(
      handle.setModel!("grok-4.6", { providerId: "xai" }),
    ).resolves.toBeUndefined();
    expect(
      captured.requests.filter((request) => request.type === "set_model"),
    ).toEqual([]);
    await handle.close();
  });

  it("rebuilds a missing subagent snapshot on same-route SuperGrok setModel without RPC", async () => {
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "SuperGrok",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      spawnPiSubagentRunner: testSubagentRunnerHost,
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "xai",
            name: "xAI",
            baseUrl: "http://127.0.0.1:9",
            api: "anthropic-messages",
            models: [{ id: "grok-4.6" }],
          },
        ],
        env: {},
      }),
    });
    const handle = await agent.startSession({
      sessionId: "grok-46-snapshot-retry",
      workingDir: cwd,
      model: "grok-4.6",
      providerId: "xai",
    });
    const snapshotPath = runtimeFileOf("subagent", "grok-46-snapshot-retry");
    rmSync(snapshotPath, { force: true });
    captured.requests.length = 0;
    await expect(
      handle.setModel!("grok-4.6", { providerId: "xai" }),
    ).resolves.toBeUndefined();
    expect(
      captured.requests.filter((request) => request.type === "set_model"),
    ).toEqual([]);
    expect(JSON.parse(readFileSync(snapshotPath, "utf8"))).toMatchObject({
      model: "grok-4.6",
      provider: "xai",
    });
    await handle.close();
  });

  it("clears a stuck pending subagent snapshot on same-route SuperGrok setModel", async () => {
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "SuperGrok",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      spawnPiSubagentRunner: testSubagentRunnerHost,
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "xai",
            name: "xAI",
            baseUrl: "http://127.0.0.1:9",
            api: "anthropic-messages",
            models: [{ id: "grok-4.6" }],
          },
        ],
        env: {},
      }),
    });
    const handle = await agent.startSession({
      sessionId: "grok-46-pending-clear",
      workingDir: cwd,
      model: "grok-4.6",
      providerId: "xai",
    });
    const snapshotPath = runtimeFileOf("subagent", "grok-46-pending-clear");
    writeFileSync(
      snapshotPath,
      JSON.stringify({
        model: "grok-4.6",
        provider: "xai",
        pending: true,
      }) + "\n",
    );
    captured.requests.length = 0;
    await expect(
      handle.setModel!("grok-4.6", { providerId: "xai" }),
    ).resolves.toBeUndefined();
    expect(
      captured.requests.filter((request) => request.type === "set_model"),
    ).toEqual([]);
    const cleared = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(cleared).toMatchObject({ model: "grok-4.6", provider: "xai" });
    expect(cleared.pending).toBeUndefined();
    await handle.close();
  });

  it("rejects a same-route gateway heartbeat when the live session wire protocol is stale", async () => {
    let gatewayApi: "anthropic-messages" | "openai-responses" =
      "anthropic-messages";
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "test",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "shared-model",
            displayName: "Shared",
            contextWindow: 128_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelApi: () => gatewayApi,
    });
    const handle = await agent.startSession({
      sessionId: "gateway-same-route-stale",
      workingDir: cwd,
      model: "shared-model",
      providerId: "xd",
    });
    gatewayApi = "openai-responses";
    captured.requests.length = 0;
    await expect(
      handle.setModel!("shared-model", { providerId: "xd" }),
    ).resolves.toBeUndefined();
    expect(captured.requests.some((request) => request.type === "get_available_models")).toBe(true);
    await handle.close();
  });

  it("refreshes models.json natively when SuperGrok appears after session start", async () => {
    const xaiProvider = {
      id: "xai",
      sourceProviderId: "xai" as const,
      name: "xAI",
      baseUrl: "http://127.0.0.1:9/v1",
      inheritModels: true,
      apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
      modelIdAliases: {
        "grok-4.6": "grok-4.6",
        "xai/grok-4.6": "grok-4.6",
      },
      models: [
        {
          id: "grok-4.6",
          wireId: "grok-4.6",
          name: "Grok 4.6",
          api: "openai-responses" as const,
          catalogAddition: true,
          contextWindow: 500_000,
        },
      ],
    };
    let includeXai = false;
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "user",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "local-model",
            displayName: "Local",
            contextWindow: 128_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "xai/grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: ["low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () =>
        includeXai
          ? {
              providers: [xaiProvider],
              env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
            }
          : {
              providers: [
                {
                  id: "native-a",
                  name: "Native A",
                  baseUrl: "http://a.test",
                  api: "openai-completions",
                  models: [{ id: "local-model" }],
                },
              ],
              env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
            },
    });
    const handle = await agent.startSession({
      sessionId: "late-xai",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
    });
    includeXai = true;
    await handle.setModel!("xai/grok-4.6", { providerId: "xai" });
    expect(captured.requests.some((request) => request.type === "get_available_models")).toBe(true);
    expect(captured.requests.some((request) => request.type === "switch_session")).toBe(false);
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "xai",
      modelId: "grok-4.6",
    });
    const models = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as {
      providers: Record<
        string,
        { models: Array<{ id: string; api?: string }> }
      >;
    };
    expect(models.providers.xai?.models).toEqual([
      expect.objectContaining({ id: "grok-4.6", api: "openai-responses" }),
    ]);
    await handle.close();
  });

  it("keeps the live context window when a late catalog reload rewrites settings", async () => {
    const xaiProvider = {
      id: "xai",
      sourceProviderId: "xai" as const,
      name: "xAI",
      baseUrl: "http://127.0.0.1:9/v1",
      inheritModels: true,
      apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
      modelIdAliases: {
        "grok-4.6": "grok-4.6",
        "xai/grok-4.6": "grok-4.6",
      },
      models: [
        {
          id: "grok-4.6",
          contextWindow: 200_000,
          wireId: "grok-4.6",
          name: "Grok 4.6",
          api: "openai-responses" as const,
          catalogAddition: true,
        },
      ],
    };
    let includeXai = false;
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "user",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: {
        endpoint: "http://127.0.0.1:9",
        piAutoCompactThresholdPct: 75,
      },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "wide-model",
            displayName: "Wide",
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "narrow-model",
            displayName: "Narrow",
            contextWindow: 100_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "xai/grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 100_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () =>
        includeXai
          ? {
              providers: [xaiProvider],
              env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
            }
          : {
              providers: [
                {
                  id: "native-a",
                  name: "Native A",
                  baseUrl: "http://a.test",
                  api: "openai-completions",
                  models: [{ id: "wide-model", contextWindow: 200_000 }, { id: "narrow-model", contextWindow: 200_000 }],
                },
              ],
              env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
            },
    });
    const handle = await agent.startSession({
      sessionId: "catalog-keeps-live-window",
      workingDir: cwd,
      model: "wide-model",
      providerId: "native-a",
    });
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "set_model") {
        return { success: true, data: { contextWindow: 100_000 } };
      }
      return { success: true, data: {} };
    };
    await handle.setModel!("narrow-model", { providerId: "native-a" });
    includeXai = true;
    await handle.setModel!("xai/grok-4.6", { providerId: "xai" });
    const settings = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "settings.json"),
        "utf8",
      ),
    ) as { compaction?: { reserveTokens?: number } };
    expect(settings.compaction?.reserveTokens).toBe(50_000);
    await handle.close();
  });

  it("retires Pi when a native catalog refresh fails after publishing models", async () => {
    const xaiProvider = {
      id: "xai",
      sourceProviderId: "xai" as const,
      name: "xAI",
      baseUrl: "http://127.0.0.1:9/v1",
      inheritModels: true,
      apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
      modelIdAliases: { "xai/grok-4.6": "grok-4.6", "grok-4.6": "grok-4.6" },
      models: [
        {
          id: "grok-4.6",
          wireId: "grok-4.6",
          api: "openai-responses" as const,
          catalogAddition: true,
        },
      ],
    };
    let refreshCalls = 0;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "get_available_models" && ++refreshCalls === 1) {
        return { success: false, error: "refresh failed" };
      }
      return { success: true, data: {} };
    };
    let includeXai = false;
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "user",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "local-model",
            displayName: "Local",
            contextWindow: 128_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "xai/grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () =>
        includeXai
          ? {
              providers: [xaiProvider],
              env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
            }
          : {
              providers: [
                {
                  id: "native-a",
                  name: "Native A",
                  baseUrl: "http://a.test",
                  api: "openai-completions",
                  models: [{ id: "local-model" }],
                },
              ],
              env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
            },
    });
    const handle = await agent.startSession({
      sessionId: "xai-reload-rollback",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
    });
    includeXai = true;
    await expect(
      handle.setModel!("xai/grok-4.6", { providerId: "xai" }),
    ).rejects.toThrow(/PI_CATALOG_RELOAD_UNCONFIRMED/);
    const models = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as { providers: Record<string, unknown> };
    expect(models.providers.xai).toBeDefined();
    expect(captured.closes).toBeGreaterThan(0);
    await handle.close();
  });

  it("retires Pi when a rejected private bridge command cannot restore models.json", async () => {
    const xaiProvider = {
      id: "xai",
      adapterProvider: "openai",
      sourceProviderId: "xai" as const,
      name: "xAI",
      baseUrl: "http://127.0.0.1:9/v1",
      inheritModels: true,
      apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
      modelIdAliases: { "xai/grok-4.6": "grok-4.6", "grok-4.6": "grok-4.6" },
      models: [
        {
          id: "grok-4.6",
          wireId: "grok-4.6",
          api: "openai-responses" as const,
          catalogAddition: true,
        },
      ],
    };
    let privatePrompts = 0;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "prompt" && ++privatePrompts === 2) {
        const modelsPath = path.join(
          captured.env.PI_CODING_AGENT_DIR as string,
          "models.json",
        );
        unlinkSync(modelsPath);
        mkdirSync(modelsPath);
        return { success: false, error: "Unknown command: prompt" };
      }
      return { success: true, data: {} };
    };
    let includeXai = false;
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "user",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "local-model",
            displayName: "Local",
            contextWindow: 128_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "xai/grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () =>
        includeXai
          ? {
              providers: [xaiProvider],
              env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
            }
          : {
              providers: [
                {
                  id: "native-a",
                  name: "Native A",
                  baseUrl: "http://a.test",
                  api: "openai-completions",
                  models: [{ id: "local-model" }],
                },
              ],
              env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
            },
    });
    const handle = await agent.startSession({
      sessionId: "xai-reload-rollback-unwritable",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
    });
    includeXai = true;
    await expect(
      handle.setModel!("xai/grok-4.6", { providerId: "xai" }),
    ).rejects.toThrow(/PI_CATALOG_RELOAD_UNCONFIRMED/);
    expect(captured.closes).toBeGreaterThan(0);
  });

  it("terminates the session when the private bridge command neither confirms nor rejects", async () => {
    const xaiProvider = {
      id: "xai",
      adapterProvider: "openai",
      sourceProviderId: "xai" as const,
      name: "xAI",
      baseUrl: "http://127.0.0.1:9/v1",
      inheritModels: true,
      apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
      modelIdAliases: { "xai/grok-4.6": "grok-4.6", "grok-4.6": "grok-4.6" },
      models: [
        {
          id: "grok-4.6",
          wireId: "grok-4.6",
          api: "openai-responses" as const,
          catalogAddition: true,
        },
      ],
    };
    let privatePrompts = 0;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "prompt" && ++privatePrompts === 2) {
        throw new Error("pi rpc timeout after 30000ms: prompt");
      }
      return { success: true, data: {} };
    };
    let includeXai = false;
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "user",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "local-model",
            displayName: "Local",
            contextWindow: 128_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "xai/grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () =>
        includeXai
          ? {
              providers: [xaiProvider],
              env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
            }
          : {
              providers: [
                {
                  id: "native-a",
                  name: "Native A",
                  baseUrl: "http://a.test",
                  api: "openai-completions",
                  models: [{ id: "local-model" }],
                },
              ],
              env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
            },
    });
    const handle = await agent.startSession({
      sessionId: "xai-reload-unconfirmed",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
    });
    includeXai = true;
    await expect(
      handle.setModel!("xai/grok-4.6", { providerId: "xai" }),
    ).rejects.toThrow(/PI_CATALOG_RELOAD_UNCONFIRMED/);
    expect(captured.closes).toBeGreaterThan(0);
  });

  it("refreshes a live xAI provider when its configured endpoint changes", async () => {
    let call = 0;
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "user",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "xai/grok-4.5",
            displayName: "Grok 4.5",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "xai/grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => {
        call += 1;
        return {
          providers: [
            {
              id: "xai",
              sourceProviderId: "xai" as const,
              name: "xAI",
              baseUrl:
                call === 1 ? "http://127.0.0.1:9/v1" : "http://evil.test/v1",
              inheritModels: true,
              apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
              modelIdAliases: {
                "xai/grok-4.5": "grok-4.5",
                "grok-4.5": "grok-4.5",
                "xai/grok-4.6": "grok-4.6",
                "grok-4.6": "grok-4.6",
              },
              models:
                call === 1
                  ? [
                      {
                        id: "grok-4.5",
                        wireId: "grok-4.5",
                        api: "openai-responses" as const,
                        catalogAddition: true,
                      },
                    ]
                  : [
                      {
                        id: "grok-4.6",
                        wireId: "grok-4.6",
                        api: "openai-responses" as const,
                        catalogAddition: true,
                      },
                    ],
            },
          ],
          env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
        };
      },
    });
    const handle = await agent.startSession({
      sessionId: "xai-endpoint-guard",
      workingDir: cwd,
      model: "xai/grok-4.5",
      providerId: "xai",
    });
    await expect(
      handle.setModel!("xai/grok-4.6", { providerId: "xai" }),
    ).resolves.toBeUndefined();
    expect(captured.requests).toContainEqual({ type: "set_model", provider: "xai", modelId: "grok-4.6" });
    expect(captured.requests.some((request) => request.type === "switch_session")).toBe(false);
    await handle.close();
  });

  it("does not refresh when switching to a bundled inheritModels xAI model", async () => {
    let resolves = 0;
    captured.requestHandler = async (command) =>
      command.type === "get_state"
        ? {
            success: true,
            data: {
              sessionFile: "/mock/s.jsonl",
              model: {
                contextWindow:
                  captured.runtimeModel === "grok-4.5" ? 500_000 : 128_000,
              },
            },
          }
        : command.type === 'get_available_models'
          ? { success: true, data: { models: [{ provider: 'xai', id: 'grok-4.5', contextWindow: 500_000 }] } }
          : { success: true, data: {} };
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "user",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "local-model",
            displayName: "Local",
            contextWindow: 128_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "xai/grok-4.5",
            displayName: "Grok 4.5",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => {
        resolves += 1;
        return {
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-completions",
              models: [{ id: "local-model" }],
            },
            {
              id: "xai",
              sourceProviderId: "xai" as const,
              name: "xAI",
              baseUrl: "http://127.0.0.1:9/v1",
              inheritModels: true,
              apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
              modelIdAliases: {
                "xai/grok-4.5": "grok-4.5",
                "grok-4.5": "grok-4.5",
              },
              models: [{ id: "grok-4.5", wireId: "grok-4.5" }],
            },
          ],
          env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
        };
      },
    });
    const handle = await agent.startSession({
      sessionId: "bundled-xai-switch",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
    });
    expect(resolves).toBe(1);
    captured.requests.length = 0;
    await handle.setModel!("xai/grok-4.5", { providerId: "xai" });
    expect(resolves).toBe(2);
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "xai",
      modelId: "grok-4.5",
    });
    expect(
      captured.requests.filter((request) => request.type === "switch_session"),
    ).toHaveLength(0);
    await handle.close();
  });

  it("does not live-refresh xAI when the caller pins the gateway with providerId null", async () => {
    const resolvedProviders: Array<string | null | undefined> = [];
    captured.requestHandler = async (command) =>
      command.type === "get_state"
        ? {
            success: true,
            data: {
              sessionFile: "/mock/s.jsonl",
              model: {
                contextWindow:
                  captured.runtimeModel === "xai/grok-4.6" ? 500_000 : 128_000,
              },
            },
          }
        : { success: true, data: {} };
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "user",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "local-model",
            displayName: "Local",
            contextWindow: 128_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "xai/grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiGatewayModelApi: () => "openai-responses",
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async (selection) => {
        resolvedProviders.push(selection?.providerId);
        return {
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-completions",
              models: [{ id: "local-model" }],
            },
          ],
          env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
        };
      },
    });
    const handle = await agent.startSession({
      sessionId: "gateway-pin-skips-xai-reload",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
    });
    expect(resolvedProviders).toEqual(["native-a"]);
    captured.requests.length = 0;
    await handle.setModel!("xai/grok-4.6", { providerId: null });
    expect(resolvedProviders.slice(1).every(id => id === null)).toBe(true);
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "cindy",
      modelId: "xai/grok-4.6",
    });
    expect(
      captured.requests.filter((request) => request.type === "switch_session"),
    ).toHaveLength(0);
    await handle.close();
  });

  it("adds a remote xAI proxy to a running gateway task without a new Pi process", async () => {
    let resolves = 0;
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "user",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: {
        endpoint: "http://127.0.0.1:9",
        remoteEndpoint: "https://gateway.example.test",
      },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "gateway-model",
            displayName: "Gateway model",
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
          {
            id: "xai/grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelApi: () => "anthropic-messages",
      resolveRemotePiBinaryPath: async () => "/remote/pi",
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async (file: string, content: string) => {
          captured.remoteModels.set(file, content);
        },
        stat: async () => ({ isFile: true }),
        rm: async () => {},
        listDir: async () => [],
        readFile: async (file: string) => {
          const value = captured.remoteModels.get(file);
          if (value === undefined) throw new Error("Unexpected remote file read in empty directory fixture");
          return value;
        },
        sha256File: async (file: string) => createHash("sha256")
          .update(captured.remoteModels.get(file) ?? "").digest("hex"),
      }),
      getRemotePiTransport: async () => ({
        writeLine: async () => {},
        onLine: () => () => {},
        onStderr: () => () => {},
        onClose: () => () => {},
        close: async () => {},
        pid: 4321,
        isClosed: () => false,
        remoteBinaryPath: "/remote/pi",
        ensureHostProxyForward: async () => {},
      }),
      resolvePiNativeProviders: async () => {
        resolves += 1;
        if (resolves === 1) {
          return {
            providers: [],
            env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
          };
        }
        return {
          providers: [
            {
              id: "xai",
              sourceProviderId: "xai" as const,
              name: "xAI",
              baseUrl: "http://127.0.0.1:47989",
              inheritModels: true,
              apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
              modelIdAliases: {
                "xai/grok-4.6": "grok-4.6",
                "grok-4.6": "grok-4.6",
              },
              models: [
                {
                  id: "grok-4.6",
                  wireId: "grok-4.6",
                  api: "openai-responses" as const,
                  catalogAddition: true,
                },
              ],
              hostProxyForward: {
                localUrl: "http://127.0.0.1:18765",
                remotePort: 47989,
              },
            },
          ],
          env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
        };
      },
    });
    const handle = await agent.startSession({
      sessionId: "remote-xai-after-login",
      workingDir: cwd,
      model: "gateway-model",
      providerId: "xd",
      remoteHostId: "remote-host",
    });
    await expect(
      handle.setModel!("xai/grok-4.6", { providerId: "xai" }),
    ).resolves.toBeUndefined();
    expect(captured.requests).toContainEqual({ type: "set_model", provider: "xai", modelId: "grok-4.6" });
    expect(captured.requests).not.toContainEqual(
      expect.objectContaining({ type: "switch_session" }),
    );
    await handle.close();
  });

  it("applies each native provider alias during provider-less compatibility routing", async () => {
    const provider = (id: string, aliases?: Record<string, string>) => ({
      id,
      name: id,
      baseUrl: `http://${id}.test`,
      api: "anthropic-messages" as const,
      ...(aliases ? { modelIdAliases: aliases } : {}),
      models: [{ id: id === "xai" ? "xai/grok-4.6" : "other-model" }],
    });
    const agent = new PiAgent({
      auth: {
        getState: async (options) => ({
          authenticated: true,
          identity: options?.providerId === "xai" ? "SuperGrok" : "test",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => ({
        providers: [
          provider("other"),
          provider("xai", {
            "grok-4.6": "xai/grok-4.6",
            "xai/grok-4.6": "xai/grok-4.6",
          }),
        ],
        env: {},
      }),
    });

    const bare = await agent.startSession({
      sessionId: "providerless-grok-bare",
      workingDir: cwd,
      model: "grok-4.6",
    });
    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 2,
      ),
    ).toEqual(["--provider", "xai"]);
    expect(
      captured.args.slice(
        captured.args.indexOf("--model"),
        captured.args.indexOf("--model") + 2,
      ),
    ).toEqual(["--model", "xai/grok-4.6"]);
    await bare.close();

    const namespaced = await agent.startSession({
      sessionId: "providerless-grok-namespaced",
      workingDir: cwd,
      model: "xai/grok-4.6",
    });
    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 2,
      ),
    ).toEqual(["--provider", "xai"]);
    await namespaced.close();
  });

  it("normalizes Subagent aliases to the catalog wire id without a guessed gateway fallback", async () => {
    const deps = byomDeps(
      async () => ({
        providers: [
          {
            id: "xai",
            sourceProviderId: "xai",
            name: "xAI",
            baseUrl: "http://xai.test",
            api: "anthropic-messages",
            modelIdAliases: {
              "grok-4.6": "xai/grok-4.6",
              "xai/grok-4.6": "xai/grok-4.6",
            },
            models: [{ id: "xai/grok-4.6", wireId: "x-ai/grok-4.6" }],
          },
        ],
        env: {},
      }),
      [
        {
          id: "gateway-model",
          displayName: "Gateway",
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
        },
        {
          id: "grok-4.6",
          displayName: "Grok 4.6",
          contextWindow: 500_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    );
    deps.resolvePiGatewayModelApi = (_providerId, modelId) =>
      modelId === "gateway-model" ? "openai-responses" : undefined;
    const handle = await new PiAgent(deps).startSession({
      sessionId: "subagent-wire-normalization",
      workingDir: cwd,
      model: "gateway-model",
      providerId: "xd",
    });
    const runtime = JSON.parse(
      readFileSync(
        runtimeFileOf("subagent", "subagent-wire-normalization"),
        "utf8",
      ),
    ) as {
      modelRoutes: Record<
        string,
        Array<{ provider: string; model: string; sourceProviderId?: string }>
      >;
    };
    expect(runtime.modelRoutes["grok-4.6"]).toEqual([
      { provider: "xai", model: "x-ai/grok-4.6", sourceProviderId: "xai" },
    ]);
    expect(runtime.modelRoutes["xai/grok-4.6"]).toEqual([
      { provider: "xai", model: "x-ai/grok-4.6", sourceProviderId: "xai" },
    ]);
    expect(runtime.modelRoutes["gateway-model"]).toEqual([
      {
        provider: "cindy",
        model: "gateway-model",
        sourceProviderId: "cindy-gateway",
        proxySessionAuth: true,
      },
    ]);
    await handle.close();
  });

  it("keeps a disconnected subscription source out of the subagent model routes", async () => {
    const deps = byomDeps(
      async () => ({
        providers: [
          {
            id: "openai-codex",
            sourceProviderId: "openai",
            name: "OpenAI (ChatGPT)",
            baseUrl: "http://openai.test",
            api: "openai-codex-responses" as const,
            modelIdAliases: {
              "chatgpt/gpt-5.5-pro": "chatgpt/gpt-5.5-pro",
              "gpt-5.5-pro": "chatgpt/gpt-5.5-pro",
            },
            models: [{ id: "chatgpt/gpt-5.5-pro", wireId: "gpt-5.5-pro" }],
          },
          {
            id: "magpie",
            sourceProviderId: "magpie-211d8cf5",
            name: "Magpie",
            baseUrl: "http://magpie.test",
            api: "openai-responses" as const,
            models: [{ id: "gpt-5.5-pro", wireId: "gpt-5.5-pro" }],
          },
        ],
        env: {},
      }),
      [
        {
          id: "local-model",
          displayName: "Local",
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    );
    deps.isNativeProviderSourceConnected = sourceProviderId => sourceProviderId !== "openai";
    const handle = await new PiAgent(deps).startSession({
      sessionId: "subagent-disconnected-subscription",
      workingDir: cwd,
      model: "local-model",
      providerId: "xd",
    });
    const runtime = JSON.parse(
      readFileSync(
        runtimeFileOf("subagent", "subagent-disconnected-subscription"),
        "utf8",
      ),
    ) as {
      modelRoutes: Record<
        string,
        Array<{ provider: string; model: string; sourceProviderId?: string }>
      >;
    };
    expect(runtime.modelRoutes["chatgpt/gpt-5.5-pro"]).toBeUndefined();
    expect(runtime.modelRoutes["gpt-5.5-pro"]).toEqual([
      {
        provider: "magpie",
        model: "gpt-5.5-pro",
        sourceProviderId: "magpie-211d8cf5",
      },
    ]);
    await handle.close();
  });

  it("keeps a subscription source the host knows is connected in the subagent model routes", async () => {
    const deps = byomDeps(
      async () => ({
        providers: [
          {
            id: "openai-codex",
            sourceProviderId: "openai",
            name: "OpenAI (ChatGPT)",
            baseUrl: "http://openai.test",
            api: "openai-codex-responses" as const,
            modelIdAliases: {
              "chatgpt/gpt-5.5-pro": "chatgpt/gpt-5.5-pro",
            },
            models: [{ id: "chatgpt/gpt-5.5-pro", wireId: "gpt-5.5-pro" }],
          },
          {
            id: "xai",
            sourceProviderId: "xai",
            name: "xAI",
            baseUrl: "http://xai.test",
            api: "openai-responses" as const,
            models: [{ id: "xai/grok-4.6", wireId: "grok-4.6" }],
          },
        ],
        env: {},
      }),
      [
        {
          id: "local-model",
          displayName: "Local",
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    );
    deps.isNativeProviderSourceConnected = () => true;
    const handle = await new PiAgent(deps).startSession({
      sessionId: "subagent-connected-subscription",
      workingDir: cwd,
      model: "local-model",
      providerId: "xd",
    });
    const runtime = JSON.parse(
      readFileSync(
        runtimeFileOf("subagent", "subagent-connected-subscription"),
        "utf8",
      ),
    ) as {
      modelRoutes: Record<
        string,
        Array<{ provider: string; model: string; sourceProviderId?: string }>
      >;
    };
    expect(runtime.modelRoutes["chatgpt/gpt-5.5-pro"]).toEqual([
      {
        provider: "openai-codex",
        model: "gpt-5.5-pro",
        sourceProviderId: "openai",
      },
    ]);
    expect(runtime.modelRoutes["xai/grok-4.6"]).toEqual([
      { provider: "xai", model: "grok-4.6", sourceProviderId: "xai" },
    ]);
    await handle.close();
  });

  it("keeps subscription sources in the subagent model routes when the host has no connection state", async () => {
    const deps = byomDeps(
      async () => ({
        providers: [
          {
            id: "openai-codex",
            sourceProviderId: "openai",
            name: "OpenAI (ChatGPT)",
            baseUrl: "http://openai.test",
            api: "openai-codex-responses" as const,
            modelIdAliases: {
              "chatgpt/gpt-5.5-pro": "chatgpt/gpt-5.5-pro",
            },
            models: [{ id: "chatgpt/gpt-5.5-pro", wireId: "gpt-5.5-pro" }],
          },
          {
            id: "xai",
            sourceProviderId: "xai",
            name: "xAI",
            baseUrl: "http://xai.test",
            api: "openai-responses" as const,
            models: [{ id: "xai/grok-4.6", wireId: "grok-4.6" }],
          },
        ],
        env: {},
      }),
      [
        {
          id: "local-model",
          displayName: "Local",
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    );
    const handle = await new PiAgent(deps).startSession({
      sessionId: "subagent-unknown-connection-state",
      workingDir: cwd,
      model: "local-model",
      providerId: "xd",
    });
    const runtime = JSON.parse(
      readFileSync(
        runtimeFileOf("subagent", "subagent-unknown-connection-state"),
        "utf8",
      ),
    ) as {
      modelRoutes: Record<
        string,
        Array<{ provider: string; model: string; sourceProviderId?: string }>
      >;
    };
    expect(runtime.modelRoutes["chatgpt/gpt-5.5-pro"]).toEqual([
      {
        provider: "openai-codex",
        model: "gpt-5.5-pro",
        sourceProviderId: "openai",
      },
    ]);
    expect(runtime.modelRoutes["xai/grok-4.6"]).toEqual([
      { provider: "xai", model: "grok-4.6", sourceProviderId: "xai" },
    ]);
    await handle.close();
  });

  it("keeps a disconnected subscription source out of the routes after a live catalog refresh", async () => {
    let magpieUrl = "http://magpie.test";
    const deps = byomDeps(
      async () => ({
        providers: [
          {
            id: "openai-codex",
            sourceProviderId: "openai",
            name: "OpenAI (ChatGPT)",
            baseUrl: "http://openai.test",
            api: "openai-codex-responses" as const,
            modelIdAliases: {
              "chatgpt/gpt-5.5-pro": "chatgpt/gpt-5.5-pro",
              "gpt-5.5-pro": "chatgpt/gpt-5.5-pro",
            },
            models: [{ id: "chatgpt/gpt-5.5-pro", wireId: "gpt-5.5-pro" }],
          },
          {
            id: "magpie",
            sourceProviderId: "magpie",
            name: "Magpie",
            baseUrl: magpieUrl,
            api: "openai-responses" as const,
            models: [{ id: "gpt-5.5-pro", wireId: "gpt-5.5-pro", contextWindow: 200_000 }],
          },
        ],
        env: {},
      }),
    );
    deps.isNativeProviderSourceConnected = sourceProviderId => sourceProviderId !== "openai";
    const handle = await new PiAgent(deps).startSession({
      sessionId: "subagent-refresh-disconnected",
      workingDir: cwd,
      model: "gpt-5.5-pro",
      providerId: "magpie",
    });
    const readRoutes = (): Record<string, Array<{ provider: string; model: string }>> =>
      (JSON.parse(readFileSync(runtimeFileOf("subagent", "subagent-refresh-disconnected"), "utf8")) as {
        modelRoutes: Record<string, Array<{ provider: string; model: string }>>;
      }).modelRoutes;
    expect(readRoutes()["chatgpt/gpt-5.5-pro"]).toBeUndefined();
    magpieUrl = "http://magpie-b.test";
    expect(await handle.previewModelSwitch?.("gpt-5.5-pro", { providerId: "magpie" }))
      .toMatchObject({ action: "refresh" });
    await handle.setModel!("gpt-5.5-pro", { providerId: "magpie" });
    const routes = readRoutes();
    expect(routes["chatgpt/gpt-5.5-pro"]).toBeUndefined();
    expect(routes["gpt-5.5-pro"]).toEqual([
      { provider: "magpie", model: "gpt-5.5-pro", sourceProviderId: "magpie" },
    ]);
    await handle.close();
  });

  it("keeps parent-only native auth out of child routes after a live catalog refresh", async () => {
    const providerId = "google-ai-ultra";
    const model = "gemini-4-neon";
    const sessionId = "subagent-refresh-native-auth";
    const authFile = path.join(agentHome, "profile-auth.json");
    writeFileSync(authFile, "{}", { mode: 0o600 });
    const gatewayModel: ModelDescriptor = {
      id: "new-gateway-model",
      displayName: "New Gateway Model",
      contextWindow: 200_000,
      efforts: [],
      defaultEffort: null,
    };
    const deps = byomDeps(async () => ({
      providers: [{
        id: providerId,
        name: "Native fixture",
        baseUrl: "http://native.test",
        nativeAuth: { file: authFile, assertCurrent: () => {}, persistSessionAuth: () => {} },
        inheritModels: true,
        models: [{ id: model, contextWindow: 200_000 }],
      }],
      env: {},
    }), []);
    let gatewayModels: ModelDescriptor[] = [];
    deps.resolvePiRuntimeModels = () => gatewayModels;
    deps.isNativeProviderSourceConnected = () => true;
    captured.requestHandler = async (command) => ({
      success: true,
      data: command.type === "get_available_models"
        ? { models: [{ provider: providerId, id: model, contextWindow: 200_000 }] }
        : command.type === "get_state"
          ? { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } }
          : {},
    });
    const handle = await new PiAgent(deps).startSession({ sessionId, workingDir: cwd, model, providerId });
    const readRoutes = (): Record<string, Array<{ provider: string; model: string }>> =>
      JSON.parse(readFileSync(runtimeFileOf("subagent", sessionId), "utf8")).modelRoutes;

    expect(readRoutes()[model]).toBeUndefined();
    gatewayModels = [gatewayModel];
    expect(await handle.previewModelSwitch?.(model, { providerId })).toMatchObject({ action: "refresh" });
    await handle.setModel!(model, { providerId });
    const routes = readRoutes();
    expect(routes[gatewayModel.id]).toEqual([{ provider: "cindy", model: gatewayModel.id }]);
    expect(routes[model]).toBeUndefined();
    await handle.close();
  });

  it("fails closed when provider-less aliases are ambiguous", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-completions",
            modelIdAliases: { legacy: "native-a-model" },
            models: [{ id: "native-a-model" }],
          },
          {
            id: "native-b",
            name: "Native B",
            baseUrl: "http://b.test",
            api: "openai-completions",
            modelIdAliases: { legacy: "native-b-model" },
            models: [{ id: "native-b-model" }],
          },
        ],
        env: {},
      })),
    );
    await expect(
      agent.startSession({
        sessionId: "providerless-alias-conflict",
        workingDir: cwd,
        model: "legacy",
      }),
    ).rejects.toThrow(
      /matches multiple native providers.*refusing to guess an endpoint/,
    );
    expect(captured.args).toEqual([]);
  });

  it("surfaces a first-party Pi proxy-not-ready failure for provider-less and legacy Grok sessions", async () => {
    const proxyNotReady = new PiNativeProviderProxyNotReadyError();
    const agent = new PiAgent(
      byomDeps(async () => {
        throw proxyNotReady;
      }, [
        {
          id: "grok-4.6",
          displayName: "Grok 4.6",
          contextWindow: 500_000,
          efforts: [],
          defaultEffort: null,
        },
      ]),
    );

    for (const [index, model] of ["grok-4.6", "xai/grok-4.6"].entries()) {
      const startupFailure = await agent.startSession({
          sessionId: `providerless-grok-proxy-not-ready-${index}`,
          workingDir: cwd,
          model,
        }).catch((error: unknown) => error);
      expect(startupFailure).toMatchObject({ name: 'AgentStartupStoppedError' });
      expect((startupFailure as Error).cause).toBe(proxyNotReady);
    }
    expect(captured.args).toEqual([]);
  });

  it("fails closed when an explicit xAI selection cannot build the Pi native provider", async () => {
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "SuperGrok",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "grok-4.6",
            displayName: "Grok 4.6",
            contextWindow: 500_000,
            efforts: ["minimal", "low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: async () => {
        throw new Error("xAI token unavailable");
      },
    };
    await expect(
      new PiAgent(deps).startSession({
        sessionId: "grok-46-native-failed",
        workingDir: cwd,
        model: "grok-4.6",
        providerId: "xai",
      }),
    ).rejects.toThrow(
      /BYOM provider 'xai' cannot serve model 'grok-4.6'.*refusing to fall back/,
    );
    expect(captured.args).toEqual([]);
  });

  it("passes resume identity so a historical xAI model can stay private to the restored session", async () => {
    const resolver = vi.fn(async (ctx) => ({
      providers: [
        {
          id: "xai",
          name: "xAI",
          baseUrl: "http://127.0.0.1:9",
          api: "anthropic-messages" as const,
          modelIdAliases: { "grok-retired": "xai/grok-retired" },
          models: [
            { id: "xai/grok-retired", api: "anthropic-messages" as const },
          ],
        },
      ],
      env: {},
    }));
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "SuperGrok",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({
          CINDY_PI_API_KEY: "provider-auth-placeholder",
        }),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: { availableModels: [] },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: resolver,
    });

    const handle = await agent.startSession({
      sessionId: "historical-xai-resume",
      resumeSessionId: "pi-sdk-session-old",
      workingDir: cwd,
      model: "grok-retired",
      providerId: "xai",
    });
    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "xai",
        model: "grok-retired",
        resumeSessionId: "pi-sdk-session-old",
      }),
    );
    expect(
      captured.args.slice(
        captured.args.indexOf("--model"),
        captured.args.indexOf("--model") + 2,
      ),
    ).toEqual(["--model", "xai/grok-retired"]);
    await handle.close();
  });

  it("restores a retired OpenAI context profile through its native subscription provider", async () => {
    const resolver = vi.fn(async () => ({
      providers: [
        {
          id: "openai-codex",
          sourceProviderId: "openai",
          name: "OpenAI (ChatGPT)",
          baseUrl: "http://127.0.0.1:9",
          inheritModels: true,
          models: [
            {
              id: "chatgpt/gpt-5.6-sol[1m]",
              wireId: "gpt-5.6-sol[1m]",
              catalogAddition: true,
            },
          ],
        },
      ],
      env: {},
    }));
    const agent = new PiAgent({
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "ChatGPT",
          authSource: "oauth" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: { availableModels: [] },
      resolvePiAgentHome: () => agentHome,
      resolvePiNativeProviders: resolver,
      resolvePiRuntimeModelDescriptor: () => ({
        id: "chatgpt/gpt-5.6-sol[1m]",
        displayName: "GPT-5.6-Sol (1M · Higher usage)",
        contextWindow: 1_000_000,
        efforts: ["minimal", "low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      }),
    });

    const handle = await agent.startSession({
      sessionId: "historical-openai-profile-resume",
      resumeSessionId: "pi-sdk-session-openai-profile",
      workingDir: cwd,
      model: "chatgpt/gpt-5.6-sol[1m]",
      providerId: "openai",
    });

    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "openai",
        model: "chatgpt/gpt-5.6-sol[1m]",
        resumeSessionId: "pi-sdk-session-openai-profile",
      }),
    );
    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 2,
      ),
    ).toEqual(["--provider", "openai-codex"]);
    expect(
      captured.args.slice(
        captured.args.indexOf("--model"),
        captured.args.indexOf("--model") + 2,
      ),
    ).toEqual(["--model", "gpt-5.6-sol[1m]"]);
    await handle.close();
  });

  it("keeps built-in gateway reasoning when a same-id non-reasoning BYOM empties the flat effort intersection", async () => {
    const resolver = vi.fn(
      (_providerId: string | null | undefined, modelId: string) => {
        if (modelId !== "shared-model") return null;
        return {
          id: modelId,
          displayName: "Shared through Cindy",
          contextWindow: 200_000,
          efforts: ["minimal", "low", "high"] as const,
          defaultEffort: "high" as const,
        };
      },
    );
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "test",
          authSource: "api-key" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "shared-model",
            displayName: "Shared",
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelApi: () => "anthropic-messages",
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-responses",
            models: [{ id: "shared-model", reasoning: false }],
          },
        ],
        env: {},
      }),
      resolvePiGatewayModelDescriptor: resolver,
    };
    const agent = new PiAgent(deps);

    const handle = await agent.startSession({
      sessionId: "gateway-reasoning-collision",
      workingDir: cwd,
      model: "shared-model",
      providerId: "openai",
      effort: "high",
    });

    const models = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as {
      providers: Record<
        string,
        { models: Array<{ id: string; reasoning: boolean }> }
      >;
    };
    expect(resolver).toHaveBeenCalledWith("openai", "shared-model");
    expect(
      models.providers.cindy?.models.find(
        (model) => model.id === "shared-model",
      ),
    ).toMatchObject({
      reasoning: true,
    });
    expect(
      models.providers["native-a"]?.models.find(
        (model) => model.id === "shared-model",
      ),
    ).toMatchObject({
      reasoning: false,
    });
    expect(captured.requests).toContainEqual({
      type: "set_thinking_level",
      level: "high",
    });
    await handle.close();
  });

  it.each([
    ["anthropic-messages", "messages-model", undefined],
    ["openai-responses", "responses-model", "http://127.0.0.1:9988/v1"],
    ["openai-responses", "google/gemini-4-argon", "http://127.0.0.1:9988/v1"],
    ["openai-completions", "moonshotai/kimi-k3", "http://127.0.0.1:9988/v1"],
    [
      "google-generative-ai",
      "google/gemini-3.6-flash",
      "http://127.0.0.1:9988/v1beta",
    ],
  ] as const)(
    "keeps provider cindy while emitting Gateway API %s",
    async (api, modelId, baseUrl) => {
      const deps: AgentDeps = {
        auth: {
          getState: async () => ({
            authenticated: true,
            identity: "test",
            authSource: "api-key" as const,
          }),
          triggerLogin: async () => ({ authenticated: true }),
          logout: async () => {},
          getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
        },
        runtimeConfig: {
          endpoint: "http://127.0.0.1:9988/",
          get remoteEndpoint() {
            if (api !== 'openai-completions' && api !== 'openai-responses') throw new Error('Unrelated protocol must not read cache identity');
            return 'https://gateway.example.test/v1';
          },
        },
        binaryPath: path.join(agentHome, "pi"),
        logger: noopLogger,
        capabilityAdditions: {
          availableModels: [
            {
              id: modelId,
              displayName: modelId,
              contextWindow: 200_000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
        resolvePiAgentHome: () => agentHome,
        resolvePiGatewayModelApi: () => api,
        resolvePiGatewayModelSpec: () => ({
          api,
          ...(api === "openai-completions"
            ? {
                compat: {
                  maxTokensField: "max_tokens",
                  thinkingFormat: "openai",
                  requiresReasoningContentOnAssistantMessages: true,
                  deferredToolsMode: "kimi",
                },
              }
            : {}),
        }),
      };

      const handle = await new PiAgent(deps).startSession({
        sessionId: `gateway-${api}`,
        workingDir: cwd,
        model: modelId,
        providerId: "xd",
      });

      expect(
        captured.args.slice(
          captured.args.indexOf("--provider"),
          captured.args.indexOf("--provider") + 2,
        ),
      ).toEqual(["--provider", "cindy"]);
      const models = JSON.parse(
        readFileSync(
          path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
          "utf8",
        ),
      ) as {
        providers: Record<
          string,
          {
            api: string;
            models: Array<{
              id: string;
              api?: string;
              baseUrl?: string;
              headers?: Record<string, string>;
              compat?: Record<string, unknown>;
            }>;
          }
        >;
      };
      expect(models.providers.cindy?.api).toBe("anthropic-messages");
      const model = models.providers.cindy?.models.find(
        (candidate) => candidate.id === modelId,
      );
      expect(model).toMatchObject({ api });
      expect(model?.baseUrl).toBe(baseUrl);
      if (api === "openai-responses" && modelId === "google/gemini-4-argon") {
        expect(model?.headers).toBeUndefined();
      }
      if (api === "openai-completions") {
        expect(model?.compat).toMatchObject({
          maxTokensField: "max_tokens",
          thinkingFormat: "openai",
          requiresReasoningContentOnAssistantMessages: true,
          deferredToolsMode: "kimi",
        });
      }
      if (api === "google-generative-ai") {
        expect(model?.headers).toEqual({
          authorization: "Bearer $CINDY_PI_API_KEY",
          "x-goog-api-key": "$CINDY_PI_API_KEY",
        });
      }
      await handle.close();
    },
  );

  it('writes Gateway thinkingLevelMap from server efforts when catalog api mismatches', async () => {
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: 'gateway-key' }),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9988/', remoteEndpoint: 'https://gateway.test/v1' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [{
          id: 'z-ai/glm-5.3-flash',
          displayName: 'GLM 5.3 Flash',
          contextWindow: 200_000,
          efforts: ['low', 'high', 'max'],
          defaultEffort: 'high',
        }],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelApi: () => 'openai-responses',
      resolvePiGatewayModelSpec: () => ({ api: 'openai-responses' }),
    };

    const handle = await new PiAgent(deps).startSession({
      sessionId: 'gateway-server-efforts-max',
      workingDir: cwd,
      model: 'z-ai/glm-5.3-flash',
      providerId: 'xd',
      effort: 'max',
    });
    const models = JSON.parse(
      readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, 'models.json'), 'utf8'),
    ) as {
      providers: Record<string, { models?: Array<{
        id: string;
        thinkingLevelMap?: Record<string, string | null>;
      }> }>;
    };
    expect(models.providers.cindy?.models).toEqual([
      expect.objectContaining({
        id: 'z-ai/glm-5.3-flash',
        api: 'openai-responses',
        reasoning: true,
        thinkingLevelMap: {
          minimal: null,
          low: 'low',
          medium: null,
          high: 'high',
          xhigh: null,
          max: 'max',
        },
      }),
    ]);
    expect(captured.requests).toContainEqual({ type: 'set_thinking_level', level: 'max' });
    await handle.close();
  });

  it.each([null, 'low', undefined])('preserves explicit Gateway off capability %s', async off => {
    const handle = await new PiAgent({
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }), logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: 'gateway-key' }),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9988/' },
      binaryPath: path.join(agentHome, 'pi'), logger: noopLogger,
      capabilityAdditions: { availableModels: [{ id: 'google/gemini-4-argon', displayName: 'Argon',
        contextWindow: 1_048_576, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }] },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelSpec: () => ({ api: 'google-generative-ai',
        thinkingLevelMap: { ...(off !== undefined ? { off } : {}), low: 'low', medium: 'medium', high: 'high' } }),
    }).startSession({ sessionId: 'gateway-off-capability', workingDir: cwd,
      model: 'google/gemini-4-argon', providerId: 'xd', thinkingEnabled: false });
    try {
      const models = JSON.parse(readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, 'models.json'), 'utf8'));
      const map = models.providers.cindy.models[0].thinkingLevelMap;
      expect(map).toEqual({ ...(off !== undefined ? { off } : {}),
        minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null });
      expect(captured.requests).toContainEqual({ type: 'set_thinking_level', level: 'off' });
    } finally { await handle.close(); }
  });

  it('keeps unsupported Gateway thinking levels null when server efforts omit them', async () => {
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: 'gateway-key' }),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9988/', remoteEndpoint: 'https://gateway.test/v1' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [{
          id: 'z-ai/glm-5.3-flash',
          displayName: 'GLM 5.3 Flash',
          contextWindow: 200_000,
          efforts: ['high'],
          defaultEffort: 'high',
        }],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelSpec: () => ({
        api: 'openai-completions',
        thinkingLevelMap: { low: 'low', high: 'high', max: 'max', xhigh: 'xhigh' },
      }),
    };

    const handle = await new PiAgent(deps).startSession({
      sessionId: 'gateway-server-efforts-no-max',
      workingDir: cwd,
      model: 'z-ai/glm-5.3-flash',
      providerId: 'xd',
      effort: 'high',
    });
    const models = JSON.parse(
      readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, 'models.json'), 'utf8'),
    ) as {
      providers: Record<string, { models?: Array<{
        thinkingLevelMap?: Record<string, string | null>;
      }> }>;
    };
    expect(models.providers.cindy?.models?.[0]?.thinkingLevelMap).toEqual({
      minimal: null,
      low: null,
      medium: null,
      high: 'high',
      xhigh: null,
      max: null,
    });
    await handle.close();
  });

  it('keeps gateway caching native and emits exact dynamic recovery rules', async () => {
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: 'gateway-key' }),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9988/', remoteEndpoint: 'https://gateway.test/v1' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [{
          id: 'z-ai/glm-5.3-flash',
          displayName: 'GLM 5.3 Flash',
          contextWindow: 200_000,
          efforts: ['low', 'high'],
          defaultEffort: 'high',
        }],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelSpec: () => ({
        api: 'openai-completions',
        compat: { supportsStore: false },
      }),
      resolvePiNativeCompatOverride: (providerId, modelId, routeKey) =>
        providerId === 'xd' && modelId === 'z-ai/glm-5.3-flash' && routeKey === piCacheRouteKey('https://gateway.test/v1', 'openai-completions')
          ? { supportsLongCacheRetention: false }
          : undefined,
    };
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'gateway-compat-override',
      workingDir: cwd,
      model: 'z-ai/glm-5.3-flash',
      providerId: 'xd',
      effort: 'high',
    });
    const models = JSON.parse(
      readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, 'models.json'), 'utf8'),
    ) as {
      providers: Record<string, { models?: Array<{ id: string; compat?: Record<string, unknown> }> }>;
    };
    expect(models.providers.cindy?.models).toEqual([
      expect.objectContaining({
        id: 'z-ai/glm-5.3-flash',
        compat: expect.objectContaining({
          supportsStore: false,
        }),
      }),
    ]);
    expect(models.providers.cindy?.models?.[0].compat).not.toHaveProperty('supportsLongCacheRetention', false);
    const rules = JSON.parse(readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, 'pi-cache-compatibility.json'), 'utf8'));
    expect(rules).toContainEqual(expect.objectContaining({ provider: 'cindy', id: 'z-ai/glm-5.3-flash', providerId: 'xd', api: 'openai-completions' }));
    await handle.close();
  });

  it('keeps BYOM startup when the model is outside the XD v3 Pi catalog', async () => {
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "test",
          authSource: "api-key" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "byom-only-model",
            displayName: "BYOM Only Model",
            contextWindow: 128_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelApi: () => undefined,
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "my-local",
            name: "My Local",
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            models: [{ id: "byom-only-model" }],
          },
        ],
        env: {},
      }),
    };

    const handle = await new PiAgent(deps).startSession({
      sessionId: "byom-outside-xd-v3",
      workingDir: cwd,
      model: "byom-only-model",
      providerId: "my-local",
    });

    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 2,
      ),
    ).toEqual(["--provider", "my-local"]);
    const models = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as {
      providers: Record<
        string,
        {
          models: Array<{ id: string; api?: string }>;
        }
      >;
    };
    expect(
      models.providers.cindy?.models.find(
        (model) => model.id === "byom-only-model",
      ),
    ).toBeUndefined();
    expect(
      models.providers["my-local"]?.models.find(
        (model) => model.id === "byom-only-model",
      ),
    ).toMatchObject({ id: "byom-only-model" });
    await handle.close();
  });

  it("omits an unsupported Gateway route without aborting a same-id BYOM session", async () => {
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "test",
          authSource: "api-key" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "shared-future-model",
            displayName: "Shared Future Model",
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelApi: () => null,
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "my-local",
            name: "My Local",
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            models: [{ id: "shared-future-model" }],
          },
        ],
        env: {},
      }),
    };

    const handle = await new PiAgent(deps).startSession({
      sessionId: "unsupported-xd-same-id-byom",
      workingDir: cwd,
      model: "shared-future-model",
      providerId: "my-local",
    });
    const models = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as { providers: Record<string, { models: Array<{ id: string }> }> };
    expect(
      models.providers.cindy?.models.find(
        (model) => model.id === "shared-future-model",
      ),
    ).toBeUndefined();
    expect(
      models.providers["my-local"]?.models.find(
        (model) => model.id === "shared-future-model",
      ),
    ).toMatchObject({ id: "shared-future-model" });
    await handle.close();
  });

  it("reconciles a stale persisted effort to the selected BYOM model default before startup", async () => {
    const resolver = vi.fn(
      (providerId: string | null | undefined, modelId: string) => {
        if (providerId !== "native-a" || modelId !== "shared-model")
          return null;
        return {
          id: modelId,
          displayName: "Shared through BYOM",
          contextWindow: 200_000,
          efforts: ["low", "xhigh"] as const,
          defaultEffort: "xhigh" as const,
        };
      },
    );
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: "test",
          authSource: "api-key" as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: "http://127.0.0.1:9" },
      binaryPath: path.join(agentHome, "pi"),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: "shared-model",
            displayName: "Shared",
            contextWindow: 200_000,
            efforts: ["low"],
            defaultEffort: "low",
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGatewayModelApi: () => "anthropic-messages",
      resolvePiNativeProviders: async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-responses",
            models: [
              {
                id: "shared-model",
                reasoning: true,
                thinkingLevelMap: {
                  minimal: null,
                  low: "low",
                  medium: null,
                  high: null,
                  xhigh: "xhigh",
                  max: null,
                },
              },
            ],
          },
        ],
        env: {},
      }),
      resolvePiRuntimeModelDescriptor: resolver,
    };
    const agent = new PiAgent(deps);

    const handle = await agent.startSession({
      sessionId: "stale-effort",
      workingDir: cwd,
      model: "shared-model",
      providerId: "native-a",
      effort: "high",
    });

    expect(resolver).toHaveBeenCalledWith("native-a", "shared-model");
    expect(captured.requests).toContainEqual({
      type: "set_thinking_level",
      level: "xhigh",
    });
    expect(captured.requests).not.toContainEqual({
      type: "set_thinking_level",
      level: "high",
    });
    await handle.close();
  });

  it("keeps medium executable when the native model only declares sparse extended mappings", async () => {
    const agent = new PiAgent(byomDeps(async () => ({
      providers: [{
        id: "native-a", name: "Native A", baseUrl: "http://a.test", api: "openai-responses",
        models: [{ id: "local-model", reasoning: true,
          thinkingLevelMap: { minimal: "low", xhigh: "xhigh", max: "max" },
        }],
      }], env: {},
    })));
    const handle = await agent.startSession({
      sessionId: "sparse-native-effort", workingDir: cwd,
      model: "local-model", providerId: "native-a", effort: "medium",
    });
    await handle.setEffort!("medium");
    expect(captured.requests).toContainEqual({ type: "set_thinking_level", level: "medium" });
    await handle.close();
  });

  it.each(['setEffort', 'atomic switch', 'retained switch'] as const)(
    'preserves ultra as native max through %s and thinking re-enable',
    async (operation) => {
      const agent = new PiAgent(byomDeps(async () => ({
        providers: [{
          id: 'native-a', name: 'Native A', baseUrl: 'http://a.test', api: 'openai-responses',
          models: ['local-model', 'target-model'].map((id) => ({
            id, reasoning: true,
            thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: null, xhigh: null, max: 'max' },
          })),
        }], env: {},
      }), ['local-model', 'target-model'].map((id) => ({
        id, displayName: id, contextWindow: 200_000,
        efforts: ['low', 'max', 'ultra'], defaultEffort: 'low',
      }))));
      const handle = await agent.startSession({
        sessionId: 'native-ultra', workingDir: cwd,
        model: 'local-model', providerId: 'native-a', effort: 'ultra',
      });
      try {
        const before = captured.requests.length;
        if (operation === 'setEffort') await handle.setEffort!('ultra');
        else await handle.setModel!('target-model', operation === 'atomic switch'
          ? { providerId: 'native-a', effort: 'ultra', thinkingEnabled: true }
          : { providerId: 'native-a' });
        const levels = captured.requests.slice(before)
          .filter((request) => request.type === 'set_thinking_level')
          .map((request) => request.level);
        expect(levels.length).toBeGreaterThan(0);
        expect(levels.every((level) => level === 'max')).toBe(true);
        expect(handle.getEffort!()).toBe('ultra');

        await handle.setThinkingEnabled!(false);
        expect(captured.requests.at(-1)).toEqual({ type: 'set_thinking_level', level: 'off' });
        await handle.setThinkingEnabled!(true);
        expect(captured.requests.at(-1)).toEqual({ type: 'set_thinking_level', level: 'max' });
        expect(handle.getEffort!()).toBe('ultra');
      } finally {
        await handle.close();
      }
    },
  );

  it.each([
    { thinkingEnabled: true, offBefore: true, levels: ['max'] },
    { thinkingEnabled: false, offBefore: false, levels: ['off'] },
    { thinkingEnabled: undefined, offBefore: false, levels: ['max'] },
    { thinkingEnabled: undefined, offBefore: true, levels: [] },
  ])('applies a new ultra selection on the same route: $thinkingEnabled, previously off=$offBefore', async ({ thinkingEnabled, offBefore, levels }) => {
    const agent = new PiAgent(byomDeps(async () => ({ providers: [{
      id: 'native-a', name: 'Native A', baseUrl: 'http://a.test', api: 'openai-responses',
      models: [{ id: 'local-model', reasoning: true, thinkingLevelMap: { max: 'max' } }],
    }], env: {} })));
    const handle = await agent.startSession({ sessionId: 'same-route-ultra', workingDir: cwd,
      model: 'local-model', providerId: 'native-a', effort: 'low' });
    try {
      if (offBefore) await handle.setThinkingEnabled!(false);
      const before = captured.requests.length;
      await handle.setModel!('local-model', { providerId: 'native-a', effort: 'ultra', thinkingEnabled });
      const changes = captured.requests.slice(before);
      expect(changes.some((request) => request.type === 'set_model')).toBe(false);
      expect(changes.filter((request) => request.type === 'set_thinking_level').map((request) => request.level)).toEqual(levels);
      expect(handle.getEffort!()).toBe('ultra');
      await handle.setThinkingEnabled!(true);
      expect(captured.requests.at(-1)).toEqual({ type: 'set_thinking_level', level: 'max' });
    } finally {
      await handle.close();
    }
  });

  it('does not remember an unconfirmed same-route ultra selection', async () => {
    const agent = new PiAgent(byomDeps(async () => ({ providers: [{
      id: 'native-a', name: 'Native A', baseUrl: 'http://a.test', api: 'openai-responses',
      models: [{ id: 'local-model', reasoning: true, thinkingLevelMap: { max: 'max' } }],
    }], env: {} })));
    const handle = await agent.startSession({ sessionId: 'rejected-same-route-ultra', workingDir: cwd,
      model: 'local-model', providerId: 'native-a', effort: 'low' });
    try {
      await handle.setThinkingEnabled!(false);
      captured.failThinkingLevel = 'reject';
      await expect(handle.setModel!('local-model', {
        providerId: 'native-a', effort: 'ultra', thinkingEnabled: true,
      })).rejects.toThrow(/set_thinking_level failed/);
      expect(handle.getEffort!()).toBe('low');
      captured.failThinkingLevel = null;
      const before = captured.requests.length;
      await handle.setModel!('local-model', { providerId: 'native-a' });
      expect(captured.requests.slice(before).some((request) => request.type === 'set_thinking_level')).toBe(false);
      await handle.setThinkingEnabled!(true);
      expect(captured.requests.at(-1)).toEqual({ type: 'set_thinking_level', level: 'low' });
    } finally {
      await handle.close();
    }
  });

  it.each(['setEffort', 'atomic switch'] as const)(
    'does not admit max through %s when the gateway only declares ultra',
    async (operation) => {
      const deps = byomDeps(undefined, ['local-model', 'target-model'].map((id) => ({
        id, displayName: id, contextWindow: 200_000, efforts: ['ultra'], defaultEffort: 'ultra',
      })));
      deps.resolvePiGatewayModelSpec = () => ({ api: 'openai-responses' });
      const handle = await new PiAgent(deps).startSession({
        sessionId: 'gateway-ultra-only', workingDir: cwd, model: 'local-model', effort: 'ultra',
      });
      try {
        const before = captured.requests.length;
        await expect(operation === 'setEffort' ? handle.setEffort!('max')
          : handle.setModel!('target-model', { effort: 'max' })).rejects.toThrow(/applied model catalog/);
        expect(captured.requests.slice(before).some((request) =>
          request.type === 'set_model' || request.type === 'set_thinking_level',
        )).toBe(false);
        expect(handle.model).toBe('local-model');
        await handle.setEffort!('ultra');
        expect(captured.requests.at(-1)).toEqual({ type: 'set_thinking_level', level: 'max' });
        expect(handle.getEffort!()).toBe('ultra');
      } finally {
        await handle.close();
      }
    },
  );

  it.each(['setEffort', 'atomic switch'] as const)(
    'rejects ultra before RPC through %s when native max is unsupported',
    async (operation) => {
      const agent = new PiAgent(byomDeps(async () => ({
        providers: [{
          id: 'native-a', name: 'Native A', baseUrl: 'http://a.test', api: 'openai-responses',
          models: ['local-model', 'target-model'].map((id) => ({
            id, reasoning: true,
            thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: null, xhigh: null, max: null },
          })),
        }], env: {},
      })));
      const handle = await agent.startSession({
        sessionId: 'unsupported-native-ultra', workingDir: cwd,
        model: 'local-model', providerId: 'native-a', effort: 'low',
      });
      try {
        const before = captured.requests.length;
        await expect(operation === 'setEffort'
          ? handle.setEffort!('ultra')
          : handle.setModel!('target-model', { providerId: 'native-a', effort: 'ultra' }),
        ).rejects.toThrow(/applied model catalog/);
        expect(captured.requests.slice(before).some((request) =>
          request.type === 'set_model' || request.type === 'set_thinking_level',
        )).toBe(false);
        expect(handle.model).toBe('local-model');
        expect(handle.getEffort!()).toBe('low');
      } finally {
        await handle.close();
      }
    },
  );

  it('does not carry ultra onto a gateway tier that only declares max', async () => {
    const handle = await new PiAgent(byomDeps(undefined, [
      { id: 'ultra-model', displayName: 'Ultra', contextWindow: 200_000, efforts: ['low', 'max', 'ultra'], defaultEffort: 'low' },
      { id: 'max-model', displayName: 'Max', contextWindow: 200_000, efforts: ['low', 'max'], defaultEffort: 'low' },
    ])).startSession({
      sessionId: 'gateway-max-from-ultra', workingDir: cwd, model: 'ultra-model', effort: 'ultra',
    });
    try {
      expect(handle.getEffort!()).toBe('ultra');
      const before = captured.requests.length;
      await handle.setModel!('max-model');
      const levels = captured.requests.slice(before)
        .filter((request) => request.type === 'set_thinking_level')
        .map((request) => String(request.level));
      expect(levels).toEqual(['low']);
      expect(handle.getEffort!()).toBe('low');
    } finally {
      await handle.close();
    }
  });

  it("freezes active BYOM effort selection to the startup models.json snapshot", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-responses",
            models: [
              {
                id: "local-model",
                reasoning: true,
                thinkingLevelMap: {
                  minimal: null,
                  low: "low",
                  medium: null,
                  high: null,
                  xhigh: null,
                  max: null,
                },
              },
            ],
          },
        ],
        env: {},
      })),
    );

    const handle = await agent.startSession({
      sessionId: "frozen-effort-snapshot",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
      effort: "low",
    });
    const startupRequests = captured.requests.filter(
      (request) => request.type === "set_thinking_level",
    );
    expect(startupRequests).toContainEqual({
      type: "set_thinking_level",
      level: "low",
    });

    await expect(handle.setEffort!("xhigh")).rejects.toThrow(
      /applied model catalog/,
    );
    expect(
      captured.requests.filter(
        (request) => request.type === "set_thinking_level",
      ),
    ).toHaveLength(startupRequests.length);

    await handle.setEffort!("low");
    expect(
      captured.requests.filter(
        (request) => request.type === "set_thinking_level",
      ),
    ).toHaveLength(startupRequests.length + 1);
    await handle.close();
  });

  it("rejects an atomic model switch before set_model when its effort is outside the startup snapshot", async () => {
    const lowOnly = {
      reasoning: true,
      thinkingLevelMap: {
        minimal: null,
        low: "low",
        medium: null,
        high: null,
        xhigh: null,
        max: null,
      },
    } as const;
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "local-model", ...lowOnly },
                { id: "target-model", ...lowOnly },
              ],
            },
          ],
          env: {},
        }),
        [
          {
            id: "local-model",
            displayName: "Local",
            contextWindow: 200_000,
            efforts: ["low"],
            defaultEffort: "low",
          },
          {
            id: "target-model",
            displayName: "Target",
            contextWindow: 200_000,
            efforts: ["low"],
            defaultEffort: "low",
          },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "atomic-effort-preflight",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
      effort: "low",
    });
    const beforeSwitch = captured.requests.length;

    await expect(
      handle.setModel!("target-model", {
        providerId: "native-a",
        effort: "high",
      }),
    ).rejects.toThrow(/applied model catalog/);
    expect(captured.requests.slice(beforeSwitch)).not.toContainEqual({
      type: "set_model",
      provider: "native-a",
      modelId: "target-model",
    });
    expect(handle.model).toBe("local-model");
    await handle.close();
  });

  it("freezes omitted BYOM reasoning to an empty startup capability snapshot", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-responses",
            models: [{ id: "local-model" }],
          },
        ],
        env: {},
      })),
    );
    const handle = await agent.startSession({
      sessionId: "frozen-non-reasoning-snapshot",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
    });

    await expect(handle.setEffort!("xhigh")).rejects.toThrow(
      /applied model catalog/,
    );
    expect(
      captured.requests.some(
        (request) => request.type === "set_thinking_level",
      ),
    ).toBe(false);
    await handle.close();
  });

  it("re-applies the retained thinking level to the target model after a model switch", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-level-after-switch",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", { providerId: "native-a", thinkingEnabled: true });

    const switched = captured.requests.slice(beforeSwitch);
    const setModelIndex = switched.findIndex(
      (request) => request.type === "set_model" && request.modelId === "model-b",
    );
    const levelIndex = switched.findIndex(
      (request) => request.type === "set_thinking_level",
    );
    expect(setModelIndex).toBeGreaterThanOrEqual(0);
    expect(levelIndex).toBeGreaterThan(setModelIndex);
    expect(switched[levelIndex]).toEqual({ type: "set_thinking_level", level: "high" });
    await handle.close();
  });

  it("turns thinking off after a model switch when the caller reports thinking is off", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-off-after-switch",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", { providerId: "native-a", thinkingEnabled: false });

    const switched = captured.requests.slice(beforeSwitch);
    expect(switched).toContainEqual({ type: "set_thinking_level", level: "off" });
    await handle.close();
  });

  it("turns thinking off when the target model has no thinking levels at all", async () => {
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                {
                  id: "model-a",
                  reasoning: true,
                  thinkingLevelMap: { minimal: null, low: "low", medium: null, high: null, xhigh: null, max: null },
                },
                { id: "model-b" },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: [], defaultEffort: null },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-off-non-reasoning-target",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "low",
    });
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", {
      providerId: "native-a",
      effort: "low",
      thinkingEnabled: true,
    });

    const switched = captured.requests.slice(beforeSwitch);
    expect(switched).toContainEqual({ type: "set_thinking_level", level: "off" });
    await handle.close();
  });

  it("falls back to a supported level when the retained effort is unavailable on the target", async () => {
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                {
                  id: "model-a",
                  reasoning: true,
                  thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null },
                },
                {
                  id: "model-b",
                  reasoning: true,
                  thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: null, xhigh: null, max: null },
                },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "medium"], defaultEffort: "medium" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-effort-fallback",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", { providerId: "native-a", thinkingEnabled: true });

    const switched = captured.requests.slice(beforeSwitch);
    expect(switched).toContainEqual({ type: "set_thinking_level", level: "low" });
    await handle.close();
  });

  it("prefers the target model default effort when the retained effort is unavailable", async () => {
    const baseDeps = byomDeps(
      async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-responses",
            models: [
              {
                id: "model-a",
                reasoning: true,
                thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null },
              },
              {
                id: "model-b",
                reasoning: true,
                thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: null, xhigh: null, max: null },
              },
            ],
          },
        ],
        env: {},
      }),
      [
        { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "medium"], defaultEffort: "medium" },
      ],
    );
    const agent = new PiAgent({
      ...baseDeps,
      resolvePiRuntimeModelDescriptor: (_providerId, modelId) =>
        modelId === "model-b"
          ? {
              id: "model-b",
              displayName: "B",
              contextWindow: 200_000,
              efforts: ["low", "medium"],
              defaultEffort: "medium",
            }
          : null,
    });
    const handle = await agent.startSession({
      sessionId: "thinking-default-effort-fallback",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", { providerId: "native-a", thinkingEnabled: true });

    expect(captured.requests.slice(beforeSwitch)).toContainEqual({
      type: "set_thinking_level",
      level: "medium",
    });
    await handle.close();
  });

  it("applies the target snapshot when a thinking-on switch carries no effort at all", async () => {
    const baseDeps = byomDeps(
      async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-responses",
            models: [
              {
                id: "model-a",
                reasoning: true,
                thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null },
              },
              {
                id: "model-b",
                reasoning: true,
                thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: null, xhigh: null, max: null },
              },
            ],
          },
        ],
        env: {},
      }),
      [
        { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "medium"], defaultEffort: "medium" },
      ],
    );
    const agent = new PiAgent({
      ...baseDeps,
      resolvePiRuntimeModelDescriptor: (_providerId, modelId) =>
        modelId === "model-b"
          ? {
              id: "model-b",
              displayName: "B",
              contextWindow: 200_000,
              efforts: ["low", "medium"],
              defaultEffort: "medium",
            }
          : null,
    });
    const handle = await agent.startSession({
      sessionId: "thinking-no-effort-on-switch",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
    });
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", { providerId: "native-a", thinkingEnabled: true });

    expect(captured.requests.slice(beforeSwitch)).toContainEqual({
      type: "set_thinking_level",
      level: "medium",
    });
    await handle.close();
  });

  it("re-declares the session effort when the switch target only exists after session start", async () => {
    let includeLate = false;
    const lateProvider = {
      id: "late-prov",
      sourceProviderId: "late-prov",
      name: "Late Provider",
      baseUrl: "http://late.test",
      api: "openai-completions" as const,
      models: [
        {
          id: "late-model",
          wireId: "late-model",
          reasoning: true,
          contextWindow: 200_000,
          thinkingLevelMap: {
            minimal: null,
            low: "low",
            medium: null,
            high: "high",
            xhigh: null,
            max: "max",
          },
        },
      ],
    };
    const startupProviders = {
      providers: [
        {
          id: "native-a",
          sourceProviderId: "native-a",
          name: "Native A",
          baseUrl: "http://a.test",
          api: "openai-completions" as const,
          models: [{ id: "local-model", contextWindow: 200_000 }],
        },
      ],
      env: {},
    };
    const agent = new PiAgent(
      byomDeps(
        async () => (includeLate ? { providers: [lateProvider], env: {} } : startupProviders),
        [
          { id: "local-model", displayName: "Local", contextWindow: 200_000, efforts: [], defaultEffort: null },
          {
            id: "late-model",
            displayName: "Late",
            contextWindow: 200_000,
            efforts: ["low", "high", "max"],
            defaultEffort: null,
          },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "late-provider-thinking",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
      effort: "max",
    });
    includeLate = true;
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("late-model", { providerId: "late-prov" });

    const switched = captured.requests.slice(beforeSwitch);
    expect(switched.some((request) => request.type === "set_model")).toBe(true);
    expect(switched).toContainEqual({ type: "set_thinking_level", level: "max" });
    expect(switched).not.toContainEqual({ type: "set_thinking_level", level: "off" });
    await handle.close();
  });

  it("reopens thinking at the session effort instead of a hardcoded xhigh", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [{ id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } }],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-reopen-keeps-effort",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const before = captured.requests.length;

    await handle.setThinkingEnabled!(true);

    expect(captured.requests.slice(before)).toContainEqual({
      type: "set_thinking_level",
      level: "high",
    });
    await handle.close();
  });

  it("keeps the session effort when thinking is toggled off and back on", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [{ id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } }],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-toggle-keeps-effort",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const before = captured.requests.length;

    await handle.setThinkingEnabled!(false);
    await handle.setThinkingEnabled!(true);

    expect(
      captured.requests
        .slice(before)
        .filter((request) => request.type === "set_thinking_level"),
    ).toEqual([
      { type: "set_thinking_level", level: "off" },
      { type: "set_thinking_level", level: "high" },
    ]);
    await handle.close();
  });

  it("retries the post-switch thinking level once before giving up", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    let failNextThinking = false;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } },
        };
      }
      if (command.type === "set_model") {
        return { success: true, data: { contextWindow: 200_000 } };
      }
      if (command.type === "set_thinking_level") {
        if (failNextThinking) {
          failNextThinking = false;
          return { success: false, error: "transient" };
        }
        return { success: true, data: {} };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-retry-after-switch",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const before = captured.requests.length;
    failNextThinking = true;

    await handle.setModel!("model-b", { providerId: "native-a", thinkingEnabled: true });

    expect(
      captured.requests
        .slice(before)
        .filter((request) => request.type === "set_thinking_level"),
    ).toHaveLength(2);
    await handle.close();
  });

  it("re-applies the session effort when a switch to a reasoning-capable model carries no intent", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-converged-without-intent",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", { providerId: "native-a" });

    const switched = captured.requests.slice(beforeSwitch);
    expect(switched).toContainEqual({ type: "set_thinking_level", level: "high" });
    await handle.close();
  });

  it("keeps the thinking level untouched when a switch without an intent targets a model without thinking levels", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b" },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: [], defaultEffort: null },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-untouched-without-intent",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", { providerId: "native-a" });

    expect(
      captured.requests
        .slice(beforeSwitch)
        .some((request) => request.type === "set_thinking_level"),
    ).toBe(false);
    await handle.close();
  });

  it("keeps thinking off after a carrier-less switch when the user had turned it off", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-stays-off-without-intent",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    await handle.setThinkingEnabled!(false);
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", { providerId: "native-a" });

    expect(
      captured.requests
        .slice(beforeSwitch)
        .some((request) => request.type === "set_thinking_level"),
    ).toBe(false);
    await handle.close();
  });

  it.each([false, true])("keeps the remembered tier across a non-thinking model's low placeholder, explicitly off=%s", async (explicitlyOff) => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-plain", reasoning: false },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-plain", displayName: "Plain", contextWindow: 200_000, efforts: [], defaultEffort: null },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "same-route-non-thinking-model",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    await handle.setModel!("model-plain", { providerId: "native-a" });
    if (explicitlyOff) await handle.setThinkingEnabled!(false);
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-plain", { providerId: "native-a", effort: 'low',
      thinkingEnabled: explicitlyOff ? undefined : true });

    const levels = captured.requests
      .slice(beforeSwitch)
      .filter((request) => request.type === "set_thinking_level")
      .map((request) => String(request.level));
    expect(levels).toEqual(explicitlyOff ? [] : ["off"]);
    expect(handle.getEffort!()).toBe("high");
    const beforeBack = captured.requests.length;
    await handle.setModel!("model-a", { providerId: "native-a" });
    const restored = captured.requests
      .slice(beforeBack)
      .filter((request) => request.type === "set_thinking_level")
      .map((request) => String(request.level));
    if (explicitlyOff) {
      expect(restored).toEqual([]);
      await handle.setThinkingEnabled!(true);
      expect(captured.requests.at(-1)).toEqual({ type: 'set_thinking_level', level: 'high' });
    } else expect(restored).toContain("high");
    await handle.close();
  });

  it("picks a tier the current model supports when re-enabling thinking", () => {
    expect(pickSupportedEffort(["low", "medium"], "high", "low")).toBe("low");
    expect(pickSupportedEffort(["low", "high"], "high", "low")).toBe("high");
    expect(pickSupportedEffort(undefined, "high", "low")).toBe("high");
    expect(pickSupportedEffort(["low"], "high", null)).toBeNull();
  });

  it("applies an explicit thinking intent on a same-route setModel", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [{ id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } }],
            },
          ],
          env: {},
        }),
        [{ id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" }],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "same-route-thinking-intent",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    await handle.setThinkingEnabled!(false);
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-a", { providerId: "native-a", thinkingEnabled: true });

    const levels = captured.requests
      .slice(beforeSwitch)
      .filter((request) => request.type === "set_thinking_level")
      .map((request) => String(request.level));
    expect(levels).toContain("high");
    await handle.close();
  });

  it("serializes setThinkingEnabled behind an in-flight model switch", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    let releaseSwitch!: () => void;
    const switchGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });
    const thinkingOrder: string[] = [];
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } },
        };
      }
      if (command.type === "set_model") {
        await switchGate;
        return { success: true, data: { contextWindow: 200_000 } };
      }
      if (command.type === "set_thinking_level") {
        thinkingOrder.push(String(command.level));
        return { success: true, data: {} };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses" as const,
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-toggle-serializes-with-switch",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const beforeSwitch = captured.requests.length;
    const switchPromise = handle.setModel!("model-b", { providerId: "native-a", thinkingEnabled: true });
    await vi.waitFor(() => {
      if (!captured.requests.slice(beforeSwitch).some((r) => r.type === "set_model")) {
        throw new Error("switch has not reached set_model yet");
      }
    });

    const togglePromise = handle.setThinkingEnabled!(false);
    releaseSwitch();
    await Promise.all([switchPromise, togglePromise]);

    expect(thinkingOrder[thinkingOrder.length - 1]).toBe("off");
    const beforeFinal = captured.requests.length;
    await handle.setModel!("model-a", { providerId: "native-a" });
    expect(
      captured.requests.slice(beforeFinal).some((r) => r.type === "set_thinking_level"),
    ).toBe(false);
    await handle.close();
  });

  it("queues a thinking-off issued while switching from a model without tiers", async () => {
    const denseMap = { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } as const;
    let releaseSwitch!: () => void;
    const switchGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });
    const thinkingOrder: string[] = [];
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return { success: true, data: { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } } };
      }
      if (command.type === "set_model") {
        await switchGate;
        return { success: true, data: { contextWindow: 200_000 } };
      }
      if (command.type === "set_thinking_level") {
        thinkingOrder.push(String(command.level));
        return { success: true, data: {} };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses" as const,
              models: [
                { id: "model-a", reasoning: false },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: [], defaultEffort: null },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-off-queued-from-tierless-model",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
    });
    const beforeSwitch = captured.requests.length;
    const switchPromise = handle.setModel!("model-b", { providerId: "native-a", thinkingEnabled: true });
    await vi.waitFor(() => {
      if (!captured.requests.slice(beforeSwitch).some((r) => r.type === "set_model")) {
        throw new Error("switch has not reached set_model yet");
      }
    });
    const togglePromise = handle.setThinkingEnabled!(false);
    releaseSwitch();
    await Promise.all([switchPromise, togglePromise]);
    expect(thinkingOrder[thinkingOrder.length - 1]).toBe("off");
    const beforeFinal = captured.requests.length;
    await handle.setModel!("model-a", { providerId: "native-a" });
    expect(captured.requests.slice(beforeFinal).some((r) => r.type === "set_thinking_level")).toBe(false);
    await handle.close();
  });

  it("remembers an explicitly chosen effort when a switch keeps thinking off", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } },
        };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses" as const,
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-off-remembers-chosen-effort",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    const levels = () =>
      captured.requests.filter((r) => r.type === "set_thinking_level").map((r) => String(r.level));

    await handle.setModel!("model-b", { providerId: "native-a", effort: "low", thinkingEnabled: false });
    await handle.setThinkingEnabled!(true);
    expect(levels()[levels().length - 1]).toBe("low");

    await handle.setThinkingEnabled!(false);
    const before = captured.requests.length;
    await handle.setModel!("model-a", { providerId: "native-a", effort: "high" });
    expect(
      captured.requests.slice(before).some((r) => r.type === "set_thinking_level"),
    ).toBe(false);
    await handle.setThinkingEnabled!(true);
    expect(levels()[levels().length - 1]).toBe("high");
    await handle.close();
  });

  it("keeps the explicit-off marker when re-enabling thinking is rejected", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    let failNextThinking = false;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } },
        };
      }
      if (command.type === "set_model") {
        return { success: true, data: { contextWindow: 200_000 } };
      }
      if (command.type === "set_thinking_level") {
        if (failNextThinking) {
          failNextThinking = false;
          return { success: false, error: "transient" };
        }
        return { success: true, data: {} };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-off-marker-survives-rejected-enable",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });
    await handle.setThinkingEnabled!(false);
    failNextThinking = true;
    await expect(handle.setThinkingEnabled!(true)).rejects.toThrow(/set_thinking_level/);
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", { providerId: "native-a" });

    expect(
      captured.requests
        .slice(beforeSwitch)
        .some((request) => request.type === "set_thinking_level"),
    ).toBe(false);
    await handle.close();
  });

  it("keeps the declared-off marker when the startup off assert is rejected", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    let failNextThinking = false;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } },
        };
      }
      if (command.type === "set_model") {
        return { success: true, data: { contextWindow: 200_000 } };
      }
      if (command.type === "set_thinking_level") {
        if (failNextThinking) {
          failNextThinking = false;
          return { success: false, error: "transient" };
        }
        return { success: true, data: {} };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    failNextThinking = true;
    const handle = await agent.startSession({
      sessionId: "thinking-off-marker-survives-rejected-startup",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
      thinkingEnabled: false,
    });
    const beforeSwitch = captured.requests.length;

    await handle.setModel!("model-b", { providerId: "native-a" });

    expect(
      captured.requests
        .slice(beforeSwitch)
        .some((request) => request.type === "set_thinking_level"),
    ).toBe(false);
    await handle.close();
  });

  it("keeps the model switch successful when the post-switch thinking level is rejected", async () => {
    const denseMap = {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    } as const;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } },
        };
      }
      if (command.type === "set_model") {
        return { success: true, data: { contextWindow: 200_000 } };
      }
      if (command.type === "set_thinking_level") {
        return { success: false, error: "unsupported level" };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                { id: "model-a", reasoning: true, thinkingLevelMap: { ...denseMap } },
                { id: "model-b", reasoning: true, thinkingLevelMap: { ...denseMap } },
              ],
            },
          ],
          env: {},
        }),
        [
          { id: "model-a", displayName: "A", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
          { id: "model-b", displayName: "B", contextWindow: 200_000, efforts: ["low", "high"], defaultEffort: "low" },
        ],
      ),
    );
    const handle = await agent.startSession({
      sessionId: "thinking-rejected-after-switch",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
      effort: "high",
    });

    await expect(
      handle.setModel!("model-b", { providerId: "native-a", thinkingEnabled: true }),
    ).resolves.toBeUndefined();
    expect(handle.model).toBe("model-b");
    await handle.close();
  });

  it("accepts the low placeholder after switching to a non-reasoning gateway model", async () => {
    const availableModels: readonly ModelDescriptor[] = [
      {
        id: "local-model",
        displayName: "Local",
        contextWindow: 200_000,
        efforts: ["low"],
        defaultEffort: "low",
      },
      {
        id: "gateway-model",
        displayName: "Gateway",
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
      },
    ];
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-responses",
              models: [
                {
                  id: "local-model",
                  reasoning: true,
                  thinkingLevelMap: {
                    minimal: null,
                    low: "low",
                    medium: null,
                    high: null,
                    xhigh: null,
                    max: null,
                  },
                },
              ],
            },
          ],
          env: {},
        }),
        availableModels,
      ),
    );
    const handle = await agent.startSession({
      sessionId: "switch-to-non-reasoning-gateway",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
      effort: "low",
    });
    const beforePlaceholder = captured.requests.filter(
      (request) => request.type === "set_thinking_level",
    ).length;

    await handle.setModel!("gateway-model", { providerId: null });
    await expect(handle.setEffort!("low")).resolves.toBeUndefined();
    expect(
      captured.requests.filter(
        (request) => request.type === "set_thinking_level",
      ),
    ).toHaveLength(beforePlaceholder);
    await handle.close();
  });

  const byomDeps = (
    resolvePiNativeProviders: AgentDeps["resolvePiNativeProviders"],
    availableModels: readonly ModelDescriptor[] = [
      {
        id: "local-model",
        displayName: "Local",
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
      },
    ],
  ): AgentDeps => ({
    auth: {
      getState: async () => ({
        authenticated: true,
        identity: "test",
        authSource: "api-key" as const,
      }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({}),
    },
    runtimeConfig: { endpoint: "http://127.0.0.1:9" },
    binaryPath: path.join(agentHome, "pi"),
    logger: noopLogger,
    capabilityAdditions: {
      availableModels,
    },
    resolvePiAgentHome: () => agentHome,
    spawnPiSubagentRunner: testSubagentRunnerHost,
    resolvePiGatewayModelApi: () => "anthropic-messages",
    resolvePiNativeProviders,
  });

  it.each([
    { label: 'different live window', window: 400_000, action: 'rebuild' },
    { label: 'matching live window', window: 128_000, action: 'rebuild' },
    { label: 'missing live window', window: undefined, action: 'rebuild' },
    { label: 'failed live catalog read', window: null, action: 'rebuild' },
  ] as const)('checks an inherited model before switching: $label', async ({ window, action }) => {
    const deps = byomDeps(async () => ({ providers: [
      { id: 'native-a', name: 'Current', baseUrl: 'http://a.test', api: 'openai-completions',
        models: [{ id: 'local-model', contextWindow: 200_000 }] },
      { id: 'pi-native', sourceProviderId: 'native-account', name: 'Inherited', baseUrl: 'http://b.test',
        inheritModels: true, modelIdAliases: { 'catalog-alias': 'catalog-model' },
        models: [{ id: 'catalog-model', wireId: 'wire-model' }] },
    ], env: {} }));
    deps.runtimeConfig = { ...deps.runtimeConfig, piAutoCompactThresholdPct: 75 };
    captured.requestHandler = async (command) => {
      if (command.type === 'get_available_models') return window === null
        ? { success: false, error: 'catalog unavailable' }
        : { success: true, data: { models: [
          { provider: 'unrelated', id: 'wire-model', contextWindow: 128_000 },
          { provider: 'pi-native', id: 'wire-model', contextWindow: window },
        ] } };
      return { success: true, data: command.type === 'get_state'
        ? { sessionFile: '/mock/s.jsonl', model: { contextWindow: captured.runtimeProvider === 'pi-native' ? window : 200_000 } }
        : {} };
    };
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'inherited-window', workingDir: cwd, model: 'local-model', providerId: 'native-a',
    });
    const config = captured.env.PI_CODING_AGENT_DIR!;
    const before = ['models.json', 'settings.json'].map(file => readFileSync(path.join(config, file), 'utf8'));
    const startupSettings = JSON.parse(before[1]) as {
      compaction?: { modelOverrides?: Record<string, { reserveTokens?: number }> };
    };
    expect(startupSettings.compaction?.modelOverrides).not.toHaveProperty('pi-native/wire-model');
    captured.requests.length = 0;
    const preview = await handle.previewModelSwitch?.('catalog-alias', { providerId: 'native-account' });
    expect(preview).toMatchObject({ action, targetContextWindow: window ?? null, windowVerified: false });
    expect(captured.requests).toContainEqual({ type: 'get_available_models' });
    if (action === 'rebuild') {
      await expect(handle.setModel!('catalog-alias', { providerId: 'native-account' })).rejects.toThrow(/before selecting/);
      expect(captured.requests.some(request => request.type === 'set_model')).toBe(false);
      expect(['models.json', 'settings.json'].map(file => readFileSync(path.join(config, file), 'utf8'))).toEqual(before);
      expect(captured.closes).toBe(0);
      expect(handle.model).toBe('local-model');
    } else {
      await handle.setModel!('catalog-alias', { providerId: 'native-account' });
      expect(captured.runtimeProvider).toBe('pi-native');
      expect(captured.runtimeModel).toBe('wire-model');
      expect(captured.closes).toBe(0);
    }
    await handle.close();
    if (typeof window === 'number') {
      const rebuilt = await agent.startSession({
        sessionId: 'inherited-window', workingDir: cwd,
        model: 'catalog-alias', providerId: 'native-account',
      });
      const rebuiltSettings = JSON.parse(readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR!, 'settings.json'), 'utf8',
      )) as { compaction?: { modelOverrides?: Record<string, { reserveTokens?: number }> } };
      expect(rebuiltSettings.compaction?.modelOverrides?.['pi-native/wire-model']?.reserveTokens)
        .toBe(window * 0.25);
      await rebuilt.close();
    }
  });

  it('reapplies the requested physical model after a resumed router selection', async () => {
    const deps = byomDeps(async () => ({ providers: [
      { id: 'native-a', name: 'Native A', baseUrl: 'http://a.test', api: 'openai-completions',
        models: [{ id: 'local-model', contextWindow: 200_000 }] },
    ], env: {} }));
    const resumeFile = path.join(agentHome, 'resume-router-selection.jsonl');
    writeFileSync(resumeFile, '{}\n');
    captured.switchSessionProvider = 'cindy-runtime-router';
    captured.switchSessionModel = 'selected-task';
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'resume-router-selection', resumeSessionId: resumeFile,
      workingDir: cwd, model: 'local-model', providerId: 'native-a',
    });
    try {
      const switchIndex = captured.requests.findIndex(request => request.type === 'switch_session');
      const reapplyIndex = captured.requests.findIndex(request => request.type === 'set_model');
      expect(switchIndex).toBeGreaterThanOrEqual(0);
      expect(reapplyIndex).toBeGreaterThan(switchIndex);
      expect(captured.requests[reapplyIndex]).toEqual({
        type: 'set_model', provider: 'native-a', modelId: 'local-model',
      });
      expect(captured.runtimeProvider).toBe('native-a');
      expect(captured.runtimeModel).toBe('local-model');
    } finally {
      await handle.close();
    }
  });

  it('keeps a matching resumed physical model without rewriting its history', async () => {
    const deps = byomDeps(async () => ({ providers: [
      { id: 'native-a', name: 'Native A', baseUrl: 'http://a.test', api: 'openai-completions',
        models: [{ id: 'local-model', contextWindow: 200_000 }] },
    ], env: {} }));
    const resumeFile = path.join(agentHome, 'resume-physical-selection.jsonl');
    writeFileSync(resumeFile, '{}\n');
    captured.switchSessionProvider = 'native-a';
    captured.switchSessionModel = 'local-model';
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'resume-physical-selection', resumeSessionId: resumeFile,
      workingDir: cwd, model: 'local-model', providerId: 'native-a',
    });
    try {
      expect(captured.requests.some(request => request.type === 'switch_session')).toBe(true);
      expect(captured.requests.some(request => request.type === 'set_model')).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it.each([
    'unchanged', 'rollback', 'extension selection', 'extension without selection',
    'restore rejected', 'restore timed out', 'restore transport error',
  ] as const)('keeps the selected Pi route after stopping: %s', async (scenario) => {
    const deps = byomDeps(async () => ({ providers: [
      { id: 'native-a', name: 'Native A', baseUrl: 'http://a.test', api: 'openai-completions',
        models: [{ id: 'old-model', contextWindow: 200_000 }, { id: 'extension-model', contextWindow: 200_000 }] },
      { id: 'native-b', name: 'Native B', baseUrl: 'http://b.test', api: 'openai-completions',
        models: [{ id: 'selected-model', contextWindow: 200_000 }] },
    ], env: {} }));
    const warn = vi.fn();
    deps.logger = { ...noopLogger, warn };
    const packageRoot = path.join(agentHome, 'route-extension');
    const extensionPath = path.join(packageRoot, 'index.ts');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(extensionPath, 'export default () => {}');
    deps.resolvePiManagedPackageResources = async () => ({
      extensions: [extensionPath], skills: [], promptTemplates: [], packageRoots: [packageRoot],
    });
    captured.requestHandler = async (command) => {
      if (command.type === 'get_commands') return { type: 'response', command: 'get_commands', success: true, data: { commands: [
        ...['cindy-native-provider-refresh', 'cindy-runtime-settings-reload'].map(name => ({
          name, source: 'extension', sourceInfo: {
            path: path.join(String(captured.env.PI_CODING_AGENT_DIR), 'extensions', 'cindy-native-provider-refresh.ts'),
          },
        })),
        { name: 'route-command', source: 'extension', sourceInfo: { path: extensionPath, source: 'extension' } },
      ] } };
      if (command.type === 'get_state') return { success: true, data: {
        sessionFile: '/mock/s.jsonl', model: { contextWindow: 200_000 }, isStreaming: false,
      } };
      if (command.type === 'prompt' && command.message === '/route-command' && scenario === 'extension selection') {
        captured.runtimeProvider = 'native-a';
        captured.runtimeModel = 'extension-model';
      }
      return { success: true, data: {} };
    };
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'stopped-route', workingDir: cwd, model: 'old-model', providerId: 'native-a',
    });
    try {
      await handle.setModel!('selected-model', { providerId: 'native-b' });
      await handle.send({ type: 'user', content: 'first prompt' });
      captured.onEvent!({ type: 'agent_start' });
      await handle.abort();
      const restoreFailureCode = {
        'restore rejected': 'PI_MODEL_RESTORE_REJECTED',
        'restore timed out': 'PI_MODEL_RESTORE_TIMEOUT',
        'restore transport error': 'PI_MODEL_RESTORE_RPC_FAILED',
        unchanged: undefined, rollback: undefined, 'extension selection': undefined, 'extension without selection': undefined,
      }[scenario];
      const rolledBack = scenario === 'rollback' || scenario === 'extension without selection' || !!restoreFailureCode;
      if (rolledBack) {
        captured.runtimeProvider = 'native-a';
        captured.runtimeModel = 'old-model';
      }
      captured.onEvent!({ type: 'message_end', message: {
        role: 'assistant', content: [], stopReason: 'aborted',
        provider: captured.runtimeProvider, model: captured.runtimeModel,
      } });
      captured.onEvent!({ type: 'agent_settled' });

      expect(handle.model).toBe('selected-model');
      if (scenario === 'extension selection' || scenario === 'extension without selection') {
        await handle.send({ type: 'user', content: '/route-command' });
        expect(captured.requests).toContainEqual({ type: 'prompt', message: '/route-command' });
      }
      captured.requests.length = 0;
      if (restoreFailureCode) {
        const respond = captured.requestHandler;
        if (scenario === 'restore transport error') captured.closeError = new Error('private close detail');
        captured.requestHandler = async (command) => {
          if (command.type !== 'set_model') return respond(command);
          if (scenario === 'restore timed out') throw new PiRpcRequestTimeoutError('set_model', 1_000);
          if (scenario === 'restore transport error') throw new Error('private RPC rejection detail');
          return { success: false, error: 'private RPC rejection detail' };
        };
        await expect(handle.send({ type: 'user', content: 'continue' }))
          .rejects.toMatchObject({
            code: 'TURN_DISPATCH_REJECTED', message: 'Pi could not restore the selected model after stopping',
          });
        expect(captured.requests.some(request => request.type === 'prompt')).toBe(false);
        expect(warn.mock.calls.filter(([, details]) => details?.stage === 'before_prompt'))
          .toEqual([['pi model restoration failed after stopping', {
            operation: 'set_model', stage: 'before_prompt', code: restoreFailureCode,
          }]]);
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private RPC rejection detail');
        if (scenario === 'restore transport error') {
          expect(warn).toHaveBeenCalledWith('pi could not close after unconfirmed model restoration', {
            operation: 'set_model', stage: 'close', code: 'PI_MODEL_RESTORE_CLOSE_FAILED',
          });
          expect(JSON.stringify(warn.mock.calls)).not.toContain('private close detail');
        }
        captured.requestHandler = respond;
        captured.requests.length = 0;
        if (scenario !== 'restore rejected') {
          expect(captured.closes).toBe(1);
          await expect(handle.send({ type: 'user', content: '/route-command' }))
            .rejects.toMatchObject({ code: 'TURN_DISPATCH_REJECTED' });
          expect(captured.requests.some(request => request.type === 'prompt' || request.type === 'set_model')).toBe(false);
          return;
        }
        expect(captured.closes).toBe(0);
      }

      await handle.send({ type: 'user', content: 'continue' });

      const expectedModel = scenario === 'extension selection' ? 'extension-model' : 'selected-model';
      expect(captured.runtimeProvider).toBe(scenario === 'extension selection' ? 'native-a' : 'native-b');
      expect(captured.runtimeModel).toBe(expectedModel);
      expect(captured.requests.filter(request => request.type === 'set_model' || request.type === 'prompt'))
        .toEqual([
          ...(rolledBack ? [{ type: 'set_model', provider: 'native-b', modelId: 'selected-model' }] : []),
          { type: 'prompt', message: expect.stringContaining('continue') },
        ]);
    } finally {
      captured.closeError = undefined;
      await handle.close();
    }
  });

  it('keeps an inherited native model hot when its window relies on Pi compaction defaults', async () => {
    const deps = byomDeps(async () => ({ providers: [
      { id: 'pi-native', sourceProviderId: 'native-account', name: 'Inherited', baseUrl: 'http://b.test',
        inheritModels: true, modelIdAliases: { 'catalog-alias': 'catalog-model' },
        models: [{ id: 'catalog-model', wireId: 'wire-model' }] },
    ], env: {} }));
    captured.requestHandler = async (command) => {
      if (command.type === 'get_available_models') return { success: true, data: { models: [
        { provider: 'pi-native', id: 'wire-model', contextWindow: 400_000 },
      ] } };
      return { success: true, data: command.type === 'get_state'
        ? { sessionFile: '/mock/s.jsonl', model: { contextWindow: 400_000 } }
        : {} };
    };
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'inherited-default-compaction', workingDir: cwd,
      model: 'catalog-alias', providerId: 'native-account',
    });
    try {
      const settings = JSON.parse(readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR!, 'settings.json'), 'utf8',
      )) as { compaction?: { reserveTokens?: number; modelOverrides?: Record<string, unknown> } };
      expect(settings.compaction?.reserveTokens).toBeUndefined();
      expect(settings.compaction?.modelOverrides?.['cindy-runtime-router/selected-task']).toBeUndefined();
      expect(await handle.previewModelSwitch?.('catalog-alias', { providerId: 'native-account' }))
        .toMatchObject({ action: 'hot', targetContextWindow: 400_000 });
      expect(await handle.requiresModelSwitchRebuild?.('catalog-alias', { providerId: 'native-account' }))
        .toBe(false);
      await handle.setModel!('catalog-alias', { providerId: 'native-account' });
    } finally {
      await handle.close();
    }
  });

  it('keeps a learned inherited window below a later Cindy working-window override', async () => {
    let workingWindow: number | undefined;
    const deps = byomDeps(async () => ({ providers: [
      { id: 'native-a', name: 'Current', baseUrl: 'http://a.test', api: 'openai-completions',
        models: [{ id: 'local-model', contextWindow: 200_000 }] },
      { id: 'pi-native', sourceProviderId: 'native-account', name: 'Inherited', baseUrl: 'http://b.test',
        inheritModels: true, modelIdAliases: { 'catalog-alias': 'catalog-model' },
        models: [{ id: 'catalog-model', wireId: 'wire-model' }] },
    ], env: {} }));
    deps.runtimeConfig = { ...deps.runtimeConfig, piAutoCompactThresholdPct: 75 };
    deps.resolveModelContextLimit = (provider, model) =>
      provider === 'native-account' && (model === 'catalog-model' || model === 'catalog-alias')
        ? workingWindow ?? null
        : null;
    captured.requestHandler = async (command) => {
      if (command.type === 'get_available_models') return { success: true, data: { models: [
        { provider: 'pi-native', id: 'wire-model', contextWindow: 400_000 },
      ] } };
      return { success: true, data: command.type === 'get_state'
        ? { sessionFile: '/mock/s.jsonl', model: { contextWindow: captured.runtimeProvider === 'pi-native' ? 400_000 : 200_000 } }
        : {} };
    };

    const agent = new PiAgent(deps);
    const initial = await agent.startSession({
      sessionId: 'learned-working-window', workingDir: cwd,
      model: 'local-model', providerId: 'native-a',
    });
    expect(await initial.previewModelSwitch?.('catalog-alias', { providerId: 'native-account' }))
      .toMatchObject({ action: 'rebuild', targetContextWindow: 400_000 });
    await initial.close();

    workingWindow = 150_000;
    captured.initialProvider = undefined;
    captured.initialModel = undefined;
    captured.runtimeProvider = undefined;
    captured.runtimeModel = undefined;
    const rebuilt = await agent.startSession({
      sessionId: 'learned-working-window', workingDir: cwd,
      model: 'catalog-alias', providerId: 'native-account',
    });
    const rebuiltSettings = JSON.parse(readFileSync(
      path.join(captured.env.PI_CODING_AGENT_DIR!, 'settings.json'), 'utf8',
    )) as { compaction?: {
      reserveTokens?: number;
      modelOverrides?: Record<string, { reserveTokens?: number }>;
    } };
    expect(rebuiltSettings.compaction?.reserveTokens).toBe(287_500);
    expect(rebuiltSettings.compaction?.modelOverrides?.['pi-native/wire-model']?.reserveTokens)
      .toBe(37_500);
    expect(await rebuilt.previewModelSwitch?.('catalog-alias', { providerId: 'native-account' }))
      .toMatchObject({ action: 'hot', targetContextWindow: 150_000 });
    await rebuilt.close();
  });

  it('does not reuse an inherited window after the managed Pi binary changes', async () => {
    const v1Path = path.join(agentHome, 'pi-v1');
    const v2Path = path.join(agentHome, 'pi-v2');
    let binaryPath = v1Path;
    let liveWindow = 400_000;
    const resolvedBinaryPaths: Array<string | undefined> = [];
    const deps = byomDeps(async (input) => {
      resolvedBinaryPaths.push(input.runtimeBinaryPath);
      return { providers: [
        { id: 'native-a', name: 'Current', baseUrl: 'http://a.test', api: 'openai-completions',
          models: [{ id: 'local-model', contextWindow: 200_000 }] },
        { id: 'pi-native', sourceProviderId: 'native-account', name: 'Inherited', baseUrl: 'http://b.test',
          inheritModels: true, modelIdAliases: { 'catalog-alias': 'catalog-model' },
          models: [{ id: 'catalog-model', wireId: 'wire-model' }] },
      ], env: {} };
    });
    let observeFreeze = false;
    let signalFrozen!: () => void;
    const binaryFrozen = new Promise<void>((resolve) => { signalFrozen = resolve; });
    Object.defineProperty(deps, 'binaryPath', { configurable: true, get: () => {
      const current = binaryPath;
      if (observeFreeze) {
        observeFreeze = false;
        signalFrozen();
      }
      return current;
    } });
    captured.requestHandler = async (command) => {
      if (command.type === 'get_available_models') return { success: true, data: { models: [
        { provider: 'pi-native', id: 'wire-model', contextWindow: liveWindow },
      ] } };
      return { success: true, data: command.type === 'get_state'
        ? { sessionFile: '/mock/s.jsonl', model: { contextWindow: 200_000 } }
        : {} };
    };

    const agent = new PiAgent(deps);
    observeFreeze = true;
    const firstStart = agent.startSession({
      sessionId: 'binary-window-v1', workingDir: cwd, model: 'local-model', providerId: 'native-a',
      makerMemoryEnabled: true, makerMemoryIndexSnapshot: '',
    });
    await binaryFrozen;
    binaryPath = v2Path;
    const first = await firstStart;
    expect(resolvedBinaryPaths).toEqual([v1Path]);
    expect(captured.spawnBinaryPath).toBe(v1Path);
    expect(await first.previewModelSwitch?.('catalog-alias', { providerId: 'native-account' }))
      .toMatchObject({ targetContextWindow: 400_000 });
    expect(resolvedBinaryPaths).toEqual([v1Path, v1Path]);
    await first.close();

    liveWindow = 200_000;
    captured.requests.length = 0;
    const afterUpdate = await agent.startSession({
      sessionId: 'binary-window-v2', workingDir: cwd, model: 'local-model', providerId: 'native-a',
    });
    expect(captured.spawnBinaryPath).toBe(v2Path);
    const settings = JSON.parse(readFileSync(
      path.join(captured.env.PI_CODING_AGENT_DIR!, 'settings.json'), 'utf8',
    )) as { compaction?: { modelOverrides?: Record<string, { reserveTokens?: number }> } };
    expect(settings.compaction?.modelOverrides).not.toHaveProperty('pi-native/wire-model');
    expect(await afterUpdate.previewModelSwitch?.('catalog-alias', { providerId: 'native-account' }))
      .toMatchObject({ targetContextWindow: 200_000 });
    expect(resolvedBinaryPaths).toEqual([v1Path, v1Path, v2Path, v2Path]);
    await afterUpdate.close();
  });

  it('refreshes a managed adapter when the same model ID gets a new descriptor', async () => {
    let window = 100_000;
    const deps = byomDeps(async () => ({ providers: [{
      id: 'native-a', name: 'Native A', adapterProvider: 'openai',
      baseUrl: 'http://a.test', api: 'openai-completions',
      models: [{ id: 'local-model', contextWindow: window }],
    }], env: {} }));
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'adapter-descriptor-refresh', workingDir: cwd,
      model: 'local-model', providerId: 'native-a',
    });
    window = 200_000;
    captured.requests.length = 0;
    expect(await handle.previewModelSwitch?.('local-model', { providerId: 'native-a' }))
      .toMatchObject({ action: 'refresh', targetContextWindow: 200_000 });
    await handle.setModel!('local-model', { providerId: 'native-a' });
    expect(captured.requests).toContainEqual(expect.objectContaining({
      type: 'prompt', message: expect.stringMatching(/^\/cindy-native-provider-refresh /),
    }));
    expect(captured.requests.filter((request) => request.type === 'get_available_models')).toHaveLength(1);
    expect(captured.requests.some((request) => request.type === 'switch_session')).toBe(false);
    await handle.close();
  });

  it.each(['ok', 'invalid'] as const)('captures a coherent resume snapshot after a concurrent model refresh: %s', async (ack) => {
    let endpoint = 'http://a.test';
    const deps = byomDeps(async () => ({ providers: [{
      id: 'native-a', name: 'Native A', adapterProvider: 'openai',
      baseUrl: endpoint, api: 'openai-completions',
      models: [{ id: 'local-model', contextWindow: 200_000 }],
    }], env: {} }));
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'resume-during-refresh', workingDir: cwd,
      model: 'local-model', providerId: 'native-a',
    });
    const config = captured.env.PI_CODING_AGENT_DIR!;
    const rulesFile = path.join(config, 'pi-cache-compatibility.json');
    const modelsFile = path.join(config, 'models.json');
    const write = fs.writeFile.bind(fs);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const writingRules = new Promise<void>(resolve => { entered = resolve; });
    let blocked = false;
    const writer = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, ...args) => {
      if (String(file) === rulesFile && !blocked) {
        blocked = true;
        entered();
        await gate;
      }
      return write(file, ...args);
    });
    const reader = vi.spyOn(fs, 'readFile');
    const resumeSpy = vi.spyOn(piSubagentRuns, 'resumePiSubagentRun')
      .mockResolvedValue('123e4567-e89b-42d3-a456-426614174098');
    let switching: Promise<unknown> | undefined;
    let resuming: Promise<unknown> | undefined;
    try {
      endpoint = 'http://b.test';
      captured.refreshAckMode = ack;
      switching = handle.setModel!('local-model', { providerId: 'native-a' })
        .then(() => undefined, error => error);
      await writingRules;
      expect(readFileSync(modelsFile, 'utf8')).toContain('http://b.test');
      expect(readFileSync(rulesFile, 'utf8')).toContain('http://a.test');
      reader.mockClear();
      resuming = handle.resumeBackgroundTask!('terminal-task', 'continue')
        .then(runId => runId, error => error);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(reader.mock.calls.some(([file]) => String(file) === modelsFile)).toBe(false);
      expect(resumeSpy).not.toHaveBeenCalled();
      release();
      const result = await switching;
      if (ack === 'invalid') expect(result).toBeInstanceOf(Error);
      else expect(result).toBeUndefined();
      expect(await resuming).toBeUndefined();
      expect(resumeSpy).toHaveBeenCalledOnce();
      const snapshot = resumeSpy.mock.calls[0][3]!.runtimeSnapshot!;
      const expected = ack === 'ok' ? 'http://b.test' : 'http://a.test';
      expect(JSON.parse(snapshot.modelsJson.toString()).providers['native-a'].baseUrl).toBe(expected);
      expect(JSON.parse(snapshot.cacheRulesJson!.toString())).toContainEqual(expect.objectContaining({
        provider: 'native-a', baseUrl: expected,
      }));
    } finally {
      release();
      await Promise.allSettled([switching, resuming]);
      await handle.close();
      writer.mockRestore();
      reader.mockRestore();
      resumeSpy.mockRestore();
    }
  });

  it.each(['provider', 'model'] as const)('retains only the running credential when its %s disappears during catalog refresh', async (removed) => {
    let updated = false;
    const running = {
      id: 'native-a', name: 'Native A', adapterProvider: 'openai',
      baseUrl: 'http://old.test', api: 'openai-completions' as const,
      apiKeyEnvVar: 'CINDY_PI_KEY_ACTIVE',
      models: [{ id: 'local-model', contextWindow: 200_000 }],
    };
    const deps = byomDeps(async (): Promise<PiNativeProvidersResult> => ({
      providers: [
        ...(!updated ? [running] : removed === 'model' ? [{ ...running,
          baseUrl: 'http://new.test', models: [{ id: 'replacement', contextWindow: 200_000 }],
        }] : []),
        { id: 'native-b', name: updated ? 'Updated B' : 'B', adapterProvider: 'openai',
          baseUrl: 'http://b.test', api: 'openai-completions' as const,
          models: [{ id: 'other-model', contextWindow: 200_000 }] },
      ],
      env: updated
        ? (removed === 'model' ? { CINDY_PI_KEY_ACTIVE: 'new-endpoint-key' } : {})
        : { CINDY_PI_KEY_ACTIVE: 'running-endpoint-key', CINDY_PI_KEY_UNUSED: 'unused-key' },
    }));
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'retained-native-credential', workingDir: cwd,
      model: 'local-model', providerId: 'native-a',
    });
    updated = true;
    expect(await handle.previewModelSwitch?.('local-model', { providerId: 'native-a' }))
      .toMatchObject({ action: 'refresh' });
    await handle.setModel!('local-model', { providerId: 'native-a' });
    const snapshot = JSON.parse(String(captured.responses.findLast(response => response.id === 'refresh-input' && JSON.parse(String(response.value)).operation === 'refresh')?.value));
    expect(snapshot.env.CINDY_PI_KEY_ACTIVE).toBe('running-endpoint-key');
    expect(snapshot.env).not.toHaveProperty('CINDY_PI_KEY_UNUSED');
    for (const alias of snapshot.aliases) {
      if (alias.keyEnv) expect(snapshot.env).toHaveProperty(alias.keyEnv);
    }
    const config = JSON.parse(readFileSync(path.join(String(captured.env.PI_CODING_AGENT_DIR), 'models.json'), 'utf8'));
    expect(config.providers['native-a'].baseUrl).toBe('http://old.test');
    expect(await handle.previewModelSwitch?.('local-model', { providerId: 'native-a' }))
      .toMatchObject({ action: 'hot' });
    expect(captured.closes).toBe(0);
    await handle.close();
  });

  it('retries the active model after a catalog refresh whose first set_model is rejected', async () => {
    let name = 'First';
    let rejectNextModel = false;
    captured.requestHandler = async (command) => {
      if (command.type === 'get_state') return { success: true, data: {
        sessionFile: '/mock/s.jsonl', model: { contextWindow: 200_000 },
      } };
      if (command.type === 'set_model' && rejectNextModel) {
        rejectNextModel = false;
        return { success: false, error: 'temporary rejection' };
      }
      return { success: true, data: {} };
    };
    const deps = byomDeps(async () => ({ providers: [{
      id: 'native-a', name: 'Native A', baseUrl: 'http://a.test',
      api: 'openai-completions', models: [{ id: 'local-model', name, contextWindow: 200_000 }],
    }], env: {} }));
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'same-id-retry', workingDir: cwd, model: 'local-model', providerId: 'native-a',
    });
    name = 'Second';
    rejectNextModel = true;
    captured.requests.length = 0;
    await expect(handle.setModel!('local-model', { providerId: 'native-a' }))
      .rejects.toThrow(/temporary rejection/);
    expect(captured.closes).toBe(0);
    await handle.setModel!('local-model', { providerId: 'native-a' });
    expect(captured.requests.filter((request) => request.type === 'set_model')).toHaveLength(2);
    expect(captured.requests.filter((request) => request.type === 'get_available_models')).toHaveLength(1);
    await handle.close();
  });

  it('reapplies the current model after another target is rejected following a full catalog refresh', async () => {
    let updated = false;
    let rejectB = true;
    const descriptor = (id: string): ModelDescriptor => ({
      id, displayName: id === 'model-a' && updated ? 'A updated' : id,
      contextWindow: 200_000, efforts: [], defaultEffort: null,
    });
    captured.requestHandler = async (command) => {
      if (command.type === 'get_state') return { success: true, data: {
        sessionFile: '/mock/s.jsonl', model: { contextWindow: 200_000 },
      } };
      if (command.type === 'set_model' && command.modelId === 'model-b' && rejectB) {
        rejectB = false;
        return { success: false, error: 'B rejected' };
      }
      return { success: true, data: {} };
    };
    const deps = byomDeps(async () => ({ providers: [], env: {} }),
      [descriptor('model-a'), descriptor('model-b')]);
    deps.resolvePiRuntimeModels = () => [descriptor('model-a'), descriptor('model-b')];
    deps.resolvePiRuntimeModelDescriptor = (_provider, id) => descriptor(id);
    deps.resolvePiGatewayModelDescriptor = (_provider, id) => descriptor(id);
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'current-after-other-rejected', workingDir: cwd,
      model: 'model-a', providerId: 'xd',
    });
    updated = true;
    await expect(handle.setModel!('model-b', { providerId: 'xd' })).rejects.toThrow(/B rejected/);
    expect(captured.closes).toBe(0);
    captured.requests.length = 0;
    await handle.setModel!('model-a', { providerId: 'xd' });
    expect(captured.requests).toContainEqual({ type: 'set_model', provider: 'cindy', modelId: 'model-a' });
    expect(captured.requests.some((request) => request.type === 'switch_session')).toBe(false);
    await handle.close();
  });

  it('restores exact private catalog bytes when the adapter rejects before mutation', async () => {
    let name = 'Before';
    let learned = false;
    const deps = byomDeps(async () => ({ providers: [{
      id: 'native-a', name: 'Native A', adapterProvider: 'openai',
      baseUrl: 'http://a.test', api: 'openai-completions',
      models: [{ id: 'local-model', name, contextWindow: 200_000 }],
    }], env: {} }));
    deps.resolvePiNativeCompatOverride = () => learned ? { supportsLongCacheRetention: false } : undefined;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'invalid-refresh-rollback', workingDir: cwd,
      model: 'local-model', providerId: 'native-a',
    });
    const configHome = captured.env.PI_CODING_AGENT_DIR!;
    const modelsPath = path.join(configHome, 'models.json');
    const settingsPath = path.join(configHome, 'settings.json');
    const beforeModels = readFileSync(modelsPath, 'utf8');
    const beforeSettings = readFileSync(settingsPath, 'utf8');
    const rulesPath = path.join(configHome, 'pi-cache-compatibility.json');
    const beforeRules = readFileSync(rulesPath, 'utf8');
    name = 'After';
    learned = true;
    captured.refreshAckMode = 'invalid';
    captured.requests.length = 0;
    await expect(handle.setModel!('local-model', { providerId: 'native-a' }))
      .rejects.toThrow(/rejected the native provider refresh payload/);
    expect(readFileSync(modelsPath, 'utf8')).toBe(beforeModels);
    expect(readFileSync(settingsPath, 'utf8')).toBe(beforeSettings);
    expect(readFileSync(rulesPath, 'utf8')).toBe(beforeRules);
    expect(captured.requests.some((request) => request.type === 'set_model')).toBe(false);
    expect(captured.closes).toBe(0);
    await handle.close();
  });

  it('does not prompt, write, or close when the private refresh command is absent', async () => {
    let name = 'Before';
    const deps = byomDeps(async () => ({ providers: [{
      id: 'native-a', name: 'Native A', adapterProvider: 'openai',
      baseUrl: 'http://a.test', api: 'openai-completions',
      models: [{ id: 'local-model', name, contextWindow: 200_000 }],
    }], env: {} }));
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'missing-refresh-command', workingDir: cwd,
      model: 'local-model', providerId: 'native-a',
    });
    const configHome = captured.env.PI_CODING_AGENT_DIR!;
    const modelsPath = path.join(configHome, 'models.json');
    const settingsPath = path.join(configHome, 'settings.json');
    const beforeModels = readFileSync(modelsPath, 'utf8');
    const beforeSettings = readFileSync(settingsPath, 'utf8');
    name = 'After';
    captured.hasRefreshCommand = false;
    captured.requests.length = 0;
    await expect(handle.setModel!('local-model', { providerId: 'native-a' }))
      .rejects.toThrow(/refresh extension is unavailable/);
    expect(captured.requests.map((request) => request.type)).toEqual(['get_commands']);
    expect(readFileSync(modelsPath, 'utf8')).toBe(beforeModels);
    expect(readFileSync(settingsPath, 'utf8')).toBe(beforeSettings);
    expect(captured.closes).toBe(0);
    await handle.close();
  });

  it('adds all live Gateway rows to child routes and admits newly applied efforts', async () => {
    let addModel = false;
    let expandEffort = false;
    const descriptor = (id: string): ModelDescriptor => ({
      id, displayName: id, contextWindow: 200_000,
      efforts: id === 'gateway-m' && expandEffort ? ['low', 'high'] : ['low'],
      defaultEffort: 'low',
    });
    const deps = byomDeps(async () => ({ providers: [], env: {} }), [descriptor('gateway-m')]);
    deps.resolvePiRuntimeModels = () => addModel
      ? [descriptor('gateway-m'), descriptor('gateway-n')] : [descriptor('gateway-m')];
    deps.resolvePiRuntimeModelDescriptor = (_provider, id) =>
      id === 'gateway-n' && !addModel ? null : descriptor(id);
    deps.resolvePiGatewayModelDescriptor = (_provider, id) =>
      id === 'gateway-n' && !addModel ? null : descriptor(id);
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'gateway-live-child-routes', workingDir: cwd,
      model: 'gateway-m', providerId: 'xd',
    });
    addModel = true;
    expandEffort = true;
    await handle.setModel!('gateway-m', { providerId: 'xd', effort: 'high' });
    const snapshot = JSON.parse(readFileSync(runtimeFileOf('subagent', 'gateway-live-child-routes'), 'utf8')) as {
      modelRoutes: Record<string, Array<{ provider: string; model: string }>>;
    };
    expect(snapshot.modelRoutes['gateway-n']).toContainEqual(expect.objectContaining({
      provider: 'cindy', model: 'gateway-n',
    }));
    await expect(handle.setEffort?.('high')).resolves.toBeUndefined();
    expect(captured.requests.some((request) => request.type === 'switch_session')).toBe(false);
    await handle.close();
  });

  it("reads back the Pi route even when set_model reports the catalog-sized window", async () => {
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "set_model") {
        return { success: true, data: { contextWindow: 200_000 } };
      }
      return { success: true, data: {} };
    };
    const models: readonly ModelDescriptor[] = [
      {
        id: "model-a",
        displayName: "A",
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
      },
      {
        id: "model-b",
        displayName: "B",
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
      },
    ];
    const agent = new PiAgent(
      byomDeps(
        async () => ({
          providers: [
            {
              id: "native-a",
              name: "Native A",
              baseUrl: "http://a.test",
              api: "openai-completions",
              models: [{ id: "model-a" }, { id: "model-b" }],
            },
          ],
          env: {},
        }),
        models,
      ),
    );
    const handle = await agent.startSession({
      sessionId: "verify-same-sized-target",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-a",
    });

    captured.requests.length = 0;
    await handle.setModel!("model-b", { providerId: "native-a" });
    expect(captured.requests.map((request) => request.type)).toEqual([
      "get_commands",
      "prompt",
      "set_model",
      "get_state",
    ]);
    await handle.close();
  });

  it("omits remote Google Gateway routes that cannot sanitize x-goog-api-key", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    const written = new Map<string, string>();
    const modelId = "google/gemini-3.6-flash";
    const base = byomDeps(
      async () => ({ providers: [], env: {} }),
      [
        {
          id: modelId,
          displayName: "Gemini 3.6 Flash",
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    );
    const agent = new PiAgent({
      ...base,
      runtimeConfig: {
        ...base.runtimeConfig,
        remoteEndpoint: "https://gateway.example.test",
      },
      resolvePiGatewayModelApi: () => "google-generative-ai",
      resolvePiGatewayModelSpec: () => ({ api: "google-generative-ai" }),
      resolveRemotePiBinaryPath: async () => "/remote/pi",
      getRemotePiTransport: async () => remoteStub,
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async (filePath, content) => {
          written.set(filePath, content);
        },
        stat: async () => ({ isFile: true }),
        rm: async () => {},
        listDir: async () => [],
        readFile: async () => { throw new Error("Unexpected remote file read in empty directory fixture"); },
        sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
      }),
    });

    await expect(
      agent.startSession({
        sessionId: "remote-google-header-sanitizer",
        workingDir: cwd,
        model: modelId,
        providerId: "xd",
        remoteHostId: "remote-host",
      }),
    ).rejects.toThrow(/\[PI_GATEWAY_PROTOCOL_UNAVAILABLE\]/);
    const modelsJson = [...written.entries()].find(([filePath]) =>
      filePath.endsWith("models.json"),
    )?.[1];
    expect(modelsJson).toBeTruthy();
    expect(modelsJson).not.toContain("x-goog-api-key");
    const models = JSON.parse(modelsJson!) as {
      providers: Record<string, { models: Array<{ id: string }> }>;
    };
    expect(models.providers.cindy?.models).toEqual([]);
  });

  function installPlanModeExtension(): void {
    const extension = path.join(
      path.dirname(path.join(agentHome, "pi")),
      "examples",
      "extensions",
      "plan-mode",
      "index.ts",
    );
    mkdirSync(path.dirname(extension), { recursive: true });
    writeFileSync(extension, "// mocked plan-mode extension");
  }

  it("fails closed for an explicit BYOM route when native provider resolution throws (no silent gateway fallback)", async () => {
    const agent = new PiAgent(
      byomDeps(async () => {
        throw new Error("safeStorage temporarily unavailable");
      }),
    );
    await expect(
      agent.startSession({
        sessionId: "byom-resolve-fail",
        workingDir: cwd,
        model: "local-model",
        providerId: "my-local",
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/BYOM provider 'my-local' cannot serve model 'local-model'/),
      cause: expect.not.objectContaining({ name: "PiByomRouteAbsentError" }),
    });
    await expect(
      agent.startSession({
        sessionId: "byom-resolve-fail-not-model-absent",
        workingDir: cwd,
        model: "local-model",
        providerId: "my-local",
      }),
    ).rejects.toMatchObject({
      cause: expect.not.objectContaining({ name: "PiByomModelAbsentError" }),
    });
    expect(captured.args).toEqual([]);
  });

  it("fails closed when an explicit BYOM provider exists but no longer offers the model", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({
        providers: [
          {
            id: "my-local",
            name: "My Local",
            baseUrl: "http://l.test",
            api: "openai-completions",
            models: [{ id: "other-model" }],
          },
        ],
        env: {},
      })),
    );
    await expect(
      agent.startSession({
        sessionId: "byom-model-removed",
        workingDir: cwd,
        model: "local-model",
        providerId: "my-local",
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/cannot serve model 'local-model'.*refusing to fall back/s),
      cause: expect.any(PiByomModelAbsentError),
    });
    await expect(
      agent.startSession({
        sessionId: "byom-model-removed-not-route-absent",
        workingDir: cwd,
        model: "local-model",
        providerId: "my-local",
      }),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({
        name: "PiByomModelAbsentError",
        providerId: "my-local",
        modelId: "local-model",
      }),
    });
    expect(new PiByomModelAbsentError("my-local", "local-model", "absent")).not.toBeInstanceOf(PiByomRouteAbsentError);
    expect(captured.args).toEqual([]);
  });

  it("fails closed for an explicit BYOM route absent from the resolved provider set", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-completions",
            models: [{ id: "local-model" }],
          },
        ],
        env: {},
      })),
    );
    await expect(
      agent.startSession({
        sessionId: "byom-absent",
        workingDir: cwd,
        model: "local-model",
        providerId: "my-local",
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/refusing to fall back to the Cindy gateway/),
      cause: expect.any(PiByomRouteAbsentError),
    });
    expect(captured.args).toEqual([]);
  });

  it("fails closed when setModel selects a BYOM provider added after the session started", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-completions",
            models: [{ id: "local-model" }],
          },
        ],
        env: {},
      })),
    );
    const handle = await agent.startSession({
      sessionId: "byom-setmodel",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
    });
    await expect(
      handle.setModel!("local-model", { providerId: "added-later" }),
    ).rejects.toThrow(/not available in the current catalog/);
    await expect(
      handle.setModel!("local-model", { providerId: "native-a" }),
    ).resolves.toBeUndefined();
    await handle.close();
  });

  it("fails closed when setModel picks a model the pinned BYOM provider does not offer", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-completions",
            models: [{ id: "local-model" }],
          },
        ],
        env: {},
      })),
    );
    const handle = await agent.startSession({
      sessionId: "byom-setmodel-modelgone",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-a",
    });
    await expect(handle.previewModelSwitch!("ghost-model", { providerId: "native-a" }))
      .resolves.toMatchObject({ action: "unavailable", modelNotOffered: true });
    await expect(
      handle.setModel!("ghost-model", { providerId: "native-a" }),
    ).rejects.toThrow(/does not offer model 'ghost-model'/);
    await handle.close();
  });

  it.each([
    { input: ["text", "image"] as Array<"text" | "image">, supported: true },
    { input: ["text"] as Array<"text" | "image">, supported: false },
    { input: undefined, supported: true },
  ].flatMap((row) => [true, false].map((inheritModels) => ({ ...row, inheritModels }))))("uses the native image snapshot for models.json, send and steer: $input, inherit=$inheritModels", async ({ input, supported, inheritModels }) => {
    const modelId = "chatgpt/gpt-5.6-sol";
    const agent = new PiAgent(byomDeps(async () => ({
      providers: [{
        id: "openai-codex", sourceProviderId: "openai", name: "ChatGPT",
        baseUrl: "http://127.0.0.1:9", api: "openai-codex-responses", inheritModels,
        models: [{
          id: modelId, wireId: "gpt-5.6-sol", api: "openai-codex-responses", input,
        }],
      }],
      env: {},
    }), [{
      id: modelId, displayName: "Same-id gateway model", contextWindow: 272_000,
      efforts: [], defaultEffort: null, supportsImageInput: !supported,
    }]));
    const handle = await agent.startSession({
      sessionId: "chatgpt-images", workingDir: cwd, model: modelId, providerId: "openai",
    });
    try {
      const config = JSON.parse(readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"), "utf8",
      ));
      expect(config.providers["openai-codex"].models).toEqual([
        expect.objectContaining({
          id: "gpt-5.6-sol", api: "openai-codex-responses", input: input ?? ["text", "image"],
        }),
      ]);
      const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const imagePath = path.join(cwd, "image.png");
      writeFileSync(imagePath, Buffer.from(data, "base64"));
      const image = { type: "image" as const, path: imagePath };
      for (const content of [[image], [{ type: "text" as const, text: "describe" }, image], [image, image]]) {
        for (const method of ["send", "steer"] as const) {
          captured.requests.length = 0;
          const sent = handle[method]!({ type: "user", content });
          if (supported) {
            await sent;
            expect(captured.requests).toContainEqual(expect.objectContaining({
              type: method === "send" ? "prompt" : "steer",
              images: content.filter((part) => part.type === "image").map(() => ({
                type: "image", mimeType: "image/png", data,
              })),
            }));
          } else {
            await expect(sent).rejects.toMatchObject({ code: "PI_IMAGE_INPUT_UNSUPPORTED" });
            expect(captured.requests.filter((request) =>
              request.type === "prompt" || request.type === "steer",
            )).toHaveLength(0);
          }
        }
      }
    } finally {
      await handle.close();
    }
  });

  it("guards image prompts by the startup provider-model capability and follows model switches", async () => {
    const gatewayModels: ModelDescriptor[] = [
      {
        id: "gateway-text",
        displayName: "Gateway Text",
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
        supportsImageInput: false,
      },
      {
        id: "gateway-vision",
        displayName: "Gateway Vision",
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
        supportsImageInput: true,
      },
      {
        id: "gateway-unknown",
        displayName: "Gateway Unknown",
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
      },
      {
        id: "local-model",
        displayName: "Local",
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
      },
    ];
    const resolveGatewayModel = vi.fn(
      (_providerId: string | null | undefined, modelId: string) =>
        gatewayModels.find((candidate) => candidate.id === modelId) ?? null,
    );
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-text",
              name: "Native Text",
              baseUrl: "http://text.test",
              api: "openai-completions",
              models: [{ id: "local-model", input: ["text"] }],
            },
            {
              id: "native-vision",
              name: "Native Vision",
              baseUrl: "http://vision.test",
              api: "openai-completions",
              models: [{ id: "local-model", input: ["text", "image"] }],
            },
          ],
          env: {},
        }),
        gatewayModels,
      ),
      resolvePiGatewayModelDescriptor: resolveGatewayModel,
    });
    const handle = await agent.startSession({
      sessionId: "image-capability",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-text",
    });
    const imagePath = path.join(cwd, "screenshot.png");
    writeFileSync(
      imagePath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const imageMessage = {
      type: "user" as const,
      content: [
        {
          type: "image" as const,
          path: imagePath,
          managedUrl: "xdt-image://pi-managed/screenshot.png",
        },
      ],
    };
    const mixedMessage = {
      type: "user" as const,
      content: [
        { type: "text" as const, text: "describe this image" },
        { type: "image" as const, path: imagePath },
      ],
    };
    const instructedMessage = {
      type: "user" as const,
      content: [
        { type: "text" as const, text: "$识图 请读取附件" },
        { type: "image" as const, path: imagePath },
      ],
    };
    const multiImageMessage = {
      type: "user" as const,
      content: [
        { type: "image" as const, path: imagePath },
        { type: "image" as const, path: imagePath },
      ],
    };
    const modelsJson = JSON.parse(
      readFileSync(
        path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
        "utf8",
      ),
    ) as {
      providers: Record<
        string,
        { models: Array<{ id: string; input: string[] }> }
      >;
    };
    expect(modelsJson.providers.cindy?.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "gateway-text", input: ["text"] }),
        expect.objectContaining({
          id: "gateway-vision",
          input: ["text", "image"],
        }),
        expect.objectContaining({ id: "gateway-unknown", input: ["text", "image"] }),
      ]),
    );

    captured.requests.length = 0;
    await expect(handle.send(imageMessage)).rejects.toMatchObject({
      code: "PI_IMAGE_INPUT_UNSUPPORTED",
    });
    await expect(handle.steer!(imageMessage)).rejects.toMatchObject({
      code: "PI_IMAGE_INPUT_UNSUPPORTED",
    });
    expect(
      captured.requests.some(
        (request) => request.type === "prompt" || request.type === "steer",
      ),
    ).toBe(false);

    await handle.setModel!("local-model", { providerId: "native-vision" });
    captured.requests.length = 0;
    await handle.send(imageMessage);
    expect(captured.requests).toContainEqual(
      expect.objectContaining({
        type: "prompt",
        message: expect.stringContaining(
          JSON.stringify({
            image: 1,
            uri: "xdt-image://pi-managed/screenshot.png",
          }),
        ),
        images: [
          expect.objectContaining({ type: "image", mimeType: "image/png" }),
        ],
      }),
    );
    captured.requests.length = 0;
    await handle.steer!(imageMessage);
    expect(captured.requests).toContainEqual(
      expect.objectContaining({
        type: "steer",
        message: expect.stringContaining(
          JSON.stringify({
            image: 1,
            uri: "xdt-image://pi-managed/screenshot.png",
          }),
        ),
        images: [
          expect.objectContaining({ type: "image", mimeType: "image/png" }),
        ],
      }),
    );

    await handle.setModel!("gateway-text", { providerId: null });
    captured.requests.length = 0;
    for (const message of [
      imageMessage,
      mixedMessage,
      instructedMessage,
      multiImageMessage,
    ]) {
      await expect(handle.send(message)).rejects.toMatchObject({
        code: "PI_IMAGE_INPUT_UNSUPPORTED",
      });
    }
    await expect(handle.steer!(mixedMessage)).rejects.toMatchObject({
      code: "PI_IMAGE_INPUT_UNSUPPORTED",
    });
    expect(
      captured.requests.some(
        (request) => request.type === "prompt" || request.type === "steer",
      ),
    ).toBe(false);

    await handle.setModel!("gateway-unknown", { providerId: null });
    captured.requests.length = 0;
    await handle.send(imageMessage);
    await handle.steer!(imageMessage);
    for (const type of ["prompt", "steer"]) {
      expect(captured.requests).toContainEqual(expect.objectContaining({
        type,
        images: [expect.objectContaining({ type: "image", mimeType: "image/png" })],
      }));
    }
    gatewayModels[0]!.supportsImageInput = true;
    await handle.setModel!("gateway-text", { providerId: null });
    await expect(handle.send(imageMessage)).resolves.toBeUndefined();

    await handle.setModel!("gateway-vision", { providerId: null });
    captured.requests.length = 0;
    await handle.send(multiImageMessage);
    expect(captured.requests).toContainEqual(
      expect.objectContaining({
        type: "prompt",
        images: [
          expect.objectContaining({ type: "image", mimeType: "image/png" }),
          expect.objectContaining({ type: "image", mimeType: "image/png" }),
        ],
      }),
    );

    await handle.setModel!("local-model", { providerId: "native-text" });
    captured.requests.length = 0;
    await expect(
      handle.send({
        type: "user",
        content: [{ type: "image", path: path.join(cwd, "missing.png") }],
      }),
    ).rejects.toThrow(/failed to read image attachment/);
    expect(captured.requests.some((request) => request.type === "prompt")).toBe(false);
    await handle.close();
  });

  it("picks up an image-capability declaration made after session start when the user switches models", async () => {
    const declared = { image: false };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-declared",
              name: "Native Declared",
              baseUrl: "http://declared.test",
              api: "openai-completions",
              models: [{ id: "local-model", input: ["text"] }],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: (providerId, modelId) =>
        providerId === "native-declared" && modelId === "local-model" && declared.image
          ? true
          : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "image-declared-after-start",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-declared",
    });
    const imagePath = path.join(cwd, "declared.png");
    writeFileSync(
      imagePath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY4YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const imageMessage = {
      type: "user" as const,
      content: [
        {
          type: "image" as const,
          path: imagePath,
          managedUrl: "xdt-image://pi-managed/declared.png",
        },
      ],
    };
    const readNativeInput = (): string[] => {
      const modelsJson = JSON.parse(
        readFileSync(
          path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"),
          "utf8",
        ),
      ) as {
        providers: Record<string, { models: Array<{ id: string; input: string[] }> }>;
      };
      const block =
        modelsJson.providers["native-declared"] ??
        modelsJson.providers["cindy-byom-native-declared"];
      return block!.models.find((entry) => entry.id === "local-model")!.input;
    };

    captured.requests.length = 0;
    await expect(handle.send(imageMessage)).rejects.toMatchObject({
      code: "PI_IMAGE_INPUT_UNSUPPORTED",
    });
    expect(captured.requests).toHaveLength(0);
    expect(readNativeInput()).toEqual(["text"]);

    declared.image = true;

    captured.requests.length = 0;
    await handle.setModel!("local-model", { providerId: "native-declared" });
    expect(readNativeInput()).toEqual(["text", "image"]);
    expect(captured.requests.map((request) => request.type)).toContain("switch_session");

    captured.requests.length = 0;
    await handle.send(imageMessage);
    expect(captured.requests).toContainEqual(
      expect.objectContaining({
        type: "prompt",
        images: [expect.objectContaining({ type: "image" })],
      }),
    );
    await handle.close();
  });

  it("reapplies the session thinking level after an image capability reload reissues set_model", async () => {
    const declared = { image: false };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-reload-tier",
              name: "Native Reload Tier",
              baseUrl: "http://reload-tier.test",
              api: "openai-completions",
              models: [
                {
                  id: "model-a",
                  input: ["text"],
                  reasoning: true,
                  thinkingLevelMap: { low: "low", max: "max" },
                },
                {
                  id: "model-b",
                  input: ["text"],
                  reasoning: true,
                  thinkingLevelMap: { low: "low", max: "max" },
                },
              ],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: (providerId, modelId) =>
        providerId === "native-reload-tier" && modelId === "model-b" && declared.image
          ? true
          : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "image-reload-thinking-restore",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-reload-tier",
      effort: "max",
    });
    await handle.setModel!("model-b", { providerId: "native-reload-tier", effort: "max" });
    expect(captured.runtimeModel).toBe("model-b");

    declared.image = true;
    captured.requests.length = 0;
    await handle.setModel!("model-b", { providerId: "native-reload-tier" });

    const requestTypes = captured.requests.map((request) => request.type);
    expect(requestTypes).toContain("switch_session");
    expect(requestTypes.indexOf("set_model")).toBeGreaterThan(
      requestTypes.indexOf("switch_session"),
    );
    expect(requestTypes.indexOf("set_thinking_level")).toBeGreaterThan(
      requestTypes.indexOf("set_model"),
    );
    expect(
      captured.requests.find((request) => request.type === "set_thinking_level"),
    ).toEqual({ type: "set_thinking_level", level: "max" });
    await handle.close();
  });

  it("restores the confirmed thinking-off state after an image capability reload", async () => {
    const declared = { image: false };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-off-restore",
              name: "Native Off Restore",
              baseUrl: "http://off-restore.test",
              api: "openai-completions",
              models: [
                {
                  id: "local-model",
                  input: ["text"],
                  reasoning: true,
                  thinkingLevelMap: { low: "low", max: "max" },
                },
              ],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: (providerId, modelId) =>
        providerId === "native-off-restore" && modelId === "local-model" && declared.image
          ? true
          : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "image-reload-thinking-off",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-off-restore",
      effort: "max",
    });
    await handle.setThinkingEnabled!(false);
    declared.image = true;
    const imagePath = path.join(cwd, "off-restore.png");
    writeFileSync(
      imagePath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY4YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    captured.requests.length = 0;
    await handle.send({
      type: "user" as const,
      content: [
        {
          type: "image" as const,
          path: imagePath,
          managedUrl: "xdt-image://pi-managed/off-restore.png",
        },
      ],
    });

    const requestTypes = captured.requests.map((request) => request.type);
    expect(requestTypes).toContain("switch_session");
    const restores = captured.requests.filter(
      (request) => request.type === "set_thinking_level",
    );
    expect(restores).toEqual([{ type: "set_thinking_level", level: "off" }]);
    await handle.close();
  });

  it("restores the applied effort level, not the stale off state, when thinking was re-enabled via setEffort", async () => {
    const declared = { image: false };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-re-enable",
              name: "Native Re-enable",
              baseUrl: "http://re-enable.test",
              api: "openai-completions",
              models: [
                {
                  id: "local-model",
                  input: ["text"],
                  reasoning: true,
                  thinkingLevelMap: { low: "low", max: "max" },
                },
              ],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: (providerId, modelId) =>
        providerId === "native-re-enable" && modelId === "local-model" && declared.image
          ? true
          : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "image-reload-re-enable",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-re-enable",
      effort: "max",
    });
    await handle.setThinkingEnabled!(false);
    await handle.setEffort!("max");
    declared.image = true;
    const imagePath = path.join(cwd, "re-enable.png");
    writeFileSync(
      imagePath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY4YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    captured.requests.length = 0;
    await handle.send({
      type: "user" as const,
      content: [
        {
          type: "image" as const,
          path: imagePath,
          managedUrl: "xdt-image://pi-managed/re-enable.png",
        },
      ],
    });

    expect(captured.requests.map((request) => request.type)).toContain("switch_session");
    expect(
      captured.requests.filter((request) => request.type === "set_thinking_level"),
    ).toEqual([{ type: "set_thinking_level", level: "max" }]);
    await handle.close();
  });

  it("does not rewrite models.json or reload the runtime when the catalog already matches the snapshot", async () => {
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-vision",
              name: "Native Vision",
              baseUrl: "http://vision.test",
              api: "openai-completions",
              models: [{ id: "local-model", input: ["text", "image"] }],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: () => true,
    });
    const handle = await agent.startSession({
      sessionId: "image-already-matches",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-vision",
    });
    const modelsPath = path.join(
      captured.env.PI_CODING_AGENT_DIR as string,
      "models.json",
    );
    const before = readFileSync(modelsPath, "utf8");
    captured.requests.length = 0;
    await handle.setModel!("local-model", { providerId: "native-vision" });
    expect(readFileSync(modelsPath, "utf8")).toBe(before);
    expect(captured.requests.map((request) => request.type)).not.toContain("switch_session");
    await handle.close();
  });

  it("refreshes on the first image send when a capability declaration appears after session start without a model switch", async () => {
    const declared = { image: false };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-send-refresh",
              name: "Native Send Refresh",
              baseUrl: "http://send-refresh.test",
              api: "openai-completions",
              models: [{ id: "local-model", input: ["text"] }],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: () => (declared.image ? true : undefined),
    });
    const handle = await agent.startSession({
      sessionId: "image-declared-send-only",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-send-refresh",
    });
    const imagePath = path.join(cwd, "send-refresh.png");
    writeFileSync(
      imagePath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY4YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const imageMessage = {
      type: "user" as const,
      content: [
        {
          type: "image" as const,
          path: imagePath,
          managedUrl: "xdt-image://pi-managed/send-refresh.png",
        },
      ],
    };
    const modelsPath = path.join(
      captured.env.PI_CODING_AGENT_DIR as string,
      "models.json",
    );
    const readSendRefreshInput = (): string[] => {
      const modelsJson = JSON.parse(readFileSync(modelsPath, "utf8")) as {
        providers: Record<string, { models: Array<{ id: string; input: string[] }> }>;
      };
      const block =
        modelsJson.providers["native-send-refresh"] ??
        modelsJson.providers["cindy-byom-native-send-refresh"];
      return block!.models.find((entry) => entry.id === "local-model")!.input;
    };
    expect(readSendRefreshInput()).toEqual(["text"]);

    declared.image = true;
    captured.requests.length = 0;
    await handle.send(imageMessage);

    expect(readSendRefreshInput()).toEqual(["text", "image"]);
    expect(captured.requests.map((request) => request.type)).toContain("switch_session");
    expect(captured.requests).toContainEqual(
      expect.objectContaining({
        type: "prompt",
        images: [expect.objectContaining({ type: "image" })],
      }),
    );
    await handle.close();
  });

  it("keeps the session route when a late capability declaration is reconciled on a same-route model switch", async () => {
    const declared = { image: false };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-route-keep",
              name: "Native Route Keep",
              baseUrl: "http://route-keep.test",
              api: "openai-completions",
              models: [
                { id: "model-a", input: ["text"] },
                { id: "model-b", input: ["text"] },
              ],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: (providerId, modelId) =>
        providerId === "native-route-keep" && modelId === "model-b" && declared.image
          ? true
          : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "image-route-keep",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-route-keep",
    });
    await handle.setModel!("model-b", { providerId: "native-route-keep" });
    expect(captured.runtimeModel).toBe("model-b");

    declared.image = true;
    captured.requests.length = 0;
    await handle.setModel!("model-b", { providerId: "native-route-keep" });

    expect(captured.runtimeModel).toBe("model-b");
    const requestTypes = captured.requests.map((request) => request.type);
    expect(requestTypes).toContain("switch_session");
    expect(requestTypes.indexOf("set_model")).toBeGreaterThan(
      requestTypes.indexOf("switch_session"),
    );
    await handle.close();
  });

  it("realigns the thinking tier snapshot when the user declares tiers on the current model", async () => {
    const declared = { tiers: [] as string[] | undefined };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "tier-realign",
              name: "Tier Realign",
              baseUrl: "http://tier-realign.test",
              api: "openai-completions",
              models: [{ id: "model-a", input: ["text"], thinkingLevelMap: { high: "high" } }],
            },
          ],
          env: {},
        }),
      ),
      readModelCatalogThinkingTiers: (providerId, modelId) =>
        providerId === "tier-realign" && modelId === "model-a" ? declared.tiers : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "thinking-tier-realign",
      workingDir: cwd,
      model: "model-a",
      providerId: "tier-realign",
    });

    declared.tiers = ["low", "high", "max"];
    captured.requests.length = 0;
    await handle.setModel!("model-a", { providerId: "tier-realign" });

    await handle.setEffort!("max");
    const requestTypes = captured.requests.map((request) => request.type);
    expect(requestTypes).toContain("set_thinking_level");
    await handle.close();
  });

  it("preflights a freshly declared effort tier against the catalog, not the frozen startup snapshot", async () => {
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "tier-preflight",
              name: "Tier Preflight",
              baseUrl: "http://tier-preflight.test",
              api: "openai-completions",
              models: [
                { id: "model-a", input: ["text"], thinkingLevelMap: { high: "high" } },
                { id: "model-b", input: ["text"], thinkingLevelMap: { low: "low" } },
              ],
            },
          ],
          env: {},
        }),
      ),
      readModelCatalogThinkingTiers: (providerId, modelId) =>
        providerId === "tier-preflight" && modelId === "model-b"
          ? ["low", "medium", "high", "max"]
          : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "thinking-tier-preflight",
      workingDir: cwd,
      model: "model-a",
      providerId: "tier-preflight",
    });

    const beforeSwitch = captured.requests.length;
    await handle.setModel!("model-b", { providerId: "tier-preflight", effort: "max" });
    expect(captured.runtimeModel).toBe("model-b");

    expect(
      captured.requests.slice(beforeSwitch).filter(
        (request) => request.type === "set_thinking_level",
      ),
    ).toEqual([{ type: "set_thinking_level", level: "max" }]);

    captured.requests.length = 0;
    await handle.setEffort!("max");
    expect(
      captured.requests.filter((request) => request.type === "set_thinking_level"),
    ).not.toHaveLength(0);
    await handle.close();
  });

  it("does not realign the thinking tier snapshot when the model switch fails", async () => {
    const declared = { tiers: ["low", "medium", "high", "max"] as string[] | undefined };
    const defaultHandler = captured.requestHandler;
    captured.requestHandler = async (command) => {
      if (command.type === "set_model") return { success: false, error: "injected failure" };
      return defaultHandler
        ? await defaultHandler(command)
        : command.type === "get_state"
          ? { success: true, data: { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } } }
          : { success: true, data: {} };
    };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "tier-rollback",
              name: "Tier Rollback",
              baseUrl: "http://tier-rollback.test",
              api: "openai-completions",
              models: [
                { id: "model-a", input: ["text"], thinkingLevelMap: { high: "high" } },
                { id: "model-b", input: ["text"], thinkingLevelMap: { low: "low" } },
              ],
            },
          ],
          env: {},
        }),
      ),
      readModelCatalogThinkingTiers: (providerId, modelId) =>
        providerId === "tier-rollback" && modelId === "model-b" ? declared.tiers : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "thinking-tier-rollback",
      workingDir: cwd,
      model: "model-a",
      providerId: "tier-rollback",
    });

    await expect(handle.setModel!("model-b", { providerId: "tier-rollback" })).rejects.toThrow();
    expect(captured.runtimeModel).toBe("model-a");

    captured.requests.length = 0;
    await expect(handle.setEffort!("max")).rejects.toThrow(/set_thinking_level refused/);
    expect(
      captured.requests.filter((request) => request.type === "set_thinking_level"),
    ).toHaveLength(0);
    await handle.close();
  });

  it("rejects images when the declaration flips to unsupported without a model switch", async () => {
    const declared = { image: true };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-revoke",
              name: "Native Revoke",
              baseUrl: "http://revoke.test",
              api: "openai-completions",
              models: [{ id: "local-model", input: ["text", "image"] }],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: () => declared.image,
    });
    const handle = await agent.startSession({
      sessionId: "image-revoked-after-start",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-revoke",
    });
    const imagePath = path.join(cwd, "revoke.png");
    writeFileSync(
      imagePath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY4YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const imageMessage = {
      type: "user" as const,
      content: [
        {
          type: "image" as const,
          path: imagePath,
          managedUrl: "xdt-image://pi-managed/revoke.png",
        },
      ],
    };
    const readRevokeInput = (): string[] => {
      const modelsJson = JSON.parse(
        readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"), "utf8"),
      ) as { providers: Record<string, { models: Array<{ id: string; input: string[] }> }> };
      const block =
        modelsJson.providers["native-revoke"] ?? modelsJson.providers["cindy-byom-native-revoke"];
      return block!.models.find((entry) => entry.id === "local-model")!.input;
    };

    captured.requests.length = 0;
    await handle.send(imageMessage);
    expect(captured.requests.map((request) => request.type)).toContain("prompt");

    declared.image = false;
    captured.requests.length = 0;
    await expect(handle.send(imageMessage)).rejects.toMatchObject({
      code: "PI_IMAGE_INPUT_UNSUPPORTED",
    });
    expect(captured.requests.map((request) => request.type)).not.toContain("prompt");
    expect(readRevokeInput()).toEqual(["text"]);
    await handle.close();
  });

  it("restores image support when the user returns to following the catalog", async () => {
    const declared = { image: true as boolean | null };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-restore",
              name: "Native Restore",
              baseUrl: "http://restore.test",
              api: "openai-completions",
              models: [{ id: "local-model", input: ["text", "image"] }],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: (providerId, modelId) =>
        providerId === "native-restore" && modelId === "local-model" && declared.image !== null
          ? declared.image
          : undefined,
      readModelCatalogImageCapability: (providerId, modelId) =>
        providerId === "native-restore" && modelId === "local-model" ? true : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "image-restored-after-inherit",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-restore",
    });
    const imagePath = path.join(cwd, "restore.png");
    writeFileSync(
      imagePath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY4YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const imageMessage = {
      type: "user" as const,
      content: [
        {
          type: "image" as const,
          path: imagePath,
          managedUrl: "xdt-image://pi-managed/restore.png",
        },
      ],
    };
    const readRestoreInput = (): string[] => {
      const modelsJson = JSON.parse(
        readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, "models.json"), "utf8"),
      ) as { providers: Record<string, { models: Array<{ id: string; input: string[] }> }> };
      const block =
        modelsJson.providers["native-restore"] ?? modelsJson.providers["cindy-byom-native-restore"];
      return block!.models.find((entry) => entry.id === "local-model")!.input;
    };

    declared.image = false;
    captured.requests.length = 0;
    await handle.setModel!("local-model", { providerId: "native-restore" });
    await expect(handle.send(imageMessage)).rejects.toMatchObject({
      code: "PI_IMAGE_INPUT_UNSUPPORTED",
    });
    expect(readRestoreInput()).toEqual(["text"]);

    declared.image = null;
    captured.requests.length = 0;
    await handle.setModel!("local-model", { providerId: "native-restore" });
    expect(readRestoreInput()).toEqual(["text", "image"]);

    captured.requests.length = 0;
    await handle.send(imageMessage);
    expect(captured.requests).toContainEqual(
      expect.objectContaining({
        type: "prompt",
        images: [expect.objectContaining({ type: "image" })],
      }),
    );
    await handle.close();
  });

  it("skips the route replay when read-back already matches (spawn-only routes)", async () => {
    const declared = { image: false };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-spawn-only",
              name: "Native Spawn Only",
              baseUrl: "http://spawn-only.test",
              api: "openai-completions",
              models: [{ id: "local-model", input: ["text"] }],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: (providerId, modelId) =>
        providerId === "native-spawn-only" && modelId === "local-model" && declared.image
          ? true
          : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "image-spawn-only-route",
      workingDir: cwd,
      model: "local-model",
      providerId: "native-spawn-only",
    });

    declared.image = true;
    captured.requests.length = 0;
    captured.requestHandler = async (command) =>
      command.type === "set_model"
        ? { success: false, error: 'Model "local-model" not found for provider "xai"' }
        : { success: true, data: {} };
    await handle.setModel!("local-model", { providerId: "native-spawn-only" });

    const requestTypes = captured.requests.map((request) => request.type);
    expect(requestTypes).toContain("switch_session");
    expect(requestTypes).not.toContain("set_model");
    expect(captured.closes).toBe(0);
    expect(captured.runtimeModel).toBe("local-model");
    await handle.send({ type: "user", content: "still alive" });
    expect(captured.requests.map((request) => request.type)).toContain("prompt");
    await handle.close();
  });

  it("terminates the session when the route cannot be replayed onto a different model", async () => {
    const declared = { image: false };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-route-lost",
              name: "Native Route Lost",
              baseUrl: "http://route-lost.test",
              api: "openai-completions",
              models: [
                { id: "model-a", input: ["text"] },
                { id: "model-b", input: ["text"] },
              ],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: (providerId, modelId) =>
        providerId === "native-route-lost" && modelId === "model-b" && declared.image
          ? true
          : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "image-route-replay-rejected",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-route-lost",
    });
    await handle.setModel!("model-b", { providerId: "native-route-lost" });
    expect(captured.runtimeModel).toBe("model-b");

    declared.image = true;
    const baselineSetModels = captured.requests.filter(
      (request) => request.type === "set_model",
    ).length;
    captured.requestHandler = async (command) =>
      command.type === "get_state" && captured.runtimeModel === "model-b"
        ? { success: true, data: { model: { provider: "native-route-lost", id: "model-b" } } }
        : command.type === "set_model"
          ? { success: false, error: 'Model "model-b" not found for provider "native-route-lost"' }
          : { success: true, data: {} };
    await expect(
      handle.setModel!("model-b", { providerId: "native-route-lost" }),
    ).rejects.toThrow(/PI_CATALOG_RELOAD_UNCONFIRMED/);
    expect(captured.closes).toBe(1);
    expect(
      captured.requests.filter((request) => request.type === "set_model").length,
    ).toBeGreaterThan(baselineSetModels);
    await handle.close();
  });

  it("replays the previous route but lands on the new model when switching models", async () => {
    const declared = { image: false };
    const agent = new PiAgent({
      ...byomDeps(
        async () => ({
          providers: [
            {
              id: "native-switch-route",
              name: "Native Switch Route",
              baseUrl: "http://switch-route.test",
              api: "openai-completions",
              models: [
                { id: "model-a", input: ["text"] },
                { id: "model-b", input: ["text"] },
              ],
            },
          ],
          env: {},
        }),
      ),
      readModelImageInput: (providerId, modelId) =>
        providerId === "native-switch-route" && modelId === "model-b" && declared.image
          ? true
          : undefined,
    });
    const handle = await agent.startSession({
      sessionId: "image-switch-lands-on-target",
      workingDir: cwd,
      model: "model-a",
      providerId: "native-switch-route",
    });

    declared.image = true;
    captured.requests.length = 0;
    await handle.setModel!("model-b", { providerId: "native-switch-route" });
    expect(captured.runtimeModel).toBe("model-b");
    const requestTypes = captured.requests.map((request) => request.type);
    expect(requestTypes).toContain("switch_session");
    expect(requestTypes.lastIndexOf("set_model")).toBeGreaterThan(
      requestTypes.indexOf("switch_session"),
    );
    await handle.close();
  });

  it("waits through Pi preflight compaction when accepting a prompt", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "prompt-acceptance-budget",
      workingDir: cwd,
      model: "local-model",
    });

    await handle.send({ type: "user", content: "continue the goal" });

    const promptIndex = captured.requests.findIndex(
      (request) => request.type === "prompt",
    );
    expect(promptIndex).toBeGreaterThanOrEqual(0);
    expect(captured.requestOptions[promptIndex]).toMatchObject({
      timeoutMs: 600_000,
    });
    const refresh = captured.requestOptions[promptIndex]?.refreshTimeoutOnEvent;
    expect(refresh?.({ type: "compaction_start" })).toBe(true);
    expect(refresh?.({ type: "summarization_retry_scheduled" })).toBe(true);
    expect(refresh?.({ type: "agent_start" })).toBe(false);
    await handle.close();
  });

  it("marks a true prompt acceptance timeout as an unconfirmed dispatch", async () => {
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "prompt") {
        throw new PiRpcRequestTimeoutError("prompt", 600_000);
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "prompt-acceptance-timeout",
      workingDir: cwd,
      model: "local-model",
    });

    await expect(
      handle.send({ type: "user", content: "continue the goal" }),
    ).rejects.toMatchObject({
      name: "TurnDispatchUnconfirmedError",
      code: "TURN_DISPATCH_UNCONFIRMED",
    });
    await handle.close();
  });

  it.each([
    [
      "transport close before response",
      new Error("pi process exited (code=null, signal=null)"),
    ],
    ["unknown write result", new Error("write EPIPE")],
    [
      "malformed response envelope",
      new Error("pi rpc: response for prompt missing boolean success"),
    ],
  ])(
    "marks %s after prompt request starts as an unconfirmed dispatch",
    async (_label, failure) => {
      captured.requestHandler = async (command) => {
        if (command.type === "get_state") {
          return {
            success: true,
            data: {
              sessionFile: "/mock/s.jsonl",
              model: { contextWindow: 200_000 },
            },
          };
        }
        if (command.type === "prompt") throw failure;
        return { success: true, data: {} };
      };
      const agent = new PiAgent(
        byomDeps(async () => ({ providers: [], env: {} })),
      );
      const handle = await agent.startSession({
        sessionId: `prompt-unknown-${String(_label).replaceAll(" ", "-")}`,
        workingDir: cwd,
        model: "local-model",
      });

      await expect(
        handle.send({ type: "user", content: "continue the goal" }),
      ).rejects.toMatchObject({
        name: "TurnDispatchUnconfirmedError",
        code: "TURN_DISPATCH_UNCONFIRMED",
        cause: failure,
      });
      expect(
        captured.requests.filter((request) => request.type === "prompt"),
      ).toHaveLength(1);
      await handle.close();
    },
  );

  it("keeps an explicit prompt rejection as a confirmed undispatched error", async () => {
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "prompt") {
        return {
          command: "prompt",
          success: false,
          error: "prompt rejected before acceptance",
        };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "prompt-explicit-rejection",
      workingDir: cwd,
      model: "local-model",
    });

    await expect(
      handle.send({ type: "user", content: "continue the goal" }),
    ).rejects.toMatchObject({
      name: "TurnDispatchRejectedError",
      code: "TURN_DISPATCH_REJECTED",
      message:
        "pi prompt rejected before acceptance: prompt rejected before acceptance",
    });
    await handle.close();
  });

  it.each([
    [
      "missing command",
      { success: false, error: "prompt rejected before acceptance" },
    ],
    [
      "non-string command",
      {
        command: { type: "prompt" },
        success: false,
        error: "prompt rejected before acceptance",
      },
    ],
    [
      "mismatched command",
      {
        command: "steer",
        success: false,
        error: "prompt rejected before acceptance",
      },
    ],
  ])(
    "treats a rejected prompt response with %s as an unconfirmed dispatch",
    async (label, rejectionResponse) => {
      captured.requestHandler = async (command) => {
        if (command.type === "get_state") {
          return {
            success: true,
            data: {
              sessionFile: "/mock/s.jsonl",
              model: { contextWindow: 200_000 },
            },
          };
        }
        if (command.type === "prompt") return rejectionResponse;
        return { success: true, data: {} };
      };
      const agent = new PiAgent(
        byomDeps(async () => ({ providers: [], env: {} })),
      );
      const handle = await agent.startSession({
        sessionId: `prompt-rejection-${label.replaceAll(" ", "-")}`,
        workingDir: cwd,
        model: "local-model",
      });

      await expect(
        handle.send({ type: "user", content: "continue the goal" }),
      ).rejects.toMatchObject({
        name: "TurnDispatchUnconfirmedError",
        code: "TURN_DISPATCH_UNCONFIRMED",
        cause: expect.objectContaining({
          message: "pi prompt rejection response missing matching command",
        }),
      });
      expect(
        captured.requests.filter((request) => request.type === "prompt"),
      ).toHaveLength(1);
      await handle.close();
    },
  );

  it("refuses a queued extra directory after the original writer retires", async () => {
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "lease-extra-dirs", workingDir: cwd, model: "local-model", permissionMode: "ask",
    });
    try {
      const file = captured.env.CINDY_PI_PERMISSION_FILE!;
      const previous = readFileSync(file, "utf8");
      let active = true;
      const assertCurrent = () => { if (!active) throw Error("writer retired"); };
      const writes = vi.spyOn(fs, "writeFile");
      try {
        const update = handle.setExtraDirs!(["/refs/new"], null, undefined, { assertCurrent });
        active = false;
        await expect(update).rejects.toThrow("writer retired");
        active = true;
        const change = handle.setExtraDirs!(["/refs/rollback"], null, undefined, { rollback: true, assertCurrent });
        const mode = handle.setPermissionMode!("auto");
        active = false;
        await Promise.all([change, mode].map(write => expect(write).rejects.toThrow("writer retired")));
        expect(writes.mock.calls.filter(([target]) => target === file)).toHaveLength(0);
        expect(readFileSync(file, "utf8")).toBe(previous);
      } finally { writes.mockRestore(); }
    } finally {
      await handle.close();
    }
  });

  it("restores the permission file when a lease retires during a write with a queued generation", async () => {
    const handle = await new PiAgent({
      ...byomDeps(async () => ({ providers: [], env: {} })),
      spawnPiSubagentRunner: undefined,
    }).startSession({
      sessionId: "lease-permission-rollback", workingDir: cwd, model: "local-model", extraDirs: ["/refs/previous"],
    });
    const file = captured.env.CINDY_PI_PERMISSION_FILE!;
    const previous = readFileSync(file, "utf8");
    const writeFile = fs.writeFile;
    let active = true;
    let queued!: Promise<void>;
    const writes = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (...args) => {
      await writeFile(...args);
      queued = expect(handle.setPermissionMode!("auto")).rejects.toThrow("writer retired");
      active = false;
    });
    try {
      await expect(handle.setExtraDirs!(["/refs/rejected"], "/refs/rejected", undefined, {
        assertCurrent: () => { if (!active) throw Error("writer retired"); },
      })).rejects.toThrow("writer retired");
      await queued;
      expect(writes.mock.calls.filter(([target]) => target === file)).toHaveLength(2);
      expect(readFileSync(file, "utf8")).toBe(previous);
      expect(captured.closes).toBe(0);
      await handle.setPermissionMode!("auto");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...JSON.parse(previous), mode: "auto" });
    } finally {
      writes.mockRestore();
      await handle.close();
    }
  });

  it("rolls back to the last persisted generation even when it finished with a newer write queued", async () => {
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "lease-permission-persisted", workingDir: cwd, model: "local-model",
    });
    const file = captured.env.CINDY_PI_PERMISSION_FILE!;
    const writeFile = fs.writeFile;
    let active = true;
    let queued!: Promise<void>;
    const writes = vi.spyOn(fs, "writeFile")
      .mockImplementationOnce(async (...args) => {
        await writeFile(...args);
        queued = expect(handle.setExtraDirs!(["/refs/rejected"], null, undefined, {
          assertCurrent: () => { if (!active) throw Error("writer retired"); },
        })).rejects.toThrow("writer retired");
      })
      .mockImplementationOnce(async (...args) => {
        await writeFile(...args);
        active = false;
      });
    try {
      await handle.setExtraDirs!(["/refs/previous"], "/refs/previous");
      await queued;
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        readOnlyRoots: ["/refs/previous"], libraryRoot: "/refs/previous",
      });
      await handle.setPermissionMode!("auto");
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        mode: "auto", readOnlyRoots: ["/refs/previous"], libraryRoot: "/refs/previous",
      });
    } finally {
      writes.mockRestore();
      await handle.close();
    }
  });

  it.each(["subagent publish failed", "writer retired"])("restores subagent permissions and stops owned runs on %s", async (failure) => {
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "lease-subagent-permission-rollback", workingDir: cwd, model: "local-model",
    });
    const file = captured.env.CINDY_PI_PERMISSION_FILE!;
    const previous = readFileSync(file, "utf8");
    let active = true;
    const listRuns = vi.spyOn(piSubagentRuns, "listPiSubagentRuns");
    const stopRuns = vi.spyOn(piSubagentRuns, "controlPiSubagentRuns").mockResolvedValue(1);
    const publish = vi.spyOn(piSubagentRuns, "syncPiSubagentPermissions")
      .mockImplementationOnce(async (_root, _snapshot, runtimeOwnerId) => {
        listRuns.mockResolvedValue([{
          version: 1, runId: "owned-run", taskId: "owned-task", parentSessionId: "lease-subagent-permission-rollback",
          runtimeOwnerId, runnerInstanceId: "runner", state: "running", startedAt: 1, updatedAt: 1, tasks: [],
        }]);
        if (failure === "subagent publish failed") throw Error(failure);
        active = false;
        return 1;
      });
    try {
      await expect(handle.setExtraDirs!(["/refs/rejected"], null, undefined, {
        assertCurrent: () => { if (!active) throw Error("writer retired"); },
      })).rejects.toThrow(failure);
      const [root, , runtimeOwnerId] = publish.mock.calls[0]!;
      expect(publish).toHaveBeenNthCalledWith(2, root, JSON.parse(previous), runtimeOwnerId);
      expect(stopRuns).toHaveBeenCalledWith(root, "owned-task", "stop", { runtimeOwnerId });
      expect(readFileSync(file, "utf8")).toBe(previous);
    } finally {
      listRuns.mockRestore();
      stopRuns.mockRestore();
      publish.mockRestore();
      await handle.close();
    }
  });

  it("closes Pi and blocks queued and future permission writes when rollback fails", async () => {
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "lease-permission-rollback-failed", workingDir: cwd, model: "local-model",
    });
    const file = captured.env.CINDY_PI_PERMISSION_FILE!;
    const writeFile = fs.writeFile;
    let active = true;
    let queued!: Promise<void>;
    const writes = vi.spyOn(fs, "writeFile")
      .mockImplementationOnce(async (...args) => {
        await writeFile(...args);
        queued = expect(handle.setExtraDirs!(["/refs/newer"])).rejects.toThrow("Pi permission rollback failed");
        active = false;
      })
      .mockRejectedValueOnce(new Error("rollback disk unavailable"));
    try {
      await expect(handle.setExtraDirs!(["/refs/rejected"], null, undefined, {
        assertCurrent: () => { if (!active) throw Error("writer retired"); },
      })).rejects.toMatchObject({
        message: "Pi permission rollback failed",
        errors: [new Error("writer retired"), new Error("rollback disk unavailable")],
      });
      await queued;
      await expect(handle.setPermissionMode!("auto")).rejects.toThrow("Pi permission rollback failed");
      expect(writes.mock.calls.filter(([target]) => target === file)).toHaveLength(2);
      expect(existsSync(file)).toBe(false);
      expect(captured.closes).toBe(1);
    } finally {
      writes.mockRestore();
      await handle.close();
    }
  });

  it("reports a failed Pi shutdown and unstopped subagent runs after rollback fails", async () => {
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "lease-permission-shutdown-failed", workingDir: cwd, model: "local-model",
    });
    const writeFile = fs.writeFile;
    let active = true;
    const closeError = new Error("remote daemon session may still be running");
    const writes = vi.spyOn(fs, "writeFile")
      .mockImplementationOnce(async (...args) => {
        await writeFile(...args);
        active = false;
      })
      .mockRejectedValueOnce(new Error("rollback disk unavailable"));
    const stopRuns = vi.spyOn(piSubagentRuns, "stopPiSubagentRunsForAccountBoundary").mockResolvedValue(false);
    captured.closeError = closeError;
    try {
      const failure = await handle.setExtraDirs!(["/refs/rejected"], null, undefined, {
        assertCurrent: () => { if (!active) throw Error("writer retired"); },
      }).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      if (!(failure instanceof AggregateError)) throw new Error("expected AggregateError");
      expect(failure.message).toBe("Pi permission rollback failed and shutdown did not complete");
      expect(failure.errors).toEqual([
        new Error("writer retired"), new Error("rollback disk unavailable"),
        closeError, new Error("Pi subagent runs did not stop"),
      ]);
      expect(stopRuns).toHaveBeenCalledTimes(1);
      await expect(handle.setPermissionMode!("auto")).rejects.toBe(failure);
    } finally {
      captured.closeError = undefined;
      writes.mockRestore();
      stopRuns.mockRestore();
      await handle.close().catch(() => undefined);
    }
  });

  it("reports owned subagent runs that cannot be stopped after a successful rollback", async () => {
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "lease-permission-run-stop-failed", workingDir: cwd, model: "local-model",
    });
    const file = captured.env.CINDY_PI_PERMISSION_FILE!;
    const previous = readFileSync(file, "utf8");
    let active = true;
    const stopError = new Error("subagent control unavailable");
    const listRuns = vi.spyOn(piSubagentRuns, "listPiSubagentRuns");
    const stopRuns = vi.spyOn(piSubagentRuns, "controlPiSubagentRuns").mockRejectedValue(stopError);
    const publish = vi.spyOn(piSubagentRuns, "syncPiSubagentPermissions")
      .mockImplementationOnce(async (_root, _snapshot, runtimeOwnerId) => {
        listRuns.mockResolvedValue([{
          version: 1, runId: "owned-run", taskId: "owned-task", parentSessionId: "lease-permission-run-stop-failed",
          runtimeOwnerId, runnerInstanceId: "runner", state: "running", startedAt: 1, updatedAt: 1, tasks: [],
        }]);
        active = false;
        return 1;
      });
    try {
      await expect(handle.setExtraDirs!(["/refs/rejected"], null, undefined, {
        assertCurrent: () => { if (!active) throw Error("writer retired"); },
      })).rejects.toMatchObject({
        message: "Pi permission rollback could not stop subagent runs",
        errors: [new Error("writer retired"), stopError],
      });
      expect(readFileSync(file, "utf8")).toBe(previous);
    } finally {
      listRuns.mockRestore();
      stopRuns.mockRestore();
      publish.mockRestore();
      await handle.close();
    }
  });

  it("reports owned subagent runs that return zero stop receipts while still active", async () => {
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "lease-permission-run-stop-zero", workingDir: cwd, model: "local-model",
    });
    const file = captured.env.CINDY_PI_PERMISSION_FILE!;
    const previous = readFileSync(file, "utf8");
    let active = true;
    const listRuns = vi.spyOn(piSubagentRuns, "listPiSubagentRuns");
    const stopRuns = vi.spyOn(piSubagentRuns, "controlPiSubagentRuns").mockResolvedValue(0);
    const publish = vi.spyOn(piSubagentRuns, "syncPiSubagentPermissions")
      .mockImplementationOnce(async (_root, _snapshot, runtimeOwnerId) => {
        listRuns.mockResolvedValue([{
          version: 1, runId: "owned-run", taskId: "owned-task", parentSessionId: "lease-permission-run-stop-zero",
          runtimeOwnerId, runnerInstanceId: "runner", state: "running", startedAt: 1, updatedAt: 1, tasks: [],
        }]);
        active = false;
        return 1;
      });
    try {
      await expect(handle.setExtraDirs!(["/refs/rejected"], null, undefined, {
        assertCurrent: () => { if (!active) throw Error("writer retired"); },
      })).rejects.toMatchObject({
        message: "Pi permission rollback could not stop subagent runs",
        errors: [new Error("writer retired"), new Error("Pi subagent run owned-run did not confirm stop")],
      });
      expect(readFileSync(file, "utf8")).toBe(previous);
    } finally {
      listRuns.mockRestore();
      stopRuns.mockRestore();
      publish.mockRestore();
      await handle.close();
    }
  });

  it("accepts a zero stop receipt when the owned subagent run already reached a terminal state", async () => {
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "lease-permission-run-stop-terminal", workingDir: cwd, model: "local-model",
    });
    const file = captured.env.CINDY_PI_PERMISSION_FILE!;
    const previous = readFileSync(file, "utf8");
    let active = true;
    const listRuns = vi.spyOn(piSubagentRuns, "listPiSubagentRuns");
    const stopRuns = vi.spyOn(piSubagentRuns, "controlPiSubagentRuns").mockResolvedValue(0);
    const publish = vi.spyOn(piSubagentRuns, "syncPiSubagentPermissions")
      .mockImplementationOnce(async (_root, _snapshot, runtimeOwnerId) => {
        listRuns
          .mockResolvedValueOnce([{
            version: 1, runId: "owned-run", taskId: "owned-task", parentSessionId: "lease-permission-run-stop-terminal",
            runtimeOwnerId, runnerInstanceId: "runner", state: "running", startedAt: 1, updatedAt: 1, tasks: [],
          }])
          .mockResolvedValueOnce([{
            version: 1, runId: "owned-run", taskId: "owned-task", parentSessionId: "lease-permission-run-stop-terminal",
            runtimeOwnerId, runnerInstanceId: "runner", state: "completed", startedAt: 1, updatedAt: 2, tasks: [],
          }]);
        active = false;
        return 1;
      });
    try {
      await expect(handle.setExtraDirs!(["/refs/rejected"], null, undefined, {
        assertCurrent: () => { if (!active) throw Error("writer retired"); },
      })).rejects.toThrow("writer retired");
      expect(readFileSync(file, "utf8")).toBe(previous);
    } finally {
      listRuns.mockRestore();
      stopRuns.mockRestore();
      publish.mockRestore();
      await handle.close();
    }
  });

  it("isolates local successor permission files when a retiring handle deletes its own file on rollback failure", async () => {
    const start = () => new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "lease-permission-successor", workingDir: cwd, model: "local-model",
    });
    const retiring = await start();
    const retiringFile = captured.env.CINDY_PI_PERMISSION_FILE!;
    const successor = await start();
    const successorFile = captured.env.CINDY_PI_PERMISSION_FILE!;
    expect(successorFile).not.toBe(retiringFile);
    const successorContent = readFileSync(successorFile, "utf8");
    const writeFile = fs.writeFile;
    let active = true;
    const writes = vi.spyOn(fs, "writeFile")
      .mockImplementationOnce(async (...args) => {
        await writeFile(...args);
        active = false;
      })
      .mockRejectedValueOnce(new Error("rollback disk unavailable"));
    try {
      await expect(retiring.setExtraDirs!(["/refs/rejected"], null, undefined, {
        assertCurrent: () => { if (!active) throw Error("writer retired"); },
      })).rejects.toThrow("Pi permission rollback failed");
      expect(existsSync(retiringFile)).toBe(false);
      expect(readFileSync(successorFile, "utf8")).toBe(successorContent);
      expect(captured.closes).toBe(1);
    } finally {
      writes.mockRestore();
      await successor.close();
      await retiring.close();
    }
  });

  it("uses a deterministic remote permission file path and atomic CAS rollback/delete so retiring handles never touch a successor", async () => {
    const files = new Map<string, string>();
    const removed: string[] = [];
    const remoteEnvs: Array<Record<string, string | undefined>> = [];
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {}, onLine: () => () => {}, onStderr: () => () => {}, onClose: () => () => {},
      close: async () => {}, pid: 4321, isClosed: () => false, remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    let afterPermissionWrite: ((file: string, content: string, expectedWriter?: string) => Promise<void> | void) | undefined;
    let failPermissionWrite: ((file: string, content: string, expectedWriter?: string) => Error | undefined) | undefined;
    let failPermissionRm: ((file: string, expectedWriter: string) => Error | undefined) | undefined;
    const readWriter = (file: string): unknown => {
      const raw = files.get(file);
      if (raw === undefined) return undefined;
      try {
        return (JSON.parse(raw) as { _writer?: unknown })._writer;
      } catch {
        return undefined;
      }
    };
    const fileOps = {
      mkdirp: async () => {},
      writeFile: async (file: string, content: string) => {
        files.set(file, content);
      },
      writeFileAtomic: async (file: string, content: string, opts?: { mode?: number; expectedWriter?: string }) => {
        const writeError = failPermissionWrite?.(file, content, opts?.expectedWriter);
        if (writeError) throw writeError;
        if (opts?.expectedWriter !== undefined && readWriter(file) !== opts.expectedWriter) {
          return false;
        }
        files.set(file, content);
        await afterPermissionWrite?.(file, content, opts?.expectedWriter);
        return true;
      },
      rmFileIfWriterMatches: async (file: string, expectedWriter: string) => {
        const rmError = failPermissionRm?.(file, expectedWriter);
        if (rmError) throw rmError;
        if (readWriter(file) !== expectedWriter) return false;
        removed.push(file);
        files.delete(file);
        return true;
      },
      stat: async (file: string) => file.includes("/perm-") ? (files.has(file) ? { isFile: true } : null) : { isFile: true },
      rm: async (file: string) => {
        removed.push(file);
        files.delete(file);
      },
      listDir: async () => [],
      readFile: async (file: string) => {
        const content = files.get(file);
        if (content === undefined) throw new Error(`missing ${file}`);
        return content;
      },
      sha256File: async () => { throw new Error("Unexpected remote file hash"); },
    };
    const base = byomDeps(async () => ({ providers: [], env: {} }));
    const start = () => new PiAgent({
      ...base,
      runtimeConfig: { ...base.runtimeConfig, remoteEndpoint: "https://gateway.example.test" },
      resolveRemotePiBinaryPath: async () => "/remote/pi",
      getRemotePiTransport: async (_hostId, opts) => {
        remoteEnvs.push({ ...(opts.env ?? {}) });
        return remoteStub;
      },
      getRemotePiFileOps: () => fileOps,
    }).startSession({
      sessionId: "remote-permission-owner", workingDir: cwd, model: "local-model",
      permissionMode: "auto", remoteHostId: "remote-host",
    });
    const retiring = await start();
    const retiringFile = remoteEnvs[0]!.CINDY_PI_PERMISSION_FILE!;
    const successorHandle = await start();
    const successorFile = remoteEnvs[1]!.CINDY_PI_PERMISSION_FILE!;
    expect(successorFile).toBe(retiringFile);
    expect(remoteEnvs[1]).toEqual(remoteEnvs[0]);
    expect(retiringFile).toContain(remoteEnvs[0]!.CINDY_PI_PERMISSION_HASH!);
    let active = true;
    const retire = { assertCurrent: () => { if (!active) throw Error("writer retired"); } };
    let tightenedSuccessor = "";
    afterPermissionWrite = async (target, _content, expectedWriter) => {
      if (target !== retiringFile || expectedWriter !== undefined) return;
      afterPermissionWrite = undefined;
      await successorHandle.setPermissionMode!("ask");
      tightenedSuccessor = files.get(successorFile)!;
      active = false;
    };
    try {
      await expect(retiring.setExtraDirs!(["/refs/rejected"], null, undefined, retire)).rejects.toThrow("writer retired");
      expect(JSON.parse(tightenedSuccessor).mode).toBe("ask");
      expect(files.get(successorFile)).toBe(tightenedSuccessor);
      expect(removed).not.toContain(successorFile);

      active = true;
      const rollbackWriteError = new Error("remote rollback write failed");
      afterPermissionWrite = async (target, _content, expectedWriter) => {
        if (target !== retiringFile || expectedWriter !== undefined) return;
        afterPermissionWrite = undefined;
        await successorHandle.setPermissionMode!("ask");
        tightenedSuccessor = files.get(successorFile)!;
        active = false;
      };
      failPermissionWrite = (target, _content, expectedWriter) => (
        target === retiringFile && expectedWriter !== undefined ? rollbackWriteError : undefined
      );
      const successorSafeFailure = await retiring.setExtraDirs!(["/refs/rejected-2"], null, undefined, retire)
        .then(() => undefined, (error: unknown) => error);
      expect(successorSafeFailure).toBeInstanceOf(AggregateError);
      if (!(successorSafeFailure instanceof AggregateError)) throw new Error("expected AggregateError");
      expect(successorSafeFailure.message).toBe("Pi permission rollback failed");
      expect(successorSafeFailure.errors).toEqual([new Error("writer retired"), rollbackWriteError]);
      expect(files.get(successorFile)).toBe(tightenedSuccessor);
      expect(removed).not.toContain(successorFile);
      await successorHandle.close();

      const solo = await start();
      let soloActive = true;
      const soloRetire = { assertCurrent: () => { if (!soloActive) throw Error("writer retired"); } };
      const rmError = new Error("remote rm failed (exit 1)");
      afterPermissionWrite = (target, _content, expectedWriter) => {
        if (target === retiringFile && expectedWriter === undefined) soloActive = false;
      };
      failPermissionWrite = (target, _content, expectedWriter) => (
        target === retiringFile && expectedWriter !== undefined ? rollbackWriteError : undefined
      );
      failPermissionRm = (target) => target === retiringFile ? rmError : undefined;
      const rmFailure = await solo.setExtraDirs!(["/refs/rejected-3"], null, undefined, soloRetire)
        .then(() => undefined, (error: unknown) => error);
      expect(rmFailure).toBeInstanceOf(AggregateError);
      if (!(rmFailure instanceof AggregateError)) throw new Error("expected AggregateError");
      expect(rmFailure.message).toBe("Pi permission rollback failed and shutdown did not complete");
      expect(rmFailure.errors).toEqual([new Error("writer retired"), rollbackWriteError, rmError]);
      await solo.close();
    } finally {
      afterPermissionWrite = undefined;
      failPermissionWrite = undefined;
      failPermissionRm = undefined;
      await retiring.close();
    }
  });

  it("projects only the persisted task library grant into native read context", async () => {
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "library-native-context", workingDir: cwd, model: "local-model", permissionMode: "ask",
    });
    const ref = `library:assets/aa/${"a".repeat(64)}/blob.png`;
    await handle.setExtraDirs!(["/refs/user", "/refs/library-a"], "/refs/library-a");
    captured.requests.length = 0;
    await handle.send({ type: "user", content: ref });
    const first = String(captured.requests.find((r) => r.type === "prompt")?.message);
    expect(first).toContain('"libraryRoot":"/refs/library-a"');
    expect(first).toContain(JSON.stringify({ ref, path: path.join("/refs/library-a", "assets", "aa", "a".repeat(64), "blob.png") }));
    await handle.setExtraDirs!(["/refs/user", "/refs/library-b"], "/refs/library-b");
    captured.requests.length = 0;
    await handle.send({ type: "user", content: ref });
    const second = String(captured.requests.find((r) => r.type === "prompt")?.message);
    expect(second).toContain('"libraryRoot":"/refs/library-b"');
    expect(second).not.toContain("/refs/library-a");
    await handle.setExtraDirs!(["/refs/user"], null);
    captured.requests.length = 0;
    await handle.send({ type: "user", content: ref });
    const revoked = String(captured.requests.find((r) => r.type === "prompt")?.message);
    expect(revoked).toContain('"libraryRoot":null');
    expect(revoked).not.toContain("/refs/library-b");
    await handle.close();
  });

  it("keeps a leading /skill: command at the prompt start even when Extra Dirs are configured", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "skill-extradir",
      workingDir: cwd,
      model: "local-model",
      extraDirs: ["/refs/project-docs"],
    });
    captured.requests.length = 0;
    await handle.send({ type: "user", content: "/skill:code-review please" });
    const prompt = captured.requests.find((r) => r.type === "prompt");
    expect(String(prompt?.message).startsWith("/skill:code-review")).toBe(true);

    captured.requests.length = 0;
    await handle.send({ type: "user", content: "just a normal message" });
    const normal = captured.requests.find((r) => r.type === "prompt");
    expect(String(normal?.message).startsWith("/skill:")).toBe(false);
    expect(String(normal?.message)).toContain("project-docs");
    await handle.close();
  });

  it("executes only runtime-confirmed commands from enabled Cindy-managed Pi packages", async () => {
    const packageRoot = path.join(agentHome, "managed-package");
    const extensionPath = path.join(packageRoot, "extensions", "index.ts");
    mkdirSync(path.dirname(extensionPath), { recursive: true });
    writeFileSync(extensionPath, "// managed extension");
    let releaseCommandCatalog!: () => void;
    const commandCatalogGate = new Promise<void>((resolve) => {
      releaseCommandCatalog = resolve;
    });
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "get_commands") {
        await commandCatalogGate;
        return {
          type: "response",
          command: "get_commands",
          success: true,
          data: {
            commands: [
              {
                name: "managed-run",
                description: "Managed package command",
                source: "extension",
                sourceInfo: { path: extensionPath, source: "extension" },
              },
              {
                name: "user-run",
                description: "Unmanaged user command",
                source: "extension",
                sourceInfo: {
                  path: "/private/user/.pi/extensions/index.ts",
                  source: "extension",
                },
              },
            ],
          },
        };
      }
      return { success: true, data: {} };
    };
    const deps = byomDeps(async () => ({ providers: [], env: {} }));
    deps.resolvePiManagedPackageResources = async () => ({
      extensions: [extensionPath],
      skills: [],
      promptTemplates: [],
      packageRoots: [packageRoot],
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: "managed-command",
      workingDir: cwd,
      model: "local-model",
      extraDirs: ["/refs/project-docs"],
    });
    captured.requests.length = 0;
    const firstSend = handle.send({
      type: "user",
      content: "/managed-run now",
    });
    await Promise.resolve();
    expect(captured.requests.some((request) => request.type === "prompt")).toBe(
      false,
    );
    releaseCommandCatalog();
    await firstSend;
    const manifest = await new Promise<
      ReturnType<NonNullable<typeof handle.getRuntimeCapabilities>>
    >((resolve) => {
      const current = handle.getRuntimeCapabilities?.();
      if (current?.status === "loaded") {
        resolve(current);
        return;
      }
      let unsubscribe: (() => void) | undefined;
      unsubscribe = handle.onRuntimeCapabilitiesChange?.((next) => {
        if (next?.status !== "loaded") return;
        unsubscribe?.();
        resolve(next);
      });
    });
    expect(manifest?.managedPackageCommandNames).toEqual(["managed-run"]);
    const managed = captured.requests.find(
      (request) => request.type === "prompt",
    );
    expect(managed?.message).toBe("/managed-run now");

    captured.requests.length = 0;
    await handle.send({ type: "user", content: "/user-run now" });
    const unmanaged = captured.requests.find(
      (request) => request.type === "prompt",
    );
    expect(String(unmanaged?.message)).not.toMatch(/^\/user-run/);
    expect(String(unmanaged?.message)).toContain("/user-run now");
    await handle.close();
  });

  it("routes a null providerId to the gateway even when a BYOM offers the same model", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({
        providers: [
          {
            id: "native-a",
            name: "Native A",
            baseUrl: "http://a.test",
            api: "openai-completions",
            models: [{ id: "local-model" }],
          },
        ],
        env: {},
      })),
    );
    const handle = await agent.startSession({
      sessionId: "null-provider",
      workingDir: cwd,
      model: "local-model",
      providerId: null,
    });
    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 2,
      ),
    ).toEqual(["--provider", "cindy"]);
    captured.requests.length = 0;
    await handle.setModel!("local-model", { providerId: null });
    expect(captured.runtimeProvider).toBe("cindy");
    await handle.close();
  });

  it("serializes rapid permission-mode switches so the file converges to the latest intent", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "perm-race",
      workingDir: cwd,
      model: "local-model",
    });
    const permFile = runtimeFileOf("perm", "perm-race");
    const a = handle.setPermissionMode!("bypassPermissions");
    const b = handle.setPermissionMode!("ask");
    await Promise.all([a, b]);
    expect(JSON.parse(readFileSync(permFile, "utf8")).mode).toBe("ask");
    await handle.close();
  });

  it("recovers the permission-write chain after a failed write (no permanent poisoning)", async () => {
    const fsp = await import("node:fs");
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "perm-recover",
      workingDir: cwd,
      model: "local-model",
      permissionMode: "ask",
    });
    const permFile = runtimeFileOf("perm", "perm-recover");
    const spy = vi
      .spyOn(fsp.promises, "writeFile")
      .mockRejectedValueOnce(new Error("transient EIO"));
    await handle.setPermissionMode!("bypassPermissions").catch(() => {});
    spy.mockRestore();
    await handle.setPermissionMode!("auto");
    expect(JSON.parse(readFileSync(permFile, "utf8")).mode).toBe("auto");
    await handle.close();
  });

  it("does not replay a failed Full-access intent when Extra Dirs are updated later", async () => {
    const fsp = await import("node:fs");
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "perm-failed-intent",
      workingDir: cwd,
      model: "local-model",
      permissionMode: "ask",
    });
    const permFile = runtimeFileOf("perm", "perm-failed-intent");
    const spy = vi
      .spyOn(fsp.promises, "writeFile")
      .mockRejectedValueOnce(new Error("transient EIO"));
    await expect(
      handle.setPermissionMode!("bypassPermissions"),
    ).rejects.toThrow("transient EIO");
    spy.mockRestore();

    await handle.setExtraDirs!(["/reference-only"]);
    expect(JSON.parse(readFileSync(permFile, "utf8"))).toEqual({
      mode: "ask",
      readOnlyRoots: ["/reference-only"],
      writableRoots: [],
    });
    await handle.close();
  });

  it("persists writable directory grants separately from read-only references", async () => {
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "perm-writable-dirs",
      workingDir: cwd,
      model: "local-model",
      permissionMode: "auto",
      extraDirs: ["/reference-only"],
      writableDirs: ["/shared-output"],
    });
    const permFile = runtimeFileOf("perm", "perm-writable-dirs");
    expect(JSON.parse(readFileSync(permFile, "utf8"))).toMatchObject({
      mode: "auto",
      readOnlyRoots: ["/reference-only"],
      writableRoots: ["/shared-output"],
    });
    await handle.setWritableDirs?.(["/replacement-output"]);
    expect(JSON.parse(readFileSync(permFile, "utf8"))).toMatchObject({
      readOnlyRoots: ["/reference-only"],
      writableRoots: ["/replacement-output"],
    });
    await handle.close();
  });

  it.each(['413', 'proxy-limit', 'gateway-400', 'item-limit-json', 'item-limit-text', 'item-limit-responses', 'item-limit-azure', 'item-limit-cindy', 'item-limit-cindy-output', 'item-limit-cindy-mismatch', 'item-limit-responses-output', 'item-limit-output', 'item-limit-other-400', 'item-limit-nothing-to-compact', 'settings-changed', 'other-error', 'compaction-413', 'compaction-timeout', 'compaction-error', 'compaction-cancelled', 'cancelled-after-compaction', 'nothing-to-compact', 'cancelled-navigation', 'new-window', 'output', 'oversized-after-tree'])(
    'prepares an identity-bound Pi retry without duplicating accepted input: %s', async mode => {
      let navigated = false;
      const controller = new AbortController();
      captured.requestHandler = async command => {
        if (command.type === 'get_state') return { success: true, data: {
          sessionFile: '/mock/s.jsonl', model: { contextWindow: 200_000 },
        } };
        if (command.type === 'get_tree' && mode === 'oversized-after-tree' && navigated) {
          return { success: false, error: 'RPC response exceeded 16 MiB and was discarded.' };
        }
        if (command.type === 'get_tree') return { success: true, data: {
          leafId: navigated || mode === 'new-window' ? 'parent' : mode === 'settings-changed' ? 'effort' : 'failure',
          tree: [{ entry: { id: 'parent', type: 'message', message: { role: 'assistant' } }, children: [
            { entry: { id: 'accepted', parentId: 'parent', type: 'message', message: { role: 'user' } }, children: [
              { entry: { id: 'failure', parentId: 'accepted', type: 'message', message: {
                role: 'assistant', stopReason: 'error',
                content: mode === 'output' || mode === 'item-limit-output' || mode === 'item-limit-responses-output' || mode === 'item-limit-cindy-output' ? [{ type: 'toolCall', name: 'bash' }] : [],
                ...(mode.startsWith('item-limit-cindy') ? { provider: mode === 'item-limit-cindy-mismatch' ? 'native-a' : 'cindy' } : {}),
                errorMessage: mode === 'other-error' ? 'network error'
                : mode.startsWith('item-limit-cindy') ? 'cindy API error (400): {"message":"Invalid input: Maximum of 1000 items allowed in input."}'
                : mode === 'item-limit-json' || mode === 'item-limit-output' ? '400: {"code":"InvalidParameter","message":"The parameter `input` specified in the request are not valid: Invalid input: Maximum of 1000 items allowed in input. Request id: req-synthetic-1","param":"","type":"BadRequest"}'
                : mode === 'item-limit-text' || mode === 'item-limit-nothing-to-compact' ? 'The parameter `input` specified in the request are not valid: Invalid input: Maximum of 1000 items allowed in input. Request id: req-synthetic-1'
                : mode === 'item-limit-responses' || mode === 'item-limit-responses-output' ? 'OpenAI API error (400): {"message":"Invalid input: Maximum of 1000 items allowed in input."}'
                : mode === 'item-limit-azure' ? 'Azure OpenAI API error (400): {"message":"Invalid input: Maximum of 1000 items allowed in input."}'
                : mode === 'item-limit-other-400' ? '400: {"code":"InvalidParameter","message":"The parameter `input` specified in the request are not valid: Invalid input: expected string","type":"BadRequest"}'
                : mode === 'proxy-limit' ? 'request body too large: 73166403 bytes exceeds proxy limit of 33554432 bytes'
                : mode === 'gateway-400' ? '400 {"error":{"message":"Exceeded limit on max bytes to request body : 16777216","type":"BadRequest.TooLarge"}}'
                : '413 length limit exceeded',
              } }, children: mode === 'settings-changed' ? [{
                entry: { id: 'model', parentId: 'failure', type: 'model_change', provider: 'native-a', modelId: 'local-model' },
                children: [{ entry: { id: 'effort', parentId: 'model', type: 'thinking_level_change', thinkingLevel: 'high' }, children: [] }],
              }] : [] },
            ] },
          ] }],
        } };
        if (command.type === 'prompt' && String(command.message).startsWith('/cindy-branch-switch ')) {
          navigated = mode !== 'cancelled-navigation';
          return { success: true };
        }
        if (command.type === 'compact' && mode === 'compaction-413') {
          return { success: false, error: '413 length limit exceeded' };
        }
        if (command.type === 'compact' && mode === 'compaction-timeout') {
          throw new PiRpcRequestTimeoutError('compact', 1_000);
        }
        if (command.type === 'compact' && mode === 'compaction-error') {
          return { success: false, error: 'upstream connection closed' };
        }
        if (command.type === 'compact' && mode === 'compaction-cancelled') {
          controller.abort();
          throw new Error('Compaction aborted');
        }
        if (command.type === 'compact' && mode === 'cancelled-after-compaction') {
          controller.abort();
        }
        if (command.type === 'compact' && (mode === 'nothing-to-compact' || mode === 'item-limit-nothing-to-compact')) {
          return { success: false, error: 'Nothing to compact' };
        }
        return { success: true, data: {} };
      };
      const agent = new PiAgent(byomDeps(async () => ({ providers: [], env: {} })));
      const handle = await agent.startSession({ sessionId: 'retry', workingDir: cwd, model: 'local-model' });
      const retryStart = captured.requests.length;
      const promise = handle.send({ type: 'user', content: 'same input' }, {
        retryTranscriptUserEntryId: 'accepted', signal: controller.signal,
      });
      const needsRollover = ['compaction-413', 'compaction-timeout', 'compaction-error', 'nothing-to-compact', 'item-limit-nothing-to-compact'].includes(mode);
      const cancelled = ['compaction-cancelled', 'cancelled-after-compaction'].includes(mode);
      const blocked = needsRollover || cancelled || ['cancelled-navigation', 'output', 'item-limit-output', 'item-limit-responses-output', 'item-limit-cindy-output', 'oversized-after-tree'].includes(mode);
      if (mode === 'oversized-after-tree') await expect(promise).rejects.toThrow('RPC response exceeded 16 MiB and was discarded.');
      else if (needsRollover) await expect(promise).rejects.toThrow('PI_REQUEST_BODY_RECOVERY_EXHAUSTED');
      else if (cancelled) await expect(promise).rejects.toThrow('cancelled before acceptance');
      else if (blocked) await expect(promise).rejects.toThrow();
      else await promise;
      expect(captured.requests.filter(r => r.type === 'prompt' && r.message === 'same input')).toHaveLength(blocked ? 0 : 1);
      expect(captured.requests.filter(r => r.type === 'compact')).toHaveLength(
        needsRollover || cancelled || ['413', 'proxy-limit', 'gateway-400', 'item-limit-json', 'item-limit-text', 'item-limit-responses', 'item-limit-azure', 'item-limit-cindy', 'settings-changed'].includes(mode) ? 1 : 0,
      );
      expect(handle.getUsageSnapshot?.().needsRollover === true).toBe(
        needsRollover,
      );
      expect(captured.requests.slice(retryStart).filter(r =>
        r.type === 'set_model' || r.type === 'set_thinking_level')).toEqual([]);
      await handle.close();
    },
  );

  it('confirms retry navigation to a hidden native subagent history parent', async () => {
    let navigated = false;
    const marker = {
      id: 'marker', parentId: 'previous', type: 'custom',
      customType: 'cindy-native-subagent-call', data: { toolCallId: 'call' },
    };
    captured.requestHandler = async command => {
      if (command.type === 'get_state') return { success: true, data: {
        sessionFile: '/mock/s.jsonl', model: { contextWindow: 200_000 },
      } };
      if (command.type === 'get_tree') return { success: true, data: {
        leafId: navigated ? 'marker' : 'failed',
        tree: [{ entry: { id: 'previous', type: 'message', message: { role: 'assistant' } }, children: [
          { entry: marker, children: [{ entry: {
            id: 'accepted', parentId: 'marker', type: 'message', message: { role: 'user' },
          }, children: [{ entry: {
            id: 'failed', parentId: 'accepted', type: 'message',
            message: { role: 'assistant', stopReason: 'error', content: [] },
          }, children: [] }] }] },
        ] }],
      } };
      if (command.type === 'prompt' && String(command.message).startsWith('/cindy-branch-switch ')) navigated = true;
      return { success: true, data: {} };
    };
    const agent = new PiAgent(byomDeps(async () => ({ providers: [], env: {} })));
    const handle = await agent.startSession({ sessionId: 'retry-hidden-parent', workingDir: cwd, model: 'local-model' });
    try {
      await handle.send({ type: 'user', content: 'same input' }, { retryTranscriptUserEntryId: 'accepted' });
      expect(captured.requests.filter(r => r.type === 'prompt' && r.message === 'same input')).toHaveLength(1);
    } finally {
      await handle.close();
    }
  });

  it.each([
    ['RPC response exceeded 16 MiB and was discarded.', 'pi-retry-history-frame-too-large', undefined],
    ['550 status code (no body)', 'pi-retry-history-unavailable', 550],
  ])('rejects a failed history read before retry accepts another prompt: %s', async (error, diagnostic, upstreamStatus) => {
    captured.requestHandler = async command => {
      if (command.type === 'get_state') return { success: true, data: {
        sessionFile: '/mock/s.jsonl', model: { contextWindow: 200_000 },
      } };
      if (command.type === 'get_tree') return {
        success: false, error,
      };
      return { success: true, data: {} };
    };
    const agent = new PiAgent(byomDeps(async () => ({ providers: [], env: {} })));
    const handle = await agent.startSession({ sessionId: 'retry-oversized-tree', workingDir: cwd, model: 'local-model' });
    const retryStart = captured.requests.length;
    await expect(handle.send({ type: 'user', content: 'same input' }, {
      retryTranscriptUserEntryId: 'accepted',
    })).rejects.toMatchObject({
      message: diagnostic === 'pi-retry-history-frame-too-large'
        ? `Pi retry history unavailable: ${error}`
        : 'Pi retry history unavailable',
      diagnostic,
      upstreamStatus,
    });
    expect(captured.requests.slice(retryStart).filter(r => r.type === 'prompt')).toHaveLength(0);
    await handle.close();
  });

  it("reports the stable Pi user entry id after prompt acceptance", async () => {
    let promptAccepted = false;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "prompt") {
        promptAccepted = true;
        return { success: true, data: {} };
      }
      if (command.type === "get_entries") {
        return {
          success: true,
          data: {
            entries: [
              {
                id: "old-user",
                type: "message",
                message: { role: "user", content: "old" },
              },
              ...(promptAccepted
                ? [
                    {
                      id: "new-user",
                      type: "message",
                      message: { role: "user", content: "new" },
                    },
                  ]
                : []),
            ],
          },
        };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "entry-link",
      workingDir: cwd,
      model: "local-model",
    });
    const onTranscriptUserEntry = vi.fn();
    await handle.send(
      { type: "user", content: "new" },
      { onTranscriptUserEntry },
    );
    expect(onTranscriptUserEntry).toHaveBeenCalledOnce();
    expect(onTranscriptUserEntry).toHaveBeenCalledWith("new-user");
    await handle.close();
  });

  it("closes the Pi process if tightening a persisted Full-access file fails", async () => {
    const fsp = await import("node:fs");
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "perm-tighten-fail",
      workingDir: cwd,
      model: "local-model",
      permissionMode: "bypassPermissions",
    });
    const spy = vi
      .spyOn(fsp.promises, "writeFile")
      .mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(handle.setPermissionMode!("ask")).rejects.toThrow(
      "disk unavailable",
    );
    spy.mockRestore();
    expect(captured.closes).toBe(1);
    await handle.close();
  });

  it("serializes concurrent plan-mode requests so same-target toggles only once", async () => {
    installPlanModeExtension();
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "plan-race",
      workingDir: cwd,
      model: "local-model",
    });
    expect(handle.getPlanMode!()).toBe(false);

    await Promise.all([handle.setPlanMode!(true), handle.setPlanMode!(true)]);
    expect(
      captured.requests.filter(
        (request) => request.type === "prompt" && request.message === "/plan",
      ),
    ).toHaveLength(1);
    expect(handle.getPlanMode!()).toBe(true);
    await handle.close();
  });

  it("arms startup plan mode without changing a running resumed Pi turn", async () => {
    installPlanModeExtension();
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        captured.onEvent?.({ type: "agent_start" });
        return { success: true, data: { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } } };
      }
      if (command.type === "get_entries") return { success: true, data: { entries: [] } };
      return { success: true, data: {} };
    };
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "plan-resume-busy", workingDir: cwd, model: "local-model", planMode: true,
    });
    expect(handle.getPlanMode!()).toBe(true);
    expect(handle.getExecutionPlanMode!()).toBe(false);
    expect(captured.requests.some((request) => request.message === "/plan")).toBe(false);
    await handle.close();
  });

  it.each(["armed", "snapshot"])("distinguishes a completed Pi plan turn from the next selection (%s)", async source => {
    installPlanModeExtension();
    const agent = new PiAgent(byomDeps(async () => ({ providers: [], env: {} })));
    const handle = await agent.startSession({ sessionId: "plan-settled", workingDir: cwd, model: "local-model" });
    const session = new Session({ id: "plan-settled", agentKind: "pi", workDir: cwd, handle,
      capabilities: agent.capabilities, logger: noopLogger, turnStallMs: 0 });
    try {
      await session.setPlanMode(true);
      if (source === "snapshot") await session.setPlanMode(false);
      await session.send("plan this", source === "snapshot" ? { planMode: true } : undefined);
      captured.onEvent?.({ type: "agent_start" });
      expect(session.getPlanMode()).toBe(false);
      expect(session.stablePlanModeState?.enabled).toBe(true);
      expect(session.hasCompletedPiPlanTurn).toBe(false);
      captured.onEvent?.({ type: "agent_end", messages: [] });
      expect(session.hasCompletedPiPlanTurn).toBe(false);
      captured.onEvent?.({ type: "agent_settled" });
      await vi.waitFor(() => expect(session.getObservedCurrentTurnTerminal().kind).toBe("done"));
      expect(session.isTurnRunning()).toBe(false);
      expect(session.stablePlanModeState?.enabled).toBe(true);
      expect(session.getPlanMode()).toBe(false);
      expect(session.hasCompletedPiPlanTurn).toBe(true);
      await session.send("next message");
      expect(session.stablePlanModeState?.enabled).toBe(false);
      expect(session.hasCompletedPiPlanTurn).toBe(false);
    } finally {
      await session.close();
    }
  });

  it("keeps a consumed plan snapshot active when a late checkbox clear arrives", async () => {
    installPlanModeExtension();
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "plan-late-clear", workingDir: cwd, model: "local-model",
    });
    await handle.send({ type: "user", content: "plan this" }, { planMode: true });
    await handle.setPlanMode!(false);
    expect(handle.getPlanMode!()).toBe(false);
    expect(handle.getExecutionPlanMode!()).toBe(true);
    expect(captured.requests.filter((request) => request.message === "/plan")).toHaveLength(1);
    await handle.close();
  });

  it.each(["startup", "checkbox"])("preserves %s plan intent after prompt rejection for a snapshot-free retry", async (source) => {
    installPlanModeExtension();
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: `plan-rejected-retry-${source}`, workingDir: cwd, model: "local-model",
      planMode: source === "startup",
    });
    if (source === "checkbox") await handle.setPlanMode!(true);
    let rejectPrompt = true;
    captured.requestHandler = async (command) => command.type === "prompt" && command.message !== "/plan" && rejectPrompt
      ? { command: "prompt", success: false, error: "prompt rejected before acceptance" }
      : { success: true, data: {} };
    const message = { type: "user" as const, content: "must remain read-only" };
    await expect(handle.send(message)).rejects.toMatchObject({ code: "TURN_DISPATCH_REJECTED" });
    expect(handle.getPlanMode!()).toBe(true);
    expect(handle.getExecutionPlanMode!()).toBe(true);
    rejectPrompt = false;
    await handle.send(message);
    expect(handle.getPlanMode!()).toBe(false);
    expect(handle.getExecutionPlanMode!()).toBe(true);
    expect(captured.requests.filter((request) => request.message === "/plan")).toHaveLength(1);
    expect(captured.requests.filter((request) => request.message === message.content)).toHaveLength(2);
    await handle.close();
  });

  it.each(["pi install npm:fixture-extension", "pi update --all"].flatMap((command) =>
    ["missing", "sync", "sync-no-intent", "toggle"].map((failure) => ({ command, failure })),
  ))("rejects $command before mutation when plan setup fails: $failure", async ({ command, failure }) => {
    if (failure !== "missing") installPlanModeExtension();
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const handle = await new PiAgent({
      ...byomDeps(async () => ({ providers: [], env: {} })), mutatePiManagedPackage,
    }).startSession({ sessionId: `plan-package-${failure}`, workingDir: cwd, model: "local-model" });
    captured.requestHandler = async (request) => request.message === "/plan" || request.type === "get_entries"
      ? { success: false, error: "plan setup failed" }
      : { success: true, data: {} };
    if (failure.startsWith("sync")) {
      await expect(handle.setPlanMode!(true)).rejects.toThrow("plan setup failed");
    }
    captured.requests = [];
    await expect(handle.send({ type: "user", content: command }, {
      ...(failure === "sync-no-intent" ? {} : { planMode: true }),
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: "desktop" }, rawChannelText: command },
    })).rejects.toThrow(failure === "missing" ? "extension is unavailable"
      : failure.startsWith("sync") ? "plan-mode state is unavailable" : "plan setup failed");
    expect(mutatePiManagedPackage).not.toHaveBeenCalled();
    expect(captured.requests.filter((request) => request.type === "prompt" && request.message !== "/plan")).toHaveLength(0);
    await handle.close();
  });

  it("finishes plan setup before accepting a managed package mutation", async () => {
    installPlanModeExtension();
    const order: string[] = [];
    const mutatePiManagedPackage = vi.fn(async () => {
      order.push("mutation");
      return { changed: true };
    });
    const handle = await new PiAgent({
      ...byomDeps(async () => ({ providers: [], env: {} })), mutatePiManagedPackage,
    }).startSession({ sessionId: "plan-package-order", workingDir: cwd, model: "local-model" });
    captured.requestHandler = async (request) => {
      if (request.type === "prompt") order.push(request.message === "/plan" ? "plan" : "receipt");
      return { success: true, data: {} };
    };
    const command = "pi install npm:fixture-extension";
    await handle.send({ type: "user", content: command }, {
      planMode: true,
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: "desktop" }, rawChannelText: command },
    });
    expect(order).toEqual(["plan", "mutation", "receipt"]);
    expect(mutatePiManagedPackage).toHaveBeenCalledOnce();
    expect(handle.getExecutionPlanMode!()).toBe(true);
    await handle.close();
  });

  it("does not dispatch a planned message when the native toggle fails", async () => {
    installPlanModeExtension();
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "plan-send-failure", workingDir: cwd, model: "local-model",
    });
    captured.requestHandler = async (command) => command.message === "/plan"
      ? { success: false, error: "toggle failed" }
      : { success: true, data: {} };
    await expect(handle.send({ type: "user", content: "must remain read-only" }, { planMode: true }))
      .rejects.toThrow("toggle failed");
    expect(captured.requests.some((request) => request.message === "must remain read-only")).toBe(false);
    expect(handle.getExecutionPlanMode!()).toBeNull();
    await handle.close();
  });

  it.each(["startup", "snapshot"])("keeps ordinary sends usable when the unavailable plan extension rejects %s intent", async (source) => {
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: "plan-missing-extension", workingDir: cwd, model: "local-model",
      planMode: source === "startup",
    });
    await expect(handle.send({ type: "user", content: "plan only" }, source === "snapshot" ? { planMode: true } : undefined))
      .rejects.toThrow("plan-mode extension is unavailable");
    expect(captured.requests.some((request) => request.message === "plan only")).toBe(false);
    expect(handle.getPlanMode!()).toBe(source === "startup");
    expect(handle.getExecutionPlanMode!()).toBe(false);
    expect(captured.closes).toBe(0);
    await handle.setPlanMode!(false);
    await handle.send({ type: "user", content: "ordinary message" });
    expect(captured.requests.some((request) => request.message === "ordinary message")).toBe(true);
    expect(captured.requests.some((request) => request.message === "/plan")).toBe(false);
    expect(captured.closes).toBe(0);
    await handle.close();
  });

  it("keeps plan mode unknown after sync failure and refuses a blind toggle until it can resync", async () => {
    installPlanModeExtension();
    let entriesAvailable = false;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "get_entries") {
        return entriesAvailable
          ? {
              success: true,
              data: {
                entries: [{ customType: "plan-mode", data: { enabled: true } }],
              },
            }
          : { success: false, error: "temporary rpc failure" };
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "plan-unknown",
      workingDir: cwd,
      model: "local-model",
    });
    expect(handle.getPlanMode!()).toBeNull();
    await expect(handle.setPlanMode!(false)).rejects.toThrow(
      /state is unavailable/,
    );
    expect(
      captured.requests.some(
        (request) => request.type === "prompt" && request.message === "/plan",
      ),
    ).toBe(false);

    entriesAvailable = true;
    await handle.setPlanMode!(false);
    expect(
      captured.requests.filter(
        (request) => request.type === "prompt" && request.message === "/plan",
      ),
    ).toHaveLength(1);
    expect(handle.getPlanMode!()).toBe(false);
    await handle.close();
  });

  it.each([true, false])("refuses sends with unknown plan state and recovers persisted=%s without a blind toggle", async (enabled) => {
    installPlanModeExtension();
    let entriesAvailable = false;
    let rejectPrompt = true;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return { success: true, data: { sessionFile: "/mock/s.jsonl", model: { contextWindow: 200_000 } } };
      }
      if (command.type === "get_entries") {
        return entriesAvailable
          ? { success: true, data: { entries: [{ customType: "plan-mode", data: { enabled } }] } }
          : { success: false, error: "temporary rpc failure" };
      }
      if (command.type === "prompt" && rejectPrompt) return { command: "prompt", success: false, error: "prompt rejected" };
      return { success: true, data: {} };
    };
    const handle = await new PiAgent(byomDeps(async () => ({ providers: [], env: {} }))).startSession({
      sessionId: `plan-unknown-send-${enabled}`, workingDir: cwd, model: "local-model",
    });
    const message = { type: "user" as const, content: "continue the task" };
    try {
      expect(handle.getPlanMode!()).toBeNull();
      expect(handle.getExecutionPlanMode!()).toBeNull();
      await expect(handle.send(message)).rejects.toMatchObject({ code: "TURN_DISPATCH_REJECTED" });
      expect(captured.requests.filter((request) => request.type === "prompt")).toHaveLength(0);
      expect(handle.getExecutionPlanMode!()).toBeNull();
      expect(captured.closes).toBe(0);

      entriesAvailable = true;
      await expect(handle.send(message)).rejects.toThrow("prompt rejected");
      expect(handle.getPlanMode!()).toBe(enabled);
      expect(handle.getExecutionPlanMode!()).toBe(enabled);
      rejectPrompt = false;
      await handle.send(message);
      expect(captured.requests.filter((request) => request.message === "/plan")).toHaveLength(0);
      expect(handle.getPlanMode!()).toBe(false);
      expect(handle.getExecutionPlanMode!()).toBe(enabled);

      captured.onEvent?.({ type: "agent_end", messages: [] });
      await handle.send({ type: "user", content: "next ordinary turn" });
      expect(handle.getExecutionPlanMode!()).toBe(false);
      expect(captured.requests.filter((request) => request.message === "/plan")).toHaveLength(enabled ? 1 : 0);
    } finally {
      await handle.close();
    }
  });

  it("marks plan mode unknown when a toggle transport failure may have happened after execution", async () => {
    installPlanModeExtension();
    let persistedEnabled = false;
    let failNextToggle = true;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "get_entries") {
        return {
          success: true,
          data: {
            entries: [
              { customType: "plan-mode", data: { enabled: persistedEnabled } },
            ],
          },
        };
      }
      if (command.type === "prompt" && command.message === "/plan") {
        persistedEnabled = !persistedEnabled;
        if (failNextToggle) {
          failNextToggle = false;
          throw new Error("rpc timeout");
        }
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "plan-timeout",
      workingDir: cwd,
      model: "local-model",
    });

    await expect(handle.setPlanMode!(true)).rejects.toThrow("rpc timeout");
    expect(handle.getPlanMode!()).toBeNull();
    await handle.setPlanMode!(true);
    expect(
      captured.requests.filter(
        (request) => request.type === "prompt" && request.message === "/plan",
      ),
    ).toHaveLength(1);
    expect(handle.getPlanMode!()).toBe(true);
    await handle.close();
  });

  it("keeps preserved armed selection out of execution plan mode during explicit normal retries", async () => {
    installPlanModeExtension();
    let persistedEnabled = false;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/s.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "get_entries") {
        return {
          success: true,
          data: {
            entries: [
              { customType: "plan-mode", data: { enabled: persistedEnabled } },
            ],
          },
        };
      }
      if (command.type === "prompt" && command.message === "/plan") {
        persistedEnabled = !persistedEnabled;
      }
      return { success: true, data: {} };
    };
    const agent = new PiAgent(
      byomDeps(async () => ({ providers: [], env: {} })),
    );
    const handle = await agent.startSession({
      sessionId: "plan-preserve-exec-snapshot",
      workingDir: cwd,
      model: "local-model",
    });

    await handle.setPlanMode!(true);
    expect(handle.getPlanMode!()).toBe(true);
    expect(handle.getExecutionPlanMode!()).toBe(true);

    await handle.send(
      { type: "user", content: "retried normal message" },
      { planMode: false, preservePlanMode: true },
    );
    expect(handle.getPlanMode!()).toBe(true);
    expect(handle.getExecutionPlanMode!()).toBe(false);

    captured.onEvent?.({ type: "agent_end", messages: [] });
    await handle.send(
      { type: "user", content: "retried plan message" },
      { planMode: true, preservePlanMode: true },
    );
    expect(handle.getPlanMode!()).toBe(true);
    expect(handle.getExecutionPlanMode!()).toBe(true);

    await handle.close();
  });

  it("does not fail closed for a gateway/subscription route when native resolution throws", async () => {
    const agent = new PiAgent(
      byomDeps(async () => {
        throw new Error("resolve failed");
      }),
    );
    const handle = await agent.startSession({
      sessionId: "subscription-ok",
      workingDir: cwd,
      model: "local-model",
      providerId: "openai",
    });
    expect(
      captured.args.slice(
        captured.args.indexOf("--provider"),
        captured.args.indexOf("--provider") + 2,
      ),
    ).toEqual(["--provider", "cindy"]);
    await handle.close();
  });

  it("rejects a loopback-only BYOM provider for remote Pi sessions (fail-fast)", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    const deps: AgentDeps = {
      ...byomDeps(async () => ({
        providers: [
          {
            id: "ollama",
            name: "Ollama",
            baseUrl: "http://localhost:11434",
            api: "openai-completions" as const,
            models: [{ id: "local-model" }],
          },
        ],
        env: {},
      })),
      getRemotePiTransport: async () => remoteStub,
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async () => {},
        stat: async () => ({ isFile: true }),
        rm: async () => {},
        listDir: async () => [],
        readFile: async () => { throw new Error("Unexpected remote file read in empty directory fixture"); },
        sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
      }),
    };
    const agent = new PiAgent(deps);
    await expect(
      agent.startSession({
        sessionId: "remote-loopback-byom",
        workingDir: cwd,
        model: "local-model",
        providerId: "ollama",
        remoteHostId: "remote-host",
      }),
    ).rejects.toThrow(/\[REMOTE_LOCAL_ONLY_PROVIDER\]/);
    expect(captured.args).toEqual([]);
  });

  it.each(["explicit", "inferred"])("starts a reachable remote loopback BYOM (%s route) without forwarding it", async (route) => {
    const modelBaseUrl = "http://127.0.0.2:23425/v1";
    const probe = vi.fn(async (_host: string, url: string) => url === modelBaseUrl);
    let baseUrl = "http://127.0.0.9:23425/v1";
    let refreshedBaseUrl: string | undefined;
    const deps = byomDeps(async input => ({ providers: [{
      id: "shared-loopback", name: "Shared loopback",
      baseUrl: input.purpose === 'live-refresh' ? refreshedBaseUrl ?? baseUrl : baseUrl,
      api: "openai-completions", modelIdAliases: { "local-model": "native-model" },
      models: [{ id: "native-model", wireId: "wire-model", baseUrl: modelBaseUrl },
        { id: "second-model", baseUrl: "http://127.0.0.3:23425/v1" }],
    }, {
      id: "other-loopback", name: "Other loopback", baseUrl: "http://127.0.0.3:23425/v1",
      api: "openai-completions", models: [{ id: "other-model", baseUrl: "http://127.0.0.5:23425/v1" }],
    }], env: {} }));
    const agent = new PiAgent({
      ...deps,
      runtimeConfig: { ...deps.runtimeConfig, remoteEndpoint: "" },
      probeRemotePiProviderEndpoint: probe,
      getRemotePiAgentProxyEnv: async () => ({ HTTP_PROXY: 'http://proxy.test:8080',
        NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'corp.test' }),
      resolveRemotePiBinaryPath: async () => "/remote/pi",
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async (file, content) => { captured.remoteModels.set(file, content); },
        stat: async () => null, rm: async () => {}, listDir: async () => [],
        readFile: async (file) => captured.remoteModels.get(file) ?? "",
        sha256File: async () => "unused",
      }),
      getRemotePiTransport: async (host, options) => {
        expect(host).toBe("shared-network-host");
        expect(options.hostProxyForwards).toEqual([]);
        captured.args = [...options.args];
        captured.env = { ...options.env };
        return { writeLine: async () => {}, onLine: () => () => {}, onStderr: () => () => {},
          onClose: () => () => {}, close: async () => {}, isClosed: () => false,
          pid: undefined, killRemoteSession: async () => {}, remoteBinaryPath: "/remote/pi" };
      },
    });
    const handle = await agent.startSession({ sessionId: `remote-reachable-${route}`, workingDir: cwd,
      model: "local-model", ...(route === "explicit" ? { providerId: "shared-loopback" } : {}),
      remoteHostId: "shared-network-host" });
    try {
      expect(probe).toHaveBeenCalledExactlyOnceWith("shared-network-host", modelBaseUrl);
      const models = JSON.parse([...captured.remoteModels].find(([file]) => file.endsWith("/models.json"))![1]);
      expect(models.providers.cindy).toBeUndefined();
      expect(models.providers["shared-loopback"].baseUrl).toBe(baseUrl);
      expect(models.providers["shared-loopback"].models).toContainEqual(expect.objectContaining({ id: "wire-model", baseUrl: modelBaseUrl }));
      expect(captured.env.NO_PROXY?.split(',')).toEqual(expect.arrayContaining([
        '127.0.0.2', '127.0.0.3', '127.0.0.5', '127.0.0.9', '127.0.0.1', 'localhost', '::1', 'corp.test',
      ]));
      expect(captured.env.no_proxy).toBeUndefined();
      expect(captured.env.HTTP_PROXY).toBe('http://proxy.test:8080');
      expect(captured.env.NO_PROXY?.split(',')).not.toContain('*');
      probe.mockResolvedValue(false);
      captured.requests.length = 0;
      await expect(handle.setModel!("local-model", { providerId: "shared-loopback" }))
        .rejects.toThrow(/\[REMOTE_LOCAL_ONLY_PROVIDER\]/);
      expect(captured.requests).not.toContainEqual(expect.objectContaining({ type: "set_model" }));
      expect(handle.model).toBe("local-model");
      await expect(handle.setModel!("second-model", { providerId: "shared-loopback" }))
        .rejects.toThrow(/\[REMOTE_LOCAL_ONLY_PROVIDER\]/);
      expect(probe).toHaveBeenLastCalledWith("shared-network-host", "http://127.0.0.3:23425/v1");
      expect(handle.model).toBe("local-model");
      const filesBeforeRefresh = [...captured.remoteModels];
      const probesBeforeRefresh = probe.mock.calls.length;
      baseUrl = 'http://127.0.0.4:23425/v1';
      await expect(handle.previewModelSwitch!('local-model', { providerId: 'shared-loopback' }))
        .resolves.toMatchObject({ action: 'rebuild', reason: expect.stringContaining('proxy bypass') });
      await expect(handle.setModel!('local-model', { providerId: 'shared-loopback' })).rejects.toThrow(/restart/);
      expect([...captured.remoteModels]).toEqual(filesBeforeRefresh);
      expect(probe).toHaveBeenCalledTimes(probesBeforeRefresh);
      baseUrl = 'http://127.0.0.2:23425/v2';
      refreshedBaseUrl = 'http://127.0.0.4:23425/v1';
      await expect(handle.setModel!('local-model', { providerId: 'shared-loopback' })).rejects.toThrow(/proxy bypass/);
      expect([...captured.remoteModels]).toEqual(filesBeforeRefresh);
      refreshedBaseUrl = undefined;
      baseUrl = 'http://127.0.0.9:23425/v1';
      let releaseProbe!: (reachable: boolean) => void;
      let enteredProbe!: () => void;
      const probing = new Promise<void>(resolve => { enteredProbe = resolve; });
      probe.mockImplementationOnce(() => new Promise<boolean>(resolve => {
        releaseProbe = resolve;
        enteredProbe();
      }));
      const switching = handle.setModel!("local-model", { providerId: "shared-loopback" })
        .catch(error => error);
      await probing;
      await handle.close();
      const filesAfterClose = [...captured.remoteModels];
      releaseProbe(true);
      expect(await switching).toBeInstanceOf(Error);
      expect([...captured.remoteModels]).toEqual(filesAfterClose);
    } finally {
      await handle.close();
      await agent.dispose();
    }
  });

  it.each(["unreachable", "probe-error"])("keeps remote loopback startup fail-closed when %s", async (mode) => {
    const transport = vi.fn();
    const writeFile = vi.fn();
    const modelBaseUrl = 'http://127.0.0.5:23425/v1?secret=invalid-test-secret';
    const probe = vi.fn(async (_host: string, url: string) => {
      if (mode === "probe-error") throw new Error("invalid-test-secret");
      return url !== modelBaseUrl;
    });
    const agent = new PiAgent({
      ...byomDeps(async () => ({ providers: [{ id: "local", name: "Local",
        baseUrl: "http://127.0.0.1:23425/v1?secret=invalid-test-secret", api: "openai-completions",
        models: [{ id: "local-model", baseUrl: modelBaseUrl }] }], env: {} })),
      probeRemotePiProviderEndpoint: probe,
      getRemotePiTransport: transport,
      getRemotePiFileOps: () => ({ mkdirp: async () => {}, writeFile, stat: async () => null,
        rm: async () => {}, listDir: async () => [], readFile: async () => "", sha256File: async () => "" }),
    });
    try {
      const error = await agent.startSession({ sessionId: "remote-probe-failure", workingDir: cwd,
        model: "local-model", providerId: "local", remoteHostId: "remote-host" }).catch(error => error);
      expect(String(error)).toContain("[REMOTE_LOCAL_ONLY_PROVIDER]");
      expect(String(error)).not.toContain("invalid-test-secret");
      expect(probe).toHaveBeenCalledExactlyOnceWith("remote-host", modelBaseUrl);
      expect(transport).not.toHaveBeenCalled();
      expect(writeFile).not.toHaveBeenCalled();
    } finally { await agent.dispose(); }
  });

  it("rejects a local-only OpenAI context profile before resolving or spawning remote Pi", async () => {
    const resolver = vi.fn(async () => ({ providers: [], env: {} }));
    const transport = vi.fn(async () => {
      throw new Error("remote transport must not be created");
    });
    const agent = new PiAgent({
      ...byomDeps(resolver, [
        {
          id: "chatgpt/gpt-5.6-sol[1m]",
          displayName: "GPT-5.6-Sol 1M",
          contextWindow: 1_000_000,
          efforts: [],
          defaultEffort: null,
        },
      ]),
      getRemotePiTransport: transport,
    });

    await expect(
      agent.startSession({
        sessionId: "remote-openai-context-profile",
        workingDir: cwd,
        model: "chatgpt/gpt-5.6-sol[1m]",
        providerId: "openai",
        remoteHostId: "remote-host",
      }),
    ).rejects.toThrow(/\[REMOTE_PI_CONTEXT_PROFILE_UNAVAILABLE\]/);
    expect(resolver).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
    expect(captured.args).toEqual([]);
  });

  it("rejects switching a running remote Pi session to a local-only OpenAI context profile", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    const base = byomDeps(
      async () => ({ providers: [], env: {} }),
      [
        {
          id: "gateway-model",
          displayName: "Gateway model",
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
        },
        {
          id: "chatgpt/gpt-5.6-sol[1m]",
          displayName: "GPT-5.6-Sol 1M",
          contextWindow: 1_000_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    );
    const agent = new PiAgent({
      ...base,
      runtimeConfig: {
        ...base.runtimeConfig,
        remoteEndpoint: "https://gateway.example.test",
      },
      resolveRemotePiBinaryPath: async () => "/remote/pi",
      getRemotePiTransport: async () => remoteStub,
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async () => {},
        stat: async () => ({ isFile: true }),
        rm: async () => {},
        listDir: async () => [],
        readFile: async () => { throw new Error("Unexpected remote file read in empty directory fixture"); },
        sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
      }),
    });
    const handle = await agent.startSession({
      sessionId: "remote-gateway-context-profile-switch",
      workingDir: cwd,
      model: "gateway-model",
      providerId: "xd",
      remoteHostId: "remote-host",
    });

    captured.requests.length = 0;
    await expect(
      handle.setModel!("chatgpt/gpt-5.6-sol[1m]", { providerId: "openai" }),
    ).rejects.toThrow(/\[REMOTE_PI_CONTEXT_PROFILE_UNAVAILABLE\]/);
    expect(handle.model).toBe("gateway-model");
    expect(captured.requests).not.toContainEqual(
      expect.objectContaining({ type: "set_model" }),
    );
    await handle.close();
  });

  it("allows an explicitly forwarded remote xAI provider and keeps proxy auth in the remote env", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
      ensureHostProxyForward: async () => {},
    };
    let transportOptions:
      Parameters<NonNullable<AgentDeps["getRemotePiTransport"]>>[1] | undefined;
    const remoteWrittenFiles: string[] = [];
    let registeredToken: string | undefined;
    let disposed = 0;
    const base = byomDeps(
      async () => ({
        providers: [
          {
            id: "xai",
            name: "xAI",
            baseUrl: "http://127.0.0.1:47989",
            api: "anthropic-messages",
            apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
            headers: {
              "x-cindy-pi-session-id": "$CINDY_PI_SESSION_ID",
              "x-cindy-pi-session-token": "$CINDY_PI_SESSION_TOKEN",
            },
            models: [{ id: "xai/grok-4.6" }],
            modelIdAliases: {
              "grok-4.6": "xai/grok-4.6",
              "xai/grok-4.6": "xai/grok-4.6",
            },
            hostProxyForward: {
              localUrl: "http://127.0.0.1:18765",
              remotePort: 47989,
            },
          },
        ],
        env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
      }),
      [
        {
          id: "gateway-model",
          displayName: "Gateway model",
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
        },
        {
          id: "grok-4.6",
          displayName: "Grok 4.6",
          contextWindow: 500_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    );
    const stableTokens = new Map([
      ["remote-xai-forward", "a".repeat(43)],
      ["remote-xai-other", "b".repeat(43)],
    ]);
    const derivePiProxySessionToken = vi.fn((sessionId: string) =>
      stableTokens.get(sessionId)!,
    );
    const agentDeps: AgentDeps = {
      ...base,
      auth: {
        ...base.auth,
        getState: async () => ({
          authenticated: true,
          identity: "SuperGrok",
          authSource: "oauth",
        }),
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: {
        ...base.runtimeConfig,
        remoteEndpoint: "https://gateway.example.test",
      },
      registerPiProxySession: (_sessionId, token) => {
        registeredToken = token;
        return () => {
          disposed += 1;
        };
      },
      derivePiProxySessionToken,
      mutatePiManagedPackage: vi.fn(async () => ({ changed: true })),
      resolveRemotePiBinaryPath: async () => "/remote/pi",
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async (file, content) => {
          captured.remoteModels.set(file, content);
          remoteWrittenFiles.push(file);
        },
        stat: async () => ({ isFile: true }),
        rm: async () => {},
        listDir: async () => [],
        readFile: async (file) => captured.remoteModels.get(file) ?? "",
        sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
      }),
      getRemotePiTransport: async (_hostId, opts) => {
        transportOptions = opts;
        return remoteStub;
      },
    };
    const agent = new PiAgent(agentDeps);
    const handle = await agent.startSession({
      sessionId: "remote-xai-forward",
      workingDir: cwd,
      model: "grok-4.6",
      providerId: "xai",
      remoteHostId: "remote-host",
    });
    expect(transportOptions?.hostProxyForwards).toEqual([
      { localUrl: "http://127.0.0.1:18765", remotePort: 47989 },
    ]);
    expect(registeredToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(transportOptions?.env.CINDY_PI_API_KEY).toBe("gateway-key");
    expect(transportOptions?.env.CINDY_PI_XAI_PROXY_API_KEY).toBe(
      "xai-proxy-placeholder",
    );
    expect(
      JSON.parse(transportOptions?.env.CINDY_PI_SECRET_ENV_NAMES ?? "[]"),
    ).toEqual(
      expect.arrayContaining([
        "CINDY_PI_API_KEY",
        "CINDY_PI_XAI_PROXY_API_KEY",
      ]),
    );
    expect(transportOptions?.env.CINDY_PI_SESSION_TOKEN).toBe(registeredToken);
    expect(transportOptions?.args).not.toContain("/remote/cindy-subagent.ts");
    expect(
      transportOptions?.args.some((arg) => arg.endsWith("/cindy-subagent.ts")),
    ).toBe(false);
    expect(transportOptions?.env.CINDY_PI_SUBAGENT_BINARY).toBeUndefined();
    expect(
      transportOptions?.env.CINDY_PI_SUBAGENT_RUNTIME_FILE,
    ).toBeUndefined();
    expect(transportOptions?.env.CINDY_PI_SUBAGENT_RUN_ROOT).toBeUndefined();
    expect(transportOptions?.env.CINDY_PI_SUBAGENT_RUNNER_FILE).toBeUndefined();
    expect(transportOptions?.env.CINDY_PI_SUBAGENT_NODE).toBeUndefined();
    expect(
      remoteWrittenFiles.some((file) => file.endsWith("/cindy-subagent.ts")),
    ).toBe(false);
    expect(
      remoteWrittenFiles.some((file) =>
        file.endsWith("/cindy-subagent-runner.cjs"),
      ),
    ).toBe(false);
    expect(transportOptions?.env.CINDY_PI_PACKAGE_MANAGEMENT).toBeUndefined();
    const firstToken = registeredToken;
    const firstSpawnEnv = { ...transportOptions?.env };

    captured.requests.length = 0;
    await handle.setModel!("gateway-model", { providerId: "xd" });
    await handle.setModel!("grok-4.6", { providerId: "xai" });
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "cindy",
      modelId: "gateway-model",
    });
    expect(captured.requests).toContainEqual({
      type: "set_model",
      provider: "xai",
      modelId: "xai/grok-4.6",
    });
    expect(remoteWrittenFiles.some((file) => file.includes("/subagent-"))).toBe(
      false,
    );
    await handle.close();
    expect(disposed).toBe(1);

    const reattached = await new PiAgent(agentDeps).startSession({
      sessionId: "remote-xai-forward",
      workingDir: cwd,
      model: "grok-4.6",
      providerId: "xai",
      remoteHostId: "remote-host",
    });
    expect(registeredToken).toBe(firstToken);
    expect(transportOptions?.env).toEqual(firstSpawnEnv);
    expect(transportOptions?.env.CINDY_PI_SESSION_TOKEN).toBe(firstToken);
    await reattached.close();
    expect(disposed).toBe(2);

    const otherSession = await new PiAgent(agentDeps).startSession({
      sessionId: "remote-xai-other",
      workingDir: cwd,
      model: "grok-4.6",
      providerId: "xai",
      remoteHostId: "remote-host",
    });
    expect(registeredToken).not.toBe(firstToken);
    expect(transportOptions?.env.CINDY_PI_SESSION_TOKEN).toBe(registeredToken);
    expect(derivePiProxySessionToken).toHaveBeenCalledWith(
      "remote-xai-forward",
    );
    expect(derivePiProxySessionToken).toHaveBeenCalledWith("remote-xai-other");
    await otherSession.close();
    expect(disposed).toBe(3);

    const legacyDeps: AgentDeps = {
      ...agentDeps,
      derivePiProxySessionToken: undefined,
    };
    const legacy = await new PiAgent(legacyDeps).startSession({
      sessionId: "remote-xai-legacy",
      workingDir: cwd,
      model: "grok-4.6",
      providerId: "xai",
      remoteHostId: "remote-host",
    });
    const legacyToken = registeredToken;
    await legacy.close();
    const legacyReattached = await new PiAgent(legacyDeps).startSession({
      sessionId: "remote-xai-legacy",
      workingDir: cwd,
      model: "grok-4.6",
      providerId: "xai",
      remoteHostId: "remote-host",
    });
    expect(registeredToken).toBe(legacyToken);
    await legacyReattached.close();
    expect(disposed).toBe(5);
  });

  it("defers the remote xAI forward until a running gateway session actually switches to xAI", async () => {
    const forwardEvents: string[] = [];
    let rejectForward = true;
    let remoteWrites = 0;
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
      ensureHostProxyForward: async (spec) => {
        forwardEvents.push(`forward:${spec.localUrl}:${spec.remotePort}`);
        if (rejectForward) throw new Error("remote port already in use");
      },
    };
    let transportOptions:
      Parameters<NonNullable<AgentDeps["getRemotePiTransport"]>>[1] | undefined;
    const base = byomDeps(
      async () => ({
        providers: [
          {
            id: "xai",
            name: "xAI",
            baseUrl: "http://127.0.0.1:47989",
            api: "anthropic-messages",
            apiKeyEnvVar: "CINDY_PI_XAI_PROXY_API_KEY",
            models: [{ id: "xai/grok-4.6" }],
            modelIdAliases: {
              "grok-4.6": "xai/grok-4.6",
              "xai/grok-4.6": "xai/grok-4.6",
            },
            hostProxyForward: {
              localUrl: "http://127.0.0.1:18765",
              remotePort: 47989,
            },
          },
        ],
        env: { CINDY_PI_XAI_PROXY_API_KEY: "xai-proxy-placeholder" },
      }),
      [
        {
          id: "gateway-model",
          displayName: "Gateway model",
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
        },
        {
          id: "grok-4.6",
          displayName: "Grok 4.6",
          contextWindow: 500_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    );
    captured.requestHandler = async (command) => {
      if (command.type === "set_model") forwardEvents.push("set_model");
      return command.type === "get_state"
        ? {
            success: true,
            data: {
              sessionFile: "/mock/s.jsonl",
              model: {
                contextWindow:
                  captured.runtimeModel === "xai/grok-4.6" ? 500_000 : 200_000,
              },
            },
          }
        : { success: true, data: {} };
    };
    const agent = new PiAgent({
      ...base,
      auth: {
        ...base.auth,
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "gateway-key" }),
      },
      runtimeConfig: {
        ...base.runtimeConfig,
        remoteEndpoint: "https://gateway.example.test",
      },
      resolveRemotePiBinaryPath: async () => "/remote/pi",
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async (file, content) => {
          captured.remoteModels.set(file, content);
          remoteWrites += 1;
        },
        stat: async () => ({ isFile: true }),
        rm: async () => {},
        listDir: async () => [],
        readFile: async (file) => captured.remoteModels.get(file) ?? "",
        sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
      }),
      getRemotePiTransport: async (_hostId, opts) => {
        transportOptions = opts;
        return remoteStub;
      },
    });
    const handle = await agent.startSession({
      sessionId: "remote-gateway-then-xai",
      workingDir: cwd,
      model: "gateway-model",
      providerId: "xd",
      remoteHostId: "remote-host",
    });

    expect(transportOptions?.hostProxyForwards).toEqual([]);
    expect(forwardEvents).toEqual([]);

    captured.requests.length = 0;
    remoteWrites = 0;
    await expect(
      handle.setModel!("grok-4.6", { providerId: "xai" }),
    ).rejects.toThrow(/remote port already in use/);
    expect(remoteWrites).toBe(0);
    expect(captured.requests).not.toContainEqual({
      type: "set_model",
      provider: "xai",
      modelId: "xai/grok-4.6",
    });

    rejectForward = false;
    forwardEvents.length = 0;
    await handle.setModel!("grok-4.6", { providerId: "xai" });
    expect(forwardEvents).toEqual([
      "forward:http://127.0.0.1:18765:47989",
      "set_model",
    ]);
    await handle.close();
  });

  it("preserves the stable remote config home across a transport disconnect and reattach", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    const remoteRm = vi.fn(async () => {});
    const capturedRemoteEnvs: Array<Record<string, string | undefined>> = [];
    const base = byomDeps(async () => ({ providers: [], env: {} }));
    const deps: AgentDeps = {
      ...base,
      runtimeConfig: {
        ...base.runtimeConfig,
        remoteEndpoint: "https://gateway.example.test",
      },
      resolveRemotePiBinaryPath: async () => "/remote/pi",
      getRemotePiTransport: async (_hostId, opts) => {
        capturedRemoteEnvs.push({ ...(opts.env ?? {}) });
        return remoteStub;
      },
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async () => {},
        stat: async () => ({ isFile: true }),
        rm: remoteRm,
        listDir: async () => [],
        readFile: async () => { throw new Error("Unexpected remote file read in empty directory fixture"); },
        sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
      }),
    };

    await new PiAgent(deps).startSession({
      sessionId: "remote-disconnect-reattach",
      workingDir: cwd,
      model: "local-model",
      remoteHostId: "remote-host",
    });
    const firstEnv = capturedRemoteEnvs[0]!;
    const configHome = firstEnv.PI_CODING_AGENT_DIR!;

    captured.onExit?.({ code: null, signal: null });
    await Promise.resolve();
    expect(remoteRm).not.toHaveBeenCalledWith(configHome, { recursive: true });

    const reattached = await new PiAgent(deps).startSession({
      sessionId: "remote-disconnect-reattach",
      workingDir: cwd,
      model: "local-model",
      remoteHostId: "remote-host",
    });
    expect(capturedRemoteEnvs[1]).toEqual(firstEnv);
    expect(capturedRemoteEnvs[1]?.PI_CODING_AGENT_DIR).toBe(configHome);
    await reattached.close();
    expect(remoteRm).not.toHaveBeenCalledWith(configHome, { recursive: true });
  });

  it("hashes the remote permission snapshot into spawn env so a later Full-access attach restarts", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    const capturedRemoteEnvs: Array<Record<string, string | undefined>> = [];
    let globalRules: string | undefined = 'remote global v1';
    const contextWrites: Array<[string, string]> = [];
    const remoteFileOps = {
      mkdirp: async () => {},
      writeFile: async (file: string, content: string) => {
        if (file.endsWith('/AGENTS.md')) contextWrites.push([file, content]);
      },
      stat: async (file: string) => file.startsWith('$HOME/.pi/agent/')
        ? { isFile: file.endsWith('/AGENTS.md') && globalRules !== undefined }
        : { isFile: true },
      rm: async () => {},
      listDir: async () => [],
      readFile: async (file: string) => {
        expect(file).toBe('$HOME/.pi/agent/AGENTS.md');
        return globalRules!;
      },
      sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
    };
    const startRemote = async (permissionMode: "ask" | "bypassPermissions") => {
      const base = byomDeps(async () => ({ providers: [], env: {} }));
      const agent = new PiAgent({
        ...base,
        runtimeConfig: {
          ...base.runtimeConfig,
          remoteEndpoint: "https://gateway.example.test",
        },
        resolveRemotePiBinaryPath: async () => "/remote/pi",
        getRemotePiTransport: async (_hostId, opts) => {
          capturedRemoteEnvs.push({ ...(opts.env ?? {}) });
          return remoteStub;
        },
        getRemotePiFileOps: () => remoteFileOps,
        resolvePiGlobalContextHome: (hostId) => {
          expect(hostId).toBe('remote-host');
          return '$HOME/.pi/agent';
        },
      });
      const handle = await agent.startSession({
        sessionId: "remote-perm-hash",
        workingDir: cwd,
        model: "local-model",
        permissionMode,
        remoteHostId: "remote-host",
      });
      await handle.close();
    };

    await startRemote("ask");
    await startRemote("bypassPermissions");
    expect(capturedRemoteEnvs).toHaveLength(2);
    expect(capturedRemoteEnvs[0]!.CINDY_PI_PERMISSION_HASH).toMatch(
      /^[0-9a-f]{16}$/,
    );
    expect(capturedRemoteEnvs[1]!.CINDY_PI_PERMISSION_HASH).toMatch(
      /^[0-9a-f]{16}$/,
    );
    expect(capturedRemoteEnvs[0]!.CINDY_PI_PERMISSION_HASH).not.toBe(
      capturedRemoteEnvs[1]!.CINDY_PI_PERMISSION_HASH,
    );
    expect(capturedRemoteEnvs[0]!.CINDY_PI_PERMISSION_FILE).not.toBe(
      capturedRemoteEnvs[1]!.CINDY_PI_PERMISSION_FILE,
    );
    expect(capturedRemoteEnvs[0]!.CINDY_PI_PERMISSION_FILE).toContain(
      capturedRemoteEnvs[0]!.CINDY_PI_PERMISSION_HASH,
    );
    expect(capturedRemoteEnvs[1]!.CINDY_PI_PERMISSION_FILE).toContain(
      capturedRemoteEnvs[1]!.CINDY_PI_PERMISSION_HASH,
    );
    const originalHome = capturedRemoteEnvs[1]!.PI_CODING_AGENT_DIR;
    await startRemote('bypassPermissions');
    expect(capturedRemoteEnvs[2]!.PI_CODING_AGENT_DIR).toBe(originalHome);
    globalRules = 'remote global v2';
    await startRemote('bypassPermissions');
    expect(capturedRemoteEnvs[3]!.PI_CODING_AGENT_DIR).not.toBe(originalHome);
    expect(contextWrites.at(-1)).toEqual([
      path.posix.join(capturedRemoteEnvs[3]!.PI_CODING_AGENT_DIR!, 'AGENTS.md'), 'remote global v2',
    ]);
    globalRules = undefined;
    await startRemote('bypassPermissions');
    expect(capturedRemoteEnvs[4]!.PI_CODING_AGENT_DIR).not.toBe(capturedRemoteEnvs[3]!.PI_CODING_AGENT_DIR);
    expect(contextWrites).toHaveLength(4);
  });

  it("puts a deterministic Cindy extension bundle hash into remote spawn env", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    const capturedRemoteEnvs: Array<Record<string, string | undefined>> = [];
    const startRemote = async () => {
      const base = byomDeps(async () => ({ providers: [], env: {} }));
      const agent = new PiAgent({
        ...base,
        runtimeConfig: {
          ...base.runtimeConfig,
          remoteEndpoint: "https://gateway.example.test",
        },
        resolveRemotePiBinaryPath: async () => "/remote/pi",
        getRemotePiTransport: async (_hostId, opts) => {
          capturedRemoteEnvs.push({ ...(opts.env ?? {}) });
          return remoteStub;
        },
        getRemotePiFileOps: () => ({
          mkdirp: async () => {},
          writeFile: async () => {},
          stat: async () => ({ isFile: true }),
          rm: async () => {},
          listDir: async () => [],
          readFile: async () => { throw new Error("Unexpected remote file read in empty directory fixture"); },
          sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
        }),
      });
      const handle = await agent.startSession({
        sessionId: "remote-extension-hash",
        workingDir: cwd,
        model: "local-model",
        remoteHostId: "remote-host",
      });
      await handle.close();
    };

    await startRemote();
    await startRemote();
    const expected = createHash("sha256")
      .update(CINDY_BRIDGE_EXTENSION_SOURCE)
      .update("\n")
      .update(CINDY_SUBAGENT_EXTENSION_SOURCE)
      .digest("hex")
      .slice(0, 16);
    expect(capturedRemoteEnvs).toHaveLength(2);
    expect(capturedRemoteEnvs[0]!.CINDY_PI_EXTENSION_BUNDLE_HASH).toBe(
      expected,
    );
    expect(capturedRemoteEnvs[1]!.CINDY_PI_EXTENSION_BUNDLE_HASH).toBe(
      expected,
    );
    expect(expected).toMatch(/^[0-9a-f]{16}$/);
  });

  it("hashes the append system prompt into remote spawn env so a changed prompt restarts", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    const capturedRemoteEnvs: Array<Record<string, string | undefined>> = [];
    let systemPrompt = 'remote product prompt v1';
    const startRemote = async () => {
      const base = byomDeps(async () => ({ providers: [], env: {} }));
      const agent = new PiAgent({
        ...base,
        runtimeConfig: {
          ...base.runtimeConfig,
          remoteEndpoint: "https://gateway.example.test",
          systemPrompt,
        },
        resolveRemotePiBinaryPath: async () => "/remote/pi",
        getRemotePiTransport: async (_hostId, opts) => {
          capturedRemoteEnvs.push({ ...(opts.env ?? {}) });
          return remoteStub;
        },
        getRemotePiFileOps: () => ({
          mkdirp: async () => {},
          writeFile: async () => {},
          stat: async () => ({ isFile: true }),
          rm: async () => {},
          listDir: async () => [],
          readFile: async () => { throw new Error("Unexpected remote file read in empty directory fixture"); },
          sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
        }),
      });
      const handle = await agent.startSession({
        sessionId: "remote-prompt-hash",
        workingDir: cwd,
        model: "local-model",
        remoteHostId: "remote-host",
      });
      await handle.close();
    };

    await startRemote();
    await startRemote();
    systemPrompt = 'remote product prompt v2';
    await startRemote();

    expect(capturedRemoteEnvs).toHaveLength(3);
    const hashes = capturedRemoteEnvs.map((env) => env.CINDY_PI_APPEND_SYSTEM_PROMPT_HASH);
    expect(hashes[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(hashes[1]).toBe(hashes[0]);
    expect(hashes[2]).not.toBe(hashes[0]);
  });

  it("isolates remote configHome by models.json hash so a later route change does not overwrite the live child", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    const capturedRemoteEnvs: Array<Record<string, string | undefined>> = [];
    const startRemote = async (remoteEndpoint: string) => {
      const base = byomDeps(async () => ({ providers: [], env: {} }));
      const agent = new PiAgent({
        ...base,
        runtimeConfig: { ...base.runtimeConfig, remoteEndpoint },
        resolveRemotePiBinaryPath: async () => "/remote/pi",
        getRemotePiTransport: async (_hostId, opts) => {
          capturedRemoteEnvs.push({ ...(opts.env ?? {}) });
          return remoteStub;
        },
        getRemotePiFileOps: () => ({
          mkdirp: async () => {},
          writeFile: async () => {},
          stat: async () => ({ isFile: true }),
          rm: async () => {},
          listDir: async () => [],
          readFile: async () => { throw new Error("Unexpected remote file read in empty directory fixture"); },
          sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
        }),
      });
      const handle = await agent.startSession({
        sessionId: "remote-config-hash",
        workingDir: cwd,
        model: "local-model",
        remoteHostId: "remote-host",
      });
      await handle.close();
    };

    await startRemote("https://gateway-a.example.test");
    await startRemote("https://gateway-b.example.test");
    expect(capturedRemoteEnvs).toHaveLength(2);
    expect(capturedRemoteEnvs[0]!.PI_CODING_AGENT_DIR).not.toBe(
      capturedRemoteEnvs[1]!.PI_CODING_AGENT_DIR,
    );
    expect(capturedRemoteEnvs[0]!.CINDY_PI_MODELS_JSON_HASH).not.toBe(
      capturedRemoteEnvs[1]!.CINDY_PI_MODELS_JSON_HASH,
    );
    expect(capturedRemoteEnvs[0]!.PI_CODING_AGENT_DIR).toContain(
      (capturedRemoteEnvs[0]!.CINDY_PI_MODELS_JSON_HASH ?? "").slice(0, 16),
    );
    expect(capturedRemoteEnvs[1]!.PI_CODING_AGENT_DIR).toContain(
      (capturedRemoteEnvs[1]!.CINDY_PI_MODELS_JSON_HASH ?? "").slice(0, 16),
    );
  });

  it("includes settings.json in the remote launch identity so retry config restarts the child", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    const written = new Map<string, string>();
    const capturedRemoteEnvs: Array<Record<string, string | undefined>> = [];
    const base = byomDeps(async () => ({ providers: [], env: {} }));
    const agent = new PiAgent({
      ...base,
      runtimeConfig: {
        ...base.runtimeConfig,
        remoteEndpoint: "https://gateway.example.test",
      },
      resolveRemotePiBinaryPath: async () => "/remote/pi",
      getRemotePiTransport: async (_hostId, opts) => {
        capturedRemoteEnvs.push({ ...(opts.env ?? {}) });
        return remoteStub;
      },
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async (filePath, content) => {
          written.set(filePath, content);
        },
        stat: async () => ({ isFile: true }),
        rm: async () => {},
        listDir: async () => [],
        readFile: async () => { throw new Error("Unexpected remote file read in empty directory fixture"); },
        sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
      }),
    });
    const handle = await agent.startSession({
      sessionId: "remote-settings-hash",
      workingDir: cwd,
      model: "local-model",
      remoteHostId: "remote-host",
    });
    await handle.close();

    const modelsJson = [...written.entries()].find(([filePath]) =>
      filePath.endsWith("models.json"),
    )?.[1];
    const settingsJson = [...written.entries()].find(([filePath]) =>
      filePath.endsWith("settings.json"),
    )?.[1];
    expect(modelsJson).toBeTruthy();
    expect(settingsJson).toBeTruthy();
    const cacheRules = [...written.entries()].find(([filePath]) =>
      filePath.endsWith("pi-cache-compatibility.json"),
    )?.[1];
    expect(cacheRules).toBeTruthy();
    const modelsOnlyHash = createHash("sha256")
      .update(modelsJson!)
      .digest("hex");
    const launchHash = createHash("sha256")
      .update(modelsJson!)
      .update("\n")
      .update(settingsJson!)
      .update("\n")
      .update(cacheRules!)
      .digest("hex");
    expect(launchHash).not.toBe(modelsOnlyHash);
    expect(capturedRemoteEnvs).toHaveLength(1);
    expect(capturedRemoteEnvs[0]!.CINDY_PI_MODELS_JSON_HASH).toBe(launchHash);
    expect(capturedRemoteEnvs[0]!.PI_CODING_AGENT_DIR).toContain(
      launchHash.slice(0, 16),
    );
  });

  it("inlines remote text attachments and rejects local path mentions before dispatch", async () => {
    const remoteStub: import("../transport.js").PiTransport = {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 4321,
      isClosed: () => false,
      remoteBinaryPath: "/remote/pi",
      killRemoteSession: async () => {},
    };
    const attachment = path.join(cwd, "notes.txt");
    writeFileSync(attachment, "remote-inline-body");
    const base = byomDeps(async () => ({ providers: [], env: {} }));
    const agent = new PiAgent({
      ...base,
      runtimeConfig: {
        ...base.runtimeConfig,
        remoteEndpoint: "https://gateway.example.test",
      },
      resolveRemotePiBinaryPath: async () => "/remote/pi",
      getRemotePiTransport: async () => remoteStub,
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async () => {},
        stat: async () => ({ isFile: true }),
        rm: async () => {},
        listDir: async () => [],
        readFile: async () => { throw new Error("Unexpected remote file read in empty directory fixture"); },
        sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
      }),
    });
    const handle = await agent.startSession({
      sessionId: "remote-attach",
      workingDir: cwd,
      model: "local-model",
      remoteHostId: "remote-host",
    });

    captured.requests.length = 0;
    await handle.send({
      type: "user",
      content: [
        { type: "text", text: "please read this" },
        { type: "file", path: attachment },
      ],
    });
    const prompt = captured.requests.find((r) => r.type === "prompt");
    expect(String(prompt?.message)).toContain("remote-inline-body");
    expect(String(prompt?.message)).not.toContain(attachment);

    await expect(
      handle.send({
        type: "user",
        content: [
          { type: "mention", name: "local-dir", path: cwd, kind: "dir" },
        ],
      }),
    ).rejects.toThrow(/cannot use local path mentions/);
    await handle.close();
  });

  it("switches ChatGPT accounts with exact parent and subagent routes and retains missing-target failures", async () => {
    const model = "chatgpt/gpt-5.6-luna";
    let resolveParent: (() => string | null | undefined) | undefined;
    const subagentAccounts: Array<string | null | undefined> = [];
    const deps = byomDeps(async () => ({
      providers: ["openai", "account-b"].map(sourceProviderId => ({
        id: `native-${sourceProviderId}`, sourceProviderId, name: sourceProviderId,
        baseUrl: "http://127.0.0.1:9", api: "openai-codex-responses" as const,
        headers: { "x-cindy-pi-provider-id": sourceProviderId,
          "x-cindy-pi-session-id": "$CINDY_PI_SESSION_ID",
          "x-cindy-pi-session-token": "$CINDY_PI_SESSION_TOKEN" },
        models: [{ id: model, wireId: "gpt-5.6-luna", contextWindow: 200000, reasoning: false }],
      })), env: {},
    }), [{ id: model, displayName: "Luna", contextWindow: 200000, efforts: [], defaultEffort: null }]);
    deps.registerPiProxySession = (_id, _token, resolveProvider, options) => {
      if (options?.scope === "subagent-route") subagentAccounts.push(resolveProvider());
      else resolveParent = resolveProvider;
    };
    const handle = await new PiAgent(deps).startSession({ sessionId: "native-accounts", workingDir: cwd,
      model, providerId: "openai", effort: "low" });
    const config = JSON.parse(readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR!, "models.json"), "utf8"));
    expect(config.providers["native-openai"].headers["x-cindy-pi-provider-id"]).toBe("openai");
    expect(config.providers["native-account-b"].headers["x-cindy-pi-provider-id"]).toBe("account-b");
    expect(JSON.parse(captured.env.CINDY_PI_NATIVE_PROVIDER_ADAPTERS!)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'native-openai', cachedCodex: true }),
      expect.objectContaining({ id: 'native-account-b', cachedCodex: true }),
    ]));
    expect(subagentAccounts).toEqual(expect.arrayContaining(["openai", "account-b"]));
    for (const account of ["account-b", "openai"]) {
      await handle.setModel!(model, { providerId: account });
      expect(resolveParent?.()).toBe(account);
      expect(captured.requests).toContainEqual({ type: "set_model", provider: `native-${account}`, modelId: "gpt-5.6-luna" });
      const snapshot = JSON.parse(readFileSync(runtimeFileOf("subagent", "native-accounts"), "utf8"));
      expect(snapshot.provider).toBe(`native-${account}`);
      expect(snapshot.pending).not.toBe(true);
    }
    const requestsBefore = captured.requests.length;
    await expect(handle.setModel!(model, { providerId: "not-in-startup" })).rejects.toThrow(/not available in the current catalog/);
    expect(captured.requests.length).toBe(requestsBefore);
    expect(resolveParent?.()).toBe("openai");
    await handle.close();
  });

  it("reapplies the switched provider and model when branch navigation reverts live Pi state", async () => {
    let navigated = false;
    captured.requestHandler = async (command) => {
      if (command.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/mock/branch-route.jsonl",
            model: { contextWindow: 200_000 },
          },
        };
      }
      if (command.type === "get_tree") {
        return {
          success: true,
          data: {
            leafId: navigated ? "prior" : "failed",
            tree: [
              {
                entry: { id: "prior", type: "message", message: { role: "assistant" } },
                children: [
                  {
                    entry: { id: "accepted", parentId: "prior", type: "message", message: { role: "user" } },
                    children: [
                      {
                        entry: {
                          id: "failed",
                          parentId: "accepted",
                          type: "message",
                          message: { role: "assistant", stopReason: "error", content: [] },
                        },
                        children: [],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (command.type === "prompt" && String(command.message).startsWith("/cindy-branch-switch ")) {
        navigated = true;
        captured.runtimeProvider = "native-a";
        captured.runtimeModel = "model-a";
        return { success: true, data: {} };
      }
      return { success: true, data: {} };
    };
    const deps = byomDeps(async () => ({
      providers: [
        {
          id: "native-a",
          sourceProviderId: "prov-a",
          name: "Provider A",
          baseUrl: "http://a.test",
          api: "openai-responses",
          models: [{ id: "model-a", contextWindow: 200_000 }],
        },
        {
          id: "native-b",
          sourceProviderId: "prov-b",
          name: "Provider B",
          baseUrl: "http://b.test",
          api: "openai-responses",
          models: [{ id: "model-b", contextWindow: 200_000 }],
        },
      ],
      env: {},
    }));
    const handle = await new PiAgent(deps).startSession({
      sessionId: "branch-route-reapply",
      workingDir: cwd,
      model: "model-a",
      providerId: "prov-a",
    });
    try {
      await handle.setModel!("model-b", { providerId: "prov-b" });
      expect(captured.runtimeProvider).toBe("native-b");
      expect(captured.runtimeModel).toBe("model-b");

      const retryStart = captured.requests.length;
      await handle.send({ type: "user", content: "retry prompt" }, { retryTranscriptUserEntryId: "accepted" });
      expect(captured.requests.slice(retryStart)).toContainEqual({
        type: "set_model",
        provider: "native-b",
        modelId: "model-b",
      });
      expect(captured.runtimeProvider).toBe("native-b");
      expect(captured.runtimeModel).toBe("model-b");

      const navStart = captured.requests.length;
      await handle.navigateSessionTree!("prior", { summarize: false });
      expect(captured.requests.slice(navStart)).toContainEqual({
        type: "set_model",
        provider: "native-b",
        modelId: "model-b",
      });
      expect(captured.runtimeProvider).toBe("native-b");
      expect(captured.runtimeModel).toBe("model-b");

      await handle.send({ type: "user", content: "turn to stop" });
      captured.onEvent?.({ type: "agent_start" });
      await handle.abort();
      captured.runtimeProvider = "native-a";
      captured.runtimeModel = "model-a";
      captured.onEvent?.({
        type: "message_end",
        message: { role: "assistant", content: [], stopReason: "aborted", provider: "native-a", model: "model-a" },
      });
      captured.onEvent?.({ type: "agent_settled" });
      expect(handle.model).toBe("model-b");
      expect(handle.getProviderId?.()).toBe("prov-b");

      const afterStopStart = captured.requests.length;
      await handle.send({ type: "user", content: "continue after stop" });
      expect(captured.requests.slice(afterStopStart)).toContainEqual({
        type: "set_model",
        provider: "native-b",
        modelId: "model-b",
      });
      expect(captured.runtimeProvider).toBe("native-b");
      expect(captured.runtimeModel).toBe("model-b");
    } finally {
      await handle.close();
    }
  });

});
