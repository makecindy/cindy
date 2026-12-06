/**
 * Rewind 窗口期运行时切换（setModel / setEffort / setFastMode / setPermissionMode /
 * setPlanMode）回归测试。
 *
 * 背景（2026-07-07 release 实踩）：commitRewindFiles 会 close 旧 SDK Query 并设
 * pendingRewindTo，新 Query 延迟到下一次 send 才重建。这个窗口里旧实现直接对已
 * close 的 q 发 control request，SDK 抛 "ProcessTransport is not ready for writing"，
 * renderer 端表现为"设置切换失败,未生效" toast——用户 rewind 后切模型/切来源必现。
 *
 * 覆盖:
 *  - rewind 窗口内 setModel / setEffort / setFastMode / setPermissionMode 不碰旧 q、
 *    不抛错，只更新闭包状态
 *  - 下一次 send 重建 Query 时，新 model / permissionMode 自然带上（buildQuery 读闭包最新值）
 *  - rewind 窗口内 setPlanMode 武装计划模式同样不抛，重建后以 plan 档起步
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps, StartSessionOptions } from '../../base-agent.js';
import { Session } from '../../../session.js';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { AgentEvent } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { ModelDescriptor } from '../../../types/capabilities.js';
import type { Effort } from '../../../types/common.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

const imageResizerMock = vi.hoisted(() => ({
  process: vi.fn(async (p: string) => p),
  validateBuffer: vi.fn(async () => true),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

vi.mock('../../shared/image-resizer.js', () => ({
  getDefaultImageResizer: () => imageResizerMock,
}));

import { ClaudeCodeAgent } from '../index.js';

const tempDirs: string[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalIdleTimeout = process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;

const TEST_MODELS: ModelDescriptor[] = [
  {
    id: 'claude-opus-4-6',
    displayName: 'Claude Opus 4.6',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high', 'max'],
    defaultEffort: 'high',
  },
  {
    id: 'claude-sonnet-5',
    displayName: 'Claude Sonnet 5',
    contextWindow: 500_000,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
  },
];

function createNoopLogger(onInfo?: (message: string) => void): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info(message: string) {
      onInfo?.(message);
    },
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createDeps(
  runtimeConfig: AgentDeps['runtimeConfig'] = {},
  onInfo?: (message: string) => void,
): AgentDeps {
  const auth: AuthAdapter = {
    async getState() {
      return { authenticated: true };
    },
    async triggerLogin() {
      return { authenticated: true };
    },
    async logout() {},
    async getAuthEnv() {
      return {};
    },
  };

  return {
    auth,
    runtimeConfig,
    binaryPath: process.execPath,
    logger: createNoopLogger(onInfo),
  };
}

/** 可控挂起流：默认不吐消息；测试可按需 emit SDK 消息喂给 forward loop。 */
function createControlledStream() {
  const items: unknown[] = [];
  let waiter: { resolve: (r: IteratorResult<unknown>) => void; reject: (e: unknown) => void } | null = null;
  let pendingError: unknown;
  let ended = false;

  function pump(): void {
    if (!waiter) return;
    if (pendingError !== undefined) {
      const w = waiter;
      waiter = null;
      const err = pendingError;
      pendingError = undefined;
      w.reject(err);
      return;
    }
    if (items.length > 0) {
      const w = waiter;
      waiter = null;
      w.resolve({ done: false, value: items.shift() });
      return;
    }
    if (ended) {
      const w = waiter;
      waiter = null;
      w.resolve({ done: true, value: undefined });
    }
  }

  return {
    emit(msg: unknown): void {
      items.push(msg);
      pump();
    },
    fail(error: unknown): void {
      pendingError = error;
      pump();
    },
    end(): void {
      ended = true;
      pump();
    },
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<unknown>>((resolve, reject) => {
            waiter = { resolve, reject };
            pump();
          }),
      };
    },
  };
}

/**
 * 模拟真实 SDK transport 语义的 fake Query：close() 之后任何 control request
 * 都抛 "ProcessTransport is not ready for writing"——这正是线上事故的报错形态。
 */
function createFakeQuery(stream = createControlledStream()) {
  let closed = false;
  const assertWritable = () => {
    if (closed) throw new Error('ProcessTransport is not ready for writing');
  };
  return {
    stream,
    [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
    setPermissionMode: vi.fn(async () => assertWritable()),
    setModel: vi.fn(async () => assertWritable()),
    applyFlagSettings: vi.fn(async (_settings: Record<string, unknown>) => assertWritable()),
    interrupt: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
    close: vi.fn(() => {
      closed = true;
    }),
    rewindFiles: vi.fn(async () => ({
      canRewind: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    })),
  };
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-rewind-'));
  tempDirs.push(dir);
  return dir;
}

async function startRewindableSession(
  options: {
    autoCompactThresholdPct?: number;
    idleTimeoutMs?: number;
    remoteHostId?: string;
    resolveClaudeToolSearch?: () => Promise<string>;
    fastMode?: boolean;
    fastModePolicy?: StartSessionOptions['fastModePolicy'];
    model?: string;
    effort?: Effort;
    availableModels?: ModelDescriptor[];
    contextProviderId?: string;
    resolveModelContextLimit?: AgentDeps['resolveModelContextLimit'];
    resolveModelMaxOutputTokens?: AgentDeps['resolveModelMaxOutputTokens'];
    resolveLocalMcpDuplicateChoices?: AgentDeps['resolveLocalMcpDuplicateChoices'];
    providerId?: string;
    resolveModelCompactionPct?: AgentDeps['resolveModelCompactionPct'];
    resolveModelEfforts?: AgentDeps['resolveModelEfforts'];
    resolveClaudeSdkModelMetadata?: AgentDeps['resolveClaudeSdkModelMetadata'];
    needsClaudeMidConversationSystemFallback?: AgentDeps['runtimeConfig']['needsClaudeMidConversationSystemFallback'];
    resumeSessionId?: string;
    shouldHandoffAfterContextAssessment?: (tokens: number, window: number) => boolean;
    stream?: ReturnType<typeof createControlledStream>;
  } = {},
) {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  // 默认关掉 upstream-idle watchdog, 避免测试进程挂 30min 定时器; 单个用例可覆盖成短阈值。
  process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = String(options.idleTimeoutMs ?? 0);
  const workingDir = await makeTempDir();

  const firstQuery = createFakeQuery(options.stream);
  sdkMock.query.mockReturnValue(firstQuery);
  const remoteStartParams: Array<Record<string, unknown>> = [];
  const remoteCcQueryFactory = options.remoteHostId
    ? (async (opts: { startParams: Record<string, unknown> }) => {
        remoteStartParams.push(opts.startParams);
        return firstQuery as never;
      })
    : undefined;
  const infoCalls: string[] = [];

  const agent = new ClaudeCodeAgent({
    ...createDeps(
      {
        autoCompactThresholdPct: options.autoCompactThresholdPct,
        resolveClaudeToolSearch: options.resolveClaudeToolSearch,
        needsClaudeMidConversationSystemFallback: options.needsClaudeMidConversationSystemFallback,
        shouldHandoffAfterContextAssessment: options.shouldHandoffAfterContextAssessment,
      },
      (message) => {
        infoCalls.push(message);
      },
    ),
    capabilityAdditions: { availableModels: options.availableModels ?? TEST_MODELS },
    resolveModelContextLimit: options.resolveModelContextLimit,
    resolveModelMaxOutputTokens: options.resolveModelMaxOutputTokens,
    resolveLocalMcpDuplicateChoices: options.resolveLocalMcpDuplicateChoices,
    resolveModelCompactionPct: options.resolveModelCompactionPct,
    ...(options.resolveModelEfforts ? { resolveModelEfforts: options.resolveModelEfforts } : {}),
    resolveClaudeSdkModelMetadata: options.resolveClaudeSdkModelMetadata,
    ...(remoteCcQueryFactory ? { remoteCcQueryFactory } : {}),
  });
  const handle = await agent.startSession({
    sessionId: 'session-rewind',
    ...(options.contextProviderId ? { [NATIVE_SUBSCRIPTION_ACCOUNT]: {
      id: 'test-account', configDir, contextProviderId: options.contextProviderId,
      assertCurrent() {}, readState: async () => ({ authenticated: true }),
    } } : {}),
    model: options.model ?? 'claude-opus-4-6',
    ...(options.providerId ? { providerId: options.providerId } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
    workingDir,
    permissionMode: 'acceptEdits',
    ...(options.fastMode !== undefined ? { fastMode: options.fastMode } : {}),
    ...(options.fastModePolicy ? { fastModePolicy: options.fastModePolicy } : {}),
    ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
    ...(options.remoteHostId ? { remoteHostId: options.remoteHostId } : {}),
  });

  return { agent, handle, firstQuery, infoCalls, remoteStartParams, workingDir };
}

afterEach(async () => {
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  imageResizerMock.process.mockReset();
  imageResizerMock.process.mockImplementation(async (p: string) => p);
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  }
  if (originalIdleTimeout === undefined) {
    delete process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;
  } else {
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = originalIdleTimeout;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('ClaudeCodeAgent runtime settings during rewind window', () => {
  it.each([undefined, 'ssh-test'])('checks the frozen Tool Search value even for unchanged route IDs (%s)', async remoteHostId => {
    const resolveClaudeToolSearch = vi.fn(async () => 'true');
    const model = 'claude-opus-4-6';
    const target = { providerId: 'messages' };
    const { handle, firstQuery } = await startRewindableSession({ model, ...target, remoteHostId, resolveClaudeToolSearch });
    try {
      expect(await handle.requiresModelSwitchRebuild?.(model, target)).toBe(false);
      await handle.setModel?.(model, target);
      firstQuery.setModel.mockClear();
      resolveClaudeToolSearch.mockResolvedValue('false');
      expect(await handle.requiresModelSwitchRebuild?.(model, target)).toBe(true);
      await expect(handle.setModel?.(model, { providerId: 'other' })).rejects.toThrow(/requires.*rebuild|REMOTE_MODEL_SWITCH_ROUTE_CHANGE/i);
      expect(firstQuery.setModel).not.toHaveBeenCalled();
      resolveClaudeToolSearch.mockResolvedValue('true');
      expect(await handle.requiresModelSwitchRebuild?.(model, { providerId: 'other' })).toBe(false);
    } finally { await handle.close(); }
  });
  it('exposes the local child Tool Search value independently of later environment changes', async () => {
    vi.stubEnv('ENABLE_TOOL_SEARCH', 'auto:10');
    try {
      const { handle } = await startRewindableSession({});
      try {
        expect(sdkMock.query.mock.calls[0]?.[0]?.options?.env?.ENABLE_TOOL_SEARCH).toBe('auto:10');
        vi.stubEnv('ENABLE_TOOL_SEARCH', 'false');
        expect(handle.appliedClaudeToolSearch).toBe('auto:10');
      } finally {
        await handle.close();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
  // Unit, #14219: inspect the SDK spawn options from real ClaudeCodeAgent startup.
  // Existing rewind cases did not cover a resumed task on a route that rejects system turns.
  it.each([undefined, '00000000-0000-4000-8000-000000000001'])(
    'uses the route fallback only for the matching child (resume %s)',
    async (resumeSessionId) => {
      const key = 'CLAUDE_CODE_MODEL_CAPABILITIES';
      vi.stubEnv(key, undefined);
      const { handle } = await startRewindableSession({
        model: resumeSessionId ? 'deepseek/deepseek-v4.1-flash[1m]' : 'deepseek/deepseek-v4.1-flash',
        providerId: 'fixture-messages',
        resumeSessionId,
        needsClaudeMidConversationSystemFallback: ({ providerId }) => providerId === 'fixture-messages',
      });
      try {
        const options = sdkMock.query.mock.calls[0][0].options;
        expect(options.resume).toBe(resumeSessionId);
        // The same process can also make Agent/Task calls through other providers.
        expect(options.env[key]).toBe('deepseek/deepseek-v4.1-flash=-mid_conv_system');
        expect(process.env[key]).toBeUndefined();
        expect(await handle.requiresModelSwitchRebuild?.(handle.model!, { providerId: 'fixture-other' })).toBe(true);
        expect(await handle.requiresModelSwitchRebuild?.(handle.model!, { providerId: 'fixture-messages' })).toBe(false);
        expect(await handle.requiresModelSwitchRebuild?.('another/model', { providerId: 'fixture-messages' })).toBe(true);
      } finally {
        await handle.close();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([undefined, '*=mid_conv_system'])('preserves the child env for an unrelated route or an explicit value (%s)', async (value) => {
    const key = 'CLAUDE_CODE_MODEL_CAPABILITIES';
    vi.stubEnv(key, value);
    const { handle } = await startRewindableSession({
      needsClaudeMidConversationSystemFallback: () => value !== undefined,
    });
    try {
      expect(sdkMock.query.mock.calls[0][0].options.env[key]).toBe(value);
      expect(await handle.requiresModelSwitchRebuild?.(handle.model!, { providerId: 'fixture-other' })).toBe(false);
    } finally {
      await handle.close();
      vi.unstubAllEnvs();
    }
  });
  it.each([false, true])('fences an in-flight rewind preview and releases the fence on completion (failure: %s)', async (fail) => {
    const { agent, handle, firstQuery, workingDir } = await startRewindableSession();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    firstQuery.rewindFiles.mockImplementationOnce(async () => {
      await gate;
      if (fail) throw new Error('preview failed');
      return { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 };
    });
    const session = new Session({ id: 'preview-idle-release', agentKind: 'claude-code',
      workDir: workingDir, handle, capabilities: agent.capabilities,
      logger: createNoopLogger(), turnStallMs: 0 });
    try {
      const preview = session.previewRewindFiles('preview-user');
      await vi.waitFor(() => expect(firstQuery.rewindFiles).toHaveBeenCalledOnce());
      expect(session.hasPendingHostOperation()).toBe(true);
      await expect(session.closeIfIdle()).resolves.toBe(false);
      expect(firstQuery.close).not.toHaveBeenCalled();
      finish();
      expect((await preview).canRewind).toBe(!fail);
      expect(session.hasPendingHostOperation()).toBe(false);
      await expect(session.closeIfIdle()).resolves.toBe(true);
    } finally { finish(); await session.close(); }
  });

  // Idle release must retain the controller's deferred rewind point. Re-enter
  // the production Session close guard, then verify the next send still forks
  // at that point on native Claude and a non-Anthropic model route. Unit tier.
  it.each(['claude-opus-4-6', 'gpt-5.6-sol'])(
    'keeps a pending rewind through idle close and applies it on next send (%s)', async (model) => {
      const { agent, handle, firstQuery, workingDir } = await startRewindableSession({
        model,
        availableModels: [...TEST_MODELS, { id: 'gpt-5.6-sol', displayName: 'GPT fixture',
          contextWindow: 256_000, efforts: ['high'], defaultEffort: 'high' }],
      });
      const session = new Session({ id: 'rewind-idle-release', agentKind: 'claude-code',
        workDir: workingDir, handle, capabilities: agent.capabilities,
        logger: createNoopLogger(), turnStallMs: 0 });
      try {
        expect(session.hasPendingHostOperation()).toBe(false);
        await session.commitRewindFiles('user-before-rewind', 'assistant-rewind-point');
        expect(firstQuery.close).toHaveBeenCalledOnce();
        expect(session.isTurnRunning()).toBe(false);
        await expect(session.closeIfIdle()).resolves.toBe(false);
        expect(session.getStatus()).toBe('active');

        sdkMock.query.mockReturnValue(createFakeQuery());
        await session.send('continue after the idle scan');
        const rebuilt = sdkMock.query.mock.calls[1][0].options;
        expect(rebuilt.resumeSessionAt).toBe('assistant-rewind-point');
        expect(rebuilt.forkSession).toBe(true);
      } finally { await session.close(); }
    },
  );

  // Regression: connection metadata reached the catalog, but never the Claude spawn.
  // Existing window tests do not exercise output limits. Unit SDK-boundary assertions
  // cover two same-name routes, refresh/removal and the settings-file precedence layer.
  it.each([undefined, 'ssh-test'])('scopes output limits to the current route (%s)', async (remoteHostId) => {
    let limit: number | null = 48_000;
    const { handle, remoteStartParams } = await startRewindableSession({
      remoteHostId, providerId: 'connection-a',
      resolveModelMaxOutputTokens: (provider) => provider === 'connection-a' ? limit : 96_000,
    });
    try {
      const start = remoteHostId ? remoteStartParams[0] : sdkMock.query.mock.calls[0][0].options;
      expect(start.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('48000');
      const settings = remoteHostId ? start.extraOptions.settings : start.settings;
      expect(settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('48000');
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(false);
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6', { providerId: 'connection-b' })).toBe(true);
      if (remoteHostId) {
        await expect(handle.setModel?.('claude-opus-4-6', { providerId: 'connection-b' }))
          .rejects.toThrow('REMOTE_MODEL_SWITCH_ROUTE_CHANGE');
      }
      limit = 64_000;
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(true);
      limit = null;
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(true);
    } finally { await handle.close(); }
  });

  it.each([false, true])('restores the original output environment when a live model switch removes the route limit (Messages fallback %s)', async (fallback) => {
    const original = process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
    process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = '20000';
    const { handle, firstQuery } = await startRewindableSession({
      providerId: 'connection-a',
      resolveModelMaxOutputTokens: (_provider, model) => model === 'claude-opus-4-6' ? 48_000 : null,
      needsClaudeMidConversationSystemFallback: () => fallback,
    });
    try {
      void (async () => { for await (const _event of handle.events()) { /* drain */ } })();
      firstQuery.stream.emit({ type: 'system', subtype: 'init', session_id: 'sdk-output-limit' });
      await vi.waitFor(() => expect(handle.id).toBe('sdk-output-limit'));
      await handle.setModel?.('claude-sonnet-5');
      sdkMock.query.mockReturnValue(createFakeQuery());
      await handle.send({ type: 'user', content: 'continue with the other model' });
      const restarted = sdkMock.query.mock.calls[1][0].options;
      expect(restarted.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('20000');
      expect(restarted.settings.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
      expect(restarted.forkSession).toBe(true);
      expect(process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('20000');
    } finally {
      await handle.close();
      if (original === undefined) delete process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
      else process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = original;
    }
  });

  it.each([96_000, null])('uses the latest route output limit after async rebuild preparation (%s)', async (targetLimit) => {
    let releasePreparation!: () => void;
    let enteredPreparation!: () => void;
    const preparation = new Promise<void>((resolve) => { releasePreparation = resolve; });
    const entered = new Promise<void>((resolve) => { enteredPreparation = resolve; });
    const resolveChoices = vi.fn(async () => ({ skipHostServers: [], denyNativeServers: [] }));
    const { handle } = await startRewindableSession({
      providerId: 'connection-a',
      resolveModelMaxOutputTokens: (provider) => provider === 'connection-a' ? 48_000 : targetLimit,
      resolveLocalMcpDuplicateChoices: resolveChoices,
    });
    try {
      await handle.commitRewindFiles?.('user-output-race', 'assistant-output-race');
      resolveChoices.mockImplementationOnce(async () => {
        enteredPreparation();
        await preparation;
        return { skipHostServers: [], denyNativeServers: [] };
      });
      sdkMock.query.mockReturnValue(createFakeQuery());
      const send = handle.send({ type: 'user', content: 'continue after route switch' });
      await entered;
      await handle.setModel?.('claude-opus-4-6', { providerId: 'connection-b' });
      releasePreparation();
      await send;
      const rebuilt = sdkMock.query.mock.calls[1][0].options;
      expect(rebuilt.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS)
        .toBe(targetLimit === null ? process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS : String(targetLimit));
      expect(rebuilt.settings.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS)
        .toBe(targetLimit === null ? undefined : String(targetLimit));
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6', { providerId: 'connection-b' })).toBe(false);
      await handle.send({ type: 'user', content: 'same route again' });
      expect(sdkMock.query).toHaveBeenCalledTimes(2);
    } finally {
      releasePreparation();
      await handle.close();
    }
  });

  it('retries a rebuild if the output route changes after its spawn snapshot', async () => {
    const { handle } = await startRewindableSession({
      providerId: 'connection-a',
      resolveModelMaxOutputTokens: (provider) => provider === 'connection-a' ? 48_000 : 96_000,
    });
    try {
      await handle.commitRewindFiles?.('user-late-output', 'assistant-late-output');
      const superseded = createFakeQuery();
      const finalQuery = createFakeQuery();
      sdkMock.query.mockImplementationOnce(() => {
        void handle.setModel?.('claude-opus-4-6', { providerId: 'connection-b' });
        return superseded;
      }).mockReturnValue(finalQuery);
      await handle.send({ type: 'user', content: 'must use the latest output env' });
      expect(sdkMock.query).toHaveBeenCalledTimes(3);
      const stale = sdkMock.query.mock.calls[1][0];
      const ready = sdkMock.query.mock.calls[2][0];
      expect(stale.options.settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('48000');
      expect(stale.prompt.pending).toBe(0);
      expect(superseded.close).toHaveBeenCalledTimes(1);
      expect(ready.options.settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('96000');
      expect(ready.options.resume).toBe(stale.options.resume);
      expect(ready.options.resumeSessionAt).toBe('assistant-late-output');
      expect(ready.prompt.pending).toBe(1);
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6', { providerId: 'connection-b' })).toBe(false);
    } finally { await handle.close(); }
  });

  it('leaves native subscription output defaults alone', async () => {
    const { handle } = await startRewindableSession({
      providerId: 'anthropic', resolveModelMaxOutputTokens: () => 384_000,
    });
    try {
      expect(sdkMock.query.mock.calls[0][0].options.settings.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    } finally { await handle.close(); }
  });

  it('keeps the explicit standard override when a suppressed task restarts after relaxation', async () => {
    const policy = { isAllowed: () => true, isRequestAllowed: () => false, subscribe: () => () => {} };
    const { handle } = await startRewindableSession({ fastMode: false, fastModePolicy: policy });
    try {
      expect(sdkMock.query.mock.calls[0][0].options.settings).toHaveProperty('fastMode', false);
      expect(handle.getFastMode?.()).toBe(false);
    } finally { await handle.close(); }
  });

  it('starts with explicit standard settings, clamps stale Fast enables and never re-enables on relaxation', async () => {
    let allowed = false;
    const policy = { isAllowed: () => allowed, subscribe: () => () => {} };
    const { handle, firstQuery } = await startRewindableSession({ fastMode: true, fastModePolicy: policy });
    try {
      expect(sdkMock.query.mock.calls[0][0].options.settings).toHaveProperty('fastMode', false);
      await handle.setFastMode?.(true);
      expect(firstQuery.applyFlagSettings).toHaveBeenCalledWith({ fastMode: false });
      expect(handle.getFastMode?.()).toBe(false);
      allowed = true;
      expect(handle.getFastMode?.()).toBe(false);
    } finally { await handle.close(); }
  });
  it('does not relabel an in-flight result with a newly saved budget', async () => {
    let budget = 1_000;
    const { handle, firstQuery } = await startRewindableSession({ resolveModelContextLimit: () => budget });
    try {
      budget = 32_000;
      firstQuery.stream.emit({
        type: 'result', subtype: 'success', stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 6_000, output_tokens: 10 },
        modelUsage: { 'claude-opus-4-6': { contextWindow: 1_000_000 } },
      });
      await vi.waitFor(() => expect(handle.getUsageSnapshot().contextTokens).toBeGreaterThan(0));
      expect(handle.getUsageSnapshot().contextWindow).toBe(1_000);
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(true);
    } finally { await handle.close(); }
  });

  it('uses the selected Claude subscription pool for the CLI budget, usage and rebuild decision', async () => {
    const pool = 'anthropic-sub-12345678';
    let window = 400_000;
    const { handle } = await startRewindableSession({
      providerId: 'anthropic', contextProviderId: pool,
      resolveModelContextLimit: provider => provider === pool ? window : null,
      resolveModelCompactionPct: provider => provider === pool ? 90 : 75,
    });
    try {
      expect(sdkMock.query.mock.calls[0]?.[0]?.options?.env).toMatchObject({
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90',
      });
      expect(handle.getUsageSnapshot().contextWindow).toBe(400_000);
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(false);
      window = 1_000_000;
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(true);
    } finally { await handle.close(); }
  });

  it('requires a history-preserving rebuild when the active route budget changes', async () => {
    let budget: number | null = 80_000;
    const { handle } = await startRewindableSession({ autoCompactThresholdPct: 90, resolveModelContextLimit: () => budget });
    try {
      expect(sdkMock.query.mock.calls[0]?.[0]?.options?.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('80000');
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(false);
      budget = 140_000;
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(true);
      budget = null;
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(true);
    } finally { await handle.close(); }
  });

  it('uses the model compaction policy in the native environment and preserves the legacy fallback', async () => {
    for (const pct of [75, null]) {
      sdkMock.query.mockClear();
      const { handle } = await startRewindableSession({
        autoCompactThresholdPct: 85,
        resolveModelCompactionPct: () => pct,
      });
      try {
        expect(sdkMock.query.mock.calls[0]?.[0]?.options?.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe(String(pct ?? 85));
      } finally { await handle.close(); }
    }
  });

  // PR #7460 P1: equal windows do not imply equal native percentage overrides.
  // Unit: the production rebuild predicate must cover local/SSH and sub-100K scaling;
  // existing budget tests changed only the window, so missed this same-window switch.
  it.each([
    [undefined, 80_000], ['ssh-test', 80_000],
    [undefined, 200_000], ['ssh-test', 200_000],
  ] as const)('rebuilds same-window model switches when native compaction differs (%s, %s)', async (remoteHostId, window) => {
    let pct = 50;
    const { handle } = await startRewindableSession({
      remoteHostId,
      autoCompactThresholdPct: 90,
      resolveModelContextLimit: () => window,
      resolveModelCompactionPct: (_provider, model) => model === 'claude-sonnet-5' ? 90 : pct,
    });
    try {
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(false);
      expect(await handle.requiresModelSwitchRebuild?.('claude-sonnet-5')).toBe(true);
      // An in-place preference edit needs the same refresh, even without a model change.
      pct = 90;
      expect(await handle.requiresModelSwitchRebuild?.('claude-opus-4-6')).toBe(true);
    } finally { await handle.close(); }
  });

  it('passes the selected custom-provider window and compact threshold to spawned Claude Code', async () => {
    const originalMaxContextTokens = process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    const originalCompactPctOverride = process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '1000';
    process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '30';

    try {
      const { handle } = await startRewindableSession({
        model: 'xai/grok-4.6',
        autoCompactThresholdPct: 80.4,
        availableModels: [{
          id: 'xai/grok-4.6',
          displayName: 'Grok 4.6',
          contextWindow: 372_000.4,
          efforts: ['high'],
          defaultEffort: 'high',
        }],
      });
      await handle.close();

      const env = sdkMock.query.mock.calls[0]?.[0]?.options?.env as
        | Record<string, string>
        | undefined;
      expect(env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('372000');
      expect(env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('80');
    } finally {
      if (originalMaxContextTokens === undefined) {
        delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
      } else {
        process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = originalMaxContextTokens;
      }
      if (originalCompactPctOverride === undefined) {
        delete process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
      } else {
        process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = originalCompactPctOverride;
      }
    }
  });

  // #10716 / unit: startSession must send the real SDK a configured model ID, not
  // infer an alias from capacity. Earlier SDK-env coverage only used a <1M model.
  // The minimum failure is a 1,048,576-token DeepSeek route without a CC alias.
  it.each([
    ['deepseek-flash', false, 'deepseek-flash', 'deepseek-flash'],
    ['deepseek-flash', undefined, 'deepseek-flash', 'deepseek-flash'],
    ['deepseek-v4-flash', false, 'deepseek-v4-flash', 'deepseek-v4-flash'],
    ['claude-custom', false, 'claude-custom', 'claude-custom'],
    ['claude-custom', undefined, 'claude-custom', 'claude-custom'],
    ['claude-sonnet-5', false, 'claude-sonnet-5[1m]', 'claude-sonnet-5[1m]'],
    ['claude-fable-5-2', undefined, 'claude-fable-5-2[1m]', 'claude-fable-5-2[1m]'],
    ['future-native-family-6', true, 'future-native-family-6[1m]', 'future-native-family-6'],
    ['glm-5.3', true, 'glm-5.3[1m]', 'glm-5.3'],
    ['glm-5.3[1m]', false, 'glm-5.3[1m]', 'glm-5.3[1m]'],
  ] as const)('starts %s with only its supported SDK alias and keeps its actual budget', async (model, supported, sdkModel, otherSdkModel) => {
    const { handle, firstQuery } = await startRewindableSession({
      model,
      providerId: 'selected-provider',
      availableModels: [{ id: model, displayName: model, contextWindow: 1_048_576, efforts: [], defaultEffort: null }],
      resolveClaudeSdkModelMetadata: supported === undefined ? undefined : (providerId, id) => providerId === 'selected-provider' && id === model
        ? { contextWindow: 1_048_576, supportsOneMillionSuffix: supported } : null,
      resolveModelContextLimit: () => 600_000,
    });
    try {
      const options = sdkMock.query.mock.calls[0]![0].options;
      expect(options.model).toBe(sdkModel);
      expect(options.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('600000');
      expect(options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('600000');
      expect(JSON.parse(options.env.XDT_MAKER_MODEL_CONTEXT_WINDOWS)[sdkModel]).toBe(600_000);
      await handle.setModel?.(model, { providerId: 'other-provider' });
      expect(firstQuery.setModel).toHaveBeenLastCalledWith(otherSdkModel);
      expect(firstQuery.applyFlagSettings).toHaveBeenCalledWith({
        availableModels: [otherSdkModel],
      });
    } finally { await handle.close(); }
  });

  // #10716 / PR #10761: startSession → rewind → send must replay the actual SDK
  // route before accepting input. Existing alias tests only switched a live Query;
  // the minimum missed input is the same glm-5.3 ID changing provider while SDK
  // creation or MCP preparation is deferred. Unit variants cover wire-only drift,
  // a second switch during whitelist replay, and a rejected model request that
  // must not consume drift.
  it.each(['provider-only', 'wire-only', 'provider-during-replay', 'model-replay-rejected', 'mcp-preparation'] as const)(
    'keeps the rebuilt SDK model and allowlist on the accepted route (%s)',
    async (drift) => {
      let supportsAlias = true;
      const model = 'glm-5.3';
      const resolveChoices = vi.fn(async () => ({ skipHostServers: [], denyNativeServers: [] }));
      const { handle, firstQuery } = await startRewindableSession({
        model,
        providerId: 'provider-a',
        availableModels: [{
          id: model, displayName: model, contextWindow: 1_048_576,
          efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high',
        }],
        resolveClaudeSdkModelMetadata: (provider) => ({
          contextWindow: 1_048_576,
          supportsOneMillionSuffix: provider === 'provider-a' && supportsAlias,
        }),
        resolveModelEfforts: (provider) => provider === 'provider-b' ? ['low'] : ['low', 'high', 'xhigh'],
        resolveLocalMcpDuplicateChoices: resolveChoices,
      });
      const secondQuery = createFakeQuery();
      const { promise: rebuild, resolve: resolveRebuild } = Promise.withResolvers<typeof secondQuery>();
      const { promise: preparation, resolve: releasePreparation } = Promise.withResolvers<void>();
      const { promise: preparationEntered, resolve: enterPreparation } = Promise.withResolvers<void>();
      try {
        await handle.commitRewindFiles?.('user-model-route', 'assistant-model-route');
        sdkMock.query.mockImplementationOnce(() => rebuild as unknown as typeof secondQuery);
        if (drift === 'mcp-preparation') {
          resolveChoices.mockImplementationOnce(async () => {
            enterPreparation();
            await preparation;
            return { skipHostServers: [], denyNativeServers: [] };
          });
        }
        const send = handle.send({ type: 'user', content: 'continue on the selected provider' });
        if (drift === 'mcp-preparation') await preparationEntered;
        else await vi.waitFor(() => expect(sdkMock.query).toHaveBeenCalledTimes(2));

        if (drift === 'wire-only') supportsAlias = false;
        await handle.setModel?.(model, { providerId: drift === 'wire-only' ? 'provider-a' : 'provider-b' });
        await handle.setEffort?.('xhigh');
        await handle.setFastMode?.(true);
        await handle.setPermissionMode?.('ask');
        expect(firstQuery.setModel).not.toHaveBeenCalled();
        if (drift === 'provider-during-replay') {
          secondQuery.applyFlagSettings.mockImplementationOnce(async () => {
            await handle.setModel?.(model, { providerId: 'provider-a' });
          });
        } else if (drift === 'model-replay-rejected') {
          secondQuery.setModel.mockRejectedValueOnce(new Error('temporary model request failure'));
        }
        releasePreparation();
        if (drift === 'mcp-preparation') await vi.waitFor(() => expect(sdkMock.query).toHaveBeenCalledTimes(2));
        expect(sdkMock.query.mock.calls[1][0].options.model).toBe('glm-5.3[1m]');
        expect(sdkMock.query.mock.calls[1][0].options.settings.availableModels).toEqual(['glm-5.3[1m]']);
        resolveRebuild(secondQuery);
        await send;

        const expectedWireModels = drift === 'provider-during-replay'
          ? ['glm-5.3', 'glm-5.3[1m]']
          : drift === 'model-replay-rejected' ? ['glm-5.3', 'glm-5.3'] : ['glm-5.3'];
        expect(secondQuery.setModel.mock.calls).toEqual(expectedWireModels.map((wireModel) => [wireModel]));
        const allowlistCalls = secondQuery.applyFlagSettings.mock.calls
          .map(([settings], index) => ({ settings, order: secondQuery.applyFlagSettings.mock.invocationCallOrder[index] }))
          .filter(({ settings }) => 'availableModels' in settings);
        expect(allowlistCalls.map(({ settings }) => settings))
          .toEqual(expectedWireModels.map((wireModel) => ({ availableModels: [wireModel] })));
        for (const [index, call] of allowlistCalls.entries()) {
          expect(call.order).toBeLessThan(secondQuery.setModel.mock.invocationCallOrder[index]);
        }
        const effortCalls = secondQuery.applyFlagSettings.mock.calls
          .filter(([settings]) => 'effortLevel' in settings);
        expect(effortCalls.at(-1)).toEqual([{ effortLevel: drift === 'wire-only' || drift === 'provider-during-replay' ? 'xhigh' : 'low' }]);
        expect(secondQuery.applyFlagSettings).toHaveBeenCalledWith({ fastMode: true });
        expect(secondQuery.setPermissionMode).toHaveBeenLastCalledWith('default');
        expect(handle.getEffort?.()).toBe('xhigh');
        expect(handle.getFastMode?.()).toBe(true);
        expect(sdkMock.query.mock.calls[1][0].prompt.pending).toBe(1);
      } finally {
        releasePreparation();
        resolveRebuild(secondQuery);
        await handle.close();
      }
    },
  );

  it('keeps a long Claude model catalog off the Windows command line (#9753)', async () => {
    // Windows CreateProcess rejects a command line over 32767 characters. The SDK
    // turns an inline settings object into one `--settings <json>` argument, so a
    // catalog of ~1000 model ids (measured at ~34000 chars) fails spawn with
    // ENAMETOOLONG before the session starts. A file path stays well under the cap;
    // the file must carry the same allowlist the inline object would have.
    const availableModels = Array.from({ length: 1000 }, (_, index) => ({
      id: `vendor/model-${String(index).padStart(4, '0')}-gateway-route`,
      displayName: `Model ${index}`,
      contextWindow: 128_000,
      efforts: ['high' as const],
      defaultEffort: 'high' as const,
    }));
    const { handle } = await startRewindableSession({
      model: availableModels[0].id,
      availableModels,
    });

    const startArgs = sdkMock.query.mock.calls[0]?.[0] as {
      options: { settings?: string | { availableModels?: string[] } };
    };
    const settings = startArgs.options.settings;
    expect(typeof settings).toBe('string');
    const settingsPath = settings as string;
    expect(settingsPath.length).toBeLessThan(1024);
    const parsed = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as {
      availableModels?: string[];
      apiKeyHelper?: string;
    };
    expect(parsed.availableModels).toHaveLength(1000);
    expect(parsed.availableModels?.[0]).toBe(availableModels[0].id);
    expect(parsed.availableModels).toContain(availableModels[999].id);
    expect(parsed.apiKeyHelper).toBe('');

    await handle.close();
    await vi.waitFor(async () => {
      await expect(fs.stat(settingsPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('removes the long-catalog settings file when the handle dies without close() (#9753)', async () => {
    // teardownDeadHandle() sets closed = true before close() is ever called, and
    // close() returns early in that state — so the dead-handle path has to drop the
    // temp settings file itself, or every crashed run leaves one behind.
    const availableModels = Array.from({ length: 1000 }, (_, index) => ({
      id: `vendor/model-${String(index).padStart(4, '0')}-gateway-route`,
      displayName: `Model ${index}`,
      contextWindow: 128_000,
      efforts: ['high' as const],
      defaultEffort: 'high' as const,
    }));
    const stream = createControlledStream();
    const { handle } = await startRewindableSession({
      model: availableModels[0].id,
      availableModels,
      stream,
    });
    const startArgs = sdkMock.query.mock.calls[0]?.[0] as { options: { settings?: string | object } };
    const settingsPath = startArgs.options.settings as string;
    expect(typeof settingsPath).toBe('string');
    await expect(fs.stat(settingsPath)).resolves.toBeTruthy();

    stream.fail(new Error('transport crashed'));

    await vi.waitFor(async () => {
      await expect(fs.stat(settingsPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    // 死亡路径已经删过一次, 宿主后来补的 close() 再删一遍必须是安全的空操作。
    await expect(handle.close()).resolves.toBeUndefined();
  });

  it('keeps the selected and catalog Claude wire models available for a live model switch', async () => {
    const { handle, firstQuery } = await startRewindableSession();

    const startArgs = sdkMock.query.mock.calls[0]?.[0] as {
      options: { settings?: { availableModels?: string[] } };
    };
    expect(startArgs.options.settings?.availableModels).toEqual([
      'claude-opus-4-6[1m]',
      'claude-sonnet-5',
    ]);

    await handle.setModel?.('claude-sonnet-5');
    expect(firstQuery.applyFlagSettings).toHaveBeenCalledWith({
      availableModels: ['claude-opus-4-6[1m]', 'claude-sonnet-5'],
    });
    expect(firstQuery.setModel).toHaveBeenCalledWith('claude-sonnet-5');
    expect(firstQuery.applyFlagSettings.mock.invocationCallOrder[0]).toBeLessThan(
      firstQuery.setModel.mock.invocationCallOrder[0],
    );

    await handle.close();
  });

  it('widens the live Claude allowlist before switching to a later-loaded gateway model', async () => {
    const { handle, firstQuery, agent } = await startRewindableSession();

    agent.capabilities.availableModels.push({
      id: 'x-ai/grok-4.6',
      displayName: 'Grok 4.6',
      contextWindow: 256_000,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });

    expect(handle.getUsageSnapshot().contextWindow).toBe(1_000_000);

    await handle.setModel?.('x-ai/grok-4.6');

    expect(firstQuery.applyFlagSettings).toHaveBeenCalledWith({
      availableModels: ['claude-opus-4-6[1m]', 'claude-sonnet-5', 'x-ai/grok-4.6'],
    });
    expect(firstQuery.setModel).toHaveBeenCalledWith('x-ai/grok-4.6');
    expect(firstQuery.applyFlagSettings.mock.invocationCallOrder[0]).toBeLessThan(
      firstQuery.setModel.mock.invocationCallOrder[0],
    );
    expect(handle.getUsageSnapshot().contextWindow).toBe(256_000);

    await handle.close();
  });

  it('rebuilds the local Query env when a live switch crosses the Explore inherit-cap policy', async () => {
    const { handle, firstQuery } = await startRewindableSession({
      model: 'gpt-5.6-sol',
      availableModels: [
        {
          id: 'gpt-5.6-sol',
          displayName: 'GPT 5.6 Sol',
          contextWindow: 256_000,
          efforts: ['high'],
          defaultEffort: 'high',
        },
        {
          id: 'claude-fable-5',
          displayName: 'Claude Fable 5',
          contextWindow: 1_000_000,
          efforts: ['high'],
          defaultEffort: 'high',
        },
      ],
    });
    void (async () => {
      try { for await (const _event of handle.events()) { /* drain */ } } catch { /* ignore */ }
    })();
    firstQuery.stream.emit({ type: 'system', subtype: 'init', session_id: 'sdk-explore-cap' });
    await vi.waitFor(() => {
      expect(handle.id).toBe('sdk-explore-cap');
    });

    const startEnv = sdkMock.query.mock.calls[0]?.[0]?.options?.env as Record<string, string> | undefined;
    expect(startEnv?.CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP).toBe('1');

    await handle.setModel?.('claude-fable-5');
    expect(firstQuery.setModel).toHaveBeenCalledWith('claude-fable-5[1m]');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'after crossing to fable' });

    expect(sdkMock.query).toHaveBeenCalledTimes(2);
    expect(firstQuery.close).toHaveBeenCalled();
    const rebuildEnv = sdkMock.query.mock.calls[1]?.[0]?.options?.env as Record<string, string> | undefined;
    expect(rebuildEnv?.CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP).toBeUndefined();
    expect(sdkMock.query.mock.calls[1]?.[0]?.options?.forkSession).toBe(true);
    expect(sdkMock.query.mock.calls[1]?.[0]?.options?.resumeSessionAt).toBeUndefined();

    await handle.close();
  });

  it('rebuilds the local Query env when a live switch from Fable to GPT re-enables the cap disable flag', async () => {
    const { handle, firstQuery } = await startRewindableSession({
      model: 'claude-fable-5',
      availableModels: [
        {
          id: 'claude-fable-5',
          displayName: 'Claude Fable 5',
          contextWindow: 1_000_000,
          efforts: ['high'],
          defaultEffort: 'high',
        },
        {
          id: 'gpt-5.6-sol',
          displayName: 'GPT 5.6 Sol',
          contextWindow: 256_000,
          efforts: ['high'],
          defaultEffort: 'high',
        },
      ],
    });
    void (async () => {
      try { for await (const _event of handle.events()) { /* drain */ } } catch { /* ignore */ }
    })();
    firstQuery.stream.emit({ type: 'system', subtype: 'init', session_id: 'sdk-explore-cap-gpt' });
    await vi.waitFor(() => {
      expect(handle.id).toBe('sdk-explore-cap-gpt');
    });

    const startEnv = sdkMock.query.mock.calls[0]?.[0]?.options?.env as Record<string, string> | undefined;
    expect(startEnv?.CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP).toBeUndefined();

    await handle.setModel?.('gpt-5.6-sol');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'after crossing to gpt' });

    expect(sdkMock.query).toHaveBeenCalledTimes(2);
    const rebuildEnv = sdkMock.query.mock.calls[1]?.[0]?.options?.env as Record<string, string> | undefined;
    expect(rebuildEnv?.CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP).toBe('1');

    await handle.close();
  });

  it('does not rebuild the Query when a live switch stays on the same Explore inherit-cap policy', async () => {
    const { handle, firstQuery } = await startRewindableSession();
    void (async () => {
      try { for await (const _event of handle.events()) { /* drain */ } } catch { /* ignore */ }
    })();
    firstQuery.stream.emit({ type: 'system', subtype: 'init', session_id: 'sdk-explore-cap-same' });
    await vi.waitFor(() => {
      expect(handle.id).toBe('sdk-explore-cap-same');
    });

    await handle.setModel?.('claude-sonnet-5');
    await handle.send({ type: 'user', content: 'same-policy switch' });

    expect(sdkMock.query).toHaveBeenCalledTimes(1);
    expect(firstQuery.setModel).toHaveBeenCalledWith('claude-sonnet-5');

    await handle.close();
  });

  it('rejects a remote live switch that would desync the Explore inherit-cap env', async () => {
    const { handle, firstQuery } = await startRewindableSession({
      remoteHostId: 'remote-1',
      model: 'claude-fable-5',
      availableModels: [
        {
          id: 'claude-fable-5',
          displayName: 'Claude Fable 5',
          contextWindow: 1_000_000,
          efforts: ['high'],
          defaultEffort: 'high',
        },
        {
          id: 'gpt-5.6-sol',
          displayName: 'GPT 5.6 Sol',
          contextWindow: 256_000,
          efforts: ['high'],
          defaultEffort: 'high',
        },
      ],
    });
    void (async () => {
      try { for await (const _event of handle.events()) { /* drain */ } } catch { /* ignore */ }
    })();
    firstQuery.stream.emit({ type: 'system', subtype: 'init', session_id: 'sdk-remote-explore-cap' });
    await vi.waitFor(() => {
      expect(handle.id).toBe('sdk-remote-explore-cap');
    });

    await expect(handle.setModel?.('gpt-5.6-sol')).rejects.toThrow(
      /REMOTE_MODEL_SWITCH_ROUTE_CHANGE/,
    );
    expect(firstQuery.setModel).not.toHaveBeenCalled();
    expect(handle.model).toBe('claude-fable-5');

    await handle.close();
  });

  it('rejects a remote Explore inherit-cap switch even while rewind rebuild is pending', async () => {
    const { handle, firstQuery } = await startRewindableSession({
      remoteHostId: 'remote-1',
      model: 'claude-fable-5',
      availableModels: [
        {
          id: 'claude-fable-5',
          displayName: 'Claude Fable 5',
          contextWindow: 1_000_000,
          efforts: ['high'],
          defaultEffort: 'high',
        },
        {
          id: 'gpt-5.6-sol',
          displayName: 'GPT 5.6 Sol',
          contextWindow: 256_000,
          efforts: ['high'],
          defaultEffort: 'high',
        },
      ],
    });
    void (async () => {
      try { for await (const _event of handle.events()) { /* drain */ } } catch { /* ignore */ }
    })();
    firstQuery.stream.emit({ type: 'system', subtype: 'init', session_id: 'sdk-remote-explore-cap-rewind' });
    await vi.waitFor(() => {
      expect(handle.id).toBe('sdk-remote-explore-cap-rewind');
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await expect(handle.setModel?.('gpt-5.6-sol')).rejects.toThrow(
      /REMOTE_MODEL_SWITCH_ROUTE_CHANGE/,
    );
    expect(handle.model).toBe('claude-fable-5');

    await handle.close();
  });

  // 宿主在没有可续接回复时只借原生检查点回滚文件,随后自己关闭会话;这里不能 close
  // Query 或设续接点,否则同一 handle 上的下一次发送会去 resume 一个不存在的时点。
  it('rolls back files only when the host restarts the native session', async () => {
    const { handle, firstQuery } = await startRewindableSession();

    await handle.commitRewindFiles?.('user-uuid-1', '', { rewindsToNativeThreadStart: true });

    expect(firstQuery.rewindFiles).toHaveBeenCalledWith('user-uuid-1', { dryRun: false });
    expect(firstQuery.close).not.toHaveBeenCalled();

    await handle.close();
  });

  it('surfaces a file restore failure instead of reporting a files-only rewind as done', async () => {
    const { handle, firstQuery } = await startRewindableSession();
    firstQuery.rewindFiles.mockRejectedValueOnce(new Error('EACCES: cannot restore'));

    await expect(
      handle.commitRewindFiles?.('user-uuid-1', '', { rewindsToNativeThreadStart: true }),
    ).rejects.toThrow('EACCES');
    expect(firstQuery.close).not.toHaveBeenCalled();

    await handle.close();
  });

  it('uses the session provider route when the same model id has different windows', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '0';
    const workingDir = await makeTempDir();
    const firstQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(firstQuery);

    const resolveVerifiedContextWindow = vi.fn((providerId: string | null | undefined, modelId: string) => {
      if (modelId !== 'shared-model') return null;
      if (providerId === 'xd') return 256_000;
      return 1_000_000;
    });

    const agent = new ClaudeCodeAgent({
      ...createDeps(),
      capabilityAdditions: {
        availableModels: [
          ...TEST_MODELS,
          {
            id: 'shared-model',
            displayName: 'Shared',
            contextWindow: 1_000_000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
          },
        ],
      },
      resolveVerifiedContextWindow,
    });
    const handle = await agent.startSession({
      sessionId: 'session-provider-window',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'acceptEdits',
    });

    await handle.setModel?.('shared-model', { providerId: 'xd' });

    expect(resolveVerifiedContextWindow).toHaveBeenCalledWith('xd', 'shared-model');
    expect(handle.getUsageSnapshot().contextWindow).toBe(256_000);

    await handle.close();
  });

  it('does not apply the flattened catalog window when the host resolver returns null', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '0';
    const workingDir = await makeTempDir();
    const firstQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(firstQuery);

    const resolveVerifiedContextWindow = vi.fn(() => null);

    const agent = new ClaudeCodeAgent({
      ...createDeps(),
      capabilityAdditions: {
        availableModels: [
          ...TEST_MODELS,
          {
            id: 'shared-model',
            displayName: 'Shared',
            contextWindow: 256_000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
          },
        ],
      },
      resolveVerifiedContextWindow,
    });
    const handle = await agent.startSession({
      sessionId: 'session-unverified-window',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'acceptEdits',
    });

    expect(handle.getUsageSnapshot().contextWindow).toBe(0);

    await handle.setModel?.('shared-model', { providerId: 'xd' });

    expect(resolveVerifiedContextWindow).toHaveBeenCalledWith('xd', 'shared-model');
    expect(handle.getUsageSnapshot().contextWindow).toBe(0);

    await handle.close();
  });

  it('passes max through when changing effort in a live Sonnet 5 session', async () => {
    const { handle, firstQuery } = await startRewindableSession();

    await handle.setModel?.('claude-sonnet-5');
    await handle.setEffort?.('max');

    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'max' });

    await handle.close();
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：ClaudeCodeAgent.startSession 的 SDK query options.effort；未声明能力的自定义模型仍把用户选择传给 Claude Code。
   * - Bug／规则依据：#10621；effortsUnknown=true 时空 efforts 只是能力未知的占位值。
   * - 现有覆盖缺口：已有用例只覆盖显式声明档位的模型，没有覆盖未知能力的空占位数组。
   * - 最小失败输入：efforts=[]、effortsUnknown=true、effort=max。
   * - tier：unit；实测耗时记录在 PR 验证项中。
   */
  it('passes an explicit effort through when model effort support is unknown', async () => {
    const customModel: ModelDescriptor = {
      id: 'custom/claude-compatible',
      displayName: 'Custom Claude-compatible model',
      contextWindow: 200_000,
      efforts: [],
      effortsUnknown: true,
      defaultEffort: null,
    };
    const { handle } = await startRewindableSession({
      model: customModel.id,
      effort: 'max',
      availableModels: [customModel],
    });

    expect(sdkMock.query.mock.calls[0]?.[0]?.options?.effort).toBe('max');

    await handle.close();
  });

  it('omits effort when model explicitly declares no effort support', async () => {
    const customModel: ModelDescriptor = {
      id: 'custom/no-effort',
      displayName: 'Custom model without effort support',
      contextWindow: 200_000,
      efforts: [],
      effortsUnknown: false,
      defaultEffort: null,
    };
    const { handle } = await startRewindableSession({
      model: customModel.id,
      effort: 'max',
      availableModels: [customModel],
    });

    expect(sdkMock.query.mock.calls[0]?.[0]?.options?.effort).toBeUndefined();

    await handle.close();
  });

  it('uses concrete route effort support over a flattened descriptor', async () => {
    const customModel: ModelDescriptor = {
      id: 'shared/model',
      displayName: 'Shared model',
      contextWindow: 200_000,
      efforts: [],
      effortsUnknown: true,
      defaultEffort: null,
    };
    const { handle } = await startRewindableSession({
      model: customModel.id,
      effort: 'max',
      availableModels: [customModel],
      resolveModelEfforts: () => [],
    });

    expect(sdkMock.query.mock.calls[0]?.[0]?.options?.effort).toBeUndefined();

    await handle.close();
  });

  it('clamps a carried-over xhigh to the target model efforts on start and live change (#5402)', async () => {
    const glm: ModelDescriptor = {
      id: 'z-ai/glm-5.3',
      displayName: 'GLM-5.3',
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
    };
    const { handle, firstQuery } = await startRewindableSession({
      model: glm.id,
      effort: 'xhigh',
      availableModels: [...TEST_MODELS, glm],
    });

    expect(sdkMock.query.mock.calls[0]?.[0]?.options?.effort).toBe('high');

    await handle.setEffort?.('xhigh');
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'high' });

    await handle.setModel?.('claude-sonnet-5');
    await handle.setEffort?.('xhigh');
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'xhigh' });

    await handle.close();
  });

  it('re-applies the clamped effort on a hot model switch without a separate setEffort (#5402)', async () => {
    const glm: ModelDescriptor = {
      id: 'z-ai/glm-5.3',
      displayName: 'GLM-5.3',
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
    };
    const { handle, firstQuery } = await startRewindableSession({
      model: 'claude-sonnet-5',
      effort: 'xhigh',
      availableModels: [...TEST_MODELS, glm],
    });

    // The live Query keeps the sticky xhigh; the switch itself must narrow it.
    await handle.setModel?.(glm.id);
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'high' });

    // Switching back restores the selected xhigh for the model that supports it.
    await handle.setModel?.('claude-sonnet-5');
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'xhigh' });

    // An effort passed with the switch wins over the previous one.
    await handle.setModel?.(glm.id, { effort: 'max' });
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'max' });
    expect(handle.getEffort?.()).toBe('max');

    await handle.close();
  });

  it('re-applies on a hot switch even when the selected effort is unchanged, since the runtime may have fallen back (#5402)', async () => {
    const glm: ModelDescriptor = {
      id: 'z-ai/glm-5.3',
      displayName: 'GLM-5.3',
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
    };
    const { handle, firstQuery } = await startRewindableSession({
      model: 'claude-sonnet-5',
      availableModels: [...TEST_MODELS, glm],
    });
    // An older runtime rejects max; the live Query actually keeps xhigh while the session keeps max.
    firstQuery.applyFlagSettings
      .mockRejectedValueOnce(new Error('invalid effortLevel: max'))
      .mockResolvedValueOnce(undefined);
    await handle.setEffort?.('max');
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'xhigh' });

    // Same selected max on GLM-5.3: the sticky xhigh must still be replaced.
    await handle.setModel?.(glm.id);
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'max' });

    await handle.close();
  });

  it('re-applies the narrowed effort when the model drifts during query rebuild (#5402)', async () => {
    const glm: ModelDescriptor = {
      id: 'z-ai/glm-5.3',
      displayName: 'GLM-5.3',
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
    };
    const { handle } = await startRewindableSession({
      model: 'claude-sonnet-5',
      effort: 'xhigh',
      availableModels: [...TEST_MODELS, glm],
    });
    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockImplementationOnce(() => {
      // Only the model drifts; the selected effort stays xhigh.
      void handle.setModel?.(glm.id);
      return secondQuery;
    });
    await handle.send({ type: 'user', content: 'switch to glm during rebuild' });

    expect(secondQuery.setModel).toHaveBeenCalled();
    expect(secondQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'high' });

    await handle.close();
  });

  it('narrows with the efforts of the session route, not the first same-ID descriptor (#5402)', async () => {
    const glm: ModelDescriptor = {
      id: 'glm-5.3',
      displayName: 'GLM-5.3',
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
    };
    const resolveModelEfforts = vi.fn((providerId: string | null | undefined) =>
      providerId === 'custom-glm' ? (['low', 'max'] as const) : null);
    const { handle, firstQuery } = await startRewindableSession({
      model: 'claude-sonnet-5',
      effort: 'xhigh',
      availableModels: [...TEST_MODELS, glm],
      resolveModelEfforts,
    });

    await handle.setModel?.(glm.id, { providerId: 'custom-glm' });
    expect(resolveModelEfforts).toHaveBeenCalledWith('custom-glm', glm.id);
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'low' });

    // An unknown or ambiguous route keeps the selected effort instead of borrowing a descriptor.
    await handle.setModel?.(glm.id, { providerId: 'other' });
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'xhigh' });

    await handle.close();
  });

  it('uses the target route for the max fallback and replays a provider-only drift (#5402)', async () => {
    const glm: ModelDescriptor = {
      id: 'glm-5.3',
      displayName: 'GLM-5.3',
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
    };
    const routes: Record<string, readonly Effort[]> = {
      preset: ['low', 'medium', 'high', 'max'],
      custom: ['low', 'max'],
    };
    const resolveModelEfforts = (providerId: string | null | undefined) =>
      (providerId ? routes[providerId] : undefined) ?? null;

    // An older runtime rejects max: the retry must come from the custom route, not the first descriptor.
    const live = await startRewindableSession({
      model: glm.id,
      effort: 'high',
      availableModels: [...TEST_MODELS, glm],
      resolveModelEfforts,
    });
    live.firstQuery.applyFlagSettings.mockImplementation(async (settings: Record<string, unknown>) => {
      if (settings.effortLevel === 'max') throw new Error('invalid effortLevel: max');
    });
    await live.handle.setModel?.(glm.id, { providerId: 'custom', effort: 'max' });
    expect(live.firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'low' });
    await live.handle.close();

    // Same model ID switched to another provider while the Query is rebuilding.
    sdkMock.query.mockReset();
    const { handle } = await startRewindableSession({
      model: glm.id,
      effort: 'high',
      availableModels: [...TEST_MODELS, glm],
      resolveModelEfforts,
    });
    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    const secondQuery = createFakeQuery();
    sdkMock.query.mockImplementationOnce(() => {
      void handle.setModel?.(glm.id, { providerId: 'custom' });
      return secondQuery;
    });
    await handle.send({ type: 'user', content: 'switch provider during rebuild' });
    expect(secondQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'low' });

    await handle.close();
  });

  // Unit regression for #14827. The hosted confirmation uses the result from
  // the real adapter's SDK control request, including an explicit max downgrade.
  it.each([false, true])('confirms hosted max only if the SDK applies max=%s', async acceptsMax => {
    const { handle, firstQuery } = await startRewindableSession({ model: 'claude-sonnet-5', effort: 'high' });
    let appliedEffort = 'high';
    firstQuery.applyFlagSettings.mockImplementation(async (settings: Record<string, unknown>) => {
      if (settings.effortLevel === 'max' && !acceptsMax) throw new Error('invalid effortLevel: max');
      if (typeof settings.effortLevel === 'string') appliedEffort = settings.effortLevel;
    });
    try {
      const operation = handle.applyHostedRuntimeSelection!('claude-sonnet-5', { providerId: 'fp', effort: 'max', fastMode: false });
      if (acceptsMax) {
        await expect(operation).resolves.toEqual({ model: 'claude-sonnet-5', effort: 'max', fastMode: false });
      } else {
        await expect(operation).rejects.toThrow('Claude applied a different effort');
      }
      expect(appliedEffort).toBe(acceptsMax ? 'max' : 'xhigh');
      expect(handle.getEffort?.()).toBe(acceptsMax ? 'max' : 'high');
    } finally {
      await handle.close();
    }
  });

  it('falls back to the model-supported xhigh when an older runtime rejects max', async () => {
    const { handle, firstQuery } = await startRewindableSession();

    await handle.setModel?.('claude-sonnet-5');
    firstQuery.applyFlagSettings
      .mockRejectedValueOnce(new Error('invalid effortLevel: max'))
      .mockResolvedValueOnce(undefined);
    await expect(handle.setEffort?.('max')).resolves.toBeUndefined();

    expect(firstQuery.applyFlagSettings.mock.calls.slice(-2)).toEqual([
      [{ effortLevel: 'max' }],
      [{ effortLevel: 'xhigh' }],
    ]);

    await handle.close();
  });

  it('falls back to high when the selected model does not support xhigh', async () => {
    const { handle, firstQuery } = await startRewindableSession();
    firstQuery.applyFlagSettings
      .mockRejectedValueOnce(new Error('invalid effortLevel: max'))
      .mockResolvedValueOnce(undefined);

    await expect(handle.setEffort?.('max')).resolves.toBeUndefined();

    expect(firstQuery.applyFlagSettings.mock.calls.slice(-2)).toEqual([
      [{ effortLevel: 'max' }],
      [{ effortLevel: 'high' }],
    ]);

    await handle.close();
  });

  it('does not retry max when applyFlagSettings fails at the transport layer', async () => {
    const { handle, firstQuery } = await startRewindableSession();
    firstQuery.applyFlagSettings.mockRejectedValueOnce(
      new Error('ProcessTransport is not ready for writing'),
    );

    await expect(handle.setEffort?.('max')).rejects.toThrow(
      'ProcessTransport is not ready for writing',
    );
    expect(firstQuery.applyFlagSettings).toHaveBeenCalledTimes(1);

    await handle.close();
  });

  it('does not retry failures for non-max effort levels', async () => {
    const { handle, firstQuery } = await startRewindableSession();
    firstQuery.applyFlagSettings.mockRejectedValueOnce(new Error('transport failed'));

    await expect(handle.setEffort?.('high')).rejects.toThrow('transport failed');
    expect(firstQuery.applyFlagSettings).toHaveBeenCalledTimes(1);

    await handle.close();
  });

  it('replays max without downgrading it when effort changes during query rebuild', async () => {
    const { handle } = await startRewindableSession();
    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockImplementationOnce(() => {
      void handle.setModel?.('claude-sonnet-5');
      void handle.setEffort?.('max');
      return secondQuery;
    });

    await handle.send({ type: 'user', content: 'use max after rewind' });

    expect(secondQuery.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'max' });

    await handle.close();
  });

  it('setModel / setEffort / setFastMode / setPermissionMode skip the closed query and apply on rebuild', async () => {
    const { handle, firstQuery } = await startRewindableSession();

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    expect(firstQuery.close).toHaveBeenCalled();

    // 事故形态回归: 修复前这四个调用会打到已 close 的 transport 直接 reject。
    await expect(handle.setModel?.('claude-sonnet-5')).resolves.toBeUndefined();
    await expect(handle.setEffort?.('low')).resolves.toBeUndefined();
    await expect(handle.setFastMode?.(true)).resolves.toBeUndefined();
    await expect(handle.setPermissionMode?.('auto')).resolves.toBeUndefined();

    // 窗口内不许对旧 q 发任何 control request（fake 会抛, 这里再显式钉死语义）。
    expect(firstQuery.setModel).not.toHaveBeenCalled();
    expect(firstQuery.applyFlagSettings).not.toHaveBeenCalled();
    // startSession 阶段可能推过 permissionMode; commit 后不许再推。
    const permCallsAfterClose = firstQuery.setPermissionMode.mock.invocationCallOrder.filter(
      (order) => order > (firstQuery.close.mock.invocationCallOrder[0] ?? 0),
    );
    expect(permCallsAfterClose).toHaveLength(0);

    // 下一次 send 触发重建: 新 Query 直接带上窗口期改的 model / permissionMode。
    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after rewind' });

    expect(sdkMock.query).toHaveBeenCalledTimes(2);
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    // fixture 把 sonnet-5 配成 500K 窗口 → 窗口驱动的 wire 规则不带 [1m](<1M 不带)。
    expect(rebuildArgs.options.model).toBe('claude-sonnet-5');
    // Cindy 档 'auto'(Auto-review)映射到 SDK 'default' —— 不透传 'auto' 给 CC,改由
    // canUseTool + Cindy 策略审查(见 toSdkPermissionMode)。
    expect(rebuildArgs.options.permissionMode).toBe('default');
    expect(rebuildArgs.options.forkSession).toBe(true);
    expect(rebuildArgs.options.resumeSessionAt).toBe('assistant-uuid-1');

    await handle.close();
  });

  it('setPlanMode armed during rewind window does not throw and rebuild starts in plan mode', async () => {
    const { handle, firstQuery } = await startRewindableSession();

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    await expect(handle.setPlanMode?.(true)).resolves.toBeUndefined();
    const permCallsAfterClose = firstQuery.setPermissionMode.mock.invocationCallOrder.filter(
      (order) => order > (firstQuery.close.mock.invocationCallOrder[0] ?? 0),
    );
    expect(permCallsAfterClose).toHaveLength(0);

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'plan after rewind' });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.permissionMode).toBe('plan');

    await handle.close();
  });

  it('runtime settings arriving during the async rebuild window still skip the old query', async () => {
    const { handle, firstQuery } = await startRewindableSession();

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    // 不 await: send 同步执行完 rebuild 前置段后挂起在 `await buildQuery` 上,
    // 此刻 q 仍指向旧 closed query。修复前 pendingRewindTo 在 await 之前就被清掉,
    // 这里的 setModel 会判定窗口已结束 → 打旧 q → 抛 transport 错误。
    const sendPromise = handle.send({ type: 'user', content: 'hello after rewind' });
    await expect(handle.setModel?.('claude-sonnet-5')).resolves.toBeUndefined();
    expect(firstQuery.setModel).not.toHaveBeenCalled();

    await sendPromise;
    expect(sdkMock.query).toHaveBeenCalledTimes(2);
    // buildQuery 头部在竞态切换之前就快照了旧 model — 重建 options 里是旧值,
    // 全靠 rebuild 完成后的 diff 重放把新 model 补推到新 q(否则 UI 报成功但
    // session 实际还在旧模型上跑, Codex review P2)。
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.model).toBe('claude-opus-4-6[1m]');
    // sonnet-5 fixture 窗口 500K < 1M → wire 串不带 [1m](窗口驱动规则)。
    expect(secondQuery.applyFlagSettings).toHaveBeenCalledWith({
      availableModels: ['claude-opus-4-6[1m]', 'claude-sonnet-5'],
    });
    expect(secondQuery.setModel).toHaveBeenCalledWith('claude-sonnet-5');
    expect(secondQuery.applyFlagSettings.mock.invocationCallOrder[0]).toBeLessThan(
      secondQuery.setModel.mock.invocationCallOrder[0],
    );

    await handle.close();
  });

  it('setPlanMode arriving after rewind q install but before turn start stays deferred', async () => {
    // 覆盖 pendingRewindTo 已清、new q 已安装,但 turnInFlight 尚未登记的接受窗口。
    // 这里的 setPlanMode 只能 arm 下一 turn,不能把当前显式普通 send 升级为 plan turn。
    const { handle } = await startRewindableSession();
    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockImplementationOnce(() => {
      void handle.setModel?.('claude-sonnet-5'); // 让 rebuild replay 进入 q.setModel await 窗口
      return secondQuery;
    });
    secondQuery.setModel.mockImplementationOnce(async () => {
      await handle.setPlanMode?.(true);
    });

    await handle.send({ type: 'user', content: 'normal turn please' }, { planMode: false });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.permissionMode).toBe('acceptEdits');
    // sonnet-5 fixture 窗口 500K < 1M → wire 串不带 [1m](窗口驱动规则)。
    expect(secondQuery.setModel).toHaveBeenCalledWith('claude-sonnet-5');
    const planSwitches = secondQuery.setPermissionMode.mock.calls.filter((c: unknown[]) => c[0] === 'plan');
    expect(planSwitches, 'accepting-window setPlanMode must not upgrade the current normal send').toHaveLength(0);
    expect(handle.getPlanMode?.()).toBe(true);

    await handle.close();
  });

  it('setModel crossing compact threshold during accepting window is bridge-counted', async () => {
    // pendingRewindTo 清掉后、turnInFlight=true 前的 setModel 若直接触发 /compact,
    // 该 compact 没有 queuedBridgeTurns 标记,done/status 会泄漏成独立 turn。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockImplementationOnce(() => {
      void handle.setEffort?.('low'); // 让 rebuild replay 进入 applyFlagSettings await 窗口
      return secondQuery;
    });
    secondQuery.applyFlagSettings.mockImplementationOnce(async () => {
      await handle.setModel?.('claude-sonnet-5'); // 500K 窗口: 400K usage 跨过 50% 阈值
    });

    await handle.send({ type: 'user', content: 'normal turn after accepting-window model switch' });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }>;
    };
    const promptIter = rebuildArgs.prompt[Symbol.asyncIterator]();
    expect((await promptIter.next()).value?.message?.content).toBe('/compact');
    expect((await promptIter.next()).value?.message?.content).toBe('normal turn after accepting-window model switch');

    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 210_000, output_tokens: 20 },
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(events.find((e) => e.type === 'done'), 'accepting-window /compact done must be bridge-suppressed').toBeUndefined();
    expect(handle.isTurnRunning?.()).toBe(true);

    await handle.close();
  });

  it('setModel skips auto-compact trigger while the rewind rebuild is pending', async () => {
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const eventIterator = handle.events()[Symbol.asyncIterator]();

    // 先写入一份旧窗口下未达阈值、切到小窗口后会达阈值的 usage 快照。
    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    const usageStatus = await eventIterator.next();
    expect(usageStatus.value?.type).toBe('status');
    expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    expect(handle.getUsageSnapshot().contextWindow).toBe(1_000_000);

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    expect(handle.isTurnRunning?.()).toBe(false);

    await expect(handle.setModel?.('claude-sonnet-5')).resolves.toBeUndefined();

    expect(handle.getUsageSnapshot().contextWindow).toBe(500_000);
    // 修复前这里会立即注入 /compact 到即将被重建丢弃的 inputQueue, 并把 turnInFlight 置 true。
    expect(handle.isTurnRunning?.()).toBe(false);

    await handle.close();
  });

  it('injects host auto-compact at 75% even when the model-switch handoff callback would fire', async () => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      autoCompactThresholdPct: 50,
      shouldHandoffAfterContextAssessment: () => true,
    });
    void (async () => {
      try {
        for await (const _event of handle.events()) {
          /* drain */
        }
      } catch {
        /* ignore */
      }
    })();

    await handle.send({ type: 'user', content: 'hi' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 400_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(false);
    });

    await handle.setModel?.('claude-sonnet-5');
    expect(handle.getUsageSnapshot().contextWindow).toBe(500_000);
    expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toEqual([
      'auto-compact triggered',
    ]);

    await handle.close();
  });

  it('injects host auto-compact at the 0.1.57 Grok occupancy that is below a full window', async () => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      model: 'claude-sonnet-5',
      autoCompactThresholdPct: 80,
    });
    void (async () => {
      try {
        for await (const _event of handle.events()) {
          /* drain */
        }
      } catch {
        /* ignore */
      }
    })();

    await handle.send({ type: 'user', content: 'hi' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 437_712, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toEqual([
        'auto-compact triggered',
      ]);
    });
    expect(handle.getUsageSnapshot().contextTokens).toBe(437_712);
    expect(handle.getUsageSnapshot().contextWindow).toBe(500_000);
    expect(handle.getUsageSnapshot().needsRollover).toBeUndefined();

    await handle.close();
  });

  it('does not inject host auto-compact when occupancy is already full', async () => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      model: 'claude-sonnet-5',
      autoCompactThresholdPct: 75,
    });
    void (async () => {
      try {
        for await (const _event of handle.events()) {
          /* drain */
        }
      } catch {
        /* ignore */
      }
    })();

    await handle.send({ type: 'user', content: 'hi' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 500_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(false);
    });
    expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toEqual([]);

    await handle.close();
  });

  it('keeps idle auto-compact on remote sessions because overflow rollover is local-only', async () => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      autoCompactThresholdPct: 50,
      remoteHostId: 'remote-1',
      shouldHandoffAfterContextAssessment: () => true,
    });
    void (async () => {
      try {
        for await (const _event of handle.events()) {
          /* drain */
        }
      } catch {
        /* ignore */
      }
    })();

    await handle.send({ type: 'user', content: 'hi' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 400_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(false);
    });

    await handle.setModel?.('claude-sonnet-5');
    expect(handle.getUsageSnapshot().contextWindow).toBe(500_000);
    expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toEqual([
      'auto-compact triggered',
    ]);

    await handle.close();
  });

  it('still injects host auto-compact on a full remote session because rollover is local-only', async () => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      model: 'claude-sonnet-5',
      autoCompactThresholdPct: 75,
      remoteHostId: 'remote-1',
    });
    void (async () => {
      try {
        for await (const _event of handle.events()) {
          /* drain */
        }
      } catch {
        /* ignore */
      }
    })();

    await handle.send({ type: 'user', content: 'hi' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 500_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toEqual([
        'auto-compact triggered',
      ]);
    });
    expect(handle.getUsageSnapshot().needsRollover).toBeUndefined();

    await handle.close();
  });

  it('latches rollover when idle host auto-compact returns an empty summary', async () => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      model: 'claude-sonnet-5',
      autoCompactThresholdPct: 80,
    });
    void (async () => {
      try {
        for await (const _event of handle.events()) {
          /* drain */
        }
      } catch {
        /* ignore */
      }
    })();

    await handle.send({ type: 'user', content: 'hi' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 437_712, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toEqual([
        'auto-compact triggered',
      ]);
    });

    firstQuery.stream.emit({
      type: 'result',
      is_error: true,
      result: 'Error during compaction: summarization produced empty response',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 437_712, output_tokens: 0 },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().needsRollover).toBe(true);
    });
    expect(handle.isTurnRunning?.()).toBe(false);

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 438_000, output_tokens: 0 } },
    });
    await Promise.resolve();
    expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toHaveLength(1);

    await handle.close();
  });

  it('retries idle host auto-compact after a transient compact failure', async () => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      model: 'claude-sonnet-5',
      autoCompactThresholdPct: 80,
    });
    void (async () => {
      try {
        for await (const _event of handle.events()) {
          /* drain */
        }
      } catch {
        /* ignore */
      }
    })();

    await handle.send({ type: 'user', content: 'hi' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 437_712, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toHaveLength(1);
    });

    firstQuery.stream.emit({
      type: 'result',
      is_error: true,
      result: 'Error during compaction: 401 unauthorized',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 437_712, output_tokens: 0 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(false);
    });
    expect(handle.getUsageSnapshot().needsRollover).toBeUndefined();

    await handle.send({ type: 'user', content: 'again' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 438_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toHaveLength(2);
    });

    await handle.close();
  });

  async function waitForIdleHostAutoCompact(
    handle: Awaited<ReturnType<typeof startRewindableSession>>['handle'],
    firstQuery: ReturnType<typeof createFakeQuery>,
    infoCalls: string[],
  ): Promise<void> {
    void (async () => {
      try {
        for await (const _event of handle.events()) {
          /* drain */
        }
      } catch {
        /* ignore */
      }
    })();
    await handle.send({ type: 'user', content: 'hi' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 437_712, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toHaveLength(1);
    });
  }

  it('does not re-inject idle host auto-compact after abort until the next user turn', async () => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      model: 'claude-sonnet-5',
      autoCompactThresholdPct: 80,
    });
    await waitForIdleHostAutoCompact(handle, firstQuery, infoCalls);

    await handle.abort();
    firstQuery.stream.emit({
      type: 'result',
      is_error: true,
      result: 'error_during_execution',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 437_712, output_tokens: 0 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(false);
    });
    expect(handle.getUsageSnapshot().needsRollover).toBeUndefined();
    expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toHaveLength(1);

    await handle.send({ type: 'user', content: 'again' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 438_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toHaveLength(2);
    });

    await handle.close();
  });

  it('does not re-inject idle host auto-compact after the upstream idle watchdog', async () => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      model: 'claude-sonnet-5',
      autoCompactThresholdPct: 80,
      idleTimeoutMs: 20,
    });
    await waitForIdleHostAutoCompact(handle, firstQuery, infoCalls);
    await vi.waitFor(() => {
      expect(firstQuery.interrupt).toHaveBeenCalled();
    });
    firstQuery.stream.emit({
      type: 'result',
      is_error: true,
      result: 'error_during_execution',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 437_712, output_tokens: 0 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(false);
    });
    expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toHaveLength(1);

    await handle.send({ type: 'user', content: 'again' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 438_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toHaveLength(2);
    });

    await handle.close();
  });

  it('clears idle host auto-compact fired after requestGracefulStop', async () => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      model: 'claude-sonnet-5',
      autoCompactThresholdPct: 80,
    });
    await waitForIdleHostAutoCompact(handle, firstQuery, infoCalls);

    await handle.requestGracefulStop?.();
    firstQuery.stream.emit({
      type: 'result',
      is_error: true,
      result: 'error_during_execution',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 437_712, output_tokens: 0 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(false);
    });
    expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toHaveLength(1);

    await handle.send({ type: 'user', content: 'again' });
    firstQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 438_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(infoCalls.filter((message) => message === 'auto-compact triggered')).toHaveLength(2);
    });

    await handle.close();
  });

  it('rebuild replays auto-compact when a large→small window switch crossed the threshold during rewind', async () => {
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const eventIterator = handle.events()[Symbol.asyncIterator]();

    // 旧窗口 1M / usage 400K → ratio 40% (未达 50% 阈值)。
    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    const status = await eventIterator.next();
    expect(status.value?.type).toBe('status');

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    // 切到 500K 窗口 → ratio 80% (跨过阈值)。窗口期跳过了立即触发,
    // 补触发要延到 rebuild 完成时。
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after rewind' });

    // 断言新 inputQueue 里 /compact 先于用户消息 — SDK 会先压缩再处理用户消息,
    // 语义与 idle setModel 触发 /compact 等价, 不会让首轮直接撞小窗上下文上限。
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }>;
    };
    const iterator = rebuildArgs.prompt[Symbol.asyncIterator]();
    const first = await iterator.next();
    const second = await iterator.next();
    expect(first.value?.message?.content).toBe('/compact');
    expect(second.value?.message?.content).toBe('hello after rewind');

    await handle.close();
  });

  it('late stream_end from the closed rewind query does not tear down the rebuilt bridge turn', async () => {
    // 反馈原型 (Codex review 3539123827): commitRewindFiles close 的旧 Query
    // forward loop 可能晚于下一次 send rebuild 才退出。若只看共享 pendingRewindTo,
    // 新 q 接管后该标记已清,旧 q 的迟到 stream_end 会误进 bridge_stream_closed /
    // remote_daemon_closed 兜底,把刚重建的首个 post-rewind turn 关掉。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after delayed old stream_end' });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
    };
    expect(rebuildArgs.prompt.pending).toBe(2); // bridge /compact + real user message are still alive.

    firstQuery.stream.end();
    await new Promise((r) => setTimeout(r, 20));

    expect(
      events.find(
        (e) =>
          e.type === 'error' &&
          ['bridge_stream_closed', 'remote_daemon_closed'].includes((e.data as { reason?: string }).reason ?? ''),
      ),
      'late stream_end from the closed rewind query must stay silent after rebuild',
    ).toBeUndefined();
    expect(
      events.find(
        (e) =>
          e.type === 'done' &&
          ['bridge_stream_closed', 'remote_daemon_closed'].includes((e.data as { reason?: string }).reason ?? ''),
      ),
      'late stream_end from the closed rewind query must not finalize the rebuilt turn',
    ).toBeUndefined();
    expect(handle.isTurnRunning?.()).toBe(true);
    expect(rebuildArgs.prompt.pending).toBe(2);

    await handle.close();
  });

  it('late stream_end from the closed rewind query preserves the rebuilt turn watchdog', async () => {
    // 反馈原型 (Codex review 3541143604): 旧 rewind Query 可能在新 Query 已接受
    // 用户输入并 arm upstream-idle watchdog 后才退出。旧 loop 的 shared finally
    // 不能清掉属于新 turn 的 timer,否则新 turn 在首个 SDK event 前挂死时不会自愈。
    const { handle, firstQuery } = await startRewindableSession({ idleTimeoutMs: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after delayed old stream_end' });

    firstQuery.stream.end();

    await vi.waitFor(
      () => {
        expect(
          events.some(
            (e) =>
              e.type === 'error' &&
              (e.data as { reason?: string }).reason === 'upstream_response_idle_timeout',
          ),
          'new turn watchdog must survive stale rewind query cleanup',
        ).toBe(true);
      },
      { timeout: 1000 },
    );
    expect(secondQuery.interrupt).toHaveBeenCalledTimes(1);

    await handle.close();
  });

  it('suppresses middle-turn end-status/done while inputQueue has a queued turn', async () => {
    // 反馈原型: rebuild 尾部注入 /compact 是 SDK 独立 turn, 处理完发 status(isRunning=false)+done。
    // 这两个事件到 register.ts 会触发 turn-finalization 副作用 (idle 调度 / turn 结束回写 /
    // IM handleTurnDoneAsync / snapshot), 让真正的用户回答被当作"第二个 turn"。
    // forward loop 的事件 sink 在 pending>0 时 suppress 这两类边界事件。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    // fake stream 不响应 abortController, handle.events() iterator 不会自然结束 —
    // 不 await collected, 用 .catch 消 unhandled rejection, 测试结束时 vitest 自动 gc。
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after rewind' });

    // fake 不 drain inputQueue, pending 保持 >0 → middle-turn 判定成立。
    // 让 SDK "处理完 /compact turn" 发 result — translator 会推出 status(isRunning=false)+done,
    // forward loop 的 sink 必须把这两条吞掉。
    const beforeCount = events.length;
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 200_000, output_tokens: 10 },
    });
    await vi.waitFor(() => {
      // translator handleResult 会同步 push 一些非边界事件 (endTurn 的 log 等), 但边界事件
      // 应被 suppress; 等 forward loop 消费完这一 rawMsg。
      expect(events.length).toBeGreaterThanOrEqual(beforeCount);
    });
    // 再等一小段确认后续没有 middle-turn 的 done / end-status 漏出来。
    await new Promise((r) => setTimeout(r, 20));

    const middleDone = events.find((e) => e.type === 'done');
    expect(middleDone, 'middle-turn done must be suppressed while queued turn exists').toBeUndefined();
    const middleEndStatus = events.find(
      (e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false,
    );
    expect(middleEndStatus, 'middle-turn end-status must be suppressed while queued turn exists').toBeUndefined();

    await handle.close();
  });

  it('still suppresses middle-turn events after SDK drains inputQueue (bridge counter is source of truth)', async () => {
    // 反馈原型 (Codex review 3535259132 / 3535293200): 用 inputQueue.pending 判"排队 turn"
    // 有两个漏窗:
    //  (a) send 里 push /compact 后到 push user message 之间是 async 空窗
    //      (toClaudeSdkContent 图片 resize 几百 ms), SDK 可能已 drain /compact → pending 归 0
    //  (b) SDK prompt 是 AsyncIterable, 可能 eager 消费两条 → pending 归 0 但两 turn 都还在跑
    // 修复用显式桥接 turn 计数, 与 pending 无关。这条用例模拟"SDK 已 drain inputQueue
    // → pending=0"但计数仍 >0 的时刻: middle-turn 边界事件必须仍被 suppress。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after rewind' });

    // 手动 drain 掉 rebuild 里 push 的 /compact + user message, 模拟 SDK 消费完毕 → pending=0。
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { prompt: AsyncIterable<unknown> };
    const promptIter = rebuildArgs.prompt[Symbol.asyncIterator]();
    await promptIter.next();
    await promptIter.next();

    // pending=0 后 emit /compact turn 的 result: 靠 pending 判定的旧实现会误放行,
    // 靠 bridge counter 的新实现仍 suppress (计数在 onTurnEnd 里才 -1)。
    const beforeCount = events.length;
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 210_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(events.length).toBeGreaterThanOrEqual(beforeCount);
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(events.find((e) => e.type === 'done'), 'bridge /compact turn done must stay suppressed regardless of pending').toBeUndefined();
    expect(
      events.find((e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false),
      'bridge /compact turn end-status must stay suppressed regardless of pending',
    ).toBeUndefined();

    await handle.close();
  });

  it('lets end-status/done through after bridge /compact turn ends (real user turn end)', async () => {
    // 反向对照: 桥接 turn 消费掉之后 (onTurnEnd 里 counter -1 归 0), 真正用户 turn 结束
    // 时 translator 的 status(isRunning=false)+done 必须正常放行 — 否则真终态永远
    // 收不到, register.ts 上层挂死。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after rewind' });

    // ① /compact turn 结束 → onTurnEnd 消费一个 bridge turn (counter 1 → 0), 边界事件仍 suppress
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 210_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(true); // 保持 in-flight (等真正用户 turn)
    });

    // ② 真正的用户 turn 结束 → counter=0 → 边界事件放行
    const beforeCount = events.length;
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 220_000, output_tokens: 100 },
    });
    await vi.waitFor(() => {
      expect(events.length).toBeGreaterThan(beforeCount);
    });
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'done')).toBe(true);
    });
    expect(
      events.some((e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false),
    ).toBe(true);

    await handle.close();
  });

  it('preserves turnInFlight across the /compact → user message queued turn boundary', async () => {
    // 反馈原型: /compact 是独立 turn, SDK 处理完发 result → translator.onTurnEnd
    // 清 turnInFlight; 已排队的用户消息之后被消费起新 turn, 但没人把 turnInFlight
    // 置回 true → isTurnRunning() 返 false, rewind preview 守卫失守。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const eventIterator = handle.events()[Symbol.asyncIterator]();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    const status = await eventIterator.next();
    expect(status.value?.type).toBe('status');

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after rewind' });

    // send 后应仍处于 in-flight (compact + user 两条已在 inputQueue 排队)。
    expect(handle.isTurnRunning?.()).toBe(true);

    // 让 SDK 消费 /compact 起的 turn, 再吐一个 result 收尾 —— 这一次 onTurnEnd 触发,
    // 但 inputQueue 还剩用户消息 (pending>0), 修复后仍保持 turnInFlight=true。
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 200_000, output_tokens: 10 },
    });
    // 等 forward loop 消费掉 result, 走完 translator.onTurnEnd。
    await vi.waitFor(() => {
      expect(sdkMock.query).toHaveBeenCalledTimes(2);
    });
    // 关键回归断言: 排队 turn 存在时 onTurnEnd 不该清 turnInFlight。
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(true);
    });

    await handle.close();
  });

  it('bridge /compact turn end does not consume the queued plan turn state', async () => {
    // 反馈原型 (Codex review 3535545475): 用户 arm 了 plan mode 后 send, rewind 尾部又
    // 注入了 /compact bridge; SDK 消费 /compact 发 result → onTurnEnd。
    // 若 onTurnEnd 里 plan cleanup 在 bridge 消费之前跑, planTurnActive 会被清、
    // SDK 权限档会被降回底层 — 真正的用户 plan turn 就变成普通 turn 跑, plan_review 消失。
    // 修: bridge 消费必须优先, 保留 plan 状态给用户 turn。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    void (async () => {
      try { for await (const _event of handle.events()) { void _event; /* discard */ } } catch { /* ignore */ }
    })();

    // 写 usage 让 500K 窗口切换后过阈值。
    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });

    // arm plan mode → 下一次 send 消耗 arm 态启动 plan turn。
    await handle.setPlanMode?.(true);
    expect(handle.getPlanMode?.()).toBe(true);

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5'); // 500K 窗口 → 触发 auto-compact bridge

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    // send 里消耗 plan arm: planTurnActive=true / mutablePlanMode=false / SDK 起在 plan 档;
    // rebuild 尾部触发 auto-compact bridge: queuedBridgeTurns=1。
    await handle.send({ type: 'user', content: 'draft me a plan' });

    // 快照 SDK 起 turn 时的 permissionMode / plan 状态: 起在 plan 档。
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.permissionMode).toBe('plan');
    const permCallsBefore = secondQuery.setPermissionMode.mock.calls.length;

    // 让 SDK "跑完 /compact turn"发 result → 触发 onTurnEnd。
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 210_000, output_tokens: 10 },
    });

    // 修复前: onTurnEnd 里的 plan cleanup 会 fire, 调 setPermissionMode 把 SDK 从
    // plan 降到 acceptEdits (mutablePermissionMode) — 用户 plan turn 因此崩;
    // 修复后: bridge 消费优先, 直接 return, 不动 plan / setPermissionMode。
    await vi.waitFor(() => {
      // 等 forward loop 消费完 result 后再看 setPermissionMode 调用。
      expect(true).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 20));

    const permCallsAfter = secondQuery.setPermissionMode.mock.calls.length;
    expect(
      permCallsAfter - permCallsBefore,
      'bridge /compact turn must not downgrade SDK permission mode (plan → acceptEdits)',
    ).toBe(0);
    // handle 端仍视为 in-flight, 准备接用户 plan turn。
    expect(handle.isTurnRunning?.()).toBe(true);

    await handle.close();
  });

  it('suppresses middle-turn terminal error from a failed bridge /compact turn', async () => {
    // 反馈原型 (Codex review 3535545481): bridge /compact turn 内部失败 (is_error result)
    // 会走 translator terminal-error 路径, 事件类型是 error, isTerminal:true。
    // register.ts 上层拿 isTerminal 做 turn finalization / abort, 泄漏后用户消息又变第二 turn。
    // 修: filter 也 suppress bridge 期间的 terminal error。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after rewind' });

    // 让 SDK 处理 /compact 时**失败**: is_error result → translator 走 terminal-error 路径,
    // 依次 push error(isTerminal:true) + status(isRunning:false) + done。
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
    };
    const promptIter = rebuildArgs.prompt[Symbol.asyncIterator]();
    expect((await promptIter.next()).value?.message?.content).toBe('/compact');
    expect((await promptIter.next()).value?.message?.content).toBe('hello after rewind');
    expect(rebuildArgs.prompt.pending).toBe(0);

    const beforeCount = events.length;
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: null,
      is_error: true,
      subtype: 'error_during_execution',
      result: 'compact failed: context too small',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await vi.waitFor(() => {
      expect(events.length).toBeGreaterThanOrEqual(beforeCount);
    });
    await new Promise((r) => setTimeout(r, 20));

    // 三个边界事件都必须被 suppress: terminal error / end-status / done。
    expect(events.find((e) => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal === true),
      'bridge /compact terminal error must be suppressed to avoid triggering turn finalization',
    ).toBeUndefined();
    expect(events.find((e) => e.type === 'done'), 'bridge /compact done must be suppressed').toBeUndefined();
    expect(
      events.find((e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false),
      'bridge /compact end-status must be suppressed',
    ).toBeUndefined();

    // handle 保持 in-flight, 用户 turn 继续走。
    expect(handle.isTurnRunning?.()).toBe(true);

    // /compact 失败未到 compact_boundary,需要重置 auto-compact fired latch。
    // 用户 turn 结束后如果 usage 仍过阈值,应能再次排队 /compact。
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 410_000, output_tokens: 10 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(true);
    });
    expect(rebuildArgs.prompt.pending).toBe(1);
    expect((await promptIter.next()).value?.message?.content).toBe('/compact');

    await handle.close();
  });

  it.each(['compact-running', 'between-turns', 'user-running'] as const)(
    'shared stall distinguishes the bridge from user execution: %s', async (phase) => {
      const { agent, handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
      firstQuery.stream.emit({ type: 'stream_event', event: {
        type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 },
      } });
      await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
      await handle.setModel?.('claude-sonnet-5');
      const query = createFakeQuery();
      sdkMock.query.mockReturnValue(query);
      const session = new Session({ id: 'bridge-stall', agentKind: 'claude-code',
        workDir: '/repo', handle, capabilities: agent.capabilities,
        logger: createNoopLogger(), turnStallMs: 200 });
      const events: AgentEvent[] = [];
      session.onEvent((event) => events.push(event));
      try {
        await session.send('execute the original instruction');
        if (phase !== 'compact-running') {
          query.stream.emit({ type: 'result', stop_reason: 'end_turn',
            total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
        }
        if (phase === 'user-running') {
          query.stream.emit({ type: 'stream_event', event: { type: 'message_start',
            message: { id: 'real-user-turn', role: 'assistant', content: [],
              usage: { input_tokens: 0, output_tokens: 0 } } } });
        }
        await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
          type: 'error', data: expect.objectContaining({ reason: phase === 'user-running'
            ? 'turn_no_event_timeout' : 'bridge_turn_no_event_timeout' }),
        })), { timeout: 2000 });
        if (phase !== 'user-running') {
          expect(query.close).toHaveBeenCalled();
          expect(query.interrupt).not.toHaveBeenCalled();
        }
      } finally { await session.close(); }
    },
  );

  it('upstream-idle watchdog during bridge closes query and rebuilds from rewind point', async () => {
    // 反馈原型 (Codex review 3535664420 / 3536509277): watchdog 是**直接 push eventQueue**
    // 绕过 filter;若打在 bridge /compact 上,只清 counter + interrupt 仍无法追回 SDK 已
    // eager-drain 的真实用户消息。修: watchdog 与手动 Stop 一样 close 当前 Query,保留
    // rewind resume point,下一次 send 从同一 checkpoint 重建。
    const { handle, firstQuery } = await startRewindableSession({
      autoCompactThresholdPct: 50,
      idleTimeoutMs: 50, // 快速触发 watchdog
    });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after rewind' });

    // 不 emit result — SDK 静默, watchdog 阈值内触发。
    await vi.waitFor(
      () => {
        expect(
          events.some(
            (e) =>
              e.type === 'error' &&
              (e.data as { reason?: string }).reason === 'bridge_upstream_response_idle_timeout',
          ),
          'watchdog terminal error must reach eventQueue (not swallowed by bridge filter)',
        ).toBe(true);
      },
      { timeout: 1000 },
    );
    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_upstream_response_idle_timeout'),
      ).toBe(true);
    });

    expect(secondQuery.interrupt).not.toHaveBeenCalled();
    expect(secondQuery.close).toHaveBeenCalled();
    expect(handle.isTurnRunning?.()).toBe(false);

    // 旧 Query 迟到 result 必须被丢弃;下一次 send 从同一个 rewind point 重建。
    const doneCountBeforeLateResult = events.filter((e) => e.type === 'done').length;
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(events.filter((e) => e.type === 'done')).toHaveLength(doneCountBeforeLateResult);

    const thirdQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(thirdQuery);
    await handle.send({ type: 'user', content: 'retry after watchdog' });

    const retryArgs = sdkMock.query.mock.calls[2]?.[0] as {
      options: Record<string, unknown>;
      prompt: AsyncIterable<{ message?: { content?: unknown } }>;
    };
    expect(retryArgs.options.forkSession).toBe(true);
    expect(retryArgs.options.resumeSessionAt).toBe('assistant-uuid-1');
    const retryPromptIter = retryArgs.prompt[Symbol.asyncIterator]();
    expect((await retryPromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await retryPromptIter.next()).value?.message?.content).toBe('retry after watchdog');

    await handle.close();
  });

  it('upstream-idle watchdog during bridge closes query and clears queued real user input', async () => {
    // 反馈原型 (Codex review 3535996876 / 3536509277): watchdog 打在 bridge /compact 上时,
    // 只清 counter/inputQueue 或只 interrupt 都无法取消 SDK 已 eager-drain 的真实用户消息。
    // 修: watchdog 与手动 Stop 一样 close 当前 Query,同时清尚未被 SDK 消费的本地 queue。
    const { handle, firstQuery } = await startRewindableSession({
      autoCompactThresholdPct: 50,
      idleTimeoutMs: 50,
    });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'must be cleared by watchdog' });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
    };
    expect(rebuildArgs.prompt.pending).toBe(2); // /compact + 真实用户消息都还没被 SDK 拉取

    await vi.waitFor(
      () => {
        expect(
          events.some(
            (e) =>
              e.type === 'error' &&
              (e.data as { reason?: string }).reason === 'bridge_upstream_response_idle_timeout',
          ),
        ).toBe(true);
      },
      { timeout: 1000 },
    );

    expect(secondQuery.interrupt).not.toHaveBeenCalled();
    expect(secondQuery.close).toHaveBeenCalled();
    expect(rebuildArgs.prompt.pending).toBe(0);

    await handle.close();
  });

  it('send failure after bridge compact injection cancels bridge query and preserves retry point', async () => {
    // 反馈原型 (Codex review 3535996878 / 3538382993 / 3538551816): rebuild 后先注入
    // /compact,再 await toClaudeSdkContent。若附件处理/取消在真实用户消息 push 前失败,
    // 必须取消整条 bridge query,不能让已排队 /compact 作为普通 turn 继续跑并立即重试。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    imageResizerMock.process.mockRejectedValueOnce(new Error('resize failed'));
    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await expect(
      handle.send({ type: 'user', content: [{ type: 'image', path: path.join(os.tmpdir(), 'missing.png') }] }),
    ).rejects.toThrow('resize failed');

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
      options: Record<string, unknown>;
    };
    expect(rebuildArgs.prompt.pending).toBe(0);
    expect(secondQuery.close).toHaveBeenCalled();
    expect(handle.isTurnRunning?.()).toBe(false);
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'done')).toBe(true);
    });
    expect(
      events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_send_abandoned'),
    ).toBe(true);
    const doneCountBeforeLateResult = events.filter((e) => e.type === 'done').length;

    // 旧 query 的迟到 compact failure 不应再驱动事件或立即排队下一次 /compact。
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: null,
      is_error: true,
      subtype: 'error_during_execution',
      result: 'compact failed after abandoned send',
      total_cost_usd: 0,
      usage: { input_tokens: 410_000, output_tokens: 10 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(events.filter((e) => e.type === 'done')).toHaveLength(doneCountBeforeLateResult);
    expect(rebuildArgs.prompt.pending).toBe(0);

    const thirdQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(thirdQuery);
    await handle.send({ type: 'user', content: 'retry after abandoned bridge' });

    const retryArgs = sdkMock.query.mock.calls[2]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }>;
      options: Record<string, unknown>;
    };
    expect(retryArgs.options.forkSession).toBe(true);
    expect(retryArgs.options.resumeSessionAt).toBe('assistant-uuid-1');
    const retryPromptIter = retryArgs.prompt[Symbol.asyncIterator]();
    expect((await retryPromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await retryPromptIter.next()).value?.message?.content).toBe('retry after abandoned bridge');

    await handle.close();
  });
  it('send failure after bridge compact has already ended still cancels bridge query', async () => {
    // 反馈原型 (Codex review 3539298190): /compact result 可能先于图片/文件
    // content conversion 失败到达,此时 queuedBridgeTurns 已被 onTurnEnd 消费为 0,
    // 但 activeBridgeRewindResumeAt 仍保留到真实用户 turn 的首条 SDK message。catch
    // 不能只看 queuedBridgeTurns,否则已 emit isRunning:true 的 send 会卡在 running。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    let rejectResize!: (error: Error) => void;
    imageResizerMock.process.mockImplementationOnce(
      () => new Promise<string>((_resolve, reject) => { rejectResize = reject; }),
    );
    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    const sendPromise = handle.send({
      type: 'user',
      content: [{ type: 'image', path: path.join(os.tmpdir(), 'slow-missing.png') }],
    });
    await vi.waitFor(() => expect(sdkMock.query).toHaveBeenCalledTimes(2));
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
    };
    const promptIter = rebuildArgs.prompt[Symbol.asyncIterator]();
    expect((await promptIter.next()).value?.message?.content).toBe('/compact');
    expect(rebuildArgs.prompt.pending).toBe(0);
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0.0025,
      usage: { input_tokens: 210_000, output_tokens: 20 },
    });
    await new Promise((r) => setTimeout(r, 20));

    rejectResize(new Error('resize failed after compact'));
    await expect(sendPromise).rejects.toThrow('resize failed after compact');

    expect(secondQuery.close).toHaveBeenCalled();
    expect(handle.isTurnRunning?.()).toBe(false);
    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_send_abandoned'),
      ).toBe(true);
    });
    const abandonedDone = events.find(
      (e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_send_abandoned',
    );
    expect(abandonedDone?.data).toMatchObject({
      total_cost_usd: 0.0025,
      usage: { input_tokens: 210_000, output_tokens: 20 },
      reason: 'bridge_send_abandoned',
    });

    const thirdQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(thirdQuery);
    await handle.send({ type: 'user', content: 'retry after compact-ended abandoned bridge' });

    const retryArgs = sdkMock.query.mock.calls[2]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }>;
      options: Record<string, unknown>;
    };
    expect(retryArgs.options.forkSession).toBe(true);
    expect(retryArgs.options.resumeSessionAt).toBe('assistant-uuid-1');
    const retryPromptIter = retryArgs.prompt[Symbol.asyncIterator]();
    expect((await retryPromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await retryPromptIter.next()).value?.message?.content).toBe('retry after compact-ended abandoned bridge');

    await handle.close();
  });

  it('re-arms bridge auto-compact after compact boundary followed by send failure', async () => {
    // 反馈原型 (Codex review 3539465005): bridge /compact 已成功吐出 compact_boundary 后,
    // controller 会清 latest + fired。若随后真实用户消息的附件处理失败并回滚到 rewind
    // point,只调用 onCompactCanceled 已无 snapshot 可重试,下一次 send 会漏掉必需的 /compact。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    let rejectResize!: (error: Error) => void;
    imageResizerMock.process.mockImplementationOnce(
      () => new Promise<string>((_resolve, reject) => { rejectResize = reject; }),
    );
    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    const sendPromise = handle.send({
      type: 'user',
      content: [{ type: 'image', path: path.join(os.tmpdir(), 'compact-boundary-then-fail.png') }],
    });
    await vi.waitFor(() => expect(sdkMock.query).toHaveBeenCalledTimes(2));
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
    };
    const promptIter = rebuildArgs.prompt[Symbol.asyncIterator]();
    expect((await promptIter.next()).value?.message?.content).toBe('/compact');

    secondQuery.stream.emit({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: {
        trigger: 'auto',
        pre_tokens: 400_000,
        post_tokens: 120_000,
        duration_ms: 10,
      },
    });
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 210_000, output_tokens: 20 },
    });
    await new Promise((r) => setTimeout(r, 20));

    rejectResize(new Error('resize failed after compact boundary'));
    await expect(sendPromise).rejects.toThrow('resize failed after compact boundary');
    expect(secondQuery.close).toHaveBeenCalled();
    expect(handle.isTurnRunning?.()).toBe(false);

    const thirdQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(thirdQuery);
    await handle.send({ type: 'user', content: 'retry after compact-boundary abandoned bridge' });

    const retryArgs = sdkMock.query.mock.calls[2]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }>;
      options: Record<string, unknown>;
    };
    expect(retryArgs.options.forkSession).toBe(true);
    expect(retryArgs.options.resumeSessionAt).toBe('assistant-uuid-1');
    const retryPromptIter = retryArgs.prompt[Symbol.asyncIterator]();
    expect((await retryPromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await retryPromptIter.next()).value?.message?.content).toBe('retry after compact-boundary abandoned bridge');

    await handle.close();
  });

  it('does not emit bridge_send_abandoned after Stop aborts a bridge send in content conversion', async () => {
    // 反馈原型 (Codex review 3540961667): rebuild 已注入 /compact,真实用户消息还在
    // toClaudeSdkContent(image/file) 里时用户点 Stop。abort 已 close query + emit
    // bridge_aborted;随后 send 观察到 aborted signal 进 catch 时必须 no-op,不能再发
    // bridge_send_abandoned 第二个终态边界。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    let resolveResize!: (value: string) => void;
    imageResizerMock.process.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveResize = resolve; }),
    );
    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    const controller = new AbortController();
    const sendPromise = handle.send(
      { type: 'user', content: [{ type: 'image', path: path.join(os.tmpdir(), 'slow-stop.png') }] },
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(sdkMock.query).toHaveBeenCalledTimes(2));
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
    };
    const promptIter = rebuildArgs.prompt[Symbol.asyncIterator]();
    expect((await promptIter.next()).value?.message?.content).toBe('/compact');

    controller.abort();
    await handle.abort();
    resolveResize(path.join(os.tmpdir(), 'slow-stop.png'));
    await expect(sendPromise).rejects.toThrow('Claude send cancelled before acceptance');

    expect(secondQuery.close).toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_aborted')).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(
      events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_send_abandoned'),
      'send catch after Stop must not emit a second terminal bridge boundary',
    ).toBe(false);
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(handle.isTurnRunning?.()).toBe(false);

    const thirdQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(thirdQuery);
    await handle.send({ type: 'user', content: 'retry after stop during conversion' });
    const retryArgs = sdkMock.query.mock.calls[2]?.[0] as {
      options: Record<string, unknown>;
      prompt: AsyncIterable<{ message?: { content?: unknown } }>;
    };
    expect(retryArgs.options.forkSession).toBe(true);
    expect(retryArgs.options.resumeSessionAt).toBe('assistant-uuid-1');
    const retryPromptIter = retryArgs.prompt[Symbol.asyncIterator]();
    expect((await retryPromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await retryPromptIter.next()).value?.message?.content).toBe('retry after stop during conversion');

    await handle.close();
  });

  it('setPlanMode(true) arriving during rebuild must not upgrade a normal send to plan turn', async () => {
    // 反馈原型 (Codex review 3535660068): rebuild await 期间到达的 setPlanMode 只翻
    // mutablePlanMode(arm), replay 若用 effectiveSdkPermissionMode() 会读到 arm 态 →
    // 判定档位漂移 → 把 SDK 切到 plan, 让本轮"普通 send"意外升级为 plan turn。
    // 修: rebuild 起档 + replay 都用 currentTurnSdkPermissionMode()(只看 planTurnActive,
    // 不含 arm),arm 留给下一次 send。
    //
    // 复刻思路: mockImplementation 让 sdkMock.query 在返回 secondQuery 前**同步**改 arm 态,
    // 精确模拟 "buildQuery options 已按本 turn 普通档构造 → mockImpl 里 flip arm=true →
    // buildQuery return → replay 读 current" 的 timing。
    const { handle } = await startRewindableSession();
    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockImplementationOnce(() => {
      void handle.setPlanMode?.(true); // rewindPending() 短路, 只翻 mutablePlanMode arm
      return secondQuery;
    });

    await handle.send({ type: 'user', content: 'normal turn please' }, { planMode: false });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.permissionMode).toBe('acceptEdits');
    const planSwitches = secondQuery.setPermissionMode.mock.calls.filter((c: unknown[]) => c[0] === 'plan');
    expect(planSwitches, 'rebuild replay must not upgrade normal send to plan turn').toHaveLength(0);
    // arm 态保留: 下一次 send 才该消费。
    expect(handle.getPlanMode?.()).toBe(true);

    await handle.close();
  });

  it('explicit normal send ignores plan arm already pending during rewind rebuild start', async () => {
    // 反馈原型 (Codex review 3535801840): plan arm 已在 rewind 窗口里存在时,
    // 排队/自动化 send 仍可能显式带 planMode:false。send 头部会判定本轮是普通 turn,
    // 但旧 buildQuery 起档仍读含 arm 态的 effectiveSdkPermissionMode() → 新 Query 从 plan 起,
    // replay 又用 turn-scoped 档看不到 diff,因此不会 downgrade,普通 turn 被误跑成 plan turn。
    const { handle } = await startRewindableSession();
    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    await handle.setPlanMode?.(true); // rewindPending() 短路,只留下 mutablePlanMode arm
    expect(handle.getPlanMode?.()).toBe(true);

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'explicit normal turn' }, { planMode: false });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.permissionMode).toBe('acceptEdits');
    const planSwitches = secondQuery.setPermissionMode.mock.calls.filter((c: unknown[]) => c[0] === 'plan');
    expect(planSwitches, 'rebuild must not start or replay this explicit normal send as plan').toHaveLength(0);
    // arm 态仍留给下一条未显式 planMode:false 的 send 消费。
    expect(handle.getPlanMode?.()).toBe(true);

    await handle.close();
  });

  it('abort during bridge compact closes query so eager-drained user input cannot continue', async () => {
    // 反馈原型 (Codex review 3536258014): SDK 可能 eager-drain /compact 和真实用户消息。
    // Stop 只 inputQueue.clear() 时,已被 SDK 拉走的真实消息无法追回,q.interrupt() 也只
    // 中断 active /compact turn,后续真实消息仍可能继续跑。修:bridge Stop 直接 close 当前
    // Query,保留 rewind resume point,下一次 send 重新 buildQuery。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'eager-drained but should be cancelled' });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
    };
    const promptIter = rebuildArgs.prompt[Symbol.asyncIterator]();
    expect((await promptIter.next()).value?.message?.content).toBe('/compact');
    expect((await promptIter.next()).value?.message?.content).toBe('eager-drained but should be cancelled');
    expect(rebuildArgs.prompt.pending).toBe(0);

    await handle.abort();

    expect(secondQuery.interrupt).not.toHaveBeenCalled();
    expect(secondQuery.close).toHaveBeenCalled();
    expect(handle.isTurnRunning?.()).toBe(false);
    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_aborted'),
      ).toBe(true);
    });
    const doneCountBeforeLateResult = events.filter((e) => e.type === 'done').length;

    // 旧 Query 的迟到 result 不应再进入事件流;下一次 send 从同一个 resume point 重建。
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(events.filter((e) => e.type === 'done')).toHaveLength(doneCountBeforeLateResult);

    const thirdQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(thirdQuery);
    await handle.send({ type: 'user', content: 'next clean turn' });

    const retryArgs = sdkMock.query.mock.calls[2]?.[0] as {
      options: Record<string, unknown>;
      prompt: AsyncIterable<{ message?: { content?: unknown } }>;
    };
    expect(retryArgs.options.forkSession).toBe(true);
    expect(retryArgs.options.resumeSessionAt).toBe('assistant-uuid-1');
    const retryPromptIter = retryArgs.prompt[Symbol.asyncIterator]();
    expect((await retryPromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await retryPromptIter.next()).value?.message?.content).toBe('next clean turn');

    await handle.close();
  });

  it('abort after bridge compact ends but before user turn starts still cancels queued input', async () => {
    // 反馈原型 (Codex review 3536509265): SDK 跑完 bridge /compact 后,可能尚未开始
    // 后续真实用户 turn。若 onTurnEnd 在 counter 归零时立刻清 activeBridgeRewindResumeAt,
    // 这个 gap 里的 Stop 会退化成普通 q.interrupt(),既不清 queued input,也无法下次从
    // rewind point 重建。修: bridge resume point 保留到下一条 SDK message 到达。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'queued but not started' });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
    };
    const promptIter = rebuildArgs.prompt[Symbol.asyncIterator]();
    expect((await promptIter.next()).value?.message?.content).toBe('/compact');
    expect(rebuildArgs.prompt.pending).toBe(1);

    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 210_000, output_tokens: 10 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(true);
    });
    expect(rebuildArgs.prompt.pending).toBe(1);

    await handle.abort();

    expect(secondQuery.close).toHaveBeenCalled();
    expect(secondQuery.interrupt).not.toHaveBeenCalled();
    expect(rebuildArgs.prompt.pending).toBe(0);
    expect(handle.isTurnRunning?.()).toBe(false);
    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_aborted'),
      ).toBe(true);
    });
    const doneCountBeforeLateResult = events.filter((e) => e.type === 'done').length;

    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(events.filter((e) => e.type === 'done')).toHaveLength(doneCountBeforeLateResult);

    const thirdQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(thirdQuery);
    await handle.send({ type: 'user', content: 'retry after gap stop' });

    const retryArgs = sdkMock.query.mock.calls[2]?.[0] as {
      options: Record<string, unknown>;
      prompt: AsyncIterable<{ message?: { content?: unknown } }>;
    };
    expect(retryArgs.options.forkSession).toBe(true);
    expect(retryArgs.options.resumeSessionAt).toBe('assistant-uuid-1');
    const retryPromptIter = retryArgs.prompt[Symbol.asyncIterator]();
    expect((await retryPromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await retryPromptIter.next()).value?.message?.content).toBe('retry after gap stop');

    await handle.close();
  });

  it('abort during bridge compact closes query and clears queued input', async () => {
    // 反馈原型 (Codex review 3535801846): Stop 发生在 rebuild 注入的 /compact bridge turn
    // 正在跑时,旧 onTurnEnd 会把 interrupted /compact result 当 bridge result 消费:counter-- 后
    // return,不清 turnInFlight,也不放行 done/status;同时 inputQueue 里的真实用户消息仍可能继续跑。
    // 修: abort 先 close 当前 Query 取消 SDK 侧已 drain 的后续输入,并 clear 尚未被 SDK
    // 消费的本地 queued input。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'should be cancelled by stop' });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
    };
    const promptIter = rebuildArgs.prompt[Symbol.asyncIterator]();
    const compactInput = await promptIter.next();
    expect(compactInput.value?.message?.content).toBe('/compact');
    expect(rebuildArgs.prompt.pending).toBe(1); // 真实用户消息仍在本地 queue 中等待 SDK 拉取

    await handle.abort();

    expect(secondQuery.close).toHaveBeenCalled();
    expect(secondQuery.interrupt).not.toHaveBeenCalled();
    expect(rebuildArgs.prompt.pending).toBe(0); // Stop 丢弃尚未被 SDK 消费的真实用户消息

    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_aborted'),
      ).toBe(true);
    });
    const doneCountAfterFirstAbort = events.filter((e) => e.type === 'done').length;

    // 重复 / 迟到的 Stop 不能再次进入 bridge-cancel 分支,否则会重复发 turn boundary。
    await handle.abort();
    await new Promise((r) => setTimeout(r, 20));
    expect(secondQuery.close).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e.type === 'done')).toHaveLength(doneCountAfterFirstAbort);

    const thirdQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(thirdQuery);
    await handle.send({ type: 'user', content: 'retry after stop' });

    const retryArgs = sdkMock.query.mock.calls[2]?.[0] as {
      options: Record<string, unknown>;
      prompt: AsyncIterable<{ message?: { content?: unknown } }>;
    };
    expect(retryArgs.options.forkSession).toBe(true);
    expect(retryArgs.options.resumeSessionAt).toBe('assistant-uuid-1');
    const retryPromptIter = retryArgs.prompt[Symbol.asyncIterator]();
    expect((await retryPromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await retryPromptIter.next()).value?.message?.content).toBe('retry after stop');

    await handle.close();
  });

  it('keeps applying runtime settings while bridge compact is running', async () => {
    // activeBridgeRewindResumeAt 保留期间有两种状态:
    //  - Stop/watchdog 已 close 当前 Query → control request 必须跳过, 等下次 rebuild
    //  - 正常 bridge /compact 正在跑 → 当前 Query 仍可写,运行时设置必须继续打给 SDK
    // 这条覆盖第二种,避免长 compact 窗口里切模型/权限档只改闭包不改 live q。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'long bridge compact' });

    await expect(handle.setModel?.('claude-opus-4-6')).resolves.toBeUndefined();
    await expect(handle.setEffort?.('max')).resolves.toBeUndefined();
    await expect(handle.setFastMode?.(true)).resolves.toBeUndefined();
    await expect(handle.setPermissionMode?.('auto')).resolves.toBeUndefined();

    expect(secondQuery.setModel).toHaveBeenCalledWith('claude-opus-4-6[1m]');
    expect(secondQuery.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'max' });
    expect(secondQuery.applyFlagSettings).toHaveBeenCalledWith({ fastMode: true });
    // Cindy 档 'auto' 映射到 SDK 'default'(见 toSdkPermissionMode)。
    expect(secondQuery.setPermissionMode).toHaveBeenCalledWith('default');

    await handle.close();
  });

  it('cancels a rewind rebuild before bridge compact or turn-start side effects', async () => {
    // 反馈原型: Session.abort() 可在 await buildQuery 期间取消 sendOpts.signal。
    // rebuild resolve 后必须立刻检查 signal,否则会继续注入 /compact、emit running status,
    // 最后才在内容转换处抛取消,留下没有真实用户输入的 in-flight turn。
    const { handle } = await startRewindableSession();
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    let resolveRebuild!: (query: ReturnType<typeof createFakeQuery>) => void;
    const rebuildPromise = new Promise<ReturnType<typeof createFakeQuery>>((resolve) => {
      resolveRebuild = resolve;
    });
    sdkMock.query.mockImplementationOnce(() => rebuildPromise as unknown as ReturnType<typeof createFakeQuery>);
    const controller = new AbortController();

    const sendPromise = handle.send({ type: 'user', content: 'cancel during rebuild' }, { signal: controller.signal });
    await vi.waitFor(() => {
      expect(sdkMock.query).toHaveBeenCalledTimes(2);
    });

    controller.abort();
    const secondQuery = createFakeQuery();
    resolveRebuild(secondQuery);

    await expect(sendPromise).rejects.toThrow(/cancelled before acceptance/i);
    expect(secondQuery.close).toHaveBeenCalled();
    expect(handle.isTurnRunning?.()).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(
      events.some((e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === true),
      'cancelled rebuild must not emit a running turn status',
    ).toBe(false);

    await handle.close();
  });

  it('cancels a post-rebuild send if Stop arrives during accept replay', async () => {
    // 反馈原型 (Codex review 3541310178): rebuild 后 turnInFlight/status 已登记,
    // acceptingRebuiltSend 的第二轮 runtime drift replay 仍可能 await control request。
    // 此时 Stop 若让 send 在真实用户输入 push 前 reject,必须补齐 terminal boundary,
    // 否则 isTurnRunning 会永久停在 true。
    const { handle } = await startRewindableSession();
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    const secondQuery = createFakeQuery();
    let setModelCalls = 0;
    let resolveAcceptReplay!: () => void;
    let notifyAcceptReplayStarted!: () => void;
    const acceptReplayStarted = new Promise<void>((resolve) => { notifyAcceptReplayStarted = resolve; });
    const acceptReplayHold = new Promise<void>((resolve) => { resolveAcceptReplay = resolve; });
    secondQuery.setModel.mockImplementation(async () => {
      setModelCalls += 1;
      if (setModelCalls <= 5) {
        throw new Error('temporary replay failure');
      }
      notifyAcceptReplayStarted();
      await acceptReplayHold;
    });
    sdkMock.query.mockImplementationOnce(() => {
      void handle.setModel?.('claude-sonnet-5');
      return secondQuery;
    });
    const controller = new AbortController();

    const sendPromise = handle.send(
      { type: 'user', content: 'cancel during accept replay' },
      { signal: controller.signal },
    );
    await acceptReplayStarted;
    expect(handle.isTurnRunning?.()).toBe(true);

    controller.abort();
    await handle.abort();
    resolveAcceptReplay();

    await expect(sendPromise).rejects.toThrow('Claude send cancelled before acceptance');
    expect(handle.isTurnRunning?.()).toBe(false);
    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'send_cancelled_before_acceptance'),
      ).toBe(true);
    });
    expect(secondQuery.close).toHaveBeenCalled();

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      prompt: AsyncIterable<{ message?: { content?: unknown } }> & { pending: number };
    };
    expect(rebuildArgs.prompt.pending).toBe(0);
    const retryQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(retryQuery);
    await handle.send({ type: 'user', content: 'next after accept replay cancellation' });
    expect(sdkMock.query).toHaveBeenCalledTimes(3);
    const retryArgs = sdkMock.query.mock.calls[2]?.[0] as typeof rebuildArgs;
    expect(sdkMock.query.mock.calls[2]?.[0]?.options?.resume).toBe(sdkMock.query.mock.calls[1]?.[0]?.options?.resume);
    const promptIter = retryArgs.prompt[Symbol.asyncIterator]();
    expect((await promptIter.next()).value?.message?.content).toBe('next after accept replay cancellation');

    await handle.close();
  });

  it('tears down and emits a terminal boundary if bridge compact stream crashes', async () => {
    // bridge /compact 的 SDK stream 自发抛错不是主动 Stop/watchdog close,不能按 rewind
    // transition 静默;否则 queuedBridgeTurns 会残留并吞掉下一次真实用户 turn 的终态。
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { /* ignore */ }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'will be cancelled by bridge crash' });

    secondQuery.stream.fail(new Error('bridge stream exploded'));

    await vi.waitFor(() => {
      expect(
        events.some(
          (e) =>
            e.type === 'error' &&
            (e.data as { reason?: string; isTerminal?: boolean }).reason === 'bridge_sdk_stream_crashed' &&
            (e.data as { isTerminal?: boolean }).isTerminal === true,
        ),
      ).toBe(true);
    });
    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_sdk_stream_crashed'),
      ).toBe(true);
    });
    expect(handle.isTurnRunning?.()).toBe(false);
  });
});
