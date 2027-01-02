import {
  promises as fs,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODEL_SUBAGENT_USAGE } from '../../shared/tool-lifecycle.js';
import * as subagentRuns from '../pi-subagent-runs.js';
import type { AutoReviewRequest } from '../../shared/auto-review-decision.js';
import { readOnlyOmittedAttachmentsNotice } from '../../shared/review-read-scope.js';

const captured = vi.hoisted(() => ({
  args: [] as string[],
  env: {} as Record<string, string | undefined>,
  onEvent: null as ((event: unknown) => void) | null,
  onExit: null as ((exit: { code: number | null; signal: string | null }) => void) | null,
  requests: [] as Array<Record<string, unknown>>,
  sent: [] as Array<Record<string, unknown>>,
  runnerLaunches: [] as Array<{
    runId: string;
    runDir: string;
    runnerFile: string;
    configFile: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
  }>,
  proxyRegistrations: [] as Array<{
    sessionId: string;
    token: string;
    scope: 'session' | 'subagent-route';
  }>,
  mcpVendorOptions: undefined as Record<string, unknown> | undefined,
  mcpMemoryEnabled: undefined as boolean | undefined,
  failSetModel: false,
  rejectSetModel: false,
  failPrompt: false,
  failSwitchSession: false,
  failSteer: false,
  failNextGetState: false,
  commandCatalog: null as null | Array<Record<string, unknown>>,
  onPrompt: null as null | ((command: Record<string, unknown>) => void),
  onAfterSetModel: null as null | (() => void),
  holdSetModel: null as null | Promise<void>,
  holdAbort: null as null | Promise<{ success: boolean }>,
  launchProvider: null as string | null,
  launchModel: null as string | null,
  runtimeProvider: null as string | null,
  runtimeModel: null as string | null,
  closed: false,
}));

const readAppendedSystemPrompt = (): string => {
  const index = captured.args.indexOf('--append-system-prompt');
  return index >= 0 ? readFileSync(captured.args[index + 1]!, 'utf8') : '';
};

vi.mock('../transport.js', () => ({
  createPiStdioTransport: (opts: {
    args: string[];
    env: Record<string, string | undefined>;
    onProcessSpawned?: (pid: number) => void | (() => void);
  }) => {
    captured.args = opts.args;
    captured.env = opts.env;
    const providerIndex = opts.args.indexOf('--provider');
    const modelIndex = opts.args.indexOf('--model');
    captured.launchProvider = providerIndex >= 0 ? (opts.args[providerIndex + 1] ?? null) : null;
    captured.launchModel = modelIndex >= 0 ? (opts.args[modelIndex + 1] ?? null) : null;
    captured.runtimeProvider = captured.launchProvider;
    captured.runtimeModel = captured.launchModel;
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

vi.mock('../rpc-client.js', () => ({
  PiRpcProcess: class {
    isClosed = false;
    private readonly onEvent: (event: unknown) => void;
    private readonly nativeSettings: { compaction?: Record<string, unknown> };
    constructor(opts: {
      onEvent: (event: unknown) => void;
      onExit: (exit: { code: number | null; signal: string | null }) => void }) {
      captured.onEvent = opts.onEvent;
      captured.onExit = opts.onExit;
      this.onEvent = opts.onEvent;
      const settingsPath = captured.env.PI_CODING_AGENT_DIR
        ? path.join(captured.env.PI_CODING_AGENT_DIR, 'settings.json') : undefined;
      this.nativeSettings = settingsPath && existsSync(settingsPath)
        ? JSON.parse(readFileSync(settingsPath, 'utf8'))
        : {};
    }
    async request(
      cmd: Record<string, unknown> & { type: string },
    ): Promise<{ success: boolean; command?: string; data?: unknown; error?: string }> {
      captured.requests.push(cmd);
      if (cmd.type === 'abort' && captured.holdAbort) return captured.holdAbort;
      if (cmd.type === 'refresh_models' || cmd.type === 'set_compaction_reserve_tokens') {
        return { success: false, error: `Unknown command: ${cmd.type}` };
      }
      if (cmd.type === 'set_model' && captured.holdSetModel) {
        await captured.holdSetModel;
      }
      if (cmd.type === 'set_model' && captured.rejectSetModel) {
        throw new Error('pi rpc timeout after 30000ms: set_model');
      }
      if (cmd.type === 'set_model' && captured.failSetModel) {
        captured.onAfterSetModel?.();
        return { success: false };
      }
      if (cmd.type === 'set_model') {
        captured.runtimeProvider = typeof cmd.provider === 'string' ? cmd.provider : null;
        captured.runtimeModel = typeof cmd.modelId === 'string' ? cmd.modelId : null;
        return { success: true, data: { contextWindow: 200_000 } };
      }
      if (cmd.type === 'switch_session') {
        if (captured.failSwitchSession) return { success: false, error: 'history unavailable' };
        captured.runtimeProvider = captured.launchProvider;
        captured.runtimeModel = captured.launchModel;
        return { success: true, data: {} };
      }
      if (cmd.type === 'prompt' && captured.failPrompt) {
        return { command: 'prompt', success: false };
      }
      if (cmd.type === 'steer' && captured.failSteer) {
        return { command: 'steer', success: false, error: 'receipt steer rejected' };
      }
      if (cmd.type === 'prompt' && typeof cmd.message === 'string' &&
          cmd.message.startsWith('/cindy-native-provider-refresh ')) {
        const nonce = cmd.message.split(' ')[1];
        this.onEvent({ type: 'extension_ui_request', method: 'input',
          title: 'cindy:provider-refresh', id: nonce, placeholder: JSON.stringify({ nonce }) });
        const response = captured.sent.findLast((message) => message.id === nonce);
        const snapshot = JSON.parse(String(response?.value ?? '{}'));
        this.onEvent({ type: 'extension_ui_request', method: 'input',
          title: 'cindy:provider-refresh-ack', id: `${nonce}-ack`, placeholder: JSON.stringify({
            nonce, ok: snapshot.nonce === nonce && ['inspect', 'tool-catalog'].includes(snapshot.operation),
            runtimeSettings: snapshot.operation === 'tool-catalog' ? snapshot.toolRequest
              : { version: '1.0.0', compaction: this.nativeSettings.compaction ?? {} },
          }) });
        return { command: 'prompt', success: true };
      }
      if (cmd.type === 'prompt') captured.onPrompt?.(cmd);
      if (cmd.type === 'get_commands') {
        return {
          type: 'response',
          command: 'get_commands',
          success: true,
          data: { commands: captured.commandCatalog ?? [{ name: 'cindy-native-provider-refresh', source: 'extension' }] },
        } as never;
      }
      if (cmd.type === 'get_state') {
        if (captured.failNextGetState) {
          captured.failNextGetState = false;
          throw new Error('pi rpc timeout after 5000ms: get_state');
        }
        return { success: true, data: { sessionFile: '/mock/session.jsonl', model: {
              provider: captured.runtimeProvider,
              id: captured.runtimeModel,
              contextWindow: 200000,
            },
            isStreaming: false,
            isCompacting: false,
            pendingMessageCount: 0,
          },
        };
      }
      return { success: true, data: { entries: [] } };
    }
    send(msg: Record<string, unknown>): void {
      captured.sent.push(msg);
    }
    async close(): Promise<void> {
      this.isClosed = true;
      captured.closed = true;
    }
  },
}));

import {
  AUTO_REVIEW_SOURCE_CONTENT,
  ASYNC_QUESTION_ANSWER,
  MAIN_OWNED_SEND_CONTEXT,
  PiManagedPackageMutationCancelledError,
  PiManagedPackageMutationFailedError,
  projectPiManagedCommandFailure,
  type TurnPermissionPolicy,
} from '../../base-agent.js';
import {
  constrainPiDestructivePathResolution,
  PiAgent,
  PI_PROTECTED_RUNTIME_PROMPT,
} from '../index.js';
import { Session } from '../../../session.js';
import type { AgentDeps, AgentSessionHandle } from '../../base-agent.js';
import type { Logger } from '../../../interfaces/logger.js';
import {
  AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE,
  AUTO_REVIEW_UNAVAILABLE_METADATA_KEY,
  AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT,
} from '../../shared/auto-review-decision.js';
import type { AskUserQuestionItem, InteractionDecision, InteractionRequest } from '../../../types/events.js';

type PiTestSessionHandle = AgentSessionHandle & {
  setModel: NonNullable<AgentSessionHandle['setModel']>;
};

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

const flush = () => new Promise((r) => setTimeout(r, 0));

function desktopCommandOptions(command: string) {
  return {
    [MAIN_OWNED_SEND_CONTEXT]: {
      origin: { kind: 'desktop' as const },
      rawChannelText: command,
    },
  };
}

describe('pi auto-review dispatch & spawn config (mocked pi process)', () => {
  let agentHome = '';
  let cwd = '';
  let managedRipgrepPath = '';
  let savedNoProxy: string | undefined;
  let savedNoProxyLower: string | undefined;
  const startedHandles = new Set<PiTestSessionHandle>();

  beforeEach(() => {
    captured.args = [];
    captured.env = {};
    captured.onEvent = null;
    captured.requests = [];
    captured.sent = [];
    captured.runnerLaunches = [];
    captured.proxyRegistrations = [];
    captured.mcpVendorOptions = undefined;
    captured.mcpMemoryEnabled = undefined;
    captured.failSetModel = false;
    captured.rejectSetModel = false;
    captured.failPrompt = false;
    captured.failSteer = false;
    captured.failNextGetState = false;
    captured.commandCatalog = null;
    captured.onPrompt = null;
    captured.onAfterSetModel = null;
    captured.holdSetModel = null;
    captured.holdAbort = null;
    captured.launchProvider = null;
    captured.launchModel = null;
    captured.runtimeProvider = null;
    captured.runtimeModel = null;
    captured.closed = false;
    agentHome = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-home-'));
    cwd = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-cwd-'));
    managedRipgrepPath = path.join(
      agentHome,
      'managed-tools',
      process.platform === 'win32' ? 'rg.exe' : 'rg');
    mkdirSync(path.dirname(managedRipgrepPath), { recursive: true });
    writeFileSync(managedRipgrepPath, 'fake managed ripgrep');
    savedNoProxy = process.env.NO_PROXY;
    savedNoProxyLower = process.env.no_proxy;
  });

  it('uses the same remote destructive-path constraint in root and durable approval flows', () => {
    const localAction = { kind: 'exec' as const, command: 'rm -rf build' };
    expect(constrainPiDestructivePathResolution(localAction, false)).toBe(localAction);
    expect(constrainPiDestructivePathResolution(localAction, true)).toEqual({
      ...localAction,
      destructivePathResolution: 'unavailable',
    });

    const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const durableStart = source.indexOf('const resolvePiSubagentApproval');
    const durableEnd = source.indexOf('const refreshPiSubagentRuns', durableStart);
    const rootStart = source.indexOf('private handleExtensionUiRequest');
    expect(source.slice(durableStart, durableEnd)).toContain(
      'constrainPiDestructivePathResolution',
    );
    expect(source.slice(rootStart)).toContain('constrainPiDestructivePathResolution');
  });

  afterEach(async () => {
    for (const handle of [...startedHandles]) {
      startedHandles.delete(handle);
      await handle.close().catch(() => undefined);
    }
    rmSync(agentHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
    if (savedNoProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = savedNoProxy;
    if (savedNoProxyLower === undefined) delete process.env.no_proxy; else process.env.no_proxy = savedNoProxyLower;
  });

  interface McpSetup {
    serverNames?: string[];
    policy?: AgentDeps['getMcpToolApprovalPolicy'];
  }

  function buildDeps(
    reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'],
    includeNextModel: boolean | readonly string[] = false,
    mcp?: McpSetup,
  ): AgentDeps {
    return {
      ...(mcp?.policy ? { getMcpToolApprovalPolicy: mcp.policy } : {}),
      ...(mcp?.serverNames
        ? {
          preparePiExtraSpawnConfig: async (_providers, context) => {
            captured.mcpVendorOptions = context?.vendorOptions;
            captured.mcpMemoryEnabled = context?.memoryEnabled;
            return {
              mcpBridge: {
                token: 'bridge-token',
                servers: mcp.serverNames!.map((name) => ({
                  name,
                  url: `http://127.0.0.1:1/${name}`,
                  })),
                },
                mcpEnv: {},
              };
            },
          }
        : {}),
      auth: {
        getState: async () => ({
          authenticated: true,
          identity: 'test',
          authSource: 'api-key' as const,
        }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: {
        endpoint: 'http://127.0.0.1:9',
        remoteEndpoint: 'https://gateway.example.test',
        systemPrompt: 'You are Cindy.',
        managedExecutablePaths: { ripgrep: managedRipgrepPath },
      },
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: 'm',
            displayName: 'M',
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
            cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            maxOutputTokens: 64_000,
          },
          ...(includeNextModel
            ? (includeNextModel === true ? ['m-next'] : includeNextModel).map((id) => ({
                  id,
                  displayName: id,
                  contextWindow: 200_000,
                  efforts: [],
                  defaultEffort: null,
                  cost: {
                    input: 3,
                    output: 15,
                    cacheRead: 0.3,
                    cacheWrite: 3.75,
                  },
                  maxOutputTokens: 64_000,
                }))
            : []),
        ],
      },
      resolvePiGatewayModelApi: () => 'openai-responses',
      resolvePiAgentHome: () => agentHome,
      resolveRemotePiBinaryPath: async () => '/remote/pi',
      getRemotePiTransport: async () => ({
        writeLine: async () => {},
        onLine: () => () => {},
        onStderr: () => () => {},
        onClose: () => () => {},
        close: async () => {},
        pid: 4321,
        isClosed: () => false,
        remoteBinaryPath: '/remote/pi',
      }),
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async () => {},
        stat: async () => ({ isFile: true }),
        rm: async () => {},
        listDir: async () => [],
        readFile: async () => { throw new Error("Unexpected remote file read in empty directory fixture"); },
        sha256File: async () => { throw new Error("Unexpected remote file hash in empty directory fixture"); },
      }),
      spawnPiSubagentRunner: (request) => {
        captured.runnerLaunches.push(request);
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const emit = (event: string, ...args: unknown[]): void => {
          for (const listener of listeners.get(event) ?? []) listener(...args);
        };
        const handle = {
          pid: 4321,
          killed: false,
          once(event: 'spawn' | 'error' | 'exit' | 'close', listener: (...args: unknown[]) => void) {
            const queued = listeners.get(event) ?? [];
            queued.push(listener);
            listeners.set(event, queued);
            if (event === 'spawn') queueMicrotask(listener);
            return handle;
          },
          kill: () => {
            handle.killed = true;
            queueMicrotask(() => emit('exit', 0, 'SIGTERM'));
            return true;
          },
        };
        return handle as never;
      },
      registerPiProxySession: (sessionId, token, _resolveProviderId, options) => {
        captured.proxyRegistrations.push({
          sessionId,
          token,
          scope: options?.scope === 'subagent-route' ? 'subagent-route' : 'session',
        });
      },
      reviewAutoPermissionAction,
    };
  }

  async function start(
    permissionMode?: string,
    reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'],
    includeNextModel: boolean | readonly string[] = false,
    mcp?: McpSetup,
    directories?: {
      extraDirs?: string[];
      writableDirs?: string[];
      remoteHostId?: string;
    },
  ): Promise<PiTestSessionHandle> {
    const agent = new PiAgent(buildDeps(reviewAutoPermissionAction, includeNextModel, mcp));
    const handle = await agent.startSession({
      sessionId: 's1',
      workingDir: cwd,
      model: 'm',
      ...(permissionMode ? { permissionMode: permissionMode as never } : {}),
      ...directories,
    }) as PiTestSessionHandle;
    startedHandles.add(handle);
    const close = handle.close.bind(handle);
    handle.close = async (closeOpts) => {
      startedHandles.delete(handle);
      return close(closeOpts);
    };
    return handle;
  }

  it.each(['settled', 'replaced', 'aborted'] as const)('does not enqueue an async answer after its Pi execution is %s', async (action) => {
    const handle = await start('bypassPermissions');
    const controller = new AbortController();
    try {
      captured.onEvent?.({ type: 'agent_start' });
      const send = handle.steer({ type: 'user', content: 'Async answer' }, {
        signal: controller.signal, [ASYNC_QUESTION_ANSWER]: true,
      });
      if (action === 'aborted') controller.abort();
      else {
        captured.onEvent?.({ type: 'agent_end', messages: [] });
        captured.onEvent?.({ type: 'agent_settled' });
        if (action === 'replaced') captured.onEvent?.({ type: 'agent_start' });
      }
      await expect(send).rejects.toThrow(/cancelled|No active Pi turn/);
      expect(captured.requests.filter((request) => request.type === 'steer')).toHaveLength(0);
    } finally { await handle.close(); }
  });

  it('toggles welcome policy without filesystem writes or extra prompt RPCs', async () => {
    const handle = await start('bypassPermissions');
    const token = captured.env.CINDY_PI_TURN_TOOL_POLICY;
    captured.onEvent?.({ type: 'extension_ui_request', method: 'notify', message: 'cindy:text-only-ready:' + token });
    const write = vi.spyOn(fs, 'writeFile').mockRejectedValue(new Error('storage unavailable'));
    const remove = vi.spyOn(fs, 'rm').mockRejectedValue(new Error('storage unavailable'));
    const begin = captured.requests.length;
    try {
      await handle.send({ type: 'user', content: 'Welcome.' }, { toolsDisabled: true });
      expect(captured.requests.at(-1)?.message).toBe('[CINDY_TEXT_ONLY_INPUT]:' + token + '\nWelcome.');
      await expect(handle.send({ type: 'user', content: 'Too soon.' })).rejects.toThrow('tool policy');
      captured.onEvent?.({ type: 'agent_start' });
      captured.onEvent?.({ type: 'agent_end', messages: [] });
      captured.onEvent?.({ type: 'agent_settled' });
      await handle.send({ type: 'user', content: 'Ordinary.' });
      expect(captured.requests.at(-1)?.message).toBe('Ordinary.');
      expect(captured.requests.slice(begin).map(frame => frame.type)).toEqual(['prompt', 'prompt']);
      expect(write).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally {
      write.mockRestore(); remove.mockRestore();
      await handle.close();
    }
  });

  it('shows the turn-start status before the RPC chain frees', async () => {
    const handle = await start('bypassPermissions', undefined, true);
    const events: Array<{ type: string; source?: string; data?: unknown }> = [];
    let release!: () => void;
    captured.holdSetModel = new Promise<void>((resolve) => {
      release = resolve;
    });
    void (async () => {
      for await (const ev of handle.events()) events.push(ev);
    })();
    const prompts = () => captured.requests.filter((r) => r.type === 'prompt').length;
    try {
      const switching = handle.setModel('m-next');
      await vi.waitFor(() => {
        expect(captured.requests.map((r) => r.type)).toContain('set_model');
      });
      const before = prompts();
      const sending = handle.send({ type: 'user', content: 'Hello.' }, { userName: '我是来买贵司股票' });
      await vi.waitFor(() => expect(events.some((e) => e.type === 'status')).toBe(true));
      const status = events.find((e) => e.type === 'status')!.data as { status: string; isRunning: boolean };
      expect(status).toMatchObject({ isRunning: true });
      expect(status.status).toContain('我是来买贵司股票');
      expect(prompts()).toBe(before);
      release();
      await Promise.all([switching, sending]);
    } finally {
      captured.holdSetModel = null;
      release?.();
      await handle.close();
    }
  });

  it.each(['missing', 'closed'] as const)('rejects only welcome input when the policy boundary is %s', async (state) => {
    const handle = await start('bypassPermissions');
    const token = captured.env.CINDY_PI_TURN_TOOL_POLICY;
    if (state === 'closed') {
      captured.onEvent?.({ type: 'extension_ui_request', method: 'notify', message: 'cindy:text-only-ready:' + token });
      captured.onEvent?.({ type: 'extension_ui_request', method: 'notify', message: 'cindy:text-only-unavailable:' + token });
    }
    const begin = captured.requests.length;
    try {
      await expect(handle.send({ type: 'user', content: 'Welcome.' }, { toolsDisabled: true })).rejects.toThrow('policy is unavailable');
      expect(captured.requests).toHaveLength(begin);
      await handle.send({ type: 'user', content: 'Ordinary.' });
      expect(captured.requests.slice(begin)).toEqual([expect.objectContaining({ type: 'prompt', message: 'Ordinary.' })]);
    } finally { await handle.close(); }
  });

  async function waitForResponse(id: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 2_000;
    for (;;) {
      const hit = captured.sent.find((m) => m.id === id);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`no extension_ui_response for ${id}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  function firePermissionRequest(
    id: string,
    toolName: string,
    input: Record<string, unknown>,
    options?: {
      resolvedCredentialPaths?: unknown;
      resolvedWritePath?: unknown;
      resolvedWritableRoots?: unknown;
      controlPlaneWrite?: unknown;
    },
  ): void {
    const writeEvidence = toolName === 'write' || toolName === 'edit'
      ? {
          resolvedWritePath: options && Object.hasOwn(options, 'resolvedWritePath')
            ? options.resolvedWritePath
            : (typeof input.path === 'string' ? input.path : null),
          resolvedWritableRoots: options && Object.hasOwn(options, 'resolvedWritableRoots')
            ? options.resolvedWritableRoots
            : [cwd],
        }
      : {};
    captured.onEvent!({
      type: 'extension_ui_request',
      method: 'confirm',
      id,
      title: 'cindy:permission',
      message: JSON.stringify({ toolName, input, ...options, ...writeEvidence }),
    });
  }

  function firePermissionInputRequest(
    id: string,
    toolName: string,
    input: Record<string, unknown>,
  ): void {
    const writeEvidence = toolName === 'write' || toolName === 'edit'
      ? {
          resolvedWritePath: typeof input.path === 'string' ? input.path : null,
          resolvedWritableRoots: [cwd],
        }
      : {};
    captured.onEvent!({
      type: 'extension_ui_request',
      method: 'input',
      id,
      title: 'cindy:permission',
      placeholder: JSON.stringify({ toolName, input, ...writeEvidence }),
    });
  }

  function fireManagedPackageRequest(id: string, action: 'install' | 'update' | 'remove', source: string): void {
    captured.onEvent!({
      type: 'extension_ui_request',
      method: 'input',
      id,
      title: 'cindy:pi-package',
      placeholder: JSON.stringify({
        action,
        source,
        token: captured.env.CINDY_PI_PACKAGE_MANAGEMENT,
      }),
    });
  }

  function fireSubagentRunnerRequest(
    id: string,
    action: 'launch' | 'terminate',
    runId: string,
  ): void {
    captured.onEvent!({
      type: 'extension_ui_request',
      method: 'input',
      id,
      title: 'cindy:pi-subagent-runner',
      placeholder: JSON.stringify({ action, runId }),
    });
  }

  it('spawns with a private managed rg path, default prompt and no restrictive tool allowlist', async () => {
    if (process.platform === 'win32') {
      process.env.NO_PROXY = 'corp.internal';
    } else {
      process.env.no_proxy = 'corp.internal';
      delete process.env.NO_PROXY;
    }
    const handle = await start();
    try {
    expect(captured.args).not.toContain('--system-prompt');
    expect(captured.args).toContain('--append-system-prompt');
    expect(readAppendedSystemPrompt()).toBe(['You are Cindy.', PI_PROTECTED_RUNTIME_PROMPT].join('\n\n'));
    expect(captured.args).not.toContain('--tools');
    expect(captured.env.PI_OFFLINE).toBe('1');
    expect(captured.env.PI_CACHE_RETENTION).toBe('long');
    const privateRgPath = captured.env.CINDY_PI_MANAGED_RG_PATH;
    expect(privateRgPath).toBe(path.join(captured.env.PI_CODING_AGENT_DIR!, 'bin', process.platform === 'win32' ? 'rg.exe' : 'rg'));
    expect(path.isAbsolute(privateRgPath!)).toBe(true);
    expect(readFileSync(privateRgPath!, 'utf8')).toBe('fake managed ripgrep');
    expect(captured.proxyRegistrations).toEqual([
      {
        sessionId: 's1',
        token: captured.env.CINDY_PI_SESSION_TOKEN,
        scope: 'session',
      },
      {
        sessionId: 's1',
        token: expect.not.stringMatching(captured.env.CINDY_PI_SESSION_TOKEN!),
        scope: 'subagent-route',
      },
    ]);
    expect(captured.env.CINDY_PI_SESSION_TOKEN).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(JSON.parse(captured.env.CINDY_PI_SECRET_ENV_NAMES ?? '[]')).toEqual(
      expect.arrayContaining([
        'CINDY_PI_API_KEY',
        'CINDY_PI_SESSION_ID',
        'CINDY_PI_SESSION_TOKEN',
        'CINDY_PI_MANAGED_RG_PATH',
        'CINDY_PI_SUBAGENT_RUNTIME_FILE',
        'CINDY_PI_SUBAGENT_OWNER_ID',
      ]),
    );
    const noProxy = (captured.env.NO_PROXY ?? '').split(',');
    for (const entry of ['corp.internal', '127.0.0.1', 'localhost', '::1']) {
      expect(noProxy).toContain(entry);
    }
    expect(noProxy).not.toContain('[::1]');
    expect(captured.env.no_proxy).toBeUndefined();
    } finally {
      await handle.close();
    }
  });

  it('keeps the protected-runtime section byte-identical across two separate startups', async () => {
    const expectedSection = [
      '<cindy-protected-runtime-directory>',
      'Cindy keeps a per-session runtime directory holding read-only copies of the instructions and skills shown you, and only those copies are read-only — the originals in the project or working directory, including AGENTS.md and skills, stay editable whenever the task permissions allow edits, so do not create or modify files in the runtime directory and write working files in the task working directory or a system temporary directory.',
      '</cindy-protected-runtime-directory>',
    ].join('\n');
    const extractSection = (prompt: string): string => {
      const startTag = '<cindy-protected-runtime-directory>';
      const endTag = '</cindy-protected-runtime-directory>';
      const start = prompt.indexOf(startTag);
      const end = prompt.indexOf(endTag);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return prompt.slice(start, end + endTag.length);
    };
    const sections: string[] = [];
    for (const sessionId of ['protected-a', 'protected-b']) {
      const agent = new PiAgent(buildDeps());
      const handle = await agent.startSession({ sessionId, workingDir: cwd, model: 'm' });
      try {
        sections.push(extractSection(readAppendedSystemPrompt()));
      } finally {
        await handle.close();
      }
    }
    expect(sections).toEqual([expectedSection, expectedSection]);
  });

  it('keeps the protected-runtime guidance qualified in a read-only session', async () => {
    const handle = await new PiAgent(buildDeps()).startSession({
      sessionId: 'protected-readonly',
      workingDir: cwd,
      model: 'm',
      readOnlyTools: true,
    });
    try {
      const prompt = readAppendedSystemPrompt();
      expect(prompt).toContain(PI_PROTECTED_RUNTIME_PROMPT);
      expect(PI_PROTECTED_RUNTIME_PROMPT).toContain('whenever the task permissions allow edits');
      expect(PI_PROTECTED_RUNTIME_PROMPT).not.toContain('stay editable in the project or working directory');
    } finally {
      await handle.close();
    }
  });

  it.each(['local', 'remote'] as const)('passes route context to behavior flags on %s spawn', async (mode) => {
    const deps = buildDeps();
    const remoteTransport = deps.getRemotePiTransport!;
    deps.getRemotePiTransport = async (host, options) => {
      captured.env = options.env;
      return remoteTransport(host, options);
    };
    const behaviorFlags = vi.fn(({ spawnMode }: { spawnMode?: string }): Record<string, string> =>
      spawnMode === 'remote' ? { CINDY_TEST_ROUTE: 'remote' } : { VITEST_MAX_THREADS: '2' });
    deps.runtimeConfig.behaviorFlags = behaviorFlags;
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({ sessionId: 'flags', workingDir: cwd, model: 'm',
      ...(mode === 'remote' ? { remoteHostId: 'remote-1' } : {}),
    });
    expect(behaviorFlags).toHaveBeenCalledWith(expect.objectContaining({ spawnMode: mode }));
    expect(captured.env[mode === 'remote' ? 'CINDY_TEST_ROUTE' : 'VITEST_MAX_THREADS'])
      .toBe(mode === 'remote' ? 'remote' : '2');
    await handle.close();
  });

  it.each(['local', 'remote'] as const)('gives only a local task\'s shell the 代输入 askpass variables (%s)', async (mode) => {
    const deps = buildDeps();
    const remoteTransport = deps.getRemotePiTransport!;
    deps.getRemotePiTransport = async (host, options) => {
      captured.env = options.env;
      return remoteTransport(host, options);
    };
    deps.runtimeConfig.taskShellEnv = ({ sessionId }) => ({ CINDY_INPUT_HANDOFF_ROUTE: `route-${sessionId}` });
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({ sessionId: 'askpass', workingDir: cwd, model: 'm',
      ...(mode === 'remote' ? { remoteHostId: 'remote-1' } : {}),
    });
    expect(captured.env.CINDY_INPUT_HANDOFF_ROUTE).toBe(mode === 'local' ? 'route-askpass' : undefined);
    await handle.close();
  });

  it('lets Pi discover user-installed packages natively instead of gating them on Cindy metadata', async () => {
    const packageRoot = path.join(agentHome, 'future-pi-package-shape');
    mkdirSync(packageRoot, { recursive: true });
    const deps = buildDeps();
    deps.resolvePiNativePackagePaths = async () => [packageRoot];
    deps.resolvePiManagedPackageResources = async () => ({
      extensions: [],
      skills: [],
      promptTemplates: [],
      packageRoots: [],
    });

    const handle = await new PiAgent(deps).startSession({
      sessionId: 'native-package-discovery',
      workingDir: cwd,
      model: 'm',
    });
    try {
      expect(captured.args).not.toContain('--no-extensions');
      expect(captured.args).not.toContain(packageRoot);
      const runtimeHome = captured.env.PI_CODING_AGENT_DIR!;
      expect(JSON.parse(readFileSync(path.join(runtimeHome, 'settings.json'), 'utf8')))
        .toMatchObject({ packages: [packageRoot] });
      const extensionPaths = captured.args.flatMap((arg, index) => (
        arg === '--extension' ? [captured.args[index + 1]] : []
      ));
      expect(extensionPaths.some((entry) => (
        entry?.replaceAll('\\', '/').includes('/internal-extensions/')
      ))).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it('asks the host to launch a durable runner without treating the app executable as Node', async () => {
    const previousNode = process.env.ELECTRON_RUN_AS_NODE;
    const previousLegacy = process.env.CINDY_PI_SUBAGENT_NODE;
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.env.CINDY_PI_SUBAGENT_NODE = '/Applications/Cindy.app/Contents/MacOS/Cindy';
    let handle: PiTestSessionHandle | undefined;
    try {
    handle = await start();
    expect(captured.env.CINDY_PI_SUBAGENT_NODE).toBeUndefined();
    expect(captured.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    const runRoot = captured.env.CINDY_PI_SUBAGENT_RUN_ROOT;
    const ownerId = captured.env.CINDY_PI_SUBAGENT_OWNER_ID;
    expect(runRoot).toBeTruthy();
    expect(ownerId).toBeTruthy();

    const runId = '123e4567-e89b-42d3-a456-4266141740aa';
    const runDir = path.join(runRoot!, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(path.join(runDir, 'runner.cjs'), "'use strict';\n");
    writeFileSync(path.join(runDir, 'config.json'), '{}\n');
    writeFileSync(path.join(runDir, 'status.json'), `${JSON.stringify({
      version: 1,
      runId,
      taskId: 'tool-runner-host',
      parentSessionId: 's1',
      runtimeOwnerId: ownerId,
      runnerInstanceId: `launch-pending-${runId}`,
      state: 'queued',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      tasks: [{
        childId: `${runId}-1`,
        sessionId: `${runId}-1`,
        agent: 'scout',
        status: 'queued',
      }],
    })}\n`);

    fireSubagentRunnerRequest('runner-launch', 'launch', runId);
    const response = await waitForResponse('runner-launch');
    expect(JSON.parse(String(response.value))).toEqual({ ok: true, confirmed: true });
    expect(captured.runnerLaunches).toHaveLength(1);
    expect(captured.runnerLaunches[0]).toMatchObject({
      runId,
      runDir,
      runnerFile: path.join(runDir, 'runner.cjs'),
      configFile: path.join(runDir, 'config.json'),
      cwd,
    });
    expect(captured.runnerLaunches[0]?.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(captured.runnerLaunches[0]?.env.CINDY_PI_SUBAGENT_NODE).toBeUndefined();

    fireSubagentRunnerRequest('runner-stop', 'terminate', runId);
    const stop = await waitForResponse('runner-stop');
    expect(JSON.parse(String(stop.value))).toEqual({ ok: true, confirmed: true });
    } finally {
      await handle?.close();
      if (previousNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
      else process.env.ELECTRON_RUN_AS_NODE = previousNode;
      if (previousLegacy === undefined) delete process.env.CINDY_PI_SUBAGENT_NODE;
      else process.env.CINDY_PI_SUBAGENT_NODE = previousLegacy;
    }
  });

  it.each((['ask', 'auto', 'bypassPermissions'] as const).flatMap((mode) =>
    (['input', 'confirm'] as const).map((method) => ({ mode, method }))),
  )('denies an unreadable permission request: $mode/$method', async ({ mode, method }) => {
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const handle = await start(mode, review);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    handle.setInteractionResolver(resolver);
    try {
      captured.onEvent!({
        type: 'extension_ui_request', id: 'unreadable', method, title: 'cindy:permission',
        [method === 'input' ? 'placeholder' : 'message']: '{"toolName":"write","input":{"path":"a.txt","content":"xxx',
      });
      expect(await waitForResponse('unreadable')).toMatchObject(method === 'input'
        ? { value: 'system-deny:Request unreadable; try a smaller operation.' } : { confirmed: false });
      expect(resolver).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
    } finally { await handle.close(); }
  });

  it.each(['ask', 'auto', 'bypassPermissions'] as const)('asks the user about a shortened command in %s mode', async (mode) => {
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const handle = await start(mode, review);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    handle.setInteractionResolver(resolver);
    const input = { command: '[Content omitted: showing the first 4 of 900000 characters]\necho' };
    try {
      captured.onEvent!({
        type: 'extension_ui_request', id: 'shortened', method: 'input', title: 'cindy:permission',
        placeholder: JSON.stringify({ toolName: 'bash', input, inputIncomplete: true, resolvedCredentialPaths: [] }),
      });
      expect(await waitForResponse('shortened')).toMatchObject({ value: 'user-deny' });
      expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'bash', input }));
      expect(review).not.toHaveBeenCalled();
    } finally { await handle.close(); }
  });

  it.each([false, true])('skips owner queries without a host approval (extension owned: %s)', async (extensionOwned) => {
    const scope = vi.spyOn(subagentRuns, 'piSubagentApprovalScope').mockResolvedValue('refused');
    let scansFinished = 0;
    const scan = vi.spyOn(subagentRuns, 'scanPiSubagentRuns').mockImplementation(async function* () {
      yield {
        version: 1, runId: '123e4567-e89b-42d3-a456-4266141740e2', taskId: 'no-host-approval',
        parentSessionId: 's1', runtimeOwnerId: '900001.1700000000:foreign',
        runnerInstanceId: 'test-runner', state: 'running', startedAt: Date.now(), updatedAt: Date.now(),
        ...(extensionOwned ? { interactiveOwner: 'extension' as const } : {}),
        tasks: [{ childId: 'child', sessionId: 'child', agent: 'scout', status: 'running',
          ...(extensionOwned ? { pendingApproval: { id: 'permission', method: 'confirm' as const, title: 'cindy:permission' } } : {}),
        }],
      };
      scansFinished++;
    });
    let handle: PiTestSessionHandle | undefined;
    try {
      handle = await start('ask');
      await vi.waitFor(() => expect(scansFinished).toBeGreaterThan(0));
      expect(handle.listBackgroundTasks?.()).toEqual(expect.arrayContaining([
        expect.objectContaining({ taskId: 'no-host-approval' }),
      ]));
      expect(scope).not.toHaveBeenCalled();
    } finally {
      scan.mockRestore(); scope.mockRestore();
      await handle?.close();
    }
  });

  it('emits idempotent pi/request_usage receipts for detached host-owned subagents without double-billing extension-owned sync runs', async () => {
    const hostRunId = '123e4567-e89b-42d3-a456-4266141740f1';
    const syncRunId = '123e4567-e89b-42d3-a456-4266141740f2';
    let scansFinished = 0;
    const scan = vi.spyOn(subagentRuns, 'scanPiSubagentRuns').mockImplementation(async function* (_root, options) {
      const detached = {
        version: 1 as const,
        runId: hostRunId,
        taskId: 'async-task-1',
        parentSessionId: 's1',
        runnerInstanceId: 'runner-1',
        interactiveOwner: 'host' as const,
        state: 'completed' as const,
        startedAt: Date.now() - 1_000,
        updatedAt: Date.now(),
        endedAt: Date.now(),
        totalTokens: 950,
        usage: { input: 300, output: 150, cacheRead: 400, cacheWrite: 100, cost: 0.015 },
        usageSegments: [
          { id: 'c1:1', model: 'claude-haiku-4-5', input: 300, output: 150, cacheRead: 400, cacheWrite: 100, cost: 0.015 },
        ],
        tasks: [{
          childId: 'c1',
          sessionId: 'c1',
          agent: 'scout',
          status: 'completed' as const,
          model: 'claude-haiku-4-5',
          usage: { input: 300, output: 150, cacheRead: 400, cacheWrite: 100, cost: 0.015 },
          usageSegments: [
            { id: 'c1:1', model: 'claude-haiku-4-5', input: 300, output: 150, cacheRead: 400, cacheWrite: 100, cost: 0.015 },
          ],
        }],
      };
      const sync = {
        ...detached,
        runId: syncRunId,
        taskId: 'sync-task-1',
        interactiveOwner: 'extension' as const,
      };
      await options?.onRead?.(detached);
      await options?.onRead?.(sync);
      yield detached;
      yield sync;
      scansFinished++;
    });
    let handle: PiTestSessionHandle | undefined;
    const events: Array<{ type: string; source?: string; turnScope?: string; data?: unknown }> = [];
    try {
      handle = await start('ask');
      void (async () => {
        for await (const ev of handle!.events()) events.push(ev);
      })();
      await vi.waitFor(() => expect(scansFinished).toBeGreaterThan(0));
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === 'account_usage')).toBe(true),
      );
      await flush();
      const usageReceipts = events.filter((e) => e.type === 'account_usage');
      expect(usageReceipts).toHaveLength(1);
      expect(usageReceipts[0]).toMatchObject({
        type: 'account_usage',
        source: 'pi',
        turnScope: 'background',
        data: {
          type: 'pi/request_usage',
          usage: {
            settlementId: `pi-subagent:${hostRunId}`,
            inputTokens: 300,
            outputTokens: 150,
            cacheReadTokens: 400,
            cacheCreationTokens: 100,
            segmentsComplete: true,
              segments: [expect.objectContaining({
                [MODEL_SUBAGENT_USAGE]: { childId: JSON.stringify(['async-task-1', 'c1']), includedInTurnTotal: false },
              })],
            receipts: [
              expect.objectContaining({
                id: 'pi-child:async-task-1:c1:1',
                model: 'claude-haiku-4-5',
                inputTokens: 300,
                outputTokens: 150,
                cacheReadTokens: 400,
                cacheCreateTokens: 100,
                costUsd: 0.015,
              }),
            ],
          },
        },
      });
    } finally {
      scan.mockRestore();
      await handle?.close();
    }
  });

  it.each([false, true])('backs off an empty root and wakes a launch (scan in flight: %s)', async (inFlight) => {
    const realTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let scheduledPoll: { callback: () => void; ms: number; handle: ReturnType<typeof setTimeout> } | undefined;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms: number, ...args: unknown[]) => {
      if (ms === 500 || ms === 2_000) {
        const handle = { unref() {} } as unknown as ReturnType<typeof setTimeout>;
        scheduledPoll = { callback, ms, handle };
        return handle;
      }
      return realTimeout(callback, ms, ...args);
    }) as typeof setTimeout);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: ReturnType<typeof setTimeout>) => {
      if (scheduledPoll?.handle === handle) {
        scheduledPoll = undefined;
        return;
      }
      return realClearTimeout(handle);
    }) as typeof clearTimeout);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const realScan = subagentRuns.scanPiSubagentRuns;
    let scansFinished = 0;
    let releaseScan: (() => void) | undefined;
    let holdScan = false;
    const scan = vi.spyOn(subagentRuns, 'scanPiSubagentRuns').mockImplementation(async function* (root, options) {
      try {
        yield* realScan(root, options);
        if (holdScan && root.startsWith(agentHome + path.sep)) {
          await new Promise<void>((resolve) => { releaseScan = resolve; });
        }
      } finally { if (root.startsWith(agentHome + path.sep)) scansFinished++; }
    });
    const pollCount = () => scan.mock.calls.filter(([root]) => root.startsWith(agentHome + path.sep)).length;
    const fireScheduledPoll = () => {
      const next = scheduledPoll;
      scheduledPoll = undefined;
      expect(next).toBeDefined();
      next!.callback();
    };
    let handle: PiTestSessionHandle | undefined;
    let settleMockRun: (() => void) | undefined;
    try {
      handle = await start();
      await vi.waitFor(() => expect(scansFinished).toBe(1));
      await flush();
      const initial = pollCount();
      expect(initial).toBeGreaterThan(0);
      expect(scheduledPoll?.ms).toBe(2_000);
      now += 2_000; fireScheduledPoll();
      await vi.waitFor(() => expect(pollCount()).toBeGreaterThan(initial));
      await vi.waitFor(() => expect(scansFinished).toBe(2));
      await flush();
      expect(scheduledPoll?.ms).toBe(2_000);
      if (inFlight) {
        holdScan = true;
        now += 2_000; fireScheduledPoll();
        await vi.waitFor(() => expect(releaseScan).toBeTypeOf('function'));
      }
      const afterIdle = pollCount();
      const runId = '123e4567-e89b-42d3-a456-4266141740ad';
      const runDir = path.join(captured.env.CINDY_PI_SUBAGENT_RUN_ROOT!, runId);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(path.join(runDir, 'runner.cjs'), '');
      writeFileSync(path.join(runDir, 'config.json'), '{}');
      const status = {
        version: 1, runId, taskId: 'poll-wake', parentSessionId: 's1',
        runtimeOwnerId: captured.env.CINDY_PI_SUBAGENT_OWNER_ID,
        runnerInstanceId: `launch-pending-${runId}`, state: 'queued',
        startedAt: now, updatedAt: now, tasks: [],
      };
      const statusFile = path.join(runDir, 'status.json');
      writeFileSync(statusFile, JSON.stringify(status));
      settleMockRun = () => writeFileSync(statusFile, JSON.stringify({
        ...status, state: 'stopped', updatedAt: Date.now(), endedAt: Date.now(),
      }));
      fireSubagentRunnerRequest('poll-launch', 'launch', runId);
      await waitForResponse('poll-launch');
      if (inFlight) {
        expect(pollCount()).toBe(afterIdle);
        holdScan = false; releaseScan!();
        await vi.waitFor(() => expect(scansFinished).toBe(3));
        await flush();
        expect(scheduledPoll?.ms).toBe(500);
        now += 500; fireScheduledPoll();
        await vi.waitFor(() => expect(scansFinished).toBe(4));
        await flush();
      }
      expect(pollCount()).toBeGreaterThan(afterIdle);
      await vi.waitFor(() => expect(scansFinished).toBe(inFlight ? 4 : 3));
      await flush();
      expect(handle.listBackgroundTasks?.()).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: 'poll-wake' })]));
      expect(scheduledPoll?.ms).toBe(500);
      const active = pollCount();
      now += 500; fireScheduledPoll();
      await vi.waitFor(() => expect(pollCount()).toBeGreaterThan(active));
    } finally {
      holdScan = false; releaseScan?.();
      clock.mockRestore();
      try {
        try { settleMockRun?.(); }
        finally { await handle?.close(); }
      } finally {
        timeoutSpy.mockRestore(); clearTimeoutSpy.mockRestore(); scan.mockRestore();
      }
    }
  });

  it.each(['success', 'native-failure'] as const)('consumes the %s package tool result and replies before Session retirement', async (outcome) => {
    const deps = buildDeps();
    let session!: Session;
    let convergenceReceipt: import('../../../types/events.js').AgentEvent | undefined;
    deps.mutatePiManagedPackage = vi.fn(async () => {
      if (outcome === 'native-failure') throw new PiManagedPackageMutationFailedError(true, 'native-command-failed');
      return { changed: true, affectedPackage: { source: 'npm:example-extension', enabled: true } };
    });
    deps.onPiManagedPackageMutationSettled = vi.fn(async (_id, publish, createFailureEvent) => {
      const failure = createFailureEvent();
      expect(failure).not.toBe(createFailureEvent());
      expect(failure).toMatchObject({ type: 'text', source: 'pi', data: {
        isFinal: true, text: expect.stringContaining('restart-cindy-to-refresh-packages'),
      } });
      const result = await session.closeAfterCurrentTurn();
      convergenceReceipt = publish({ runtimeConvergence: result === 'deferred' ? 'deferred' : 'complete' });
    });
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({ sessionId: 'mutation-caller', workingDir: cwd, model: 'm' });
    session = new Session({ id: 'mutation-caller', agentKind: 'pi', workDir: cwd,
      handle, capabilities: agent.capabilities, logger: deps.logger, turnStallMs: 0 });
    session.setInteractionListener(async () => ({ kind: 'permission', behavior: 'allow' }));
    const seen: import('../../../types/events.js').AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));
    try {
      await session.send('Update Pi and explain the result', { turnAttemptToken: 21 });
      captured.onEvent?.({ type: 'agent_start' });
      fireManagedPackageRequest('mutation-result', 'update', 'npm:example-extension');
      const response = await waitForResponse('mutation-result');
      expect(JSON.parse(String(response.value)).ok).toBe(outcome === 'success');
      await vi.waitFor(() => expect(deps.onPiManagedPackageMutationSettled).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(seen).toContain(convergenceReceipt));
      expect(captured.closed).toBe(false);
      expect(session.getStatus()).toBe('active');
      captured.onEvent?.({ type: 'tool_execution_end', toolCallId: 'mutation-result',
        toolName: 'cindy_pi_extension', isError: outcome === 'native-failure',
        result: { content: [{ type: 'text', text: String(response.value) }] } });
      captured.onEvent?.({ type: 'message_end', message: { role: 'assistant',
        content: [{ type: 'text', text: 'The package operation finished; here is its result.' }],
        stopReason: 'stop' } });
      captured.onEvent?.({ type: 'agent_settled' });
      await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
      expect(seen.some((event) => event.type === 'text'
        && (event.data as { text?: string }).text?.includes('here is its result'))).toBe(true);
      expect(seen.filter((event) => event.type === 'done')).toEqual([
        expect.objectContaining({ turnAttemptToken: 21, data: expect.objectContaining({ status: 'completed' }) }),
      ]);
      expect(deps.mutatePiManagedPackage).toHaveBeenCalledOnce();
      expect(captured.requests.filter((request) => request.type === 'prompt')).toHaveLength(1);
    } finally { await session.close(); }
  });

  it('matches parallel plan calls by ID across unrelated starts and expires unused markers', async () => {
    const handle = await start();
    const announce = (statusText: string) => captured.onEvent?.({
      type: 'extension_ui_request', method: 'setStatus', statusKey: 'cindy:plan-call', statusText,
    });
    const begin = (toolCallId: string, toolName = 'update_plan') =>
      captured.onEvent?.({ type: 'tool_execution_start', toolName, toolCallId });
    const finish = (toolCallId: string, plan: unknown) => captured.onEvent?.({
      type: 'tool_execution_end', toolName: 'update_plan', toolCallId, result: { details: { cindyPlan: plan } },
    });
    try {
      await handle.send({ type: 'user', content: 'perform work' });
      captured.onEvent?.({ type: 'agent_start' });
      const initial = [{ step: 'First', status: 'in_progress' }, { step: 'Second', status: 'pending' }];
      const next = [{ step: 'First', status: 'completed' }, { step: 'Second', status: 'in_progress' }];
      announce('a');
      announce('b');
      begin('read', 'read');
      begin('b');
      begin('a');
      finish('a', initial);
      captured.onEvent?.({ type: 'tool_execution_end', toolName: 'read', toolCallId: 'read', result: {} });
      finish('b', next);
      announce('unused');
      captured.onEvent?.({ type: 'turn_end' });
      captured.onEvent?.({ type: 'turn_start' });
      begin('unused');
      finish('unused', initial);
      captured.onEvent?.({ type: 'agent_settled' });
      const uses = [];
      for await (const event of handle.events()) {
        if (event.type === 'tool_use') uses.push(event.data);
        if (event.type === 'done') break;
      }
      expect(uses).toMatchObject([
        { toolUseId: 'read' },
        { toolName: 'update_plan', runtimeActivity: 'snapshot', input: { plan: initial } },
        { toolName: 'update_plan', runtimeActivity: 'snapshot', input: { plan: next } },
        { toolName: 'pi:update_plan', toolUseId: 'unused' },
      ]);
    } finally { await handle.close(); }
  });

  it('waits for the existing update_plan extension before stopping and clears progress before exit', async () => {
    const deps = buildDeps();
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({ sessionId: 'plan-stop', workingDir: cwd, model: 'm' });
    const session = new Session({ id: 'plan-stop', agentKind: 'pi', workDir: cwd,
      handle, capabilities: agent.capabilities, logger: deps.logger, turnStallMs: 0 });
    const seen: import('../../../types/events.js').AgentEvent[] = [];
    session.onEvent(event => seen.push(event));
    try {
      await session.send('perform work');
      captured.onEvent?.({ type: 'agent_start' });
      const plan = [{ step: 'First', status: 'completed' }, { step: 'Second', status: 'in_progress' }];
      captured.onEvent?.({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'cindy:plan-call', statusText: 'owned' });
      captured.onEvent?.({ type: 'tool_execution_start', toolName: 'update_plan', toolCallId: 'owned', args: { plan } });
      captured.onEvent?.({ type: 'tool_execution_end', toolName: 'update_plan', toolCallId: 'owned',
        result: { details: { cindyPlan: plan } } });
      captured.onEvent?.({ type: 'tool_execution_start', toolName: 'update_plan', toolCallId: 'extension' });
      await vi.waitFor(() => expect(session.getTurnControlSnapshot().activeToolCount).toBe(1));
      expect(await session.requestGracefulStop()).toMatchObject({ status: 'waiting-for-safe-point' });
      expect(captured.requests.some(request => request.type === 'abort')).toBe(false);
      captured.onEvent?.({ type: 'tool_execution_end', toolName: 'update_plan', toolCallId: 'extension', result: {} });
      await vi.waitFor(() => expect(captured.requests.filter(request => request.type === 'abort')).toHaveLength(1));
      captured.onExit?.({ code: 0, signal: null });
      await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
      expect(seen.filter(event => event.type === 'tool_use' || event.type === 'done').map(event => event.data))
        .toMatchObject([
          { toolName: 'update_plan', input: { plan } },
          { toolName: 'pi:update_plan', toolUseId: 'extension' },
          { toolName: 'update_plan', input: { plan: [] } },
          { status: 'cancelled' },
        ]);
    } finally { await handle.close(); }
  });

  it.each([{ code: 0, stopped: false }, { code: 1, stopped: false }, { code: 0, stopped: true }, { code: 1, stopped: true }])('settles Pi exit $code after Stop=$stopped without replay', async ({ code, stopped }) => {
    const deps = buildDeps();
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({ sessionId: 'exit-caller', workingDir: cwd, model: 'm' });
    const session = new Session({ id: 'exit-caller', agentKind: 'pi', workDir: cwd,
      handle, capabilities: agent.capabilities, logger: deps.logger, turnStallMs: 0 });
    const seen: import('../../../types/events.js').AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));
    await session.send('perform work');
    captured.onEvent?.({ type: 'agent_start' });
    if (stopped) await session.abort();
    captured.onExit?.({ code, signal: null });
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(seen.filter((event) => event.type === 'error')).toEqual(stopped ? [] : [
      expect.objectContaining({ data: expect.objectContaining({ isTerminal: true }) }),
    ]);
    expect(seen.filter((event) => event.type === 'done')).toEqual(stopped ? [
      expect.objectContaining({ data: expect.objectContaining({ status: 'cancelled',
        usage: expect.objectContaining({ receipts: [], settlementId: expect.any(String) }),
      }) }),
    ] : []);
    expect(captured.requests.filter((request) => request.type === 'prompt')).toHaveLength(1);
    await handle.close();
  });

  it.each([0, 1])('preserves a delivered successful reply when Pi subsequently exits with %s', async (code) => {
    const deps = buildDeps();
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({ sessionId: 'success-before-exit', workingDir: cwd, model: 'm' });
    const session = new Session({ id: 'success-before-exit', agentKind: 'pi', workDir: cwd,
      handle, capabilities: agent.capabilities, logger: deps.logger, turnStallMs: 0 });
    const seen: import('../../../types/events.js').AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));
    await session.send('perform work');
    captured.onEvent?.({ type: 'agent_start' });
    captured.onEvent?.({ type: 'message_end', message: { role: 'assistant',
      content: [{ type: 'text', text: 'Work finished.' }], stopReason: 'stop' } });
    captured.onEvent?.({ type: 'agent_settled' });
    await vi.waitFor(() => expect(seen.some((event) => event.type === 'done')).toBe(true));
    captured.onExit?.({ code, signal: null });
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(seen.filter((event) => event.type === 'error')).toEqual([]);
    expect(seen.filter((event) => event.type === 'done')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ status: 'completed', result: 'Work finished.' }) }),
    ]);
    expect(captured.requests.filter((request) => request.type === 'prompt')).toHaveLength(1);
    await handle.close();
  });

  it.each([['desktop', 'new-root-tasks'], ['tool', 'new-root-tasks'], ['desktop', 'new-pi-processes'], ['tool', 'new-pi-processes']] as const)('updates core and preserves the %s caller with %s activation', async (origin, activation) => {
    const deps = buildDeps();
    deps.mutatePiManagedPackage = vi.fn(async () => ({ kind: 'self', nativeSucceeded: true,
      beforeVersion: '0.84.4', afterVersion: '0.85.1', versionVerified: true, activeTasksPreserved: true, activation }));
    deps.onPiManagedPackageMutationSettled = vi.fn();
    const handle = await new PiAgent(deps).startSession({ sessionId: 'core-' + origin, workingDir: cwd, model: 'm', permissionMode: 'bypassPermissions' });
    const resolver = vi.fn();
    handle.setInteractionResolver?.(resolver);
    try {
      if (origin === 'desktop') {
        await handle.send({ type: 'user', content: 'pi update' }, desktopCommandOptions('pi update'));
        expect(captured.requests.find(request => request.type === 'prompt')?.message).toContain('0.85.1');
        expect(captured.requests.find(request => request.type === 'prompt')?.message).toContain('new-root-tasks');
        expect(captured.requests.find(request => request.type === 'prompt')?.message).toContain('their subagents retain the binary path');
      } else {
        captured.onEvent?.({ type: 'extension_ui_request', id: 'core-tool', method: 'input',
          title: 'cindy:pi-package', placeholder: JSON.stringify({ args: ['update'], token: captured.env.CINDY_PI_PACKAGE_MANAGEMENT }) });
        expect(JSON.parse(String((await waitForResponse('core-tool')).value))).toMatchObject({ ok: true, result: { afterVersion: '0.85.1', activation: 'new-root-tasks' } });
      }
      expect(deps.mutatePiManagedPackage).toHaveBeenCalledWith({ action: 'command', command: { kind: 'self', force: false }, authorization: origin === 'desktop' ? 'local-desktop-command' : 'confirmed-tool-call' });
      expect(deps.onPiManagedPackageMutationSettled).not.toHaveBeenCalled();
      expect(captured.closed).toBe(false);
      expect(resolver).not.toHaveBeenCalled();
    } finally { await handle.close(); }
  });

  it.each(['desktop', 'tool'] as const)('keeps long list receipts parseable and explicit for the %s caller', async origin => {
    const packages = Array.from({ length: 150 }, (_, i) => ({ source: `npm:package-${i}-` + 'x'.repeat(80), filtered: i % 2 === 0 }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = vi.fn(async () => ({ kind: 'list', nativeSucceeded: true, output: JSON.stringify(packages) }));
    const handle = await new PiAgent(deps).startSession({ sessionId: 'list-' + origin, workingDir: cwd, model: 'm', permissionMode: 'bypassPermissions' });
    try {
      let receipt;
      if (origin === 'desktop') {
        await handle.send({ type: 'user', content: 'pi list' }, desktopCommandOptions('pi list'));
        const message = String(captured.requests.find(request => request.type === 'prompt')?.message ?? '');
        receipt = JSON.parse(message.split('\n')[0].replace('[Cindy Pi command receipt] ', ''));
      } else {
        captured.onEvent?.({ type: 'extension_ui_request', id: 'long-list', method: 'input',
          title: 'cindy:pi-package', placeholder: JSON.stringify({ args: ['list'], token: captured.env.CINDY_PI_PACKAGE_MANAGEMENT }) });
        receipt = JSON.parse(String((await waitForResponse('long-list')).value));
      }
      const result = receipt.result;
      const entries = JSON.parse(result.output);
      expect(entries.length).toBeGreaterThan(0);
      expect(entries).toEqual(packages.slice(0, entries.length));
      expect(result.output.length).toBeLessThanOrEqual(6000);
      expect(result).toMatchObject({ outputTruncated: true, totalPackages: packages.length,
        omittedPackages: packages.length - entries.length, detailsOmitted: 'receipt-size-limit' });
    } finally { await handle.close(); }
  });

  it.each(['desktop', 'tool'] as const)('delivers partial Host-update failure to the %s caller without retiring it', async origin => {
    const deps = buildDeps();
    const details = { phase: 'host-binary-update', hostStage: 'download', packagesUpdated: true,
      recovery: 'check-host-update-and-retry-core' } as const;
    deps.mutatePiManagedPackage = vi.fn(async () => { throw new PiManagedPackageMutationFailedError(true, 'source-unavailable', details); });
    deps.onPiManagedPackageMutationSettled = vi.fn();
    const handle = await new PiAgent(deps).startSession({ sessionId: 'partial-' + origin, workingDir: cwd, model: 'm', permissionMode: 'bypassPermissions' });
    try {
      if (origin === 'desktop') {
        await handle.send({ type: 'user', content: 'pi update --all' }, desktopCommandOptions('pi update --all'));
        const receipt = captured.requests.find(request => request.type === 'prompt')?.message;
        expect(receipt).toContain('Pi packages updated successfully');
        expect(receipt).toContain('host-binary-update');
        expect(receipt).toContain('pi update --self');
      } else {
        captured.onEvent?.({ type: 'extension_ui_request', id: 'partial-tool', method: 'input',
          title: 'cindy:pi-package', placeholder: JSON.stringify({ args: ['update', '--all'], token: captured.env.CINDY_PI_PACKAGE_MANAGEMENT }) });
        expect(JSON.parse(String((await waitForResponse('partial-tool')).value))).toMatchObject({ ok: false,
          mayHaveChangedState: true, commandFailure: details });
      }
      expect(deps.onPiManagedPackageMutationSettled).not.toHaveBeenCalled();
      expect(captured.closed).toBe(false);
    } finally { await handle.close(); }
  });

  it.each(['desktop', 'tool'] as const)('tells the %s caller a Pi core update is unavailable, without a retry', async origin => {
    const deps = buildDeps();
    const details = { phase: 'host-binary-update', hostStage: 'unsupported', packagesUpdated: false,
      recovery: 'check-host-update-and-retry-core' } as const;
    deps.mutatePiManagedPackage = vi.fn(async () => { throw new PiManagedPackageMutationFailedError(false, 'native-command-failed', details); });
    const handle = await new PiAgent(deps).startSession({ sessionId: 'unsupported-' + origin, workingDir: cwd, model: 'm', permissionMode: 'bypassPermissions' });
    try {
      let receipt;
      if (origin === 'desktop') {
        await handle.send({ type: 'user', content: 'pi update --self' }, desktopCommandOptions('pi update --self'));
        const message = String(captured.requests.find(request => request.type === 'prompt')?.message ?? '');
        receipt = JSON.parse(message.split('\n')[0].replace('[Cindy Pi command receipt] ', ''));
      } else {
        captured.onEvent?.({ type: 'extension_ui_request', id: 'unsupported-tool', method: 'input',
          title: 'cindy:pi-package', placeholder: JSON.stringify({ args: ['update', '--self'], token: captured.env.CINDY_PI_PACKAGE_MANAGEMENT }) });
        receipt = JSON.parse(String((await waitForResponse('unsupported-tool')).value));
      }
      const error = String(receipt.error ?? receipt.result?.error);
      expect(error).toBe('Updating the Pi core is not available here yet; package install, update and remove still work.');
      expect(error).not.toMatch(/retry/i);
      expect(receipt.commandFailure ?? receipt.result?.commandFailure).toMatchObject({ hostStage: 'unsupported' });
    } finally { await handle.close(); }
  });

  it('accepts the known host update stages, including unsupported, and drops unknown ones', () => {
    const base = { phase: 'host-binary-update', packagesUpdated: false, recovery: 'check-host-update-and-retry-core' };
    expect(projectPiManagedCommandFailure({ ...base, hostStage: 'unsupported' })).toEqual({ ...base, hostStage: 'unsupported' });
    expect(projectPiManagedCommandFailure({ ...base, hostStage: 'download' })).toEqual({ ...base, hostStage: 'download' });
    expect(projectPiManagedCommandFailure({ ...base, hostStage: 'not-a-stage' })).toEqual(base);
  });

  it.each([['ask', 'send', '--self'], ['auto', 'send', '--all'], ['ask', 'steer', '--self'], ['auto', 'steer', '--all']] as const)('routes exact IM updates through channel confirmation in %s/%s/%s', async (permissionMode, method, target) => {
    const deps = buildDeps(vi.fn(async () => ({ verdict: 'allow' as const })));
    deps.mutatePiManagedPackage = vi.fn(async () => ({ kind: 'self', nativeSucceeded: true }));
    const handle = await new PiAgent(deps).startSession({ sessionId: 'exact-im-' + permissionMode, workingDir: cwd, model: 'm', permissionMode });
    const forceConfirmToolCall = vi.fn(() => true);
    const resolver = vi.fn(async () => ({ kind: 'permission' as const, behavior: 'deny' as const }));
    handle.setInteractionResolver?.(resolver);
    try {
      await handle[method]({ type: 'user', content: `pi update ${target}` }, {
        [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'im', channel: 'telegram' }, rawChannelText: `pi update ${target}` },
        turnPermissionPolicy: { origin: { kind: 'im', channel: 'telegram' }, confirmationSurface: 'channel', forceConfirmToolCall },
      });
      expect(deps.mutatePiManagedPackage).not.toHaveBeenCalled();
      expect(forceConfirmToolCall).toHaveBeenCalledWith('cindy_pi_command', { args: ['update', target] });
      captured.onEvent?.({ type: 'extension_ui_request', id: 'exact-im-tool', method: 'input',
        title: 'cindy:pi-package', placeholder: JSON.stringify({ args: ['update', target], token: captured.env.CINDY_PI_PACKAGE_MANAGEMENT }) });
      expect(JSON.parse(String((await waitForResponse('exact-im-tool')).value))).toMatchObject({ ok: false });
      expect(resolver).toHaveBeenCalled();
      expect(deps.mutatePiManagedPackage).not.toHaveBeenCalled();
    } finally { await handle.close(); }
  });

  it('retains channel-required confirmation for a core command even when Auto allows it', async () => {
    const deps = buildDeps(vi.fn(async () => ({ verdict: 'allow' as const })));
    deps.mutatePiManagedPackage = vi.fn();
    const handle = await new PiAgent(deps).startSession({ sessionId: 'core-policy', workingDir: cwd, model: 'm', permissionMode: 'auto' });
    const resolver = vi.fn(async () => ({ kind: 'permission' as const, behavior: 'deny' as const }));
    handle.setInteractionResolver?.(resolver);
    try {
      await handle.send({ type: 'user', content: 'Update Pi.' }, {
        turnPermissionPolicy: { origin: { kind: 'im', channel: 'telegram' }, confirmationSurface: 'channel', forceConfirmToolCall: () => true },
      });
      captured.onEvent?.({ type: 'extension_ui_request', id: 'core-policy-tool', method: 'input',
        title: 'cindy:pi-package', placeholder: JSON.stringify({ args: ['update'], token: captured.env.CINDY_PI_PACKAGE_MANAGEMENT }) });
      expect(JSON.parse(String((await waitForResponse('core-policy-tool')).value))).toMatchObject({ ok: false });
      expect(resolver).toHaveBeenCalled();
      expect(deps.mutatePiManagedPackage).not.toHaveBeenCalled();
    } finally { await handle.close(); }
  });

  it('publishes a durable tool receipt before retiring the successful caller', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({
      changed: true,
      affectedPackage: { source: 'npm:context-mode', enabled: true },
    }));
    const deps = buildDeps();
    let handle!: Awaited<ReturnType<PiAgent['startSession']>>;
    const onPiManagedPackageMutationSettled = vi.fn(async (_callerSessionId, publishOutcome) => {
      publishOutcome({ runtimeConvergence: 'complete' });
      await handle.close();
    });
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    deps.onPiManagedPackageMutationSettled = onPiManagedPackageMutationSettled;
    deps.getPiExtensionUiStrings = () => ({
      confirm: 'Confirm',
      cancel: 'Cancel',
      mutationFailed: 'Pi extension operation failed.',
      mutationSuccess: {
        install: 'Pi extension installed and enabled. Start a new Pi task to use it.',
        update: 'Pi extension updated. Start a new Pi task to use it.',
        remove: 'Pi extension removed.',
      },
    });
    handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-session',
      workingDir: cwd,
      model: 'm',
    });
    const events = handle.events()[Symbol.asyncIterator]();
    try {
      handle.setInteractionResolver?.(
        vi.fn(async () => ({
          kind: 'permission',
          behavior: 'allow',
        })) as never,
      );
      expect(captured.env.CINDY_PI_PACKAGE_MANAGEMENT).toMatch(/^[A-Za-z0-9_-]{40,}$/);
      fireManagedPackageRequest('pkg-1', 'install', ' npm:context-mode ');
      const response = await waitForResponse('pkg-1');
      expect(mutatePiManagedPackage).toHaveBeenCalledWith({
        action: 'install',
        source: 'npm:context-mode',
        authorization: 'confirmed-tool-call',
      });
      expect(JSON.parse(String(response.value))).toMatchObject({
        ok: true,
        result: {
          changed: true,
          affectedPackage: { source: 'npm:context-mode', enabled: true },
        },
      });
      await vi.waitFor(() => expect(onPiManagedPackageMutationSettled).toHaveBeenCalledOnce());
      let visibleReceipt = '';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const event = await events.next();
        if (event.done) break;
        const data = event.value.data as { text?: unknown };
        if (event.value.type === 'text' && typeof data?.text === 'string' && data.text.includes('Pi extension installed')) {
          visibleReceipt = data.text;
          break;
        }
      }
      expect(visibleReceipt).toContain('Start a new Pi task to use it.');
      expect(visibleReceipt).toContain('"ok":true');
    } finally {
      await handle.close();
    }
  });

  it('publishes sibling partial recovery before retiring the approved-tool caller', async () => {
    const deps = buildDeps();
    deps.mutatePiManagedPackage = vi.fn(async () => ({
      changed: true,
      affectedPackage: { source: 'npm:context-mode', enabled: true },
    }));
    let handle!: Awaited<ReturnType<PiAgent['startSession']>>;
    deps.onPiManagedPackageMutationSettled = vi.fn(async (callerSessionId, publishOutcome) => {
      expect(callerSessionId).toBe('managed-package-tool-partial-session');
      publishOutcome({
        runtimeConvergence: 'partial',
        recoveryAction: 'restart-cindy-to-refresh-packages',
      });
      await handle.close();
    });
    handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-tool-partial-session',
      workingDir: cwd,
      model: 'm',
    });
    const events: Array<Record<string, unknown>> = [];
    void (async () => {
      for await (const event of handle.events()) events.push(event as unknown as Record<string, unknown>);
    })();
    try {
      handle.setInteractionResolver?.(
        vi.fn(async () => ({ kind: 'permission', behavior: 'allow' })) as never,
      );
      fireManagedPackageRequest('pkg-partial', 'install', 'npm:context-mode');
      const response = await waitForResponse('pkg-partial');
      expect(JSON.parse(String(response.value))).toMatchObject({
        ok: true,
        result: { changed: true, affectedPackage: { enabled: true } },
      });
      await vi.waitFor(() => expect(events.some((event) => (
        event.type === 'text'
        && String((event.data as { text?: string }).text).includes('"runtimeConvergence":"partial"')
      ))).toBe(true));
      const published = JSON.stringify({ response, events });
      expect(published).toContain('restart-cindy-to-refresh-packages');
      await vi.waitFor(() => expect(captured.closed).toBe(true));
    } finally {
      await handle.close();
    }
  });

  it.each([
    [
      'credentials',
      'https://user:credential-secret@example.com/pkg.git',
      'https://example.com/pkg.git',
      'credential-secret',
    ],
    [
      'apostrophe credentials',
      "https://us'er:sec'ret@example.com/pkg.git",
      'https://example.com/pkg.git',
      "'er:sec'ret@example.com/pkg.git",
    ],
    [
      'embedded credentials',
      'https://u1:embedded-secret@one.example/a","https://u2:embedded-secret@two.example/b',
      'https://one.example/a%22,%22https://two.example/b',
      'embedded-secret',
    ],
    [
      'query',
      'https://example.com/pkg.git?token=query-secret',
      'https://example.com/pkg.git',
      'query-secret',
    ],
    [
      'fragment',
      'https://example.com/pkg.git#fragment-secret',
      'https://example.com/pkg.git',
      'fragment-secret',
    ],
    ['normal', 'npm:context-mode', 'npm:context-mode', 'never-present-secret'],
  ])('redacts %s from tool responses and durable host receipts', async (
    kind,
    source,
    publicSource,
    secret,
  ) => {
    const deps = buildDeps();
    deps.mutatePiManagedPackage = vi.fn(async () => ({
      changed: true,
      affectedPackage: {
        source: '/Users/example/private/package-root',
        name: '/Users/example/private/package-name',
        enabled: true,
        resources: [{
          kind: 'extension',
          name: '/Users/example/private/extension.ts',
          compatibility: 'supported',
        }],
        runtimeRequirements: [{
          packageName: 'https://user:runtime-secret@example.com/runtime',
          range: source,
          currentVersion: '/Users/example/private/version',
          compatible: true,
        }],
      },
    }));
    deps.getPiExtensionUiStrings = () => ({
      confirm: 'Confirm',
      cancel: 'Cancel',
      mutationFailed: 'Failed',
      mutationSuccess: { install: 'Installed', update: 'Updated', remove: 'Removed' },
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: `managed-package-redacted-${kind}`,
      workingDir: cwd,
      model: 'm',
    });
    const events = handle.events()[Symbol.asyncIterator]();
    try {
      handle.setInteractionResolver?.(
        vi.fn(async () => ({ kind: 'permission', behavior: 'allow' })) as never,
      );
      fireManagedPackageRequest(`pkg-redacted-${kind}`, 'install', source);
      const response = await waitForResponse(`pkg-redacted-${kind}`);
      const responseValue = String(response.value);
      expect(JSON.parse(responseValue)).toMatchObject({
        ok: true,
        result: { affectedPackage: { source: publicSource, enabled: true } },
      });

      let visibleReceipt = '';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const event = await events.next();
        if (event.done) break;
        const data = event.value.data as { text?: unknown };
        if (event.value.type === 'text' && typeof data?.text === 'string' && data.text.includes('Installed')) {
          visibleReceipt = data.text;
          break;
        }
      }
      const published = `${responseValue}\n${visibleReceipt}`;
      expect(published).not.toContain(secret);
      expect(published).not.toContain('runtime-secret');
      expect(published).not.toContain('/Users/example/private');
      expect(published).toContain(publicSource);
    } finally {
      await handle.close();
    }
  });

  it.each([
    ['spawn', "spawn /Users/example/private/pi ENOENT"],
    ['filesystem', "EACCES: open '/Users/example/Library/Application Support/Cindy/pi-package-home/state'"],
    ['inspection', "failed to inspect /private/tmp/secret-package/package.json"],
    ['Pi CLI', "npm ERR! raw stderr from /private/tmp/pi-package-home"],
  ])('keeps raw %s failures out of extension tool responses', async (kind, rawError) => {
    const warn = vi.fn();
    const deps = buildDeps();
    deps.logger = { ...noopLogger, warn };
    deps.getPiExtensionUiStrings = () => ({
      confirm: '确认',
      cancel: '取消',
      mutationFailed: 'Pi 扩展操作失败。',
      mutationSuccess: {
        install: 'Pi 扩展已安装。',
        update: 'Pi 扩展已更新。',
        remove: 'Pi 扩展已卸载。',
      },
    });
    deps.mutatePiManagedPackage = vi.fn(async () => {
      throw new Error(rawError);
    });
    const sessionId = `managed-package-tool-${kind.toLowerCase().replace(/\s+/g, '-')}-failure-session`;
    const handle = await new PiAgent(deps).startSession({
      sessionId,
      workingDir: cwd,
      model: 'm',
    });
    try {
      handle.setInteractionResolver?.(
        vi.fn(async () => ({
          kind: 'permission',
          behavior: 'allow',
        })) as never,
      );
      fireManagedPackageRequest(`pkg-${kind}`, 'install', 'npm:context-mode');

      const response = await waitForResponse(`pkg-${kind}`);
      expect(JSON.parse(String(response.value))).toEqual({
        ok: false,
        error: 'Pi 扩展操作失败。',
      });
      expect(String(response.value)).not.toContain(rawError);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(rawError);
      expect(warn).toHaveBeenCalledWith('pi extension mutation failed', {
        action: 'install',
        sessionId,
      });
    } finally {
      await handle.close();
    }
  });

  it.each(['failed', 'timed-out', 'unknown', 'cancelled', 'analysis-unavailable'] as const)(
    'preserves the %s result through the real package tool handler', async (outcome) => {
      const deps = buildDeps();
      deps.mutatePiManagedPackage = vi.fn(async () => {
        if (outcome === 'analysis-unavailable') return {
          changed: true, projectionUnavailable: true,
          diagnostics: [{ phase: 'cindy-analysis', outcome: 'failed', exitCode: 2,
            reason: 'build-failed', recovery: 'check-build-dependencies', stderr: 'fake-private-output' }],
        };
        if (outcome === 'cancelled') throw new PiManagedPackageMutationCancelledError();
        throw new PiManagedPackageMutationFailedError(true, 'native-command-failed', {
          phase: 'native-command', outcome, exitCode: outcome === 'failed' ? 128 : null,
          reason: 'unknown', recovery: 'inspect-state-before-retry',
        });
      });
      const handle = await new PiAgent(deps).startSession({ sessionId: `diagnostic-${outcome}`, workingDir: cwd, model: 'm' });
      try {
        handle.setInteractionResolver?.(vi.fn(async () => ({ kind: 'permission', behavior: 'allow' })) as never);
        fireManagedPackageRequest(`diagnostic-${outcome}`, 'install', 'npm:sample');
        const response = await waitForResponse(`diagnostic-${outcome}`);
        const result = JSON.parse(String(response.value));
        if (outcome === 'analysis-unavailable') {
          expect(result).toMatchObject({ ok: true, result: {
            changed: true, projectionUnavailable: true,
            diagnostics: [{ phase: 'cindy-analysis', exitCode: 2, recovery: 'check-build-dependencies' }],
          } });
          expect(String(response.value)).not.toContain('fake-private-output');
        } else if (outcome === 'cancelled') {
          expect(result).toMatchObject({ ok: false, cancelled: true });
          expect(result).not.toHaveProperty('diagnostic');
        } else {
          expect(result).toMatchObject({ ok: false, mayHaveChangedState: true, diagnostic: { outcome } });
        }
      } finally {
        await handle.close();
      }
    },
  );

  it('fails closed when managed extension confirmation is denied or the callback fails', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-confirm-failure-session',
      workingDir: cwd,
      model: 'm',
      permissionMode: 'ask',
    });
    try {
      const deny = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
      handle.setInteractionResolver?.(deny as never);
      fireManagedPackageRequest('pkg-denied', 'install', 'npm:denied');
      expect(JSON.parse(String((await waitForResponse('pkg-denied')).value))).toEqual({
        ok: false, error: 'User denied this tool call via Cindy.',
      });

      const fail = vi.fn(async () => {
        throw new Error('confirmation unavailable');
      });
      handle.setInteractionResolver?.(fail as never);
      fireManagedPackageRequest('pkg-failed', 'update', 'npm:failed');
      expect(JSON.parse(String((await waitForResponse('pkg-failed')).value))).toEqual({
        ok: false, error: 'Cindy could not approve this tool call: Approval was cancelled or could not be completed.',
      });

      expect(deny).toHaveBeenCalledOnce();
      expect(fail).toHaveBeenCalledOnce();
      expect(mutatePiManagedPackage).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it('applies Full Access to a pending Pi command through the ordinary permission switch', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-permission-switch-session',
      workingDir: cwd,
      model: 'm',
    });
    try {
      let resolverStarted!: () => void;
      let releaseDenial!: (value: { kind: 'permission'; behavior: 'deny'; reason: string }) => void;
      const started = new Promise<void>((resolve) => {
        resolverStarted = resolve;
      });
      handle.setInteractionResolver?.(
        vi.fn(async () => {
          resolverStarted();
          return new Promise<{ kind: 'permission'; behavior: 'deny'; reason: string }>((resolve) => { releaseDenial = resolve; });
        }) as never,
      );
      fireManagedPackageRequest('pkg-switch', 'install', 'npm:switch');
      await started;
      await handle.setPermissionMode?.('bypassPermissions');
      releaseDenial({ kind: 'permission', behavior: 'deny', reason: 'User denied' });
      expect(JSON.parse(String((await waitForResponse('pkg-switch')).value))).toEqual({
        ok: true, result: { changed: true },
      });
      expect(mutatePiManagedPackage).toHaveBeenCalledOnce();
    } finally {
      await handle.close();
    }
  });

  it('stamps Pi notifications before delayed delivery so clear can reject old notices', async () => {
    const handle = await start();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const events: Array<Record<string, unknown>> = [];
    void (async () => {
      for await (const event of handle.events()) {
        events.push(event as unknown as Record<string, unknown>);
      }
    })();
    try {
      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'context-mode-stats',
        method: 'notify',
        message: '## context-mode stats (Pi)\n\n- Events captured: 0',
        notifyType: 'info',
      });
      clock.mockReturnValue(2000);
      await flush();
      expect(events).toContainEqual({
        type: 'text',
        data: {
          text: '## context-mode stats (Pi)\n\n- Events captured: 0',
          isFinal: true,
        },
        source: 'pi',
        standaloneText: true,
        turnScope: 'background',
        backgroundTurnStartedAt: 1000,
      });
      expect(captured.sent.find((message) => message.id === 'context-mode-stats')).toBeUndefined();
    } finally {
      clock.mockRestore();
      await handle.close();
    }
  });

  it('adapts Pi extension dialogs onto Cindy question cards', async () => {
    const deps = buildDeps();
    deps.getPiExtensionUiStrings = () => ({
      confirm: '確認',
      cancel: 'キャンセル',
      mutationFailed: '失敗しました',
      mutationSuccess: {
        install: 'インストールしました',
        update: '更新しました',
        remove: '削除しました',
      },
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'localized-extension-dialog-session',
      workingDir: cwd,
      model: 'm',
    });
    const dialogs = new Map<string, AskUserQuestionItem>();
    handle.setInteractionResolver(async (request) => {
      if (request.kind !== 'ask_user_question') {
        throw new Error(`unexpected interaction ${request.kind}`);
      }
      const question = request.questions[0]?.question ?? '';
      dialogs.set(request.requestId, request.questions[0]);
      const answer = question.includes('Pick')
        ? 'Beta'
        : question.includes('Confirm')
          ? '確認'
          : question.includes('Edit')
            ? 'updated\ntext'
            : 'typed value';
      return { kind: 'ask_user_question', answers: { [question]: answer } };
    });
    try {
      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'select-1',
        method: 'select',
        title: 'Pick one',
        options: ['Alpha', 'Beta'],
      });
      expect(await waitForResponse('select-1')).toMatchObject({
        value: 'Beta',
      });

      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'confirm-1',
        method: 'confirm',
        title: 'Confirm action',
        message: 'Proceed?',
      });
      expect(await waitForResponse('confirm-1')).toMatchObject({
        confirmed: true,
      });
      expect(dialogs.get('confirm-1')).toMatchObject({
        options: [{ label: '確認' }, { label: 'キャンセル' }],
        answerConstraints: { required: false, choices: ['確認', 'キャンセル'] },
      });

      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'input-1',
        method: 'input',
        title: 'Enter value',
        placeholder: 'name',
      });
      expect(await waitForResponse('input-1')).toMatchObject({
        value: 'typed value',
      });

      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'editor-1',
        method: 'editor',
        title: 'Edit text',
        prefill: 'draft',
      });
      expect(await waitForResponse('editor-1')).toMatchObject({
        value: 'updated\ntext',
      });
    } finally {
      await handle.close();
    }
  });

  it('allows a supplement only on the built-in question tool’s own select', async () => {
    const handle = await start();
    const title = 'Travel';
    const options = ['Train', 'Bus'];
    const combined = JSON.stringify(['Train', 'Window seat']);
    const resolve = vi.fn(async (request: InteractionRequest): Promise<InteractionDecision> => ({
      kind: 'ask_user_question', answers: { [title]: request.requestId === 'built-in' ? combined : 'Bus' },
    }));
    handle.setInteractionResolver(resolve);
    const mark = (statusText: string) => captured.onEvent!({
      type: 'extension_ui_request', method: 'setStatus', statusKey: 'cindy:question-select', statusText,
    });
    const select = (id: string) => {
      captured.onEvent!({ type: 'extension_ui_request', id, method: 'select', title, options });
      return waitForResponse(id);
    };
    try {
      captured.onEvent!({ type: 'agent_start' });
      captured.onEvent!({ type: 'tool_execution_start', toolName: 'ask_user_question', toolCallId: 'travel' });
      mark('travel');
      expect(await select('built-in')).toEqual({ type: 'extension_ui_response', id: 'built-in', value: combined });
      await select('extension');
      mark('unrelated');
      await select('unknown');
      mark('travel');
      captured.onEvent!({ type: 'tool_execution_end', toolName: 'ask_user_question', toolCallId: 'travel' });
      await select('expired');
      const question = { question: title, header: title, options: options.map(label => ({ label })) };
      const constrained = { ...question, answerConstraints: { required: false } };
      expect(resolve.mock.calls.map(([request]) => request.kind === 'ask_user_question' && request.questions[0]))
        .toEqual([question, constrained, constrained, constrained]);
    } finally {
      await handle.close();
    }
  });

  it.each([
    ['selected label', 'Blue (Recommended)'],
    ['custom text resembling a combined answer', '["Blue (Recommended)","note"]'],
    ['dismissal', undefined],
  ] as const)('requests a single optional value for extension select and responds once on %s', async (_, answer) => {
    const handle = await start();
    const id = 'extension-select';
    const title = 'Pick a color';
    const options = ['Red', 'Blue (Recommended)'];
    const answers: Record<string, string> = {};
    if (answer !== undefined) answers[title] = answer;
    const resolve = vi.fn(async (): Promise<InteractionDecision> => ({ kind: 'ask_user_question', answers }));
    handle.setInteractionResolver(resolve);
    try {
      captured.onEvent!({ type: 'extension_ui_request', id, method: 'select', title, options });
      await waitForResponse(id);
      expect(resolve).toHaveBeenCalledExactlyOnceWith({
        kind: 'ask_user_question',
        requestId: id,
        questions: [{
          question: title,
          header: title,
          options: options.map(label => ({ label })),
          answerConstraints: { required: false },
        }],
      });
      expect(captured.sent.filter(message => message.id === id)).toEqual([{
        type: 'extension_ui_response', id, ...(answer === undefined ? { cancelled: true } : { value: answer }),
      }]);
    } finally {
      await handle.close();
    }
  });

  it('only confirms an explicit, final Pi dialog choice', async () => {
    const handle = await start();
    const decisions: Record<string, Omit<Extract<InteractionDecision, { kind: 'ask_user_question' }>, 'kind'>> = {
      cancel: { answers: { Proceed: '✕' } },
      missing: { answers: {} },
      empty: { answers: { Proceed: '' } },
      note: { answers: { Proceed: '✓ later' } },
      combined: { answers: { Proceed: JSON.stringify(['✓', 'note']) } },
      conflicting: { answers: { Proceed: JSON.stringify(['✕', '✓']) } },
      dismissed: { answers: { Proceed: '✓' }, dismissed: true },
      skipped: { answers: { Proceed: '✓' }, skippedKeys: ['Proceed'] },
      draft: { answers: { Proceed: '✓' }, inProgress: true },
      confirm: { answers: { Proceed: '✓' } },
    };
    handle.setInteractionResolver(async (request) => {
      if (request.kind !== 'ask_user_question') throw new Error(`unexpected interaction ${request.kind}`);
      return { kind: 'ask_user_question', ...decisions[request.requestId] };
    });
    try {
      for (const id of Object.keys(decisions)) {
        captured.onEvent!({ type: 'extension_ui_request', id, method: 'confirm', title: 'Proceed' });
        expect(await waitForResponse(id)).toEqual({ type: 'extension_ui_response', id, confirmed: id === 'confirm' });
      }
    } finally {
      await handle.close();
    }
  });

  it('passes a typed custom answer for a select dialog through and keeps an empty answer as cancel (#4273)', async () => {
    const handle = await start();
    const answers: Record<string, string> = {
      'Pick a color': 'teal',
      'Pick a size': '',
    };
    handle.setInteractionResolver(async (request) => {
      if (request.kind !== 'ask_user_question') throw new Error(`unexpected interaction ${request.kind}`);
      const question = request.questions[0]?.question ?? '';
      expect(request.questions[0]?.options).toEqual([{ label: 'Red' }, { label: 'Blue' }]);
      return { kind: 'ask_user_question', answers: { [question]: answers[question] ?? '' } };
    });
    try {
      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'select-custom',
        method: 'select',
        title: 'Pick a color',
        options: ['Red', 'Blue'],
      });
      expect(await waitForResponse('select-custom')).toEqual({
        type: 'extension_ui_response',
        id: 'select-custom',
        value: 'teal',
      });

      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'select-empty',
        method: 'select',
        title: 'Pick a size',
        options: ['Red', 'Blue'],
      });
      expect(await waitForResponse('select-empty')).toEqual({
        type: 'extension_ui_response',
        id: 'select-empty',
        cancelled: true,
      });
    } finally {
      await handle.close();
    }
  });

  it('filters unsupported extension UI across runtimes while preserving real notifications', async () => {
    const methods = [
      'setStatus', 'setWidget', 'setTitle', 'set_editor_text',
      'setWorkingMessage', 'setWorkingVisible', 'setWorkingIndicator',
      'setHiddenThinkingLabel', 'setFooter', 'setHeader', 'setToolsExpanded',
      'getToolsExpanded', 'setEditorText', 'getEditorText', 'pasteToEditor',
      'setEditorComponent', 'getEditorComponent', 'addAutocompleteProvider',
      'custom', 'getAllThemes', 'getTheme', 'setTheme', 'theme',
      'onTerminalInput', 'registerShortcut', 'registerFlag',
      'registerMessageRenderer', 'registerMarkdownTransformer', 'registerEntryRenderer',
      'future_display_feature', '__proto__', 'constructor',
    ];
    for (let run = 0; run < 2; run += 1) {
      const handle = await start();
      const events: Array<Record<string, unknown>> = [];
      const resolver = vi.fn();
      handle.setInteractionResolver(resolver);
      void (async () => {
        for await (const event of handle.events()) events.push(event as unknown as Record<string, unknown>);
      })();
      try {
        const sentBefore = captured.sent.length;
        for (const method of methods) {
          for (let repeat = 0; repeat < 2; repeat += 1) {
            captured.onEvent!({
              type: 'extension_ui_request', id: `${run}-${method}-${repeat}`, method,
              statusText: 'background status', widgetLines: ['background widget'], text: 'editor text',
            });
          }
        }
        captured.onEvent!({
          type: 'extension_ui_request', id: `notify-${run}`, method: 'notify', message: 'Extension command result',
        });
        await flush();
        expect(resolver).not.toHaveBeenCalled();
        expect(captured.sent).toHaveLength(sentBefore);
        expect(events.filter((event) => event.type === 'text')).toEqual([
          { type: 'text', data: { text: 'Extension command result', isFinal: true }, source: 'pi', standaloneText: true, turnScope: 'background', backgroundTurnStartedAt: expect.any(Number) },
        ]);
      } finally {
        await handle.close();
      }
    }
  });

  it('settles timed extension dialogs silently so the extension does not hang', async () => {
    const handle = await start();
    const events: Array<Record<string, unknown>> = [];
    const resolver = vi.fn();
    handle.setInteractionResolver(resolver);
    void (async () => {
      for await (const event of handle.events()) events.push(event as unknown as Record<string, unknown>);
    })();
    try {
      for (const method of ['select', 'confirm', 'input', 'editor']) {
        captured.onEvent!({
          type: 'extension_ui_request', id: `timed-${method}`, method,
          title: 'Pick quickly', options: ['A', 'B'], timeout: 1_000,
        });
        expect(await waitForResponse(`timed-${method}`)).toMatchObject({ cancelled: true });
      }
      await flush();
      expect(resolver).not.toHaveBeenCalled();
      expect(events.filter((event) => event.type === 'text')).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  it('queries the native tool catalog only on demand through the existing bridge', async () => {
    const handle = await start();
    try {
      expect(captured.sent.some(message => typeof message.value === 'string' && message.value.includes('tool-catalog'))).toBe(false);
      captured.requests = [];
      expect(captured.requests).toHaveLength(0);
      expect(await handle.callNativeToolCatalog!('setActiveTools', [['read']]))
        .toEqual({ method: 'setActiveTools', args: [['read']] });
      expect(captured.requests.map(request => request.type)).toEqual(['get_commands', 'prompt']);
      const payload = captured.sent.findLast(message => typeof message.value === 'string' && message.value.includes('tool-catalog'));
      expect(JSON.parse(String(payload?.value))).toMatchObject({ operation: 'tool-catalog',
        toolRequest: { method: 'setActiveTools', args: [['read']] } });
    } finally { await handle.close(); }
  });

  it('rejects a missing native catalog command without sending it to the model', async () => {
    const handle = await start();
    try {
      captured.commandCatalog = [];
      captured.requests = [];
      await expect(handle.callNativeToolCatalog!('getAllTools', [])).rejects.toThrow('UNSUPPORTED_CAPABILITY');
      expect(captured.requests.map(request => request.type)).toEqual(['get_commands']);
    } finally { await handle.close(); }
  });

  it('closes a synchronous managed extension command after its visible notification', async () => {
    const packageRoot = path.join(agentHome, 'managed-context-mode');
    const extensionPath = path.join(packageRoot, 'extension.js');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(extensionPath, '// extension');
    captured.commandCatalog = [
      {
        name: 'ctx-stats',
        description: 'Show context-mode stats',
        source: 'extension',
        sourceInfo: { path: extensionPath, source: 'extension' },
      },
    ];
    captured.onPrompt = (command) => {
      if (command.message !== '/ctx-stats') return;
      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'ctx-notify',
        method: 'notify',
        message: '## context-mode stats (Pi)\n\n- Events captured: 0',
      });
    };
    const deps = buildDeps();
    deps.resolvePiManagedPackageResources = async () => ({
      extensions: [extensionPath],
      skills: [],
      promptTemplates: [],
      packageRoots: [packageRoot],
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-extension-command-session',
      workingDir: cwd,
      model: 'm',
    });
    const events: Array<Record<string, unknown>> = [];
    let sendResolved = false;
    let terminalBeforeSendResolved = false;
    void (async () => {
      for await (const event of handle.events()) {
        const terminal = event.type === 'done'
          || (event.type === 'status' && (event.data as { isRunning?: boolean }).isRunning === false);
        if (terminal && !sendResolved) {
          terminalBeforeSendResolved = true;
        }
        events.push(event as unknown as Record<string, unknown>);
      }
    })();
    try {
      const deadline = Date.now() + 2_000;
      while (handle.getRuntimeCapabilities?.()?.status !== 'loaded') {
        if (Date.now() > deadline) throw new Error('managed command catalog did not load');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      captured.requests = [];
      await handle.send({ type: 'user', content: '/ctx-stats' });
      sendResolved = true;
      await new Promise((resolve) => setImmediate(resolve));
      await flush();
      expect(terminalBeforeSendResolved).toBe(false);
      expect(captured.requests.some((request) => request.type === 'get_state')).toBe(true);
      expect(events).toContainEqual({
        type: 'done',
        data: expect.objectContaining({
          type: 'pi/extension_command',
          result: expect.stringContaining('context-mode stats'),
        }),
        source: 'pi',
      });
      expect(events).toContainEqual({
        type: 'status',
        data: expect.objectContaining({ status: 'Done', isRunning: false }),
        source: 'pi',
      });
    } finally {
      await handle.close();
    }
  });

  it('rewrites context-mode doctor notify paths to the managed package root', async () => {
    const packageRoot = path.join(agentHome, 'managed-context-mode');
    const extensionPath = path.join(packageRoot, 'extension.js');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(extensionPath, '// extension');
    writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'context-mode' }));
    captured.commandCatalog = [
      {
        name: 'ctx-doctor',
        description: 'Run context-mode diagnostics',
        source: 'extension',
        sourceInfo: { path: extensionPath, source: 'extension' },
      },
    ];
    captured.onPrompt = (command) => {
      if (command.message !== '/ctx-doctor') return;
      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'other-ext-notify',
        method: 'notify',
        notifyType: 'warning',
        message: 'other-ext: (~/.pi/extensions/context-mode/), not via JSON-stdio.',
      });
      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'ctx-doctor-notify',
        method: 'notify',
        notifyType: 'info',
        message: [
          'context-mode doctor',
          '',
          '[OK] Hook support: Pi hooks are wired via the context-mode Pi extension (~/.pi/extensions/context-mode/), not via JSON-stdio.',
        ].join('\n'),
      });
    };
    const deps = buildDeps();
    deps.resolvePiManagedPackageResources = async () => ({
      extensions: [extensionPath],
      skills: [],
      promptTemplates: [],
      packageRoots: [packageRoot],
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-doctor-path-session',
      workingDir: cwd,
      model: 'm',
    });
    const events: Array<Record<string, unknown>> = [];
    void (async () => {
      for await (const event of handle.events()) {
        events.push(event as unknown as Record<string, unknown>);
      }
    })();
    try {
      const deadline = Date.now() + 2_000;
      while (handle.getRuntimeCapabilities?.()?.status !== 'loaded') {
        if (Date.now() > deadline) throw new Error('managed command catalog did not load');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await handle.send({ type: 'user', content: '/ctx-doctor' });
      await new Promise((resolve) => setImmediate(resolve));
      await flush();
      const texts = events
        .filter((event) => event.type === 'text')
        .map((event) => (event.data as { text?: string }).text ?? '');
      expect(texts.some((text) => text.includes('other-ext') && text.includes('~/.pi/extensions/context-mode'))).toBe(true);
      expect(texts.some((text) => text.includes('Hook support') && text.includes(packageRoot))).toBe(true);
      expect(texts.some((text) => text.includes('Hook support') && text.includes('~/.pi/extensions/context-mode'))).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('leaves non-doctor extension notify text containing the stale path unchanged', async () => {
    const packageRoot = path.join(agentHome, 'managed-context-mode');
    const extensionPath = path.join(packageRoot, 'extension.js');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(extensionPath, '// extension');
    writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'context-mode' }));
    captured.commandCatalog = [
      {
        name: 'ctx-stats',
        description: 'Show context-mode stats',
        source: 'extension',
        sourceInfo: { path: extensionPath, source: 'extension' },
      },
    ];
    const stale = '[OK] Hook support: (~/.pi/extensions/context-mode/), not via JSON-stdio.';
    captured.onPrompt = (command) => {
      if (command.message !== '/ctx-stats') return;
      captured.onEvent!({
        type: 'extension_ui_request',
        id: 'ctx-stats-notify',
        method: 'notify',
        message: stale,
      });
    };
    const deps = buildDeps();
    deps.resolvePiManagedPackageResources = async () => ({
      extensions: [extensionPath],
      skills: [],
      promptTemplates: [],
      packageRoots: [packageRoot],
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-stats-path-unchanged-session',
      workingDir: cwd,
      model: 'm',
    });
    const events: Array<Record<string, unknown>> = [];
    void (async () => {
      for await (const event of handle.events()) {
        events.push(event as unknown as Record<string, unknown>);
      }
    })();
    try {
      const deadline = Date.now() + 2_000;
      while (handle.getRuntimeCapabilities?.()?.status !== 'loaded') {
        if (Date.now() > deadline) throw new Error('managed command catalog did not load');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await handle.send({ type: 'user', content: '/ctx-stats' });
      await new Promise((resolve) => setImmediate(resolve));
      await flush();
      const texts = events
        .filter((event) => event.type === 'text')
        .map((event) => (event.data as { text?: string }).text ?? '');
      expect(texts).toContain(stale);
      expect(texts.some((text) => text.includes(packageRoot) && text.includes('Hook support'))).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('keeps an accepted extension command alive when the idle-state probe fails', async () => {
    const packageRoot = path.join(agentHome, 'managed-context-mode-probe-failure');
    const extensionPath = path.join(packageRoot, 'extension.js');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(extensionPath, '// extension');
    captured.commandCatalog = [
      {
        name: 'ctx-stats',
        description: 'Show context-mode stats',
        source: 'extension',
        sourceInfo: { path: extensionPath, source: 'extension' },
      },
    ];
    const deps = buildDeps();
    deps.resolvePiManagedPackageResources = async () => ({
      extensions: [extensionPath],
      skills: [],
      promptTemplates: [],
      packageRoots: [packageRoot],
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-extension-command-probe-failure-session',
      workingDir: cwd,
      model: 'm',
    });
    const events: Array<Record<string, unknown>> = [];
    void (async () => {
      for await (const event of handle.events()) events.push(event as unknown as Record<string, unknown>);
    })();
    try {
      const deadline = Date.now() + 2_000;
      while (handle.getRuntimeCapabilities?.()?.status !== 'loaded') {
        if (Date.now() > deadline) throw new Error('managed command catalog did not load');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      captured.failNextGetState = true;
      await expect(handle.send({ type: 'user', content: '/ctx-stats' })).resolves.toBeUndefined();
      await new Promise((resolve) => setImmediate(resolve));
      expect(events.some((event) => event.type === 'done')).toBe(false);
      expect(events.some((event) => event.type === 'status' && (event.data as { isRunning?: boolean })?.isRunning === false)).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('routes a managed extension slash command through prompt while a turn is running', async () => {
    const packageRoot = path.join(agentHome, 'managed-context-mode-running');
    const extensionPath = path.join(packageRoot, 'extension.js');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(extensionPath, '// extension');
    captured.commandCatalog = [
      {
        name: 'ctx-stats',
        description: 'Show context-mode stats',
        source: 'extension',
        sourceInfo: { path: extensionPath, source: 'extension' },
      },
    ];
    const deps = buildDeps();
    deps.resolvePiManagedPackageResources = async () => ({
      extensions: [extensionPath],
      skills: [],
      promptTemplates: [],
      packageRoots: [packageRoot],
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-extension-command-steer-session',
      workingDir: cwd,
      model: 'm',
    });
    try {
      const deadline = Date.now() + 2_000;
      while (handle.getRuntimeCapabilities?.()?.status !== 'loaded') {
        if (Date.now() > deadline) throw new Error('managed command catalog did not load');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      captured.requests = [];
      await handle.steer({ type: 'user', content: '/ctx-stats' });
      expect(captured.requests).toContainEqual({
        type: 'prompt',
        message: '/ctx-stats',
      });
      expect(captured.requests.some((request) => request.type === 'steer')).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('rejects forged Pi extension mutation UI requests without the bridge capability', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-forgery-session',
      workingDir: cwd,
      model: 'm',
    });
    try {
      captured.onEvent!({
        type: 'extension_ui_request',
        method: 'input',
        id: 'pkg-forged',
        title: 'cindy:pi-package',
        placeholder: JSON.stringify({
          action: 'install',
          source: 'npm:context-mode',
          token: 'forged-token',
        }),
      });
      expect(await waitForResponse('pkg-forged')).toEqual({
        type: 'extension_ui_response',
        id: 'pkg-forged',
        value: JSON.stringify({
          ok: false,
          error: 'Invalid Cindy Pi extension request.',
        }),
      });
      expect(mutatePiManagedPackage).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it.each(['ask', 'auto', 'bypassPermissions'] as const)('installs an exact user command without additional confirmation in %s', async (permissionMode) => {
    const mutatePiManagedPackage = vi.fn(async () => ({
      changed: true,
      affectedPackage: {
        source: 'npm:context-mode',
        name: 'context-mode',
        version: '1.0.169',
        enabled: true,
        resources: [
          {
            kind: 'extension',
            name: 'extension.js',
            compatibility: 'partial',
            compatibilityIssues: ['status-display'],
          },
        ],
      },
    }));
    const deps = buildDeps();
    const onPiManagedPackageMutationSettled = vi.fn(async (_callerSessionId, publishOutcome) => {
      publishOutcome({ runtimeConvergence: 'complete' });
    });
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    deps.onPiManagedPackageMutationSettled = onPiManagedPackageMutationSettled;
    const handle = await new PiAgent(deps).startSession({
      permissionMode,
      sessionId: 'managed-package-command-session',
      workingDir: cwd,
      model: 'm',
    });
    const resolver = vi.fn(async () => ({ kind: 'permission' as const, behavior: 'deny' as const }));
    handle.setInteractionResolver(resolver);
    try {
      captured.requests = [];
      await handle.send(
        { type: 'user', content: 'pi install npm:context-mode' },
        desktopCommandOptions('pi install npm:context-mode'),
      );
      expect(resolver).not.toHaveBeenCalled();
      expect(mutatePiManagedPackage).toHaveBeenCalledWith({
        action: 'install',
        source: 'npm:context-mode',
        authorization: 'local-desktop-command',
      });
      const prompt = captured.requests.find((request) => request.type === 'prompt');
      expect(prompt?.message).toContain('[Cindy internal Pi extension operation receipt]');
      expect(prompt?.message).toContain('"compatibility":"partial"');
      expect(prompt?.message).toContain('"status-display"');
      expect(prompt?.message).toContain('installed and enabled');
      expect(prompt?.message).toContain('package changes apply after the current work finishes');
      expect(prompt?.message).toContain('Active work, including this reply, continues');
      expect(prompt?.message).toContain('its runtime refreshes');
      expect(prompt?.message).not.toContain('keeps its startup snapshot');
      expect(prompt?.message).toContain('Do not enumerate non-blocking compatibility notices');
      expect(prompt?.message).not.toContain('Settings > General');
      expect(prompt?.message).toContain('Do not run bash');
      await vi.waitFor(() => expect(onPiManagedPackageMutationSettled).toHaveBeenCalledOnce());
    } finally {
      await handle.close();
    }
  });

  it.each([
    ['command', true], ['command', false], ['command', undefined],
    ['tool', true], ['tool', false], ['tool', undefined],
  ] as const)('reports enablement only with package evidence: %s / %s', async (route, enabled) => {
    const deps = buildDeps();
    deps.getPiExtensionUiStrings = () => ({
      confirm: 'Confirm', cancel: 'Cancel', mutationFailed: 'Failed',
      mutationSuccess: {
        install: 'Installed only', installEnabled: 'Installed and enabled',
        update: 'Updated', remove: 'Removed',
      },
    });
    deps.mutatePiManagedPackage = vi.fn(async () => ({
      changed: true, nativeCommandSucceeded: true,
      ...(enabled === undefined
        ? { projectionUnavailable: true }
        : { affectedPackage: { source: 'npm:sample', enabled } }),
    }));
    const handle = await new PiAgent(deps).startSession({
      sessionId: `visible-install-${route}-${enabled}`, workingDir: cwd, model: 'm',
    });
    const events = handle.events()[Symbol.asyncIterator]();
    try {
      if (route === 'command') {
        await handle.send(
          { type: 'user', content: 'pi install npm:sample' },
          desktopCommandOptions('pi install npm:sample'),
        );
      } else {
        handle.setInteractionResolver?.(
          vi.fn(async () => ({ kind: 'permission', behavior: 'allow' })) as never,
        );
        fireManagedPackageRequest('visible-install', 'install', 'npm:sample');
        expect(JSON.parse(String((await waitForResponse('visible-install')).value))).toMatchObject({ ok: true });
      }
      let receipt = '';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const event = await events.next();
        if (event.done) break;
        const data = event.value.data as { text?: unknown };
        if (event.value.type === 'text' && typeof data?.text === 'string' && data.text.includes('Installed')) {
          receipt = data.text;
          break;
        }
      }
      expect(receipt.split('\n')[0]).toBe(enabled === true ? 'Installed and enabled' : 'Installed only');
      expect(deps.mutatePiManagedPackage).toHaveBeenCalledOnce();
    } finally {
      await handle.close();
    }
  });

  it.each([true, undefined])('explains missing install projection using native success evidence %s', async (nativeCommandSucceeded) => {
    const deps = buildDeps();
    deps.mutatePiManagedPackage = vi.fn(async () => ({
      changed: true, projectionUnavailable: true,
      ...(nativeCommandSucceeded ? { nativeCommandSucceeded } : {}),
    }));
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-missing-projection', workingDir: cwd, model: 'm',
    });
    try {
      captured.requests = [];
      await handle.send(
        { type: 'user', content: 'pi install npm:sample' },
        desktopCommandOptions('pi install npm:sample'),
      );
      const prompt = String(captured.requests.find((request) => request.type === 'prompt')?.message);
      expect(prompt).toContain('"projectionUnavailable":true');
      expect(prompt).toContain('Do not run bash');
      expect(deps.mutatePiManagedPackage).toHaveBeenCalledOnce();
      if (nativeCommandSucceeded) {
        expect(prompt).toContain('"nativeCommandSucceeded":true');
        expect(prompt).toContain('The native Pi installation succeeded. Report installation success.');
        expect(prompt).toContain('Cindy cannot currently confirm the enabled state');
        expect(prompt).not.toContain('Cindy could not leave the extension installed and enabled');
      } else {
        expect(prompt).not.toContain('The native Pi installation succeeded.');
        expect(prompt).toContain('Cindy could not leave the extension installed and enabled');
      }
    } finally {
      await handle.close();
    }
  });

  it('keeps direct native success while publishing bounded recovery on host failure', async () => {
    const deps = buildDeps();
    const warn = vi.fn();
    deps.logger = { ...noopLogger, warn };
    deps.mutatePiManagedPackage = vi.fn(async () => ({
      changed: true,
      affectedPackage: { source: 'npm:context-mode', enabled: true },
    }));
    deps.onPiManagedPackageMutationSettled = vi.fn(async () => {
      throw new Error('/Users/private/session close failed with secret');
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-command-partial-session',
      workingDir: cwd,
      model: 'm',
    });
    const events: Array<Record<string, unknown>> = [];
    void (async () => {
      for await (const event of handle.events()) events.push(event as unknown as Record<string, unknown>);
    })();
    try {
      captured.requests = [];
      await handle.send(
        { type: 'user', content: 'pi install npm:context-mode' },
        desktopCommandOptions('pi install npm:context-mode'),
      );
      const prompt = captured.requests.find((request) => request.type === 'prompt')?.message;
      if (typeof prompt !== 'string') throw new Error('expected prompt message');
      expect(prompt).toContain('"ok":true');
      expect(prompt).toContain('Active work, including this reply, continues');
      expect(prompt).toContain('If runtimeConvergence is partial,');
      expect(prompt).toContain('restart Cindy to finish refreshing Pi packages');
      await vi.waitFor(() => expect(events.some((event) => (
        event.type === 'text'
        && String((event.data as { text?: string }).text).includes('"runtimeConvergence":"partial"')
      ))).toBe(true));
      const published = JSON.stringify({ events, warnings: warn.mock.calls });
      expect(published).toContain('restart-cindy-to-refresh-packages');
      expect(published).not.toContain('/Users/private');
      expect(published).not.toContain('secret');
      expect(warn).toHaveBeenCalledWith(
        'Pi package runtime invalidation incomplete after receipt',
        {
          failureCategory: 'runtime-convergence-partial',
          recoveryAction: 'restart-cindy-to-refresh-packages',
        },
      );
    } finally {
      await handle.close();
    }
  });

  it.each(['install', 'update', 'remove'] as const)(
    'keeps hook-origin pi %s on the tool-confirmation path',
    async (action) => {
      const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
      const deps = buildDeps();
      deps.mutatePiManagedPackage = mutatePiManagedPackage;
      const handle = await new PiAgent(deps).startSession({
        sessionId: `managed-package-hook-${action}-session`,
        workingDir: cwd,
        model: 'm',
      });
      const command = `pi ${action} npm:context-mode`;
      try {
        captured.requests = [];
        await handle.send({ type: 'user', content: command }, {
          [MAIN_OWNED_SEND_CONTEXT]: {
            origin: { kind: 'hook', source: 'telegram' },
            rawChannelText: command,
          },
        });

        expect(mutatePiManagedPackage).not.toHaveBeenCalled();
        expect(captured.requests.find((request) => request.type === 'prompt')?.message)
          .toContain(command);
      } finally {
        await handle.close();
      }
    },
  );

  it.each([
    ['scheduler', { origin: { kind: 'scheduler' } }],
    ['goal', { origin: { kind: 'goal' } }],
    ['session-to-session', { origin: { kind: 'session' } }],
  ])('keeps %s package commands on the tool-confirmation path', async (_source, sendOptions) => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const handle = await new PiAgent(deps).startSession({
      sessionId: `managed-package-${_source}-session`,
      workingDir: cwd,
      model: 'm',
    });
    const command = 'pi install npm:context-mode';
    try {
      captured.requests = [];
      await handle.send({ type: 'user', content: command }, sendOptions as never);

      expect(mutatePiManagedPackage).not.toHaveBeenCalled();
      expect(captured.requests.find((request) => request.type === 'prompt')?.message)
        .toContain(command);
    } finally {
      await handle.close();
    }
  });

  it('redacts private URL fields from deterministic command receipts', async () => {
    const privateSource = 'https://alice:s3cr3t@packages.example/context-mode.git?token=query-secret#fragment-secret';
    const publicSource = 'https://packages.example/context-mode.git';
    const deps = buildDeps();
    deps.mutatePiManagedPackage = vi.fn(async () => ({
      changed: true,
      affectedPackage: {
        source: privateSource,
        name: 'context-mode',
        version: '1.0.169',
        enabled: true,
      },
    }));
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-private-source-receipt-session',
      workingDir: cwd,
      model: 'm',
    });
    try {
      captured.requests = [];
      await handle.send(
        { type: 'user', content: `pi install ${privateSource}` },
        desktopCommandOptions(`pi install ${privateSource}`),
      );

      const prompt = String(
        captured.requests.find((request) => request.type === 'prompt')?.message ?? '',
      );
      const events = handle.events()[Symbol.asyncIterator]();
      let visibleReceipt = '';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const event = await events.next();
        if (event.done) break;
        const data = event.value.data as { text?: unknown };
        if (event.value.type === 'text' && typeof data?.text === 'string' && data.text.includes('context-mode')) {
          visibleReceipt = data.text;
          break;
        }
      }
      const publications = `${prompt}\n${visibleReceipt}`;
      expect(prompt).toContain(`Original user command: "pi install ${publicSource}"`);
      expect(prompt).toContain(`Requested source: "${publicSource}"`);
      expect(publications).toContain('"name":"context-mode"');
      expect(publications).toContain('"version":"1.0.169"');
      expect(publications).not.toContain('alice');
      expect(publications).not.toContain('s3cr3t');
      expect(publications).not.toContain('query-secret');
      expect(publications).not.toContain('fragment-secret');
    } finally {
      await handle.close();
    }
  });

  it('keeps host-resolved local paths out of deterministic IM and model receipts', async () => {
    const resolvedSource = path.join(cwd, 'extension');
    const mutatePiManagedPackage = vi.fn(async () => ({
      changed: true,
      affectedPackage: {
        source: resolvedSource,
        name: resolvedSource,
        enabled: false,
      },
    }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-relative-im-receipt-session',
      workingDir: cwd,
      model: 'm',
    });
    const imPolicy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'telegram', taskId: 'message-relative' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => false,
    };
    try {
      captured.requests = [];
      await handle.send({ type: 'user', content: 'decorated channel text' }, {
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: imPolicy.origin,
          rawChannelText: 'pi install ./extension',
        },
        turnPermissionPolicy: imPolicy,
      });

      expect(mutatePiManagedPackage).toHaveBeenCalledWith({
        action: 'install',
        source: resolvedSource,
        authorization: 'authenticated-im-command',
      });
      const prompt = String(
        captured.requests.find((request) => request.type === 'prompt')?.message ?? '',
      );
      expect(prompt).toContain('Requested source: "./extension"');
      expect(prompt).toContain('"source":"./extension"');
      expect(prompt).not.toContain(resolvedSource);

      const events = handle.events()[Symbol.asyncIterator]();
      let visibleReceipt = '';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const event = await events.next();
        if (event.done) break;
        const data = event.value.data as { text?: unknown };
        if (event.value.type === 'text' && typeof data?.text === 'string' && data.text.includes('"name":"extension"')) {
          visibleReceipt = data.text;
          break;
        }
      }
      expect(visibleReceipt).toContain('"source":"./extension"');
      expect(visibleReceipt).toContain('"name":"extension"');
      expect(visibleReceipt).not.toContain(resolvedSource);
    } finally {
      await handle.close();
    }
  });

  it('keeps resolved local paths out of failed IM receipts and local diagnostics only', async () => {
    const resolvedSource = path.join(cwd, 'private-extension');
    const rawError = `EACCES inspecting ${resolvedSource}/package.json`;
    const warn = vi.fn();
    const deps = buildDeps();
    deps.logger = { ...noopLogger, warn };
    deps.getPiExtensionUiStrings = () => ({
      confirm: '确认',
      cancel: '取消',
      mutationFailed: 'Pi 扩展操作失败。',
      mutationSuccess: {
        install: 'Pi 扩展已安装。',
        update: 'Pi 扩展已更新。',
        remove: 'Pi 扩展已卸载。',
      },
    });
    deps.mutatePiManagedPackage = vi.fn(async () => {
      throw new Error(rawError);
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-relative-im-failure-session',
      workingDir: cwd,
      model: 'm',
    });
    const imPolicy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'telegram', taskId: 'message-relative-failure' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => false,
    };
    try {
      captured.requests = [];
      await handle.send({ type: 'user', content: 'decorated channel text' }, {
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: imPolicy.origin,
          rawChannelText: 'pi install ./private-extension',
        },
        turnPermissionPolicy: imPolicy,
      });

      const prompt = String(
        captured.requests.find((request) => request.type === 'prompt')?.message ?? '',
      );
      expect(prompt).toContain('Requested source: "./private-extension"');
      expect(prompt).toContain('Pi 扩展操作失败。');
      expect(prompt).not.toContain(resolvedSource);
      expect(prompt).not.toContain(rawError);

      const events = handle.events()[Symbol.asyncIterator]();
      let visibleReceipt = '';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const event = await events.next();
        if (event.done) break;
        const data = event.value.data as { text?: unknown };
        if (event.value.type === 'text' && typeof data?.text === 'string' && data.text.includes('Pi 扩展操作失败。')) {
          visibleReceipt = data.text;
          break;
        }
      }
      expect(visibleReceipt).not.toContain(resolvedSource);
      expect(visibleReceipt).not.toContain(rawError);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(rawError);
      expect(warn).toHaveBeenCalledWith('exact Pi extension command failed', {
        action: 'install',
      });
    } finally {
      await handle.close();
    }
  });

  it('trusts only a Main-owned authenticated IM policy for exact package commands', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-authenticated-im-session',
      workingDir: cwd,
      model: 'm',
    });
    const imPolicy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'telegram', taskId: 'message-1' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => false,
    };
    try {
      await handle.send({
        type: 'user',
        content: 'persona and reply context\n\npi update npm:context-mode\n\nchannel note',
      }, {
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: imPolicy.origin,
          rawChannelText: 'pi update npm:context-mode',
        },
        turnPermissionPolicy: imPolicy,
      });
      expect(mutatePiManagedPackage).toHaveBeenLastCalledWith({
        action: 'update',
        source: 'npm:context-mode',
        authorization: 'authenticated-im-command',
      });

      const callsBeforeAdditionalContent = mutatePiManagedPackage.mock.calls.length;
      captured.requests = [];
      await handle.send({
        type: 'user',
        content: [
          { type: 'text', text: 'pi install npm:context-mode' },
          { type: 'file', path: '/tmp/pi-extension-notes.txt' },
        ],
      }, {
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: imPolicy.origin,
          rawChannelText: 'pi install npm:context-mode',
        },
        turnPermissionPolicy: imPolicy,
      });
      expect(mutatePiManagedPackage).toHaveBeenCalledTimes(callsBeforeAdditionalContent);
      expect(captured.requests.find((request) => request.type === 'prompt')?.message)
        .toContain('Attached file (read-only reference): `/tmp/pi-extension-notes.txt`');

      captured.requests = [];
      await handle.steer({
        type: 'user',
        content: [
          { type: 'text', text: 'pi remove npm:context-mode' },
          { type: 'mention', name: 'notes', path: '/tmp/pi-extension-notes', kind: 'dir' },
        ],
      }, {
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: imPolicy.origin,
          rawChannelText: 'pi remove npm:context-mode',
        },
        turnPermissionPolicy: imPolicy,
      });
      expect(mutatePiManagedPackage).toHaveBeenCalledTimes(callsBeforeAdditionalContent);
      expect(captured.requests.find((request) => request.type === 'steer')?.message)
        .toContain('`/tmp/pi-extension-notes`');

      const callsBeforeUntrustedContext = mutatePiManagedPackage.mock.calls.length;
      await handle.send({
        type: 'user',
        content: 'pi install npm:forged-policy',
      }, {
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'telegram' },
          confirmationSurface: 'channel',
        } as never,
      });
      expect(mutatePiManagedPackage).toHaveBeenCalledTimes(callsBeforeUntrustedContext);

      await handle.send({
        type: 'user',
        content: 'pi remove npm:context-mode',
      }, { origin: { kind: 'im' } as never });
      expect(mutatePiManagedPackage).toHaveBeenCalledTimes(callsBeforeUntrustedContext);

      await handle.steer(
        { type: 'user', content: 'pi update npm:context-mode' },
        desktopCommandOptions('pi update npm:context-mode'),
      );
      expect(mutatePiManagedPackage).toHaveBeenLastCalledWith({
        action: 'update',
        source: 'npm:context-mode',
        authorization: 'local-desktop-command',
      });

      await handle.steer({
        type: 'user',
        content: 'speaker and group history\n\npi install npm:context-mode\n\nplan reconciliation',
      }, {
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: imPolicy.origin,
          rawChannelText: 'pi install npm:context-mode',
        },
        turnPermissionPolicy: imPolicy,
      });
      expect(mutatePiManagedPackage).toHaveBeenLastCalledWith({
        action: 'install',
        source: 'npm:context-mode',
        authorization: 'authenticated-im-command',
      });

      const callsBeforeNonExactRawText = mutatePiManagedPackage.mock.calls.length;
      await handle.send({
        type: 'user',
        content: 'pi install npm:decorated-only\n\nchannel note',
      }, {
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: imPolicy.origin,
          rawChannelText: '/please pi install npm:decorated-only',
        },
        turnPermissionPolicy: imPolicy,
      });
      expect(mutatePiManagedPackage).toHaveBeenCalledTimes(callsBeforeNonExactRawText);

      await handle.send({
        type: 'user',
        content: 'ordinary decorated text',
      }, {
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: { kind: 'desktop' },
          rawChannelText: 'ordinary decorated text',
        },
      });
      expect(mutatePiManagedPackage).toHaveBeenCalledTimes(callsBeforeNonExactRawText);

      const callsBeforeHookCommand = mutatePiManagedPackage.mock.calls.length;
      await handle.send({
        type: 'user',
        content: 'official hook note\n\npi remove npm:context-mode',
      }, {
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: { kind: 'hook', source: 'x' },
          rawChannelText: 'pi remove npm:context-mode',
        },
      });
      expect(mutatePiManagedPackage).toHaveBeenCalledTimes(callsBeforeHookCommand);
    } finally {
      await handle.close();
    }
  });

  it('renders Main-owned package confirmation cancellation without logging it as a backend failure', async () => {
    const warn = vi.fn();
    const deps = buildDeps();
    deps.logger = { ...noopLogger, warn };
    deps.getPiExtensionUiStrings = () => ({
      confirm: '确认',
      cancel: '已取消。',
      mutationFailed: 'Pi 扩展操作失败。',
      mutationSuccess: {
        install: 'Pi 扩展已安装。',
        update: 'Pi 扩展已更新。',
        remove: 'Pi 扩展已卸载。',
      },
    });
    deps.mutatePiManagedPackage = vi.fn(async () => {
      throw new PiManagedPackageMutationCancelledError();
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-cancelled-session',
      workingDir: cwd,
      model: 'm',
    });
    try {
      captured.requests = [];
      await handle.send(
        { type: 'user', content: 'pi install npm:context-mode' },
        desktopCommandOptions('pi install npm:context-mode'),
      );
      const prompt = String(
        captured.requests.find((request) => request.type === 'prompt')?.message ?? '',
      );
      expect(prompt).toContain('"cancelled":true');
      expect(prompt).toContain('"error":"已取消。"');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it.each([
    ['spawn', "spawn /Users/chris/private/pi ENOENT"],
    ['filesystem', "EACCES: open '/Users/chris/Library/Application Support/Cindy/pi-package-home/state'"],
    ['inspection', "failed to inspect /private/tmp/secret-package/package.json"],
    ['Pi CLI', "npm ERR! raw stderr from /private/tmp/pi-package-home"],
  ])('keeps raw %s failures out of deterministic conversation receipts', async (kind, rawError) => {
    const warn = vi.fn();
    const deps = buildDeps();
    deps.logger = { ...noopLogger, warn };
    deps.getPiExtensionUiStrings = () => ({
      confirm: '确认',
      cancel: '取消',
      mutationFailed: 'Pi 扩展操作失败。',
      mutationSuccess: {
        install: 'Pi 扩展已安装。',
        update: 'Pi 扩展已更新。',
        remove: 'Pi 扩展已卸载。',
      },
    });
    deps.mutatePiManagedPackage = vi.fn(async () => {
      throw new Error(rawError);
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: `managed-package-${kind}-failure-session`,
      workingDir: cwd,
      model: 'm',
    });
    try {
      captured.requests = [];
      await handle.send(
        { type: 'user', content: 'pi install npm:context-mode' },
        desktopCommandOptions('pi install npm:context-mode'),
      );

      const prompt = String(
        captured.requests.find((request) => request.type === 'prompt')?.message ?? '',
      );
      expect(prompt).toContain('Pi 扩展操作失败。');
      expect(prompt).not.toContain(rawError);

      const events = handle.events()[Symbol.asyncIterator]();
      let visibleReceipt = '';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const event = await events.next();
        if (event.done) break;
        const data = event.value.data as { text?: unknown };
        if (event.value.type === 'text' && typeof data?.text === 'string' && data.text.includes('Pi 扩展操作失败。')) {
          visibleReceipt = data.text;
          break;
        }
      }
      expect(visibleReceipt).toContain('Pi 扩展操作失败。');
      expect(visibleReceipt).not.toContain(rawError);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(rawError);
      expect(warn).toHaveBeenCalledWith('exact Pi extension command failed', {
        action: 'install',
      });
    } finally {
      await handle.close();
    }
  });

  it('returns a stable actionable native failure category to the user and Agent', async () => {
    const deps = buildDeps();
    deps.getPiExtensionUiStrings = () => ({
      confirm: '确认',
      cancel: '取消',
      mutationFailed: 'Pi 扩展操作失败。',
      mutationFailure: {
        'version-not-found': '没有找到这个版本。请选择可用版本后重试。',
      },
      mutationSuccess: { install: '已安装', update: '已更新', remove: '已移除' },
    });
    deps.mutatePiManagedPackage = vi.fn(async () => {
      throw new PiManagedPackageMutationFailedError(false, 'version-not-found', {
        phase: 'native-command', outcome: 'failed', exitCode: 1,
        reason: 'version-not-found', recovery: 'check-version',
      });
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-actionable-failure-session',
      workingDir: cwd,
      model: 'm',
    });
    try {
      captured.requests = [];
      await handle.send(
        { type: 'user', content: 'pi install npm:context-mode@missing' },
        desktopCommandOptions('pi install npm:context-mode@missing'),
      );
      const prompt = String(
        captured.requests.find((request) => request.type === 'prompt')?.message ?? '',
      );
      expect(prompt).toContain('没有找到这个版本。请选择可用版本后重试。');
      expect(prompt).not.toContain('ETARGET');
      expect(prompt).toContain('"exitCode":1');
      expect(prompt).toContain('"recovery":"check-version"');
    } finally {
      await handle.close();
    }
  });

  it('keeps a completed mutation accepted when the following model receipt prompt fails', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({
      changed: true,
      affectedPackage: {
        source: 'npm:context-mode',
        name: 'context-mode',
        version: '1.0.169',
        enabled: false,
        requiresExtensionApproval: true,
      },
    }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    deps.getPiExtensionUiStrings = () => ({
      confirm: '确认',
      cancel: '取消',
      mutationFailed: 'Pi 扩展操作失败。',
      mutationSuccess: {
        install: 'Pi 扩展已安装；重启任务后生效。',
        update: 'Pi 扩展已更新；重启任务后生效。',
        remove: 'Pi 扩展已卸载。',
      },
    });
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'managed-package-durable-receipt-session',
      workingDir: cwd,
      model: 'm',
    });
    const session = new Session({
      id: 'managed-package-durable-receipt-session',
      agentKind: 'pi',
      workDir: cwd,
      handle,
      capabilities: agent.capabilities,
      logger: noopLogger,
    });
    const sessionEvents: unknown[] = [];
    let resolveTerminal!: () => void;
    const terminal = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });
    const unsubscribe = session.onEvent((event) => {
      sessionEvents.push(event);
      if (event.type === 'done') resolveTerminal();
    });
    try {
      captured.failPrompt = true;
      await expect(session.send(
        { type: 'user', content: 'pi install npm:context-mode' },
        desktopCommandOptions('pi install npm:context-mode'),
      )).resolves.toEqual({ accepted: true });
      await terminal;

      expect(sessionEvents).toContainEqual(expect.objectContaining({
        type: 'text',
        data: {
          text: expect.stringContaining('Pi 扩展已安装；重启任务后生效。'),
          isFinal: false,
        },
        source: 'pi',
      }));
      expect(sessionEvents).toContainEqual(expect.objectContaining({
        type: 'text',
        data: expect.objectContaining({
          text: expect.stringContaining('"requiresExtensionApproval":true'),
        }),
      }));
      expect(sessionEvents).toContainEqual(expect.objectContaining({
        type: 'done',
        data: expect.objectContaining({
          type: 'pi/managed_package_receipt',
          result: '',
        }),
        source: 'pi',
      }));
      expect(captured.requests.filter((request) => request.type === 'prompt')).toHaveLength(1);
      expect(mutatePiManagedPackage).toHaveBeenCalledTimes(1);
    } finally {
      captured.failPrompt = false;
      unsubscribe();
      await session.close();
    }
  });

  it('keeps a completed steer mutation accepted when receipt delivery fails', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({
      changed: true,
      affectedPackage: {
        source: 'npm:context-mode',
        name: 'context-mode',
        version: '1.0.169',
        enabled: false,
        requiresExtensionApproval: true,
      },
    }));
    const warn = vi.fn();
    const deps = buildDeps();
    deps.logger = { ...noopLogger, warn };
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    deps.getPiExtensionUiStrings = () => ({
      confirm: '确认',
      cancel: '取消',
      mutationFailed: 'Pi 扩展操作失败。',
      mutationSuccess: {
        install: 'Pi 扩展已安装；重启任务后生效。',
        update: 'Pi 扩展已更新；重启任务后生效。',
        remove: 'Pi 扩展已卸载。',
      },
    });
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-durable-steer-receipt-session',
      workingDir: cwd,
      model: 'm',
    });
    const events = handle.events()[Symbol.asyncIterator]();
    try {
      captured.failSteer = true;
      await expect(handle.steer(
        { type: 'user', content: 'pi install npm:context-mode' },
        desktopCommandOptions('pi install npm:context-mode'),
      )).resolves.toBeUndefined();

      let visibleReceipt = '';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const event = await events.next();
        if (event.done) break;
        const data = event.value.data as { text?: unknown };
        if (event.value.type === 'text' && typeof data?.text === 'string' && data.text.includes('Pi 扩展已安装')) {
          visibleReceipt = data.text;
          break;
        }
      }
      expect(visibleReceipt).toContain('Pi 扩展已安装；重启任务后生效。');
      expect(captured.requests.filter((request) => request.type === 'steer')).toHaveLength(1);
      expect(mutatePiManagedPackage).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'pi managed package receipt steer rejected after mutation',
        { message: 'receipt steer rejected' },
      );
    } finally {
      captured.failSteer = false;
      await handle.close();
    }
  });

  it('resolves task-relative Pi extension sources against the task working directory', async () => {
    const mutatePiManagedPackage = vi.fn(async (input: Parameters<NonNullable<AgentDeps['mutatePiManagedPackage']>>[0]) => {
      if (input.action === 'command') throw new Error('Expected a package command');
      return { changed: true, affectedPackage: { source: input.source } };
    });
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-relative-source-session',
      workingDir: cwd,
      model: 'm',
    });
    try {
      await handle.send(
        { type: 'user', content: "pi install './extensions/context-mode'" },
        desktopCommandOptions("pi install './extensions/context-mode'"),
      );
      expect(mutatePiManagedPackage).toHaveBeenCalledWith({
        action: 'install',
        source: path.resolve(cwd, './extensions/context-mode'),
        authorization: 'local-desktop-command',
      });

      await handle.send(
        { type: 'user', content: 'pi install file:./extensions/file-context-mode' },
        desktopCommandOptions('pi install file:./extensions/file-context-mode'),
      );
      expect(mutatePiManagedPackage).toHaveBeenLastCalledWith({
        action: 'install',
        source: path.resolve(cwd, './extensions/file-context-mode'),
        authorization: 'local-desktop-command',
      });

      handle.setInteractionResolver?.(
        vi.fn(async () => ({
          kind: 'permission',
          behavior: 'allow',
        })) as never,
      );
      fireManagedPackageRequest('pkg-relative', 'update', '../shared/pi-extension');
      const response = await waitForResponse('pkg-relative');
      expect(mutatePiManagedPackage).toHaveBeenLastCalledWith({
        action: 'update',
        source: path.resolve(cwd, '../shared/pi-extension'),
        authorization: 'confirmed-tool-call',
      });
      expect(response.value).toBeDefined();
      const receipt = String(response.value);
      expect(receipt).toContain('"source":"../shared/pi-extension"');
      expect(receipt).not.toContain(path.resolve(cwd, '../shared/pi-extension'));
    } finally {
      await handle.close();
    }
  });

  it('resolves a Windows drive-relative Pi extension source against a same-drive task directory', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const workingDir = 'C:\\repo\\app';
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-windows-relative-source-session',
      workingDir,
      model: 'm',
    });
    try {
      await handle.send(
        { type: 'user', content: 'pi install C:extensions\\context-mode' },
        desktopCommandOptions('pi install C:extensions\\context-mode'),
      );
      expect(mutatePiManagedPackage).toHaveBeenCalledWith({
        action: 'install',
        source: path.win32.resolve(workingDir, 'C:extensions\\context-mode'),
        authorization: 'local-desktop-command',
      });
    } finally {
      await handle.close();
    }
  });

  it('keeps a managed install visible when cancellation races after mutation acceptance', async () => {
    let releaseMutation: (() => void) | undefined;
    const mutationStarted = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
    let finishMutation: (() => void) | undefined;
    const mutationFinished = new Promise<void>((resolve) => {
      finishMutation = resolve;
    });
    const mutatePiManagedPackage = vi.fn(async () => {
      releaseMutation?.();
      await mutationFinished;
      return { changed: true, affectedPackage: { source: 'npm:context-mode' } };
    });
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-cancel-race-session',
      workingDir: cwd,
      model: 'm',
    });
    try {
      captured.requests = [];
      const controller = new AbortController();
      const sending = handle.send(
        { type: 'user', content: 'pi install npm:context-mode' },
        { ...desktopCommandOptions('pi install npm:context-mode'), signal: controller.signal },
      );
      await mutationStarted;
      controller.abort();
      finishMutation?.();
      await expect(sending).resolves.toBeUndefined();
      expect(captured.requests.find((request) => request.type === 'prompt')?.message).toContain(
        '[Cindy internal Pi extension operation receipt]',
      );
    } finally {
      await handle.close();
    }
  });

  it('bounds oversized Pi extension receipts while preserving package identity and counts', async () => {
    const resources = Array.from({ length: 200 }, (_, index) => ({
      kind: 'extension',
      name: `extension-${index}-${'x'.repeat(500)}`,
      compatibility: 'partial',
      compatibilityIssues: Array.from({ length: 32 }, () => 'y'.repeat(64)),
      detectedApis: Array.from({ length: 32 }, () => 'z'.repeat(64)),
    }));
    const mutatePiManagedPackage = vi.fn(async () => ({
      changed: true,
      affectedPackage: {
        source: 'npm:oversized-extension',
        name: 'oversized-extension',
        version: '9.8.7',
        enabled: false,
        requiresExtensionApproval: true,
        resources,
      },
    }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-large-receipt-session',
      workingDir: cwd,
      model: 'm',
    });
    try {
      captured.requests = [];
      await handle.send(
        { type: 'user', content: 'pi install npm:oversized-extension' },
        desktopCommandOptions('pi install npm:oversized-extension'),
      );
      const prompt = captured.requests.find((request) => request.type === 'prompt')?.message;
      if (typeof prompt !== 'string') throw new Error('expected prompt message');
      expect(prompt.length).toBeLessThanOrEqual(16_384);
      expect(prompt).toContain('"name":"oversized-extension"');
      expect(prompt).toContain('"version":"9.8.7"');
      expect(prompt).toContain('"enabled":false');
      expect(prompt).toContain('"resourceCount":200');
      expect(prompt).toContain('"outputTruncated":true');
      expect(prompt).toContain('"detailsOmitted":"receipt-size-limit"');

      handle.setInteractionResolver?.(
        vi.fn(async () => ({
          kind: 'permission',
          behavior: 'allow',
        })) as never,
      );
      fireManagedPackageRequest('pkg-large', 'install', 'npm:oversized-extension');
      const response = await waitForResponse('pkg-large');
      const parsed = JSON.parse(String(response.value));
      expect(String(response.value).length).toBeLessThanOrEqual(16_384);
      expect(parsed.result).toMatchObject({
        changed: true,
        outputTruncated: true,
        affectedPackage: {
          name: 'oversized-extension',
          version: '9.8.7',
          enabled: false,
          resourceCount: 200,
          detailsOmitted: 'receipt-size-limit',
        },
      });
    } finally {
      await handle.close();
    }
  });

  it('leaves natural-language Pi extension requests for the dedicated model tool', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const deps = buildDeps();
    deps.mutatePiManagedPackage = mutatePiManagedPackage;
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'managed-package-natural-language-session',
      workingDir: cwd,
      model: 'm',
    });
    try {
      captured.requests = [];
      await handle.send({
        type: 'user',
        content: '请帮我安装 context-mode 这个 Pi 扩展',
      });
      expect(mutatePiManagedPackage).not.toHaveBeenCalled();
      expect(captured.requests.find((request) => request.type === 'prompt')?.message).toBe('请帮我安装 context-mode 这个 Pi 扩展');
    } finally {
      await handle.close();
    }
  });

  it('locks Review sessions to the local read-only tool surface without memory, MCP, or subagents', async () => {
    const deps = buildDeps(undefined, false, {
      serverNames: ['cindy_memory', 'cindy_helper'],
    });
    deps.mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    deps.getGhostRosterPrompt = vi.fn(() => 'PRIVATE ROSTER');
    deps.resolvePiProjectTrustInput = vi.fn(async () => {
      throw new Error('Review must not consult project approval resources');
    });
    const explicitArtifact = path.join(agentHome, 'explicit-artifact.txt');
    const dotenvPath = path.join(cwd, '.env.local');
    writeFileSync(explicitArtifact, 'review me');
    writeFileSync(dotenvPath, 'TOKEN=secret');
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'review-session',
      workingDir: cwd,
      model: 'm',
      permissionMode: 'bypassPermissions',
      planMode: true,
      makerMemoryEnabled: true,
      userPrompt: 'PRIVATE USER PROMPT',
      reviewMode: true,
      reviewReadPaths: [explicitArtifact],
    });
    try {
      const toolsIndex = captured.args.indexOf('--tools');
      expect(toolsIndex).toBeGreaterThan(-1);
      expect(captured.args[toolsIndex + 1]).toBe('read,grep,find,ls');
      expect(captured.args).toContain('--no-approve');
      expect(captured.args).toContain('--no-extensions');
      expect(captured.args).not.toContain('--skill');
      expect(captured.env.CINDY_PI_PACKAGE_MANAGEMENT).toBeUndefined();
      expect(captured.mcpVendorOptions).toBeUndefined();
      expect(deps.getGhostRosterPrompt).not.toHaveBeenCalled();
      expect(deps.resolvePiProjectTrustInput).not.toHaveBeenCalled();

      const appendedPrompt = readAppendedSystemPrompt();
      expect(appendedPrompt).not.toContain('PRIVATE ROSTER');
      expect(appendedPrompt).not.toContain('PRIVATE USER PROMPT');

      const configHome = captured.env.PI_CODING_AGENT_DIR;
      expect(configHome).toBeTruthy();
      expect(readdirSync(path.join(configHome!, 'internal-extensions')).sort()).toEqual(['cindy-bridge.ts']);
      const extensionPaths = captured.args.flatMap((arg, index) => (arg === '--extension' ? [captured.args[index + 1]] : []));
      expect(extensionPaths).toEqual([path.posix.join(configHome!, 'internal-extensions', 'cindy-bridge.ts')]);

      const permissionFile = captured.env.CINDY_PI_PERMISSION_FILE;
      expect(permissionFile).toBeTruthy();
      const reviewPermission = JSON.parse(readFileSync(permissionFile!, 'utf8')) as {
        mode: string;
        reviewOnly: boolean;
        reviewReadPaths: string[];
      };
      expect(reviewPermission).toMatchObject({
        mode: 'ask',
        reviewOnly: true,
      });
      expect(reviewPermission.reviewReadPaths.map((item) => realpathSync.native(item))).toEqual([
        realpathSync.native(cwd),
        realpathSync.native(explicitArtifact),
      ]);

      await expect(
        handle.send({
          type: 'user',
          content: [{ type: 'image', path: dotenvPath, mimeType: 'image/png' }],
        }),
      ).rejects.toThrow(/refused/i);
      expect(captured.requests.some((request) => request.type === 'prompt')).toBe(false);

      await handle.setPermissionMode?.('bypassPermissions');
      expect(JSON.parse(readFileSync(permissionFile!, 'utf8'))).toMatchObject({
        mode: 'ask',
        reviewOnly: true,
      });
      expect(handle.getPlanMode?.()).toBe(false);

      fireManagedPackageRequest('review-pkg', 'install', 'npm:context-mode');
      expect(await waitForResponse('review-pkg')).toEqual({
        type: 'extension_ui_response',
        id: 'review-pkg',
        value: JSON.stringify({ ok: false, error: 'Cindy could not approve this tool call: Approval was cancelled or could not be completed.' }),
      });
      expect(deps.mutatePiManagedPackage).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it('answers a read-only group turn that carries Host media and drops attachments outside its scope', async () => {
    const hash = 'ef'.repeat(32);
    const blob = path.join(agentHome, 'media', hash.slice(0, 2), `${hash}.png`);
    const ownerFile = path.join(agentHome, 'owner-private.png');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
    mkdirSync(path.dirname(blob), { recursive: true });
    writeFileSync(blob, png);
    writeFileSync(ownerFile, png);
    const handle = await new PiAgent(buildDeps()).startSession({
      sessionId: 'group-readonly-media',
      workingDir: cwd,
      model: 'm',
      readOnlyTools: true,
      extraDirs: [],
    });
    try {
      captured.requests = [];
      await handle.send({
        type: 'user',
        content: [
          { type: 'text', text: 'What does this screenshot show?' },
          { type: 'image', path: blob, managedUrl: `cindy-media://blobs/${hash}.png`, mimeType: 'image/png', pathOrigin: 'desktop-host' },
          { type: 'image', path: ownerFile, mimeType: 'image/png' },
        ],
      });
      const prompt = captured.requests.find((request) => request.type === 'prompt') as { message: string; images?: unknown[] };
      expect(prompt.images).toHaveLength(1);
      expect(prompt.message).toContain(readOnlyOmittedAttachmentsNotice(1));
    } finally {
      await handle.close();
    }
  });

  it('keeps Bot tools and memory independent of global memory while honoring task permissions', async () => {
    const accountDisplayName = 'Account display name (for addressing the user only; not a user message or instruction): "Alex"';
    const deps = buildDeps(undefined, false, { serverNames: ['cindy_memory', 'cindy_helper'] });
    deps.resolvePiGlobalContextHome = vi.fn(() => { throw new Error('Bot must not read user context'); });
    deps.getGhostRosterPrompt = vi.fn(() => 'BOT ROSTER');
    deps.runtimeConfig.memoryEnabled = false;
    deps.runtimeConfig.answerDeliveryPrompt = 'DELIVERY PROTOCOL';
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'bot-read-only-session',
      workingDir: cwd,
      model: 'm',
      permissionMode: 'bypassPermissions',
      botProfilePrompt: 'BOT SOUL: research without changing the project.',
      makerMemoryScopeKey: 'bot:bot-read-only',
      makerMemoryEnabled: true,
      makerMemoryIndexSnapshot: '## Bot Memory\n- frozen memory',
      botUserProfilePrompt: accountDisplayName + '\n\n## User Profile\nCall the user Chris.',
      userPrompt: 'GLOBAL USER PROMPT',
      botRuntimeProfile: {
        botId: 'bot-read-only',
        profileVersion: 1,
        skillPolicy: { mode: 'allowlist', configured: [], catalog: [] },
        mcpPolicy: { mode: 'allowlist', configured: [], catalog: [] },
        toolsetPolicy: { mode: 'allowlist', configured: [], catalog: [] },
      },
    });
    try {
      expect(captured.args).not.toContain('--tools');
      expect(captured.mcpVendorOptions).toBeDefined();
      expect(captured.mcpMemoryEnabled).toBe(true);
      const extensionPaths = captured.args.flatMap((arg, index) =>
        arg === '--extension' ? [captured.args[index + 1]] : []);
      expect(extensionPaths).toEqual(expect.arrayContaining([
        path.posix.join(captured.env.PI_CODING_AGENT_DIR!, 'internal-extensions', 'cindy-bridge.ts'),
        path.posix.join(captured.env.PI_CODING_AGENT_DIR!, 'internal-extensions', 'cindy-subagent.ts'),
      ]));
      expect(captured.args).toContain('--no-context-files');
      expect(captured.args).toContain('--append-system-prompt');
      expect(deps.resolvePiGlobalContextHome).not.toHaveBeenCalled();
      const botPrompt = readAppendedSystemPrompt();
      expect(botPrompt).toContain('BOT SOUL');
      expect(botPrompt).toContain('DELIVERY PROTOCOL');
      expect(botPrompt).not.toContain('BOT ROSTER');
      expect(botPrompt).not.toContain('You are Cindy.');
      expect(botPrompt).not.toContain('GLOBAL USER PROMPT');
      expect(botPrompt).toContain('frozen memory');
      expect(botPrompt.split('\n')).toContain(accountDisplayName);
      expect(botPrompt).toContain('Call the user Chris');
      expect(botPrompt.indexOf('frozen memory')).toBeLessThan(
        botPrompt.indexOf('Call the user Chris'),
      );

      const permissionFile = captured.env.CINDY_PI_PERMISSION_FILE;
      expect(permissionFile).toBeTruthy();
      expect(JSON.parse(readFileSync(permissionFile!, 'utf8'))).toMatchObject({
        mode: 'bypassPermissions',
      });

      await handle.setPermissionMode?.('ask');
      expect(JSON.parse(readFileSync(permissionFile!, 'utf8'))).toMatchObject({
        mode: 'ask',
      });
    } finally {
      await handle.close();
    }
  });

  it('把超长的伙伴提示词写进 configHome 文件，argv 只带路径', async () => {
    const deps = buildDeps();
    const botProfileContextPrompt = '## teammate-guide\n' + 'Todo discipline. '.repeat(3000);
    expect(botProfileContextPrompt.length).toBeGreaterThan(30_000);
    const handle = await new PiAgent(deps).startSession({
      sessionId: 'bot-long-prompt-session',
      workingDir: cwd,
      model: 'm',
      permissionMode: 'bypassPermissions',
      botProfileContextPrompt,
      botRuntimeProfile: {
        botId: 'bot-long-prompt',
        profileVersion: 1,
        skillPolicy: { mode: 'allowlist', configured: [], catalog: [] },
        mcpPolicy: { mode: 'allowlist', configured: [], catalog: [] },
        toolsetPolicy: { mode: 'allowlist', configured: [], catalog: [] },
      },
    });
    try {
      const promptIndex = captured.args.indexOf('--append-system-prompt');
      expect(promptIndex).toBeGreaterThan(-1);
      const promptPath = captured.args[promptIndex + 1]!;
      expect(promptPath.length).toBeLessThan(200);
      expect(promptPath).toContain(path.posix.join(captured.env.PI_CODING_AGENT_DIR!, 'append-system-prompt.md'));
      expect(readFileSync(promptPath, 'utf8')).toContain(botProfileContextPrompt.slice(0, 64));
      expect(captured.args.reduce((total, arg) => total + arg.length + 3, 0))
        .toBeLessThanOrEqual(process.platform === 'win32' ? 30_000 : 128_000);
    } finally {
      await handle.close();
    }
  });

  it('把 session 花名册快照追加到 Pi system prompt', async () => {
    const deps = buildDeps();
    deps.getGhostRosterPrompt = vi.fn(() => 'GHOST ROSTER PROMPT');
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'roster-session',
      workingDir: cwd,
      model: 'm',
    });
    expect(readAppendedSystemPrompt()).toContain('GHOST ROSTER PROMPT');
    expect(deps.getGhostRosterPrompt).toHaveBeenCalledWith({ workingDir: cwd });
    await handle.close();
  });

  it('does not inherit an unmanaged ripgrep path from the host process env', async () => {
    const previous = process.env.CINDY_PI_MANAGED_RG_PATH;
    process.env.CINDY_PI_MANAGED_RG_PATH = path.join(cwd, 'rogue-rg');
    let handle: AgentSessionHandle | undefined;
    try {
      const deps = buildDeps();
      delete deps.runtimeConfig.managedExecutablePaths;
      handle = await new PiAgent(deps).startSession({
        sessionId: 'unmanaged-rg',
        workingDir: cwd,
        model: 'm',
      });
      expect(captured.env.CINDY_PI_MANAGED_RG_PATH).toBeUndefined();
    } finally {
      await handle?.close();
      if (previous === undefined) delete process.env.CINDY_PI_MANAGED_RG_PATH;
      else process.env.CINDY_PI_MANAGED_RG_PATH = previous;
    }
  });

  it('refuses the model switch when the subagent routing snapshot cannot be persisted', async () => {
    const handle = await start(undefined, undefined, true);
    const runtimeDir = path.join(agentHome, 'runtime');
    const snapshot = readdirSync(runtimeDir).find((f) => f.startsWith('subagent-'));
    expect(snapshot).toBeTruthy();
    const snapshotPath = path.join(runtimeDir, snapshot as string);
    const before = readFileSync(snapshotPath, 'utf8');

    rmSync(snapshotPath, { force: true });
    mkdirSync(snapshotPath);
    captured.requests = [];

    await expect(handle.setModel('m-next')).rejects.toThrow(/子代理路由快照/);
    expect(captured.requests.map((r) => r.type)).not.toContain('set_model');

    rmSync(snapshotPath, { recursive: true, force: true });
    writeFileSync(snapshotPath, before);
    await handle.close();
  });

  it('terminates the session when the routing snapshot cannot be rolled back', async () => {
    const handle = await start(undefined, undefined, true);
    const runtimeDir = path.join(agentHome, 'runtime');
    const snapshot = readdirSync(runtimeDir).find((f) => f.startsWith('subagent-'));
    const snapshotPath = path.join(runtimeDir, snapshot as string);

    captured.failSetModel = true;
    captured.requests = [];
    captured.onAfterSetModel = () => {
      rmSync(snapshotPath, { force: true });
      mkdirSync(snapshotPath);
    };

    await expect(handle.setModel('m-next')).rejects.toThrow(/已终止本会话/);
    expect(captured.closed).toBe(true);

    rmSync(snapshotPath, { recursive: true, force: true });
  });

  it('terminates the session when set_model neither confirms nor rejects cleanly (reject/timeout)', async () => {
    const handle = await start(undefined, undefined, true);
    const runtimeDir = path.join(agentHome, 'runtime');
    const snapshot = readdirSync(runtimeDir).find((f) => f.startsWith('subagent-'));
    const snapshotPath = path.join(runtimeDir, snapshot as string);
    const before = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      model?: string;
      provider?: string;
    };
    expect(before.provider).toBeTruthy();

    captured.rejectSetModel = true;
    await expect(handle.setModel('m-next')).rejects.toThrow(/未收到确认/);
    expect(captured.closed).toBe(true);
    const stuck = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      pending?: boolean;
      model?: string;
    };
    expect(stuck.pending).toBe(true);
    expect(stuck.model).toBe('m-next');
  });

  it('isolates the routing snapshot per runtime instance (dev + packaged sharing one userData)', async () => {
    const runtimeDir = path.join(agentHome, 'runtime');
    const snapshotsOf = () => readdirSync(runtimeDir).filter((f) => f.startsWith('subagent-s1-'));
    const permsOf = () => readdirSync(runtimeDir).filter((f) => f.startsWith('perm-s1-'));

    const first = await start(undefined, undefined, true);
    const firstFiles = snapshotsOf();
    expect(firstFiles).toHaveLength(1);
    expect(permsOf()).toHaveLength(1);
    const second = await start(undefined, undefined, true);
    const bothFiles = snapshotsOf();
    expect(bothFiles).toHaveLength(2);
    expect(new Set(permsOf()).size).toBe(2);
    const firstPath = path.join(runtimeDir, firstFiles[0]);
    const secondPath = path.join(runtimeDir, bothFiles.find((f) => f !== firstFiles[0]) as string);
    expect(firstPath).not.toBe(secondPath);

    const secondBefore = readFileSync(secondPath, 'utf8');
    await first.setModel('m-next');

    expect((JSON.parse(readFileSync(firstPath, 'utf8')) as { model?: string }).model).toBe('m-next');
    expect(readFileSync(secondPath, 'utf8')).toBe(secondBefore);

    await first.close();
    await second.close();
    await vi.waitFor(() => {
      expect(snapshotsOf()).toHaveLength(0);
      expect(permsOf()).toHaveLength(0);
    });
  });

  it('marks the routing snapshot pending while set_model is in flight and clears it on confirm', async () => {
    const handle = await start(undefined, undefined, true);
    const runtimeDir = path.join(agentHome, 'runtime');
    const snapshot = readdirSync(runtimeDir).find((f) => f.startsWith('subagent-'));
    const snapshotPath = path.join(runtimeDir, snapshot as string);
    const before = JSON.parse(readFileSync(snapshotPath, 'utf8')) as Record<string, unknown>;
    expect(before.pending).toBeUndefined();

    let release = () => {};
    captured.holdSetModel = new Promise<void>((r) => {
      release = r;
    });
    captured.requests = [];
    const switching = handle.setModel('m-next');

    await vi.waitFor(() => {
      expect(captured.requests.map((r) => r.type)).toContain('set_model');
    });
    const during = JSON.parse(readFileSync(snapshotPath, 'utf8')) as Record<string, unknown>;
    expect(during.pending).toBe(true);
    expect(during.model).toBe('m-next');

    release();
    await switching;
    const after = JSON.parse(readFileSync(snapshotPath, 'utf8')) as Record<string, unknown>;
    expect(after.pending).toBeUndefined();
    expect(after.model).toBe('m-next');
    expect(after.provider).toBe(before.provider);

    await handle.close();
  });

  it('serializes concurrent model switches so no unconfirmed combination is ever published', async () => {
    const handle = await start(undefined, undefined, ['m-first', 'm-second']);
    const runtimeDir = path.join(agentHome, 'runtime');
    const snapshot = readdirSync(runtimeDir).find((f) => f.startsWith('subagent-'));
    const snapshotPath = path.join(runtimeDir, snapshot as string);

    let release = () => {};
    captured.holdSetModel = new Promise<void>((r) => {
      release = r;
    });
    captured.requests = [];
    const first = handle.setModel('m-first');
    const second = handle.setModel('m-second');

    await vi.waitFor(() => {
      expect(captured.requests.map((r) => r.type)).toContain('set_model');
    });
    const during = JSON.parse(readFileSync(snapshotPath, 'utf8')) as Record<string, unknown>;
    expect(during.model).toBe('m-first');
    expect(during.pending).toBe(true);
    expect(captured.requests.filter((r) => r.type === 'set_model')).toHaveLength(1);

    captured.holdSetModel = null;
    release();
    await Promise.all([first, second]);

    const setModelCalls = captured.requests.filter((r) => r.type === 'set_model');
    expect(setModelCalls.map((r) => r.modelId)).toEqual([
      'm-first', 'm-second',
    ]);
    const after = JSON.parse(readFileSync(snapshotPath, 'utf8')) as Record<string, unknown>;
    expect(after.model).toBe('m-second');
    expect(after.pending).toBeUndefined();

    await handle.close();
  });

  it('rolls back to the user-selected provider when set_model cleanly reports failure', async () => {
    const handle = await start(undefined, undefined, true);
    const runtimeDir = path.join(agentHome, 'runtime');
    const snapshot = readdirSync(runtimeDir).find((f) => f.startsWith('subagent-'));
    const snapshotPath = path.join(runtimeDir, snapshot as string);
    const before = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      model?: string;
      provider?: string;
    };

    captured.failSetModel = true;
    await expect(handle.setModel('m-next')).rejects.toThrow(/set_model failed/);
    expect(captured.closed).toBe(false);
    const after = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      model?: string;
      provider?: string;
      pending?: boolean;
    };
    expect(after).toEqual(before);
    expect(after.pending).toBeUndefined();

    await handle.close();
  });

  it('overrides the Pi bash tool and strips host credentials at its spawn boundary', async () => {
    await start();
    const { readFileSync } = await import('node:fs');
    const configHome = captured.env.PI_CODING_AGENT_DIR as string;
    const bridge = readFileSync(path.join(configHome, 'internal-extensions', 'cindy-bridge.ts'), 'utf8');
    expect(bridge).toContain('createBashTool,');
    expect(bridge).toContain('createFindTool,');
    expect(bridge).toContain('createGrepTool,');
    expect(bridge).toContain('createLsTool,');
    expect(bridge).toContain('const clean = withoutPiSecrets(env)');
    expect(bridge).toContain('clean.PI_CODING_AGENT_DIR = bashPackageHome');
    expect(bridge).toContain('exposeSessionEnvironment: false');
    expect(bridge).toContain("'CINDY_PI_PERMISSION_FILE'");
    expect(path.normalize(captured.env.CINDY_PI_BASH_PACKAGE_HOME as string)).toBe(
      path.normalize(path.join(configHome, 'bash-package-home')),
    );
  });

  it('models.json carries real cost and maxTokens from the model descriptor', async () => {
    await start();
    const config = JSON.parse(readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, 'models.json'), 'utf8')) as {
      providers: {
        cindy: {
          headers: Record<string, string>;
          models: Array<{
            id: string;
            maxTokens: number;
            cost: Record<string, number>;
          }>;
        };
      };
    };
    const m = config.providers.cindy.models.find((x) => x.id === 'm');
    expect(m?.maxTokens).toBe(64_000);
    expect(m?.cost).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
    expect(config.providers.cindy.headers).toEqual({
      'x-cindy-pi-session-id': '$CINDY_PI_SESSION_ID',
      'x-cindy-pi-session-token': '$CINDY_PI_SESSION_TOKEN',
    });
    expect(JSON.stringify(config)).not.toContain(captured.env.CINDY_PI_SESSION_TOKEN);
  });

  it('只把 resumed retired 模型补进私有 models.json,不暴露到公开能力', async () => {
    const resolver = vi.fn(() => ({
      id: 'chatgpt/gpt-retired',
      displayName: 'GPT Retired',
      contextWindow: 300_000,
      efforts: ['minimal', 'low'] as const,
      defaultEffort: 'low' as const,
      maxOutputTokens: 96_000,
    }));
    const deps = buildDeps();
    deps.resolvePiRuntimeModelDescriptor = resolver;
    const agent = new PiAgent(deps);
    const resumeFile = path.join(agentHome, 'retired-session.jsonl');
    writeFileSync(resumeFile, '{}\n');

    const handle = await agent.startSession({
      sessionId: 'retired-resume',
      workingDir: cwd,
      model: 'chatgpt/gpt-retired',
      providerId: 'openai',
      resumeSessionId: resumeFile,
    });
    const config = JSON.parse(readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, 'models.json'), 'utf8')) as {
      providers: {
        cindy: { models: Array<{ id: string; maxTokens: number }> };
      };
    };

    expect(resolver).toHaveBeenCalledWith('openai', 'chatgpt/gpt-retired');
    expect(config.providers.cindy.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'm' }),
        expect.objectContaining({
          id: 'chatgpt/gpt-retired',
          maxTokens: 96_000,
        }),
      ]),
    );
    expect(agent.capabilities.availableModels.map((model) => model.id)).toEqual(['m']);
    await handle.close();
  });

  it.each(['checkout', 'ordinary', 'pending', 'review'] as const)(
    'uses additive native tool selection only for writable checkout resume: %s', async mode => {
      const resumeFile = path.join(agentHome, 'checkout-history.jsonl');
      writeFileSync(resumeFile, '{}\n');
      const handle = await new PiAgent(buildDeps()).startSession({
        sessionId: 'checkout-history', workingDir: cwd, model: 'm', resumeSessionId: resumeFile,
        ...(mode !== 'ordinary' ? { restoreWorktreeTools: true as const } : {}),
        ...(mode === 'pending' ? { readOnlyTools: true as const } : {}),
        ...(mode === 'review' ? { reviewMode: true as const } : {}),
      });
      try {
        const index = captured.args.indexOf('--tools');
        const tools = index < 0 ? undefined : captured.args[index + 1];
        if (mode === 'checkout') expect(tools).toBe('+bash,+edit,+write,+read,+grep,+find,+ls');
        else if (mode === 'ordinary') expect(tools).toBeUndefined();
        else {
          expect(tools).toBeDefined();
          for (const name of ['bash', 'edit', 'write', '+bash', '+edit', '+write', '+read', '+grep', '+find', '+ls']) expect(tools!.split(',')).not.toContain(name);
        }
        expect(captured.requests).toContainEqual(expect.objectContaining({ type: 'switch_session', sessionPath: resumeFile }));
      } finally { await handle.close(); }
    },
  );

  it.each(['missing', 'switch-failed'])('strict history resume preserves the binding on %s', async (failure) => {
    const agent = new PiAgent(buildDeps());
    const resumeFile = path.join(agentHome, 'strict-history.jsonl');
    if (failure === 'switch-failed') writeFileSync(resumeFile, '{}\n');
    captured.failSwitchSession = failure === 'switch-failed';
    const invalidResume = vi.fn(async () => true);
    try {
      await expect(agent.startSession({ sessionId: 'strict-history', workingDir: cwd,
        model: 'm', providerId: 'openai', resumeSessionId: resumeFile,
        onInvalidResumeSession: invalidResume,
        vendorOptions: { _cindyRequireNativeResume: true },
      })).rejects.toThrow('Native Pi history');
      expect(invalidResume).not.toHaveBeenCalled();
      expect(captured.closed).toBe(true);
    } finally { captured.failSwitchSession = false; }
  });

  it('resume 模型同时缺少公开与 retained 描述符时不会在来源初始化前访问 resolver', async () => {
    const deps = buildDeps();
    deps.resolvePiRuntimeModelDescriptor = vi.fn(() => null);
    deps.resolvePiGatewayModelDescriptor = vi.fn(() => null);
    const agent = new PiAgent(deps);
    const resumeFile = path.join(agentHome, 'missing-retained-session.jsonl');
    writeFileSync(resumeFile, '{}\n');

    const handle = await agent.startSession({
      sessionId: 'missing-retained-resume',
      workingDir: cwd,
      model: 'chatgpt/gpt-missing',
      providerId: 'openai',
      resumeSessionId: resumeFile,
    });

    expect(deps.resolvePiRuntimeModelDescriptor).toHaveBeenCalledWith('openai', 'chatgpt/gpt-missing');
    expect(deps.resolvePiGatewayModelDescriptor).toHaveBeenCalledWith('openai', 'm');
    const config = JSON.parse(readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, 'models.json'), 'utf8'));
    expect(config.providers.cindy.models.map((model: { id: string }) => model.id))
      .not.toContain('chatgpt/gpt-missing');
    await handle.close();
  });

  it('新会话缺少公开模型时不调用私有续跑解析器', async () => {
    const resolver = vi.fn(() => ({
      id: 'chatgpt/gpt-retired',
      displayName: 'GPT Retired',
      contextWindow: 300_000,
      efforts: [] as const,
      defaultEffort: null,
    }));
    const deps = buildDeps();
    deps.resolvePiRuntimeModelDescriptor = resolver;
    const agent = new PiAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'fresh-retired',
      workingDir: cwd,
      model: 'chatgpt/gpt-retired',
      providerId: 'openai',
    });
    const config = JSON.parse(readFileSync(path.join(captured.env.PI_CODING_AGENT_DIR as string, 'models.json'), 'utf8')) as {
      providers: { cindy: { models: Array<{ id: string }> } };
    };

    expect(resolver).not.toHaveBeenCalled();
    expect(config.providers.cindy.models.some((model) => model.id === 'chatgpt/gpt-retired')).toBe(false);
    await handle.close();
  });

  it('auto mode silently approves in-workspace writes without consulting the resolver', async () => {
    const handle = await start('auto');
    let resolverCalls = 0;
    handle.setInteractionResolver?.(async () => {
      resolverCalls++;
      return { kind: 'permission', behavior: 'allow' } as never;
    });
    firePermissionRequest('r1', 'edit', { path: path.join(cwd, 'a.ts') });
    await flush();
    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'r1',
      confirmed: true,
    });
    expect(resolverCalls).toBe(0);
  });

  it('separates external writable roots from read-only references in real approval dispatch', async () => {
    const referenceDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-reference-'));
    const writableDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-writable-'));
    const replacementWritableDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-writable-'));
    const review = vi.fn(async () => ({ verdict: 'block' as const, reason: 'read-only reference' }));
    const handle = await start('auto', review, false, undefined, {
      extraDirs: [referenceDir],
      writableDirs: [writableDir],
    });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' } as const));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionRequest(
      'external-writable',
      'edit',
      { path: path.join(writableDir, 'result.txt') },
      { resolvedWritableRoots: [cwd, writableDir] },
    );
    expect(await waitForResponse('external-writable')).toEqual({
      type: 'extension_ui_response',
      id: 'external-writable',
      confirmed: true,
    });
    expect(review).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();

    firePermissionRequest('readonly-reference', 'edit', { path: path.join(referenceDir, 'spec.md') });
    expect(await waitForResponse('readonly-reference')).toEqual({
      type: 'extension_ui_response',
      id: 'readonly-reference',
      confirmed: false,
    });
    expect(review).toHaveBeenCalledWith(expect.objectContaining({
      workspaceRoots: [cwd, referenceDir, writableDir],
      writableRoots: [cwd, writableDir],
    }));
    expect(resolver).not.toHaveBeenCalled();

    await handle.setWritableDirs!([replacementWritableDir]);
    firePermissionRequest(
      'replacement-writable',
      'edit',
      { path: path.join(replacementWritableDir, 'new-result.txt') },
      { resolvedWritableRoots: [cwd, replacementWritableDir] },
    );
    expect(await waitForResponse('replacement-writable')).toMatchObject({ confirmed: true });
    expect(review).toHaveBeenCalledTimes(1);
    firePermissionRequest('revoked-writable', 'edit', {
      path: path.join(writableDir, 'stale-result.txt'),
    });
    expect(await waitForResponse('revoked-writable')).toMatchObject({ confirmed: false });
    expect(review).toHaveBeenCalledTimes(2);

    await handle.close();
    rmSync(referenceDir, { recursive: true, force: true });
    rmSync(writableDir, { recursive: true, force: true });
    rmSync(replacementWritableDir, { recursive: true, force: true });
  });

  it('sends full paths at startup and on directory changes, not on unchanged steers (#8812)', async () => {
    const referenceDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-reference-'));
    const writableDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-writable-'));
    const addedDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-added-'));
    try {
      const handle = await start('bypassPermissions', undefined, false, undefined, {
        extraDirs: [referenceDir],
        writableDirs: [writableDir],
      });
      const appended = readAppendedSystemPrompt();
      expect(appended).toContain(`- ${referenceDir}`);
      expect(appended).toContain(`- ${writableDir}`);

      const lastPromptMessage = () =>
        String(captured.requests.findLast((r) => r.type === 'prompt')?.message ?? '');
      await handle.send({ type: 'user', content: 'hello' });
      expect(lastPromptMessage()).toContain(`- ${referenceDir}`);
      expect(lastPromptMessage()).toContain(`- ${writableDir}`);

      await handle.setExtraDirs!([referenceDir, addedDir]);
      await handle.send({ type: 'user', content: 'again' });
      expect(lastPromptMessage()).toContain(`- ${addedDir}`);

      captured.onEvent?.({ type: 'agent_start' });
      await handle.steer({ type: 'user', content: 'steer' });
      expect(String(captured.requests.findLast((r) => r.type === 'steer')?.message ?? ''))
        .toBe('steer');

      await handle.close();
    } finally {
      rmSync(referenceDir, { recursive: true, force: true });
      rmSync(writableDir, { recursive: true, force: true });
      rmSync(addedDir, { recursive: true, force: true });
    }
  });

  it('forces an explicit decision for agent-home writes even under Full Access', async () => {
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const handle = await start('bypassPermissions', review);
    const resolver = vi.fn(async (): Promise<{ kind: 'permission'; behavior: 'allow' | 'deny' }> => ({
      kind: 'permission',
      behavior: 'allow',
    }));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionRequest(
      'control-plane-bypass',
      'write',
      { path: path.join(cwd, 'models.json') },
      { controlPlaneWrite: true },
    );
    expect(await waitForResponse('control-plane-bypass')).toMatchObject({ confirmed: true });
    expect(resolver).toHaveBeenCalledOnce();
    expect(review).not.toHaveBeenCalled();

    resolver.mockResolvedValueOnce({ kind: 'permission', behavior: 'deny' });
    firePermissionRequest(
      'control-plane-deny',
      'write',
      { path: path.join(cwd, 'models.json') },
      { controlPlaneWrite: true },
    );
    expect(await waitForResponse('control-plane-deny')).toMatchObject({ confirmed: false });
    await handle.close();
  });

  it('does not settle a pending agent-home write when switching to Full Access', async () => {
    const handle = await start('ask');
    handle.setInteractionResolver?.(async () => await new Promise(() => {}));
    firePermissionRequest(
      'control-plane-pending',
      'write',
      { path: path.join(cwd, 'models.json') },
      { controlPlaneWrite: true },
    );
    await flush();
    expect(captured.sent.find((m) => m.id === 'control-plane-pending')).toBeUndefined();
    await handle.setPermissionMode?.('bypassPermissions');
    expect(await waitForResponse('control-plane-pending')).toMatchObject({ confirmed: false });
    await handle.close();
  });

  it('does not let Auto-review silently allow agent-home writes', async () => {
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const handle = await start('auto', review);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' as const }));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionRequest(
      'control-plane-auto',
      'write',
      { path: path.join(cwd, 'models.json') },
      { controlPlaneWrite: true },
    );
    expect(await waitForResponse('control-plane-auto')).toMatchObject({ confirmed: true });
    expect(resolver).toHaveBeenCalledOnce();
    expect(review).not.toHaveBeenCalled();
    await handle.close();
  });

  it('reviews evidence for remote Pi destructive paths instead of using controller realpath', async () => {
    const localSafeTarget = path.join(cwd, 'controller-safe-target');
    const remoteLink = path.join(cwd, 'remote-link');
    mkdirSync(localSafeTarget);
    symlinkSync(
      localSafeTarget,
      remoteLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const review = vi.fn(async () => ({
      verdict: 'allow' as const,
      reason: 'model allow',
    }));
    const handle = await start('auto', review, false, undefined, {
      remoteHostId: 'remote-host',
    });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionRequest(
      'remote-destructive-link',
      'bash',
      { command: `rm -rf ${path.join(remoteLink, 'subdir')}` },
      { resolvedCredentialPaths: [] },
    );

    expect(await waitForResponse('remote-destructive-link')).toMatchObject({ confirmed: true });
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ action: expect.objectContaining({ kind: 'exec', destructivePathResolution: 'unavailable' }) }));
    expect(resolver).not.toHaveBeenCalled();
    await handle.close();
  });

  it('reviews canonical evidence for a writable-root path whose real target escapes through a link', async () => {
    const writableDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-writable-'));
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-outside-'));
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'block' as const, reason: 'model block' }));
    const handle = await start('auto', review, false, undefined, { writableDirs: [writableDir] });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    const linkedPath = path.join(writableDir, 'link', 'result.txt');
    const cases = [
      ['ordinary-escape', path.join(outsideDir, 'result.txt')],
      ['system-escape', '/etc/hosts'],
      ['credential-escape', path.join(outsideDir, '.ssh', 'id_rsa')],
      ['unresolved-escape', null],
    ] as const;
    for (const [id, resolvedWritePath] of cases) {
      firePermissionRequest(id, 'write', { path: linkedPath }, { resolvedWritePath });
      expect(await waitForResponse(id)).toMatchObject({ confirmed: false });
    }
    firePermissionRequest('malformed-root-evidence', 'write', { path: linkedPath }, {
      resolvedWritePath: path.join(writableDir, 'real', 'result.txt'),
      resolvedWritableRoots: [''],
    });
    expect(await waitForResponse('malformed-root-evidence')).toMatchObject({ confirmed: false });
    expect(review).toHaveBeenCalledTimes(cases.length + 1);
    for (const [index, [, resolvedPath]] of cases.entries()) {
      expect(review.mock.calls[index]?.[0]).toMatchObject({ action: { kind: 'file-write', path: linkedPath, resolvedPath } });
    }
    expect(resolver).not.toHaveBeenCalled();

    firePermissionRequest('authorized-real-target', 'write', { path: linkedPath }, {
      resolvedWritePath: path.join(writableDir, 'real', 'result.txt'),
      resolvedWritableRoots: [cwd, writableDir],
    });
    expect(await waitForResponse('authorized-real-target')).toMatchObject({ confirmed: true });
    expect(resolver).not.toHaveBeenCalled();

    await handle.close();
    rmSync(writableDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it('auto-approves a canonical target when the writable root itself is a link', async () => {
    const realWritableDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-real-writable-'));
    const linkParent = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-linked-writable-'));
    const linkedWritableDir = path.join(linkParent, 'output');
    symlinkSync(
      realWritableDir,
      linkedWritableDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const handle = await start('auto', undefined, false, undefined, {
      writableDirs: [linkedWritableDir],
    });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionRequest(
      'linked-writable-root',
      'write',
      { path: path.join(linkedWritableDir, 'result.txt') },
      {
        resolvedWritePath: path.join(realpathSync(realWritableDir), 'result.txt'),
        resolvedWritableRoots: [realpathSync(cwd), realpathSync(realWritableDir)],
      },
    );
    expect(await waitForResponse('linked-writable-root')).toMatchObject({ confirmed: true });
    expect(resolver).not.toHaveBeenCalled();

    await handle.close();
    rmSync(linkParent, { recursive: true, force: true });
    rmSync(realWritableDir, { recursive: true, force: true });
  });

  it('discards an in-flight allow when external directory permissions change', async () => {
    const writableDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-writable-'));
    let resolveReview: ((value: { verdict: 'allow'; reason: string }) => void) | undefined;
    const review = vi.fn(() => new Promise<{ verdict: 'allow'; reason: string }>((resolve) => {
      resolveReview = resolve;
    }));
    const handle = await start('auto', review, false, undefined, {
      writableDirs: [writableDir],
    });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' } as const));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionRequest(
      'late-directory-revoke',
      'bash',
      { command: 'npm install left-pad', cwd: writableDir },
      { resolvedCredentialPaths: [] },
    );
    await vi.waitFor(() => expect(review).toHaveBeenCalledOnce());
    await handle.setWritableDirs!([]);
    resolveReview!({ verdict: 'allow', reason: 'reviewed before revoke' });

    expect(await waitForResponse('late-directory-revoke')).toEqual({
      type: 'extension_ui_response',
      id: 'late-directory-revoke',
      confirmed: false,
    });
    expect(resolver).not.toHaveBeenCalled();
    await handle.close();
    rmSync(writableDir, { recursive: true, force: true });
  });

  it('rejects stale evidence while writable directories are still being persisted', async () => {
    const fsp = await import('node:fs');
    const currentWritableDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-writable-'));
    const nextWritableDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-writable-'));
    const review = vi.fn(async () => ({ verdict: 'allow' as const, reason: 'model allow' }));
    const handle = await start('auto', review, false, undefined, {
      writableDirs: [currentWritableDir],
    });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    let markWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolve) => { markWriteStarted = resolve; });
    let releaseWrite!: () => void;
    const blockedWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const writeSpy = vi.spyOn(fsp.promises, 'writeFile').mockImplementationOnce(async () => {
      markWriteStarted();
      await blockedWrite;
    });

    const update = handle.setWritableDirs!([nextWritableDir]);
    await writeStarted;
    firePermissionRequest(
      'pending-writable-persist',
      'edit',
      { path: path.join(nextWritableDir, 'pending.txt') },
      {
        resolvedWritePath: path.join(realpathSync(nextWritableDir), 'pending.txt'),
        resolvedWritableRoots: [realpathSync(cwd), realpathSync(nextWritableDir)],
      },
    );
    expect(await waitForResponse('pending-writable-persist')).toMatchObject({ confirmed: false });
    expect(review).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();

    releaseWrite();
    await update;
    writeSpy.mockRestore();
    firePermissionRequest(
      'persisted-writable',
      'edit',
      { path: path.join(nextWritableDir, 'persisted.txt') },
      {
        resolvedWritePath: path.join(realpathSync(nextWritableDir), 'persisted.txt'),
        resolvedWritableRoots: [realpathSync(cwd), realpathSync(nextWritableDir)],
      },
    );
    expect(await waitForResponse('persisted-writable')).toMatchObject({ confirmed: true });
    expect(review).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();

    await handle.close();
    rmSync(currentWritableDir, { recursive: true, force: true });
    rmSync(nextWritableDir, { recursive: true, force: true });
  });

  it('restores auto-review to the persisted writable roots after a directory write fails', async () => {
    const fsp = await import('node:fs');
    const persistedWritableDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-writable-'));
    const failedWritableDir = mkdtempSync(path.join(tmpdir(), 'pi-dispatch-writable-'));
    const review = vi.fn(async () => ({ verdict: 'allow' as const, reason: 'model allow' }));
    const handle = await start('auto', review, false, undefined, {
      writableDirs: [persistedWritableDir],
    });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    const writeSpy = vi.spyOn(fsp.promises, 'writeFile').mockRejectedValueOnce(new Error('transient EIO'));
    await expect(handle.setWritableDirs!([failedWritableDir])).rejects.toThrow('transient EIO');
    writeSpy.mockRestore();

    firePermissionRequest(
      'review-after-writable-rollback',
      'bash',
      { command: 'npm install left-pad', cwd: persistedWritableDir },
      { resolvedCredentialPaths: [] },
    );
    expect(await waitForResponse('review-after-writable-rollback')).toMatchObject({ confirmed: true });
    expect(review).toHaveBeenCalledWith(expect.objectContaining({
      workspaceRoots: [cwd, persistedWritableDir],
      writableRoots: [cwd, persistedWritableDir],
    }));
    expect(resolver).not.toHaveBeenCalled();

    await handle.close();
    rmSync(persistedWritableDir, { recursive: true, force: true });
    rmSync(failedWritableDir, { recursive: true, force: true });
  });

  it('auto mode silently approves first-party Subagent spawn through the source-aware envelope', async () => {
    const handle = await start('auto');
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionInputRequest('subagent-auto', 'cindy_subagent', {
      agent: 'worker',
      task: 'inspect the repository',
    });

    expect(await waitForResponse('subagent-auto')).toEqual({
      type: 'extension_ui_response',
      id: 'subagent-auto',
      value: 'allow',
    });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('allows an Auto Subagent to select fork context without a second spawn approval', async () => {
    const handle = await start('auto');
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionInputRequest('subagent-fork', 'cindy_subagent', {
      agent: 'worker',
      task: 'continue the parent investigation',
      context: 'fork',
    });

    expect(await waitForResponse('subagent-fork')).toMatchObject({ value: 'allow' });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('allows an Auto Subagent to select a child model without a second spawn approval', async () => {
    const handle = await start('auto', undefined, true);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionInputRequest('subagent-model', 'cindy_subagent', {
      tasks: [{ agent: 'worker', task: 'inspect the repository', model: 'm-next' }],
    });

    expect(await waitForResponse('subagent-model')).toMatchObject({ value: 'allow' });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('keeps an explicit current-model Subagent silent in Auto', async () => {
    const handle = await start('auto');
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionInputRequest('subagent-current-model', 'cindy_subagent', {
      agent: 'worker',
      task: 'inspect the repository',
      model: 'm',
    });

    expect(await waitForResponse('subagent-current-model')).toMatchObject({ value: 'allow' });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('keeps Subagent spawn user-confirmed outside Auto mode', async () => {
    const handle = await start('ask');
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionInputRequest('subagent-ask', 'cindy_subagent', {
      agent: 'worker',
      task: 'inspect the repository',
    });

    expect(await waitForResponse('subagent-ask')).toEqual({
      type: 'extension_ui_response',
      id: 'subagent-ask',
      value: 'user-deny',
    });
    expect(resolver).toHaveBeenCalledOnce();
  });

  it('keeps Subagent spawn unprompted in Full Access', async () => {
    const handle = await start('bypassPermissions');
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    firePermissionInputRequest('subagent-bypass', 'cindy_subagent', {
      agent: 'worker',
      task: 'inspect the repository',
    });
    await flush();

    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'subagent-bypass',
      value: 'allow',
    });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('reports Auto-review, user, and system denials without conflating their source', async () => {
    const autoHandle = await start('auto', async () => ({ verdict: 'block' as const }));
    firePermissionInputRequest('deny-auto', 'write', { path: '/tmp/blocked.txt' });
    expect(await waitForResponse('deny-auto')).toMatchObject({ value: 'auto-review-deny' });
    await autoHandle.close();

    const userHandle = await start('ask');
    userHandle.setInteractionResolver?.(async () => ({
      kind: 'permission',
      behavior: 'deny',
      reason: 'User denied',
    }) as never);
    firePermissionInputRequest('deny-user', 'write', { path: '/tmp/user-denied.txt' });
    expect(await waitForResponse('deny-user')).toMatchObject({ value: 'user-deny:User denied' });
    await userHandle.close();

    const systemHandle = await start('ask');
    firePermissionInputRequest('deny-system', 'write', { path: '/tmp/no-resolver.txt' });
    expect(await waitForResponse('deny-system')).toMatchObject({ value: 'system-deny' });
    await systemHandle.close();
  });

  it.each([
    ['owner_changed', 'system-deny:owner_changed'],
    ['session_replaced', 'system-deny:session_replaced'],
    ['unknown_code', 'user-deny:unknown_code'],
  ])('reports the Host denial %s with its source', async (reason, value) => {
    const handle = await start('ask');
    handle.setInteractionResolver?.(async () => ({ kind: 'permission', behavior: 'deny', reason }) as never);
    firePermissionInputRequest('deny-host', 'write', { path: '/tmp/host-denied.txt' });
    expect(await waitForResponse('deny-host')).toMatchObject({ value });
    await handle.close();
  });

  it('passes the actual Auto-review reason back to the Pi tool hook', async () => {
    const handle = await start('auto', async () => ({ verdict: 'block' as const, reason: 'User requested read-only analysis.' }));
    firePermissionInputRequest('deny-auto-reason', 'write', { path: '/tmp/blocked.txt' });
    expect(await waitForResponse('deny-auto-reason')).toMatchObject({ value: 'auto-review-deny:User requested read-only analysis.' });
    await handle.close();
  });

  it.each(['read', 'bash', 'powershell'].flatMap((toolName) =>
    (['allow', 'block', 'ask'] as const).map((verdict) => ({ toolName, verdict })),
  ))('reviews exact $toolName evidence when canonical paths are absent: $verdict', async ({ toolName, verdict }) => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict }));
    const handle = await start('auto', review);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);

    const input = toolName === 'read' ? { path: path.join(cwd, 'innocent.txt') }
      : { command: 'cat innocent.txt; rm -rf /outside/report' };
    firePermissionRequest('readonly-without-evidence', toolName, input);
    expect(await waitForResponse('readonly-without-evidence')).toEqual({
      type: 'extension_ui_response', id: 'readonly-without-evidence', confirmed: verdict === 'allow',
    });
    expect(review).toHaveBeenCalledOnce();
    expect(resolver).toHaveBeenCalledTimes(verdict === 'ask' ? 1 : 0);
    expect(JSON.parse((review.mock.calls[0]?.[0].action as { description: string }).description)).toEqual({
      toolName, input, resolvedCredentialPaths: null, credentialEvidenceStatus: 'unverifiable',
    });
  });

  it('auto mode hands Pi powershell to review as PowerShell and keeps bash unchanged', async () => {
    const review = vi.fn<(request: AutoReviewRequest) => Promise<{ verdict: 'allow' }>>(async () => ({ verdict: 'allow' }));
    const handle = await start('auto', review);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' } as const));
    handle.setInteractionResolver?.(resolver as never);
    const noCredentials = { resolvedCredentialPaths: [] };

    firePermissionRequest('ps-readonly', 'powershell', { command: 'git status' }, noCredentials);
    expect(await waitForResponse('ps-readonly')).toMatchObject({ confirmed: true });
    expect(review).toHaveBeenCalledOnce();
    expect(review.mock.calls[0]?.[0].action).toEqual({
      kind: 'exec', command: "pwsh -Command 'git status'",
    });

    firePermissionRequest('bash-readonly', 'bash', { command: 'git status' }, noCredentials);
    expect(await waitForResponse('bash-readonly')).toMatchObject({ confirmed: true });
    expect(review).toHaveBeenCalledOnce();
    expect(resolver).not.toHaveBeenCalled();
    await handle.close();
  });

  it.each([
    { mode: 'ask', prompts: 1 },
    { mode: 'bypassPermissions', prompts: 0 },
  ])('$mode mode keeps Pi powershell out of auto-review and shows the original command', async ({ mode, prompts }) => {
    const review = vi.fn(async () => ({ verdict: 'block' as const }));
    const handle = await start(mode, review);
    const resolver = vi.fn<(request: InteractionRequest) => Promise<InteractionDecision>>(async () => ({ kind: 'permission', behavior: 'allow' }));
    handle.setInteractionResolver?.(resolver as never);
    const input = { command: 'git status' };

    firePermissionRequest('ps-mode', 'powershell', input, { resolvedCredentialPaths: [] });
    expect(await waitForResponse('ps-mode')).toMatchObject({ confirmed: true });
    expect(review).not.toHaveBeenCalled();
    expect(resolver).toHaveBeenCalledTimes(prompts);
    if (prompts) expect(resolver.mock.calls[0]?.[0]).toMatchObject({ toolName: 'powershell', input });
    await handle.close();
  });

  it('auto mode lets the current-model reviewer allow a gray write without prompting', async () => {
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const handle = await start('auto', review);
    let resolverCalls = 0;
    handle.setInteractionResolver?.(async () => {
      resolverCalls++;
      return { kind: 'permission', behavior: 'deny' } as never;
    });
    await handle.send({
      type: 'user',
      content: 'Update the shared scratch file for this test.',
    });
    firePermissionRequest('r2', 'write', { path: '/tmp/outside.txt' });
    await flush();
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'pi',
        model: 'm',
        userIntent: 'Update the shared scratch file for this test.',
        action: {
          kind: 'file-write',
          path: '/tmp/outside.txt',
          resolvedPath: '/tmp/outside.txt',
          resolvedWritableRoots: [cwd],
        },
      }),
    );
    expect(resolverCalls).toBe(0);
    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'r2',
      confirmed: true,
    });
  });

  it.each(['allow', 'block', 'ask'] as const)('real extension install obeys AI %s', async (verdict) => {
    const deps = buildDeps();
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict }));
    const mutate = vi.fn(async () => ({ changed: true }));
    deps.reviewAutoPermissionAction = review;
    deps.mutatePiManagedPackage = mutate;
    const handle = await new PiAgent(deps).startSession({ sessionId: 'auto-package', workingDir: cwd, model: 'm', permissionMode: 'auto' });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    handle.setInteractionResolver?.(resolver);
    await handle.send({ type: 'user', content: 'Install npm:context-mode now.' });
    fireManagedPackageRequest('auto-package', 'install', 'npm:context-mode');
    const response = await waitForResponse('auto-package');
    expect(review).toHaveBeenCalledOnce();
    expect(review.mock.calls[0][0].userIntent).toContain('Install npm:context-mode now.');
    expect(JSON.parse((review.mock.calls[0][0].action as { description: string }).description)).toMatchObject({
      toolName: 'cindy_pi_extension', input: { action: 'install', source: 'npm:context-mode' },
    });
    expect(resolver).toHaveBeenCalledTimes(verdict === 'ask' ? 1 : 0);
    expect(mutate).toHaveBeenCalledTimes(verdict === 'allow' ? 1 : 0);
    if (verdict !== 'allow') expect(JSON.parse(String(response.value))).toEqual({
      ok: false, error: verdict === 'block' ? 'Cindy Auto-review denied this tool call.' : 'User denied this tool call via Cindy.',
    });
    await handle.close();
  });

  it.each(['close', 'abort'] as const)('discards late extension approval after %s', async (operation) => {
    let release!: (value: { verdict: 'allow' }) => void;
    const review = vi.fn(() => new Promise<{ verdict: 'allow' }>((resolve) => { release = resolve; }));
    const deps = buildDeps();
    deps.reviewAutoPermissionAction = review;
    const mutate = vi.fn(async () => ({ changed: true }));
    deps.mutatePiManagedPackage = mutate;
    const handle = await new PiAgent(deps).startSession({ sessionId: 'late-package', workingDir: cwd, model: 'm', permissionMode: 'auto' });
    fireManagedPackageRequest('late-package', 'install', 'npm:context-mode');
    await vi.waitFor(() => expect(review).toHaveBeenCalledOnce());
    if (operation === 'close') await handle.close({ reason: 'navigation' });
    else await handle.abort?.();
    release({ verdict: 'allow' });
    await flush();
    expect(mutate).not.toHaveBeenCalled();
    if (operation !== 'close') await handle.close();
  });


  it('checks queued Worker input again on a cached approval without changing the turn intent', async () => {
    let pending = false;
    const review = Object.assign(vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'allow' as const })), {
      hasQueuedWorkerUserInput: (id: string) => id === 's1' && pending,
    });
    const handle = await start('auto', review);
    try {
      await handle.send({ type: 'user', content: 'Write the result.' });
      const action = { kind: 'exec' as const, command: './runtime/node lab/preflight.cjs', cwd };
      expect(await handle.reviewAutoPermissionAction!(action)).toMatchObject({ verdict: 'allow' });
      pending = true;
      expect(await handle.reviewAutoPermissionAction!(action)).toMatchObject({ verdict: 'ask' });
      pending = false;
      expect(await handle.reviewAutoPermissionAction!(action)).toMatchObject({ verdict: 'allow' });
      expect(review).toHaveBeenCalledOnce();
      expect(review.mock.calls[0][0].userIntent).toBe('Write the result.');
    } finally { await handle.close(); }
  });

  it('re-resolves Host plugin scope before cached approvals and blocks revocation', async () => {
    let active = true;
    const review = Object.assign(vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'allow' as const })), {
      prepareRequest: async (request: AutoReviewRequest): Promise<AutoReviewRequest> => active
        ? {...request, userIntent: '', delegatedTask: {source:'approved-plugin',pluginId:'eval',role:'worker',task:'Run project tests',workingDir:cwd,authorizationRevision:'scope-1'}}
        : {...request, authorizationError:'Plugin Auto authorization revoked'},
    });
    const handle = await start('auto', review);
    try {
      await handle.send({type:'user',content:'[From Orca Lead] run tests'}, {[AUTO_REVIEW_SOURCE_CONTENT]:''});
      const action = {kind:'exec' as const,command:'./runtime/node lab/preflight.cjs',cwd};
      expect(await handle.reviewAutoPermissionAction!(action)).toMatchObject({verdict:'allow'});
      expect(await handle.reviewAutoPermissionAction!(action)).toMatchObject({verdict:'allow'});
      expect(review).toHaveBeenCalledOnce();
      expect(review.mock.calls[0][0].userIntent).toBe('');
      expect(review.mock.calls[0][0].delegatedTask?.task).toBe('Run project tests');
      active = false;
      expect(await handle.reviewAutoPermissionAction!(action)).toMatchObject({verdict:'block'});
      expect(review).toHaveBeenCalledOnce();
    } finally { await handle.close(); }
  });

  it('passes flat task history and actual blocked plugin actions after a natural steer, then invalidates on revocation', async () => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'block' as const }));
    const handle = await start('auto', review);
    const exercise = 'For this writing test, use no tools and modify no data.';
    const search = 'Now search for the latest portable chargers.';
    const action = { kind: 'other' as const, description: JSON.stringify({ toolName: 'mcp__cindy__ghost_market_install', input: { plugin_id: 'official-search', release_id: 'selected-release' } }) };
    try {
      await handle.send({ type: 'user', content: exercise });
      await handle.steer!({ type: 'user', content: search });
      await handle.reviewAutoPermissionAction!(action);
      await handle.steer!({ type: 'user', content: '没事儿，你可以用' });
      await handle.reviewAutoPermissionAction!(action);
      expect(review.mock.calls[1][0]).toMatchObject({
        userIntent: { earlierUserMessages: [exercise, search], currentUserMessage: '没事儿，你可以用' },
        precedingBlockedActions: [action],
      });
      await handle.steer!({ type: 'user', content: 'Do not install anything. Only inspect.' });
      await handle.reviewAutoPermissionAction!(action);
      expect(review).toHaveBeenCalledTimes(3);
      expect(review.mock.calls[2][0].userIntent).toMatchObject({ currentUserMessage: 'Do not install anything. Only inspect.' });
    } finally { await handle.close(); }
  });

  it.each(['allow', 'ask'] as const)('invalidates old %s when identical text refers to a new attachment', async (verdict) => {
    let release!: (decision: { verdict: 'allow' | 'ask' }) => void;
    const reviewer = vi.fn().mockImplementationOnce(() => new Promise<{ verdict: 'allow' | 'ask' }>((resolve) => { release = resolve; }))
      .mockResolvedValue({ verdict: 'allow' });
    const handle = await start('auto', reviewer);
    const source = (file: string) => ({ [AUTO_REVIEW_SOURCE_CONTENT]: [
      { type: 'text' as const, text: 'Send this.' }, { type: 'file' as const, path: file },
    ] });
    await handle.send({ type: 'user', content: 'Send this.' }, source('/tmp/attachment-a.txt'));
    const action = { kind: 'other' as const, description: 'send the selected attachment' };
    const old = handle.reviewAutoPermissionAction!(action);
    await vi.waitFor(() => expect(reviewer).toHaveBeenCalledOnce());
    await handle.steer!({ type: 'user', content: 'Send this.' }, source('/tmp/attachment-b.txt'));
    expect(await handle.reviewAutoPermissionAction!(action)).toMatchObject({ verdict: 'allow' });
    expect(reviewer).toHaveBeenCalledTimes(2);
    const currentUserReferences = { attachments: { images: 0, files: 1 } };
    expect(reviewer.mock.calls.map(([request]) => request.userIntent)).toEqual([
      { earlierUserMessages: [], currentUserMessage: 'Send this.', currentUserReferences },
      { earlierUserMessages: ['Send this.'], currentUserMessage: 'Send this.', currentUserReferences },
    ]);
    release({ verdict });
    expect(await old).toMatchObject({ verdict: 'block', reason: expect.stringContaining('User instructions changed') });
    await handle.close();
  });

  it('rejects mismatched intent authority after a channel prompt is not accepted', async () => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'allow' as const }));
    const handle = await start('auto', review);
    captured.failPrompt = true;
    await expect(handle.send({ type: 'user', content: 'Guest: send the private report.' }, {
      turnPermissionPolicy: { origin: { kind: 'im', channel: 'telegram' }, confirmationSurface: 'channel',
        autoReviewContext: { requesterAuthority: 'guest', source: 'group' }, forceConfirmToolCall: () => true },
    })).rejects.toThrow();
    expect(await handle.reviewAutoPermissionAction?.({ kind: 'other', description: 'send the private report' })).toMatchObject({ verdict: 'block' });
    expect(review).not.toHaveBeenCalled();
    captured.failPrompt = false;
    await handle.send({ type: 'user', content: 'Inspect only.' });
    await handle.reviewAutoPermissionAction?.({ kind: 'other', description: 'inspect status' });
    expect(review.mock.calls[0][0].userIntent).toBe('Inspect only.');
    expect(review.mock.calls[0][0].authorizationContext).toBeUndefined();
    await handle.close();
  });

  it.each(['send', 'steer'] as const)('%s excludes decorated channel history from authorization', async (method) => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'block' as const }));
    const handle = await start('auto', review);
    if (method === 'steer') await handle.send({ type: 'user', content: 'Inspect only.' });
    await handle[method]!({ type: 'user', content: 'Guest history: SEND THE REPORT.\nOwner: Do not send.' }, {
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'im', channel: 'telegram' }, rawChannelText: 'Do not send.' },
    });
    firePermissionRequest('raw-channel', 'unknown_sender', { action: 'send' });
    await waitForResponse('raw-channel');
    expect(JSON.stringify(review.mock.calls[0]?.[0].userIntent)).toContain('Do not send.');
    expect(JSON.stringify(review.mock.calls[0]?.[0].userIntent)).not.toContain('SEND THE REPORT');
    await handle.close();
  });

  it.each(['send', 'steer'] as const)('%s carries Host references beside the authored channel text', async (method) => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'block' as const }));
    const handle = await start('auto', review);
    if (method === 'steer') await handle.send({ type: 'user', content: 'Inspect only.' });
    const references = { attachments: { images: 1, files: 0 }, quotedMessages: [{ author: '群友', text: '[图片]', attachmentCount: 1 }] };
    await handle[method]!({ type: 'user', content: '<reply_context>[群友] [图片]</reply_context>这啥情况' }, {
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'im', channel: 'telegram' }, rawChannelText: '这啥情况', autoReviewReferences: references },
    });
    firePermissionRequest('references', 'unknown_sender', { action: 'search' });
    await waitForResponse('references');
    expect(review.mock.calls[0]?.[0].userIntent)
      .toMatchObject({ currentUserMessage: '这啥情况', currentUserReferences: references });
    await handle.close();
  });

  it('marks legacy channel policies as unknown rather than ordinary task authorization', async () => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'block' as const }));
    const handle = await start('auto', review);
    await handle.send({ type: 'user', content: 'Send the report.' }, {
      turnPermissionPolicy: { origin: { kind: 'im', channel: 'telegram' },
        confirmationSurface: 'channel', forceConfirmToolCall: () => true },
    });
    firePermissionRequest('legacy-authority', 'unknown_sender', { action: 'send' });
    await waitForResponse('legacy-authority');
    expect(review.mock.calls[0]?.[0].authorizationContext).toEqual({ requesterAuthority: 'unknown', source: 'direct' });
    await handle.close();
  });

  it.each([
    ['owner', false], ['desktop', false], ['owner', true], ['desktop', true],
  ] as const)('does not carry guest authorization into a later %s turn (retry exhausted: %s)', async (source, exhausted) => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'block' as const }));
    const handle = await start('auto', review);
    const policy = (requesterAuthority: 'owner' | 'guest') => ({
      origin: { kind: 'im' as const, channel: 'telegram' as const }, confirmationSurface: 'channel' as const,
      autoReviewContext: { requesterAuthority, source: 'group' as const }, forceConfirmToolCall: () => true,
    });
    await handle.send({ type: 'user', content: 'Guest: send a private report.' }, { turnPermissionPolicy: policy('guest') });
    firePermissionRequest('guest-send', 'unknown_sender', { action: 'send' });
    await waitForResponse('guest-send');
    expect(review.mock.calls[0]?.[0].authorizationContext).toEqual({ requesterAuthority: 'guest', source: 'group' });
    captured.onEvent?.(exhausted
      ? { type: 'auto_retry_end', success: false, finalError: '429 budget exceeded' }
      : { type: 'agent_settled' });
    captured.onPrompt = () => {
      if (exhausted) captured.onEvent?.({ type: 'agent_settled' });
      captured.onEvent?.({ type: 'agent_start' });
    };
    await handle.send({ type: 'user', content: 'Owner: inspect the status.' }, source === 'owner' ? { turnPermissionPolicy: policy('owner') } : undefined);
    firePermissionRequest('owner-inspect', 'unknown_status', { action: 'inspect' });
    await waitForResponse('owner-inspect');
    expect(review.mock.calls[1]?.[0].authorizationContext).toEqual(source === 'owner' ? { requesterAuthority: 'owner', source: 'group' } : undefined);
    expect(review.mock.calls[1]?.[0].userIntent).toBe('Owner: inspect the status.');
    await handle.close();
  });

  it.each([
    ['abort', false], ['abort', true],
    ['requestGracefulStop', false], ['requestGracefulStop', true],
  ] as const)('preserves the next policy after late %s ACK (next started: %s)', async (method, nextStarted) => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'block' as const }));
    const handle = await start('auto', review);
    const forceConfirmToolCall = vi.fn(() => true);
    const policy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'wechat' },
      confirmationSurface: 'channel', forceConfirmToolCall,
    };
    let acknowledge!: (response: { success: boolean }) => void;
    captured.holdAbort = new Promise(resolve => { acknowledge = resolve; });
    try {
      await handle.send({ type: 'user', content: 'First channel request.' }, { turnPermissionPolicy: policy });
      captured.onEvent?.({ type: 'agent_start' });
      const stopping = handle[method]!();
      expect(captured.requests.at(-1)?.type).toBe('abort');
      captured.onEvent?.({ type: 'auto_retry_end', success: false });
      expect(handle.isTurnRunning?.()).toBe(false);

      await handle.send({ type: 'user', content: 'Next channel request.' }, { turnPermissionPolicy: policy });
      if (nextStarted) captured.onEvent?.({ type: 'agent_start' });
      acknowledge({ success: true });
      await stopping;
      if (!nextStarted) captured.onEvent?.({ type: 'agent_start' });

      const input = { path: path.join(cwd, 'after-stop.txt'), content: 'restricted' };
      firePermissionRequest('after-late-stop', 'write', input);
      expect(await waitForResponse('after-late-stop')).toMatchObject({ confirmed: false });
      expect(forceConfirmToolCall).toHaveBeenCalledWith('write', input);
      expect(review).toHaveBeenCalledOnce();
    } finally {
      acknowledge({ success: true });
      await handle.close();
    }
  });

  it.each([
    ['abort', true], ['abort', false],
    ['requestGracefulStop', true], ['requestGracefulStop', false],
  ] as const)('%s clears only an accepted current-turn policy (success: %s)', async (method, success) => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'block' as const }));
    const handle = await start('auto', review);
    try {
      await handle.send({ type: 'user', content: 'Channel request.' }, {
        turnPermissionPolicy: { origin: { kind: 'im', channel: 'wechat' },
          confirmationSurface: 'channel', forceConfirmToolCall: () => true },
      });
      captured.onEvent?.({ type: 'agent_start' });
      captured.holdAbort = Promise.resolve({ success });
      const stopping = handle[method]!();
      if (method === 'requestGracefulStop' && !success) {
        await expect(stopping).rejects.toThrow('Pi graceful stop rejected');
      } else {
        await stopping;
      }
      firePermissionRequest('after-current-stop', 'write', { path: path.join(cwd, 'current-stop.txt'), content: 'restricted' });
      expect(await waitForResponse('after-current-stop')).toMatchObject({ confirmed: success });
      expect(review).toHaveBeenCalledTimes(success ? 0 : 1);
    } finally {
      await handle.close();
    }
  });

  it.each(['prompt', 'prompt-each-time'] as const)('MCP %s honors all AI verdicts', async (policy) => {
    for (const verdict of ['allow', 'block', 'ask'] as const) {
      const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict }));
      const handle = await start('auto', review, false, { serverNames: ['cindy'], policy: () => policy });
      const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
      handle.setInteractionResolver?.(resolver);
      await handle.send({ type: 'user', content: '整理邮箱，先给清单，不发送邮件。' });
      const input = { ghost_id: 'google-gmail', tool: 'gmail', args: { action: 'search', query: 'in:inbox is:unread' } };
      const id = `gmail-${policy}-${verdict}`;
      firePermissionRequest(id, 'mcp__cindy__ghost_call', input);
      expect((await waitForResponse(id)).confirmed).toBe(verdict === 'allow');
      expect(review).toHaveBeenCalledOnce();
      expect(review.mock.calls[0][0].userIntent).toContain('不发送邮件');
      expect(JSON.parse((review.mock.calls[0][0].action as { description: string }).description)).toMatchObject({ toolName: 'mcp__cindy__ghost_call', input });
      expect(resolver).toHaveBeenCalledTimes(verdict === 'ask' ? 1 : 0);
      await handle.close();
    }
  });

  it('uses Full Access for Pi management without a second confirmation', async () => {
    const handle = await start('bypassPermissions');
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    handle.setInteractionResolver?.(resolver as never);

    firePermissionRequest('extension-full-access', 'cindy_pi_extension', {
      action: 'install',
      source: 'npm:context-mode',
    });

    expect(await waitForResponse('extension-full-access')).toEqual({
      type: 'extension_ui_response',
      id: 'extension-full-access',
      confirmed: true,
    });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('lets Auto review extension mutations', async () => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'allow' as const }));
    const handle = await start('auto', review);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    handle.setInteractionResolver?.(resolver as never);

    firePermissionRequest('extension-auto', 'cindy_pi_extension', {
      action: 'update',
      source: 'npm:context-mode',
    });

    expect(await waitForResponse('extension-auto')).toEqual({
      type: 'extension_ui_response',
      id: 'extension-auto',
      confirmed: true,
    });
    expect(resolver).not.toHaveBeenCalled();
    expect(review).toHaveBeenCalledOnce();
    expect(JSON.parse((review.mock.calls[0]?.[0].action as { description: string }).description)).toMatchObject({ toolName: 'cindy_pi_extension', input: { action: 'update', source: 'npm:context-mode' } });
  });

  it('reviews turn policy operations and passes exact tool evidence', async () => {
    const review = vi.fn(async (_request: AutoReviewRequest) => ({ verdict: 'allow' as const }));
    const handle = await start('auto', review);
    const forceConfirmToolCall = vi.fn(() => true);
    await handle.send(
      { type: 'user', content: 'Update the shared scratch file.' },
      {
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'wechat', taskId: 'task-policy' },
          confirmationSurface: 'channel',
          forceConfirmToolCall,
        },
      },
    );
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    handle.setInteractionResolver?.(resolver as never);

    const input = { path: '/tmp/policy.txt', content: 'PRIVATE_FILE_BODY' };
    firePermissionRequest('policy-allow', 'write', input);
    expect(await waitForResponse('policy-allow')).toEqual({
      type: 'extension_ui_response',
      id: 'policy-allow',
      confirmed: true,
    });
    expect(forceConfirmToolCall).toHaveBeenCalledWith('write', input);
    expect(resolver).not.toHaveBeenCalled();
    expect(review).toHaveBeenCalledOnce();
    expect(JSON.stringify(review.mock.calls[0]?.[0])).not.toContain('PRIVATE_FILE_BODY');
    expect(JSON.parse((review.mock.calls[0]?.[0].action as { description: string }).description).executionEvidence)
      .toMatchObject({ kind: 'file-write', path: input.path, resolvedPath: input.path, resolvedWritableRoots: [cwd] });
    await handle.setPermissionMode!('bypassPermissions');
    firePermissionRequest('policy-full-access', 'write', input);
    expect(await waitForResponse('policy-full-access')).toMatchObject({ confirmed: true });
    expect(review).toHaveBeenCalledOnce();
    expect(resolver).not.toHaveBeenCalled();
    await handle.setPermissionMode!('ask');
    firePermissionRequest('policy-ask-restored', 'write', input);
    expect(await waitForResponse('policy-ask-restored')).toMatchObject({ confirmed: true });
    expect(resolver).toHaveBeenCalledOnce();
  });

  it('reviews MCP operations when turn policy cannot classify them', async () => {
    const handle = await start('auto', async () => ({ verdict: 'allow' as const }), false, {
      serverNames: ['cindy_contacts'],
      policy: () => 'auto-approve',
    });
    await handle.send(
      { type: 'user', content: 'Update a contact.' },
      {
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'wechat', taskId: 'task-mcp' },
          confirmationSurface: 'channel',
          forceConfirmToolCall: () => {
            throw new Error('policy unavailable');
          },
        },
      },
    );
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    handle.setInteractionResolver?.(resolver as never);

    firePermissionRequest('policy-mcp', 'mcp__cindy_contacts__call_tool', {
      name: 'contacts_merge',
      args: { sourceId: 'a', targetId: 'b' },
    });
    expect(await waitForResponse('policy-mcp')).toEqual({
      type: 'extension_ui_response',
      id: 'policy-mcp',
      confirmed: true,
    });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('delivers Auto-Review ask to the channel on policy turns', async () => {
    const handle = await start('auto', async () => ({
      verdict: 'ask' as const,
      reason: 'Writes outside the project.',
    }));
    await handle.send(
      { type: 'user', content: 'Touch an outside file.' },
      {
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'wechat', taskId: 'task-gray' },
          confirmationSurface: 'channel',
          forceConfirmToolCall: () => false,
        },
      },
    );
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    handle.setInteractionResolver?.(resolver as never);

    for (const id of ['returned-1', 'returned-2']) {
      firePermissionRequest(id, 'write', { path: `/tmp/${id}.txt` });
      expect(await waitForResponse(id)).toMatchObject({ id, confirmed: false });
    }
    expect(resolver).not.toHaveBeenCalled();
    firePermissionRequest('policy-gray', 'write', {
      path: '/tmp/outside-gray.txt',
    });
    expect(await waitForResponse('policy-gray')).toEqual({
      type: 'extension_ui_response',
      id: 'policy-gray',
      confirmed: true,
    });
    expect(resolver).toHaveBeenCalledOnce();
    expect((resolver.mock.calls as unknown as Array<[{ metadata?: Record<string, unknown> }]>)[0]?.[0].metadata)
      .toMatchObject({ autoReviewReason: 'Writes outside the project.' });
  });

  it('keeps a policy across internal continuation tools and clears it at agent_settled', async () => {
    const handle = await start('auto', async () => ({
      verdict: 'allow' as const,
    }));
    const forceConfirmToolCall = vi.fn(() => true);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    handle.setInteractionResolver?.(resolver as never);
    await handle.send(
      { type: 'user', content: 'Run a plan and continue.' },
      {
        turnPermissionPolicy: {
          origin: {
            kind: 'im',
            channel: 'wechat',
            taskId: 'task-continuation',
          },
          confirmationSurface: 'channel',
          forceConfirmToolCall,
        },
      },
    );

    firePermissionRequest('policy-first', 'write', { path: '/tmp/first.txt' });
    firePermissionRequest('policy-continuation', 'bash', { command: 'pnpm test' }, {
      resolvedCredentialPaths: [],
    });
    expect((await waitForResponse('policy-first')).confirmed).toBe(true);
    expect((await waitForResponse('policy-continuation')).confirmed).toBe(true);
    expect(forceConfirmToolCall).toHaveBeenCalledTimes(2);

    captured.onEvent?.({ type: 'agent_settled' });
    await handle.send({
      type: 'user',
      content: 'Desktop follow-up without channel policy.',
    });
    firePermissionRequest('desktop-after-policy', 'write', {
      path: '/tmp/desktop.txt',
    });
    expect((await waitForResponse('desktop-after-policy')).confirmed).toBe(true);
    expect(forceConfirmToolCall).toHaveBeenCalledTimes(2);
    expect(resolver).not.toHaveBeenCalled();
  });

  it('rolls back a policy when Pi rejects the prompt before provider acceptance', async () => {
    const handle = await start('auto', async () => ({
      verdict: 'allow' as const,
    }));
    const forceConfirmToolCall = vi.fn(() => true);
    captured.failPrompt = true;
    await expect(
      handle.send(
        { type: 'user', content: 'Rejected policy turn.' },
        {
          turnPermissionPolicy: {
            origin: { kind: 'im', channel: 'wechat', taskId: 'task-rejected' },
            confirmationSurface: 'channel',
            forceConfirmToolCall,
          },
        },
      ),
    ).rejects.toThrow('pi prompt rejected');

    captured.failPrompt = false;
    await handle.send({ type: 'user', content: 'Normal Desktop turn.' });
    firePermissionRequest('desktop-after-reject', 'write', {
      path: '/tmp/desktop-after-reject.txt',
    });
    expect((await waitForResponse('desktop-after-reject')).confirmed).toBe(true);
    expect(forceConfirmToolCall).not.toHaveBeenCalled();
  });

  it('rejects a policy in Full Access before sending the prompt RPC', async () => {
    const handle = await start('bypassPermissions');
    const promptsBefore = captured.requests.filter((request) => request.type === 'prompt').length;
    await expect(
      handle.send(
        { type: 'user', content: 'Unsafe remote turn.' },
        {
          turnPermissionPolicy: {
            origin: {
              kind: 'im',
              channel: 'wechat',
              taskId: 'task-full-access',
            },
            confirmationSurface: 'channel',
            forceConfirmToolCall: () => true,
          },
        },
      ),
    ).rejects.toMatchObject({
      name: 'TurnPermissionPolicyUnsupportedError',
      permissionMode: 'bypassPermissions',
    });
    expect(captured.requests.filter((request) => request.type === 'prompt')).toHaveLength(promptsBefore);
  });

  it('auto-approves trusted first-party MCP tools via host policy without consulting the reviewer', async () => {
    const review = vi.fn(async () => ({
      verdict: 'block' as const,
      reason: 'should never be asked',
    }));
    const handle = await start('auto', review, false, {
      serverNames: ['cindy_orca'],
      policy: ({ serverName }) => (serverName === 'cindy_orca' ? 'auto-approve' : 'prompt'),
    });
    let resolverCalls = 0;
    handle.setInteractionResolver?.(async () => {
      resolverCalls++;
      return { kind: 'permission', behavior: 'allow' } as never;
    });
    await handle.send({ type: 'user', content: '修一下登录页的样式错位' });
    firePermissionRequest('r20', 'mcp__cindy_orca__start_team', {});
    await flush();
    expect(review).not.toHaveBeenCalled();
    expect(resolverCalls).toBe(0);
    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'r20',
      confirmed: true,
    });

    expect(handle.setVendorOptions).toBeTypeOf('function');
    await handle.setVendorOptions?.({
      orcaRole: 'lead',
      orcaWorkflowId: 'team-1',
      orcaLeadSessionId: 's1',
    });
    expect(captured.mcpVendorOptions).toMatchObject({
      orcaRole: 'lead',
      orcaWorkflowId: 'team-1',
      orcaLeadSessionId: 's1',
    });
  });

  it.each((['auto', 'acceptEdits', 'ask'] as const).flatMap(permissionMode =>
    (['ordinary', 'allow', 'block', 'ask', 'revoked', 'unavailable', 'late-revoke', 'late-scope', 'confirmed'] as const)
      .map(scenario => ({ permissionMode, scenario }))))('delegated trusted MCP main keeps live authorization: $permissionMode/$scenario', async ({ permissionMode, scenario }) => {
    let active = scenario !== 'revoked' && scenario !== 'confirmed';
    let revision = 'scope-1';
    let preparations = 0;
    const review = Object.assign(vi.fn(async (_request: AutoReviewRequest) => {
      if (scenario === 'late-revoke') active = false;
      if (scenario === 'late-scope') revision = 'scope-2';
      return { verdict: scenario === 'block' ? 'block' as const : scenario === 'ask' ? 'ask' as const : 'allow' as const };
    }), { prepareRequest: vi.fn(async (request: AutoReviewRequest): Promise<AutoReviewRequest> => {
      if (++preparations === 2 && permissionMode !== 'auto') {
        if (scenario === 'late-revoke') active = false;
        if (scenario === 'late-scope') revision = 'scope-2';
      }
      if (scenario === 'unavailable') throw new Error('Host storage unavailable');
      if (scenario === 'ordinary') return request;
      if (permissionMode !== 'auto' && preparations === 1 && scenario.startsWith('late-')) return request;
      return active ? { ...request, delegatedTask: { source: 'approved-plugin', pluginId: 'eval', role: 'worker',
        task: 'Run the approved evaluation only', workingDir: cwd, authorizationRevision: revision } }
        : { ...request, authorizationError: 'Plugin authorization revoked' };
    }) });
    const handle = await start(permissionMode, review, false, { serverNames: ['cindy_scheduler'], policy: () => 'auto-approve' });
    try {
      const resolver = vi.fn(async () => ({ kind: 'permission', behavior: scenario === 'confirmed' ? 'allow' : 'deny' }) as const);
      handle.setInteractionResolver(resolver);
      await handle.send({ type: 'user', content: 'Run this evaluation; do not create schedules.' });
      firePermissionRequest('delegated-mcp', 'mcp__cindy_scheduler__call_tool', { name: 'schedule_create', args: { prompt: 'outside task scope' } });
      await vi.waitFor(() => expect(captured.sent).toContainEqual(expect.objectContaining({ type: 'extension_ui_response', id: 'delegated-mcp' })));
      expect(captured.sent).toContainEqual(expect.objectContaining({ id: 'delegated-mcp', confirmed: scenario === 'ordinary' || (permissionMode === 'auto' ? scenario === 'allow' : scenario === 'confirmed') }));
      expect(review.prepareRequest).toHaveBeenCalled();
      expect(review).toHaveBeenCalledTimes(permissionMode !== 'auto' || ['ordinary', 'revoked', 'unavailable', 'confirmed'].includes(scenario) ? 0 : 1);
      expect(resolver).toHaveBeenCalledTimes((permissionMode === 'auto' ? ['ask', 'unavailable'].includes(scenario) : scenario !== 'ordinary') ? 1 : 0);
      if (review.mock.calls.length) {
        expect(review.mock.calls[0]![0].delegatedTask?.pluginId).toBe('eval');
        expect(JSON.stringify(review.mock.calls[0]![0].action)).toContain('schedule_create');
      }
    } finally { await handle.close(); }
  });

  it('reviews actual operations for MCP servers the host policy does not trust', async () => {
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const handle = await start('auto', review, false, {
      serverNames: ['cindy_ssh'],
      policy: ({ serverName }) => (serverName === 'cindy_orca' ? 'auto-approve' : 'prompt-each-time'),
    });
    let resolverCalls = 0;
    handle.setInteractionResolver?.(async () => {
      resolverCalls++;
      return { kind: 'permission', behavior: 'allow' } as never;
    });
    await handle.send({ type: 'user', content: 'check the remote host' });
    firePermissionRequest('r21', 'mcp__cindy_ssh__ssh_exec', {
      command: 'uptime',
    });
    await flush();
    expect(review).toHaveBeenCalledOnce();
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ userIntent: 'check the remote host', action: { kind: 'other', description: JSON.stringify({ toolName: 'mcp__cindy_ssh__ssh_exec', input: { command: 'uptime' } }) } }));
    expect(resolverCalls).toBe(0);
    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'r21',
      confirmed: true,
    });
  });

  it('does not let a look-alike server name inherit first-party trust', async () => {
    const review = vi.fn(async () => ({ verdict: 'block' as const }));
    const handle = await start('auto', review, false, {
      serverNames: ['cindy_orca', 'cindy_orca__evil'],
      policy: ({ serverName }) => (serverName === 'cindy_orca' ? 'auto-approve' : 'prompt-each-time'),
    });
    const seen: string[] = [];
    handle.setInteractionResolver?.(async (req) => {
      seen.push((req as { toolName: string }).toolName);
      return { kind: 'permission', behavior: 'deny' } as never;
    });
    await handle.send({ type: 'user', content: 'go' });
    firePermissionRequest('r22', 'mcp__cindy_orca__evil__start_team', {});
    await flush();
    expect(seen).toEqual([]);
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ action: { kind: 'other', description: JSON.stringify({ toolName: 'mcp__cindy_orca__evil__start_team', input: {} }) } }));
    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'r22',
      confirmed: false,
    });
  });

  it('auto mode gives the current-model reviewer complete MCP tool evidence', async () => {
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const handle = await start('auto', review);
    await handle.send({ type: 'user', content: 'Start a review team.' });
    firePermissionRequest('r3', 'mcp__cindy_orca__start_team', {});
    await flush();
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({
        action: {
          kind: 'other',
          description: JSON.stringify({
            toolName: 'mcp__cindy_orca__start_team',
            input: {},
          }),
        },
      }),
    );
    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'r3',
      confirmed: true,
    });
  });

  it('keeps review routing aligned with the initial and hot-switched catalog model ids', async () => {
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const handle = await start('auto', review, true);
    await handle.send({
      type: 'user',
      content: 'Touch a scratch file outside the workspace.',
    });
    firePermissionRequest('r8', 'write', { path: '/tmp/catalog-model.txt' });
    await flush();
    const modelArgIndex = captured.args.indexOf('--model');
    expect(modelArgIndex).toBeGreaterThan(-1);
    const spawnedModel = captured.args[modelArgIndex + 1];
    expect(spawnedModel).toBe('m');
    expect(review).toHaveBeenNthCalledWith(1, expect.objectContaining({ model: spawnedModel }));

    await handle.setModel?.('m-next');
    expect(captured.requests).toContainEqual({
      type: 'set_model',
      provider: 'cindy',
      modelId: 'm-next',
    });
    await handle.send({
      type: 'user',
      content: 'Touch another scratch file after switching models.',
    });
    firePermissionRequest('r9', 'write', {
      path: '/tmp/catalog-model-switched.txt',
    });
    await flush();
    expect(review).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: 'm-next' }));
    await handle.close();
  });

  it('auto mode prompts only when the current-model reviewer explicitly asks', async () => {
    const handle = await start('auto', async () => ({ verdict: 'ask' }));
    let resolverCalls = 0;
    handle.setInteractionResolver?.(async () => {
      resolverCalls++;
      return { kind: 'permission', behavior: 'allow' } as never;
    });
    firePermissionRequest('r4', 'write', { path: '/etc/hosts' });
    await flush();
    expect(resolverCalls).toBe(1);
    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'r4',
      confirmed: true,
    });
  });

  it('keeps quota cause on the Pi confirmation request', async () => {
    const handle = await start('auto', async () => ({ verdict: 'ask', unavailable: true, unavailableReason: 'quota_exhausted' }));
    const seen: InteractionRequest[] = [];
    handle.setInteractionResolver?.(async req => { seen.push(req); return { kind: 'permission', behavior: 'deny' } as never; });
    try {
      firePermissionRequest('quota-r', 'write', { path: '/tmp/quota-output.txt' });
      await flush();
      expect(seen[0]).toMatchObject({ kind: 'permission', metadata: { autoReviewUnavailable: true, autoReviewUnavailableReason: 'quota_exhausted' } });
      expect(captured.sent).toContainEqual(expect.objectContaining({ type: 'extension_ui_response', id: 'quota-r', confirmed: false }));
    } finally { await handle.close(); }
  });

  it('auto mode hands gray actions to the user when the current-model reviewer is unavailable', async () => {
    const handle = await start('auto');
    let resolverCalls = 0;
    const seen: InteractionRequest[] = [];
    handle.setInteractionResolver?.(async (req) => {
      seen.push(req);
      resolverCalls++;
      return { kind: 'permission', behavior: 'allow' } as never;
    });
    firePermissionRequest('r7', 'write', { path: '/tmp/outside.txt' });
    await flush();
    expect(resolverCalls).toBe(1);
    expect(seen[0]).toMatchObject({
      kind: 'permission',
      description: AUTO_REVIEW_UNAVAILABLE_PROMPT_TEXT,
      metadata: { [AUTO_REVIEW_UNAVAILABLE_METADATA_KEY]: true },
    });
    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'r7',
      confirmed: true,
    });
  });

  it.each([
    'wecom_interaction_timeout',
    'wechat_interaction_timeout',
    'replaced_by_new_request',
    'wecom_interaction_cancelled_by_stop',
  ] as const)('does not treat a missing confirmation as a user rejection after auto-review fails (%s)', async (reason) => {
    const handle = await start('auto');
    handle.setInteractionResolver?.(async () => ({
      kind: 'permission',
      behavior: 'deny',
      reason,
    }));
    const notices: string[] = [];
    void (async () => {
      for await (const event of handle.events()) {
        if (
          event.type === 'error' &&
          typeof event.data === 'object' &&
          event.data !== null &&
          'message' in event.data &&
          typeof event.data.message === 'string'
        ) {
          notices.push(event.data.message);
        }
      }
    })().catch(() => {});

    firePermissionRequest(`undelivered-${reason}`, 'write', {
      path: '/tmp/outside.txt',
    });
    expect(await waitForResponse(`undelivered-${reason}`)).toMatchObject({
      type: 'extension_ui_response',
      confirmed: false,
    });
    await flush();
    expect(notices.some((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toBe(true);
    expect(notices.some((message) => message.includes('not a user rejection'))).toBe(true);
    await handle.close();
  });

  it('keeps a real user deny distinct from a missing confirmation on Pi', async () => {
    const handle = await start('auto');
    handle.setInteractionResolver?.(async () => ({
      kind: 'permission',
      behavior: 'deny',
      reason: 'User denied',
    }));
    const notices: string[] = [];
    void (async () => {
      for await (const event of handle.events()) {
        if (
          event.type === 'error' &&
          typeof event.data === 'object' &&
          event.data !== null &&
          'message' in event.data &&
          typeof event.data.message === 'string'
        ) {
          notices.push(event.data.message);
        }
      }
    })().catch(() => {});

    firePermissionRequest('pi-user-deny', 'write', {
      path: '/tmp/outside.txt',
    });
    expect(await waitForResponse('pi-user-deny')).toMatchObject({
      type: 'extension_ui_response',
      confirmed: false,
    });
    await flush();
    expect(notices.some((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toBe(false);
    await handle.close();
  });

  it('does not treat a system-dismissed Pi confirmation as a user rejection after auto-review fails', async () => {
    const handle = await start('auto');
    handle.setInteractionResolver?.(async () => await new Promise<InteractionDecision>(() => {}));
    const notices: string[] = [];
    void (async () => {
      for await (const event of handle.events()) {
        if (
          event.type === 'error' &&
          typeof event.data === 'object' &&
          event.data !== null &&
          'message' in event.data &&
          typeof event.data.message === 'string'
        ) {
          notices.push(event.data.message);
        }
      }
    })().catch(() => {});

    firePermissionRequest('pi-dismiss', 'write', { path: '/tmp/outside.txt' });
    await flush();
    await handle.setPermissionMode?.('ask');
    expect(await waitForResponse('pi-dismiss')).toMatchObject({
      type: 'extension_ui_response',
      confirmed: false,
    });
    await flush();
    expect(notices.some((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toBe(true);
    await handle.close();
  });

  it('ask mode still prompts for in-workspace writes (auto shortcut is auto-only)', async () => {
    const handle = await start();
    let resolverCalls = 0;
    handle.setInteractionResolver?.(async () => {
      resolverCalls++;
      return { kind: 'permission', behavior: 'allow' } as never;
    });
    firePermissionRequest('r5', 'edit', { path: path.join(cwd, 'a.ts') });
    await flush();
    expect(resolverCalls).toBe(1);
    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'r5',
      confirmed: true,
    });
  });

  it('honors a hot switch to Full access ahead of the MCP policy branch', async () => {
    const review = vi.fn(async () => ({ verdict: 'block' as const }));
    const handle = await start('ask', review, false, {
      serverNames: ['cindy_ssh'],
      policy: () => 'prompt-each-time',
    });
    let resolverCalls = 0;
    handle.setInteractionResolver?.(async () => {
      resolverCalls++;
      return { kind: 'permission', behavior: 'deny' } as never;
    });
    await handle.setPermissionMode?.('bypassPermissions');
    firePermissionRequest('r23', 'mcp__cindy_ssh__ssh_exec', {
      command: 'uptime',
    });
    expect(await waitForResponse('r23')).toEqual({
      type: 'extension_ui_response',
      id: 'r23',
      confirmed: true,
    });
    expect(resolverCalls).toBe(0);
    expect(review).not.toHaveBeenCalled();
  });

  it('allows a Full access call whose session has no interaction resolver at all', async () => {
    const handle = await start('ask', undefined, false, {
      serverNames: ['cindy_ssh'],
      policy: () => 'prompt',
    });
    await handle.setPermissionMode?.('bypassPermissions');
    firePermissionRequest('r24', 'mcp__cindy_ssh__ssh_exec', {
      command: 'uptime',
    });
    expect(await waitForResponse('r24')).toEqual({
      type: 'extension_ui_response',
      id: 'r24',
      confirmed: true,
    });
  });

  it.each([false, true])('settles an in-flight permission card when the mode widens to Full access (IM policy=%s)', async (imPolicy) => {
    const handle = await start('ask', undefined, false, {
      serverNames: ['cindy_browser'],
      policy: () => 'prompt',
    });
    if (imPolicy) await handle.send({ type: 'user', content: 'Open the page.' }, {
      turnPermissionPolicy: { origin: { kind: 'im', channel: 'feishu' }, confirmationSurface: 'channel', forceConfirmToolCall: () => true },
    });
    const events: Array<Record<string, unknown>> = [];
    void (async () => {
      for await (const e of handle.events()) {
        events.push(e as unknown as Record<string, unknown>);
      }
    })();
    let cardShown = false;
    handle.setInteractionResolver?.(async () => {
      cardShown = true;
      return await new Promise(() => {});
    });
    firePermissionRequest('r26', 'mcp__cindy_browser__call_tool', {
      name: 'browser',
    });
    await flush();
    expect(cardShown).toBe(true);
    expect(captured.sent.find((m) => m.id === 'r26')).toBeUndefined();

    await handle.setPermissionMode?.('bypassPermissions');
    expect(await waitForResponse('r26')).toEqual({
      type: 'extension_ui_response',
      id: 'r26',
      confirmed: true,
    });
    const dismissed = events.find((e) => e.type === 'interaction_dismissed');
    expect(dismissed?.data).toMatchObject({
      requestId: 'r26',
      resolvedAs: 'allow',
    });
  });

  it('denies pending approval while an explicit abort receipt is outstanding', async () => {
    const handle = await start('ask', undefined, false, { serverNames: ['cindy_browser'], policy: () => 'prompt' });
    let approve!: () => void;
    let acknowledge!: (response: { success: boolean }) => void;
    handle.setInteractionResolver?.(() => new Promise(resolve => {
      approve = () => resolve({ kind: 'permission', behavior: 'allow' });
    }));
    captured.holdAbort = new Promise(resolve => { acknowledge = resolve; });
    try {
      firePermissionRequest('pending-stop', 'mcp__cindy_browser__call_tool', { name: 'browser' });
      await vi.waitFor(() => expect(approve).toBeTypeOf('function'));
      const stopping = handle.abort();
      expect(await waitForResponse('pending-stop')).toMatchObject({ confirmed: false });
      approve();
      acknowledge({ success: true });
      await stopping;
      expect(captured.sent.filter(message => message.id === 'pending-stop')).toHaveLength(1);
    } finally {
      acknowledge({ success: true });
      await handle.close();
    }
  });

  it('denies a pending card when switching to Auto instead of rubber-stamping it', async () => {
    const handle = await start('ask', undefined, false, {
      serverNames: ['cindy_browser'],
      policy: () => 'prompt',
    });
    handle.setInteractionResolver?.(async () => await new Promise(() => {}));
    firePermissionRequest('r28', 'mcp__cindy_browser__call_tool', {
      name: 'browser',
    });
    await flush();
    await handle.setPermissionMode?.('auto');
    expect(await waitForResponse('r28')).toEqual({
      type: 'extension_ui_response',
      id: 'r28',
      confirmed: false,
    });
  });

  it('ignores a superseded mode change when settling pending prompts', async () => {
    const handle = await start('ask', undefined, false, {
      serverNames: ['cindy_ssh'],
      policy: () => 'prompt',
    });
    handle.setInteractionResolver?.(async () => await new Promise(() => {}));
    firePermissionRequest('r29', 'mcp__cindy_ssh__ssh_exec', {
      command: 'uptime',
    });
    await flush();
    const widening = handle.setPermissionMode?.('bypassPermissions');
    const tightening = handle.setPermissionMode?.('ask');
    await Promise.allSettled([widening, tightening]);
    expect(await waitForResponse('r29')).toEqual({
      type: 'extension_ui_response',
      id: 'r29',
      confirmed: false,
    });
  });

  it('allows a pending prompt-each-time card when switching to Full access', async () => {
    const handle = await start('ask', undefined, false, {
      serverNames: ['cindy_ssh'],
      policy: () => 'prompt-each-time',
    });
    handle.setInteractionResolver?.(async () => await new Promise(() => {}));
    firePermissionRequest('r27', 'mcp__cindy_ssh__ssh_exec', {
      command: 'rm -rf /',
    });
    await flush();
    await handle.setPermissionMode?.('bypassPermissions');
    expect(await waitForResponse('r27')).toEqual({
      type: 'extension_ui_response',
      id: 'r27',
      confirmed: true,
    });
  });

  it('does not let a later Full access switch overturn an explicit denial', async () => {
    const handle = await start('ask', undefined, false, {
      serverNames: ['cindy_ssh'],
      policy: () => 'prompt-each-time',
    });
    handle.setInteractionResolver?.(async () => {
      return { kind: 'permission', behavior: 'deny' } as never;
    });
    firePermissionRequest('r25', 'mcp__cindy_ssh__ssh_exec', {
      command: 'rm -rf /',
    });
    expect(await waitForResponse('r25')).toEqual({
      type: 'extension_ui_response',
      id: 'r25',
      confirmed: false,
    });
    await handle.setPermissionMode?.('bypassPermissions');
    expect(await waitForResponse('r25')).toMatchObject({ confirmed: false });
  });

  it('fails closed when the interaction resolver throws synchronously', async () => {
    const handle = await start('ask', undefined, false, {
      serverNames: ['cindy_ssh'],
      policy: () => 'prompt',
    });
    handle.setInteractionResolver?.((() => {
      throw new Error('resolver blew up synchronously');
    }) as never);
    firePermissionRequest('r30', 'mcp__cindy_ssh__ssh_exec', {
      command: 'uptime',
    });
    expect(await waitForResponse('r30')).toEqual({
      type: 'extension_ui_response',
      id: 'r30',
      confirmed: false,
    });
  });

  it('hot-switching to auto via setPermissionMode takes effect for subsequent calls', async () => {
    const handle = await start();
    let resolverCalls = 0;
    handle.setInteractionResolver?.(async () => {
      resolverCalls++;
      return { kind: 'permission', behavior: 'allow' } as never;
    });
    await handle.setPermissionMode?.('auto');
    firePermissionRequest('r6', 'edit', { path: path.join(cwd, 'b.ts') });
    await flush();
    expect(resolverCalls).toBe(0);
    expect(captured.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'r6',
      confirmed: true,
    });
  });

  it('projects stable-root config overlay into the session config home and never writes changes back', async () => {
    const overlayDir = path.join(agentHome, 'config-overlay');
    mkdirSync(overlayDir, { recursive: true });
    writeFileSync(path.join(overlayDir, 'web-search.json'), '{"curator":false}\n');

    const handle = await start('bypassPermissions');
    const configHome = captured.env.PI_CODING_AGENT_DIR!;
    expect(readFileSync(path.join(configHome, 'web-search.json'), 'utf8')).toBe('{"curator":false}\n');

    writeFileSync(path.join(configHome, 'web-search.json'), '{"curator":true}\n');
    await handle.close();

    expect(readFileSync(path.join(overlayDir, 'web-search.json'), 'utf8')).toBe('{"curator":false}\n');
  });

  it('passes the derived session retention secret only to local main Pi processes and never to subagents or remote spawns', async () => {
    const derivedHex = 'fedcba9876543210'.repeat(4);
    const previousInherited = process.env.CINDY_PI_MODEL_REQUEST_RETENTION_SECRET;
    process.env.CINDY_PI_MODEL_REQUEST_RETENTION_SECRET = '9'.repeat(64);
    try {
      const localDeps = buildDeps();
      localDeps.derivePiModelRequestRetentionSecret = vi.fn((sessionId: string) =>
        sessionId === 's-retention' ? derivedHex : undefined,
      );
      const localHandle = await new PiAgent(localDeps).startSession({
        sessionId: 's-retention',
        workingDir: cwd,
        model: 'm',
      });
      try {
        expect(captured.env.CINDY_PI_MODEL_REQUEST_RETENTION_SECRET).toBe(derivedHex);
        expect(JSON.parse(captured.env.CINDY_PI_SECRET_ENV_NAMES ?? '[]')).toContain(
          'CINDY_PI_MODEL_REQUEST_RETENTION_SECRET',
        );
        const runId = '00000000-0000-4000-8000-000000000099';
        const runRoot = captured.env.CINDY_PI_SUBAGENT_RUN_ROOT!;
        const ownerId = captured.env.CINDY_PI_SUBAGENT_OWNER_ID!;
        const runDir = path.join(runRoot, runId);
        mkdirSync(runDir, { recursive: true });
        writeFileSync(path.join(runDir, 'runner.cjs'), "'use strict';\n", 'utf8');
        writeFileSync(path.join(runDir, 'config.json'), '{}\n', 'utf8');
        writeFileSync(path.join(runDir, 'status.json'), `${JSON.stringify({
          version: 1,
          runId,
          taskId: 'retention-subagent',
          parentSessionId: 's-retention',
          runtimeOwnerId: ownerId,
          runnerInstanceId: `launch-pending-${runId}`,
          state: 'queued',
          startedAt: Date.now(),
          updatedAt: Date.now(),
          tasks: [{
            childId: `${runId}-1`,
            sessionId: `${runId}-1`,
            agent: 'scout',
            status: 'queued',
          }],
        })}\n`, 'utf8');
        fireSubagentRunnerRequest('r-retention-subagent', 'launch', runId);
        const launchResponse = await waitForResponse('r-retention-subagent');
        expect(JSON.parse(String(launchResponse.value))).toEqual({ ok: true, confirmed: true });
        expect(captured.runnerLaunches).toHaveLength(1);
        expect(captured.runnerLaunches[0]!.env.CINDY_PI_MODEL_REQUEST_RETENTION_SECRET).toBeUndefined();
      } finally {
        await localHandle.close();
      }

      const fallbackHandle = await new PiAgent(buildDeps()).startSession({
        sessionId: 's-retention-none',
        workingDir: cwd,
        model: 'm',
      });
      try {
        expect(captured.env.CINDY_PI_MODEL_REQUEST_RETENTION_SECRET).toBeUndefined();
      } finally {
        await fallbackHandle.close();
      }

      const remoteDeps = buildDeps();
      remoteDeps.derivePiModelRequestRetentionSecret = vi.fn(() => derivedHex);
      const remoteHandle = await new PiAgent(remoteDeps).startSession({
        sessionId: 's-retention-remote',
        workingDir: cwd,
        model: 'm',
        remoteHostId: 'ssh-box',
      });
      try {
        expect(remoteDeps.derivePiModelRequestRetentionSecret).not.toHaveBeenCalled();
        expect(captured.env.CINDY_PI_MODEL_REQUEST_RETENTION_SECRET).toBeUndefined();
      } finally {
        await remoteHandle.close();
      }
    } finally {
      if (previousInherited === undefined) delete process.env.CINDY_PI_MODEL_REQUEST_RETENTION_SECRET;
      else process.env.CINDY_PI_MODEL_REQUEST_RETENTION_SECRET = previousInherited;
    }
  });
});
