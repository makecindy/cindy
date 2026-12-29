import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps, StartSessionOptions } from '../../base-agent.js';
import { MANUAL_ABORT_RECOVERY_GRACE_MS, Session } from '../../../session.js';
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
    needsClaudeMidConversationSystemFallback?: AgentDeps['runtimeConfig']['needsClaudeMidConversationSystemFallback'];
    resumeSessionId?: string;
    vendorOptions?: StartSessionOptions['vendorOptions'];
    shouldHandoffAfterContextAssessment?: (tokens: number, window: number) => boolean;
    stream?: ReturnType<typeof createControlledStream>;
  } = {},
) {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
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
    ...(options.vendorOptions ? { vendorOptions: options.vendorOptions } : {}),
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
      void (async () => { for await (const _event of handle.events()) { } })();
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

  it('keeps a long Claude model catalog off the Windows command line (#9753)', async () => {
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
      try { for await (const _event of handle.events()) { } } catch { }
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
      try { for await (const _event of handle.events()) { } } catch { }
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
      try { for await (const _event of handle.events()) { } } catch { }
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
      try { for await (const _event of handle.events()) { } } catch { }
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
      try { for await (const _event of handle.events()) { } } catch { }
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

  it('checks the final rewind dispatch before the SDK and propagates a lost reply without arming a fork', async () => {
    const { agent, handle, firstQuery, workingDir } = await startRewindableSession();
    const session = new Session({ id: 'guarded', agentKind: 'claude-code', workDir: workingDir,
      handle, capabilities: agent.capabilities, logger: createNoopLogger() });
    try {
      await expect(session.commitRewindFiles('user', 'prior', undefined, () => { throw Error('writer changed'); }))
        .rejects.toThrow('writer changed');
      expect(firstQuery.rewindFiles).not.toHaveBeenCalledWith('user', { dryRun: false });
      expect(firstQuery.close).not.toHaveBeenCalled();
      firstQuery.rewindFiles.mockClear();
      firstQuery.rewindFiles.mockResolvedValueOnce({ canRewind: true }).mockRejectedValueOnce(Error('lost reply'));
      const guard = vi.fn();
      await expect(session.commitRewindFiles('user', 'prior', undefined, guard)).rejects.toThrow('lost reply');
      expect(guard).toHaveBeenCalledTimes(1);
      expect(firstQuery.rewindFiles.mock.calls).toEqual([['user', { dryRun: true }], ['user', { dryRun: false }]]);
      expect(firstQuery.close).not.toHaveBeenCalled();
    } finally { await session.close(); }
  });

  it('refuses a guarded rewind whose files could not be checked or restored', async () => {
    const { handle, firstQuery } = await startRewindableSession();
    const guard = vi.fn();
    try {
      firstQuery.rewindFiles.mockRejectedValueOnce(Error('control request failed'));
      await expect(handle.commitRewindFiles?.('user', 'prior', undefined, guard)).rejects.toThrow('control request failed');
      expect(guard).not.toHaveBeenCalled();
      firstQuery.rewindFiles.mockResolvedValueOnce({ canRewind: true })
        .mockResolvedValueOnce({ canRewind: false, error: 'Failed to rewind: EACCES' });
      await expect(handle.commitRewindFiles?.('user', 'prior', undefined, guard)).rejects.toThrow('EACCES');
      expect(guard).toHaveBeenCalledTimes(1);
      expect(firstQuery.close).not.toHaveBeenCalled();
    } finally { await handle.close(); }
  });

  it('rewinds only the conversation when a guarded turn has no file checkpoint', async () => {
    const { handle, firstQuery } = await startRewindableSession();
    const guard = vi.fn();
    try {
      firstQuery.rewindFiles.mockResolvedValueOnce({ canRewind: false, error: 'No file checkpoint found for this message.' });
      await handle.commitRewindFiles?.('user', 'prior', undefined, guard);
      expect(guard).toHaveBeenCalledTimes(1);
      expect(firstQuery.rewindFiles.mock.calls).toEqual([['user', { dryRun: true }]]);
      expect(firstQuery.close).toHaveBeenCalledTimes(1);
    } finally { await handle.close(); }
  });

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

    await handle.setModel?.(glm.id);
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'high' });

    await handle.setModel?.('claude-sonnet-5');
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'xhigh' });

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
    firstQuery.applyFlagSettings
      .mockRejectedValueOnce(new Error('invalid effortLevel: max'))
      .mockResolvedValueOnce(undefined);
    await handle.setEffort?.('max');
    expect(firstQuery.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'xhigh' });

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

  it.each([
    ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001'],
    ['00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001'],
    [undefined, '00000000-0000-4000-8000-000000000001'],
  ])(
    'continues a restarted task from the rewind point saved for that conversation (resume %s)', async (resumeSessionId, sdkSessionId) => {
      const { handle, firstQuery } = await startRewindableSession({
        resumeSessionId, vendorOptions: { _cindyNativeRewindPoint: { sdkSessionId, uuid: 'assistant-uuid-1' } },
      });
      try {
        expect(firstQuery.rewindFiles).not.toHaveBeenCalled();
        const secondQuery = createFakeQuery();
        sdkMock.query.mockReturnValue(secondQuery);
        await handle.send({ type: 'user', content: 'continue' });
        const calls = sdkMock.query.mock.calls.map(([args]) => args.options);
        const continued = resumeSessionId === sdkSessionId;
        expect(calls).toHaveLength(continued ? 2 : 1);
        if (continued) expect(calls[1]).toMatchObject({
          resume: resumeSessionId, resumeSessionAt: 'assistant-uuid-1', forkSession: true,
        });
        else expect(calls[0].resumeSessionAt).toBeUndefined();
      } finally { await handle.close(); }
    },
  );

  it('setModel / setEffort / setFastMode / setPermissionMode skip the closed query and apply on rebuild', async () => {
    const { handle, firstQuery } = await startRewindableSession();

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    expect(firstQuery.close).toHaveBeenCalled();

    await expect(handle.setModel?.('claude-sonnet-5')).resolves.toBeUndefined();
    await expect(handle.setEffort?.('low')).resolves.toBeUndefined();
    await expect(handle.setFastMode?.(true)).resolves.toBeUndefined();
    await expect(handle.setPermissionMode?.('auto')).resolves.toBeUndefined();

    expect(firstQuery.setModel).not.toHaveBeenCalled();
    expect(firstQuery.applyFlagSettings).not.toHaveBeenCalled();
    const permCallsAfterClose = firstQuery.setPermissionMode.mock.invocationCallOrder.filter(
      (order) => order > (firstQuery.close.mock.invocationCallOrder[0] ?? 0),
    );
    expect(permCallsAfterClose).toHaveLength(0);

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'hello after rewind' });

    expect(sdkMock.query).toHaveBeenCalledTimes(2);
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.model).toBe('claude-sonnet-5');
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
    const sendPromise = handle.send({ type: 'user', content: 'hello after rewind' });
    await expect(handle.setModel?.('claude-sonnet-5')).resolves.toBeUndefined();
    expect(firstQuery.setModel).not.toHaveBeenCalled();

    await sendPromise;
    expect(sdkMock.query).toHaveBeenCalledTimes(2);
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.model).toBe('claude-opus-4-6[1m]');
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
    const { handle } = await startRewindableSession();
    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockImplementationOnce(() => {
      void handle.setModel?.('claude-sonnet-5');
      return secondQuery;
    });
    secondQuery.setModel.mockImplementationOnce(async () => {
      await handle.setPlanMode?.(true);
    });

    await handle.send({ type: 'user', content: 'normal turn please' }, { planMode: false });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.permissionMode).toBe('acceptEdits');
    expect(secondQuery.setModel).toHaveBeenCalledWith('claude-sonnet-5');
    const planSwitches = secondQuery.setPermissionMode.mock.calls.filter((c: unknown[]) => c[0] === 'plan');
    expect(planSwitches, 'accepting-window setPlanMode must not upgrade the current normal send').toHaveLength(0);
    expect(handle.getPlanMode?.()).toBe(true);

    await handle.close();
  });

  it('setModel crossing compact threshold during accepting window is bridge-counted', async () => {
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
      void handle.setEffort?.('low');
      return secondQuery;
    });
    secondQuery.applyFlagSettings.mockImplementationOnce(async () => {
      await handle.setModel?.('claude-sonnet-5');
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
        }
      } catch {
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
        }
      } catch {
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
        }
      } catch {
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
        }
      } catch {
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
        }
      } catch {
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

  it.each([
    'summarization produced empty response',
    'no assistant message in summarization response',
  ])('latches rollover when idle host auto-compact returns an empty summary: %s', async (failure) => {
    const { handle, firstQuery, infoCalls } = await startRewindableSession({
      model: 'claude-sonnet-5',
      autoCompactThresholdPct: 80,
    });
    void (async () => {
      try {
        for await (const _event of handle.events()) {
        }
      } catch {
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
      result: `Error during compaction: ${failure}`,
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
        }
      } catch {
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
        }
      } catch {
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

  it.each([undefined, 120_000, 420_000])(
    'finishes idle host auto-compact once with post_tokens=%s and re-arms on fresh usage',
    async (postTokens) => {
      const { handle, firstQuery, infoCalls } = await startRewindableSession({
        model: 'claude-sonnet-5',
        autoCompactThresholdPct: 80,
      });
      try {
        await waitForIdleHostAutoCompact(handle, firstQuery, infoCalls);
        const { prompt } = sdkMock.query.mock.calls[0]?.[0] as {
          prompt: AsyncIterable<{ message: { content: unknown } }> & { pending: number };
        };
        const inputs = prompt[Symbol.asyncIterator]();
        expect((await inputs.next()).value.message.content).toBe('hi');
        expect((await inputs.next()).value.message.content).toBe('/compact');

        firstQuery.stream.emit({
          type: 'system',
          subtype: 'compact_boundary',
          compact_metadata: {
            trigger: 'manual',
            pre_tokens: 437_712,
            ...(postTokens === undefined ? {} : { post_tokens: postTokens }),
          },
        });
        firstQuery.stream.emit({
          type: 'result',
          stop_reason: 'end_turn',
          num_turns: 0,
          usage: { input_tokens: 437_712, output_tokens: 20 },
        });
        await vi.waitFor(() => expect(handle.isTurnRunning?.()).toBe(false));
        expect(prompt.pending).toBe(0);
        expect(handle.getUsageSnapshot().contextTokens).toBe(postTokens ?? 437_712);

        if (postTokens === undefined) {
          await handle.setModel?.('claude-opus-4-6');
          await handle.setModel?.('claude-sonnet-5');
          expect(prompt.pending).toBe(0);
        }

        await handle.send({ type: 'user', content: 'again' });
        expect((await inputs.next()).value.message.content).toBe('again');
        firstQuery.stream.emit({
          type: 'stream_event',
          event: { type: 'message_start', message: { usage: { input_tokens: 438_000 } } },
        });
        firstQuery.stream.emit({
          type: 'result',
          stop_reason: 'end_turn',
          usage: { input_tokens: 875_712, output_tokens: 40 },
        });
        await vi.waitFor(() => expect(prompt.pending).toBe(1));
        expect((await inputs.next()).value.message.content).toBe('/compact');
      } finally {
        await handle.close();
      }
    },
  );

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
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
    expect(rebuildArgs.prompt.pending).toBe(2);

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
    const { handle, firstQuery } = await startRewindableSession({ idleTimeoutMs: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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

    const beforeCount = events.length;
    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 200_000, output_tokens: 10 },
    });
    await vi.waitFor(() => {
      expect(events.length).toBeGreaterThanOrEqual(beforeCount);
    });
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
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { prompt: AsyncIterable<unknown> };
    const promptIter = rebuildArgs.prompt[Symbol.asyncIterator]();
    await promptIter.next();
    await promptIter.next();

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
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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

    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 210_000, output_tokens: 20 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(true);
    });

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

    expect(handle.isTurnRunning?.()).toBe(true);

    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 200_000, output_tokens: 10 },
    });
    await vi.waitFor(() => {
      expect(sdkMock.query).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(true);
    });

    await handle.close();
  });

  it('bridge /compact turn end does not consume the queued plan turn state', async () => {
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    void (async () => {
      try { for await (const _event of handle.events()) { void _event; } } catch { }
    })();

    firstQuery.stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });

    await handle.setPlanMode?.(true);
    expect(handle.getPlanMode?.()).toBe(true);

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.setModel?.('claude-sonnet-5');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'draft me a plan' });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.permissionMode).toBe('plan');
    const permCallsBefore = secondQuery.setPermissionMode.mock.calls.length;

    secondQuery.stream.emit({
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 210_000, output_tokens: 10 },
    });

    await vi.waitFor(() => {
      expect(true).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 20));

    const permCallsAfter = secondQuery.setPermissionMode.mock.calls.length;
    expect(
      permCallsAfter - permCallsBefore,
      'bridge /compact turn must not downgrade SDK permission mode (plan → acceptEdits)',
    ).toBe(0);
    expect(handle.isTurnRunning?.()).toBe(true);

    await handle.close();
  });

  it('suppresses middle-turn terminal error from a failed bridge /compact turn', async () => {
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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

    expect(events.find((e) => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal === true),
      'bridge /compact terminal error must be suppressed to avoid triggering turn finalization',
    ).toBeUndefined();
    expect(events.find((e) => e.type === 'done'), 'bridge /compact done must be suppressed').toBeUndefined();
    expect(
      events.find((e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false),
      'bridge /compact end-status must be suppressed',
    ).toBeUndefined();

    expect(handle.isTurnRunning?.()).toBe(true);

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
    const { handle, firstQuery } = await startRewindableSession({
      autoCompactThresholdPct: 50,
      idleTimeoutMs: 50,
    });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
    const { handle, firstQuery } = await startRewindableSession({
      autoCompactThresholdPct: 50,
      idleTimeoutMs: 50,
    });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
    expect(rebuildArgs.prompt.pending).toBe(2);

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
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
      expect(events.find((e) => e.type === 'done')?.data).toMatchObject({ reason: 'bridge_aborted', replyInterrupted: true });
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
    const { handle } = await startRewindableSession();
    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    const secondQuery = createFakeQuery();
    sdkMock.query.mockImplementationOnce(() => {
      void handle.setPlanMode?.(true);
      return secondQuery;
    });

    await handle.send({ type: 'user', content: 'normal turn please' }, { planMode: false });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.permissionMode).toBe('acceptEdits');
    const planSwitches = secondQuery.setPermissionMode.mock.calls.filter((c: unknown[]) => c[0] === 'plan');
    expect(planSwitches, 'rebuild replay must not upgrade normal send to plan turn').toHaveLength(0);
    expect(handle.getPlanMode?.()).toBe(true);

    await handle.close();
  });

  it('explicit normal send ignores plan arm already pending during rewind rebuild start', async () => {
    const { handle } = await startRewindableSession();
    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');

    await handle.setPlanMode?.(true);
    expect(handle.getPlanMode?.()).toBe(true);

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'explicit normal turn' }, { planMode: false });

    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as { options: Record<string, unknown> };
    expect(rebuildArgs.options.permissionMode).toBe('acceptEdits');
    const planSwitches = secondQuery.setPermissionMode.mock.calls.filter((c: unknown[]) => c[0] === 'plan');
    expect(planSwitches, 'rebuild must not start or replay this explicit normal send as plan').toHaveLength(0);
    expect(handle.getPlanMode?.()).toBe(true);

    await handle.close();
  });

  it('abort during bridge compact closes query so eager-drained user input cannot continue', async () => {
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
    expect(rebuildArgs.prompt.pending).toBe(1);

    await handle.abort();

    expect(secondQuery.close).toHaveBeenCalled();
    expect(secondQuery.interrupt).not.toHaveBeenCalled();
    expect(rebuildArgs.prompt.pending).toBe(0);

    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_aborted'),
      ).toBe(true);
    });
    const doneCountAfterFirstAbort = events.filter((e) => e.type === 'done').length;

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
    expect(secondQuery.setPermissionMode).toHaveBeenCalledWith('default');

    await handle.close();
  });

  it('cancels a rewind rebuild before bridge compact or turn-start side effects', async () => {
    const { handle } = await startRewindableSession();
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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

  it.each(['rebuild', 'accept', 'bridge'])('lets Session retry while stopped rewind %s replay is still pending', async (phase) => {
    const bridge = phase === 'bridge';
    const { agent, handle, firstQuery, workingDir } = await startRewindableSession(bridge ? { autoCompactThresholdPct: 50 } : {});
    const session = new Session({ id: 'stop-replay', agentKind: 'claude-code',
      workDir: workingDir, handle, capabilities: agent.capabilities,
      logger: createNoopLogger(), turnStallMs: 0 });
    const events: AgentEvent[] = [];
    session.onEvent(event => events.push(event));
    const blocked = createFakeQuery();
    const retry = createFakeQuery();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let failures = phase === 'rebuild' ? 0 : 5;
    let waiting = false;
    blocked.applyFlagSettings.mockImplementation(async () => {
      if (failures-- > 0) throw new Error('temporary replay failure');
      waiting = true;
      await hold;
    });
    let sending: ReturnType<Session['send']> | undefined;
    try {
      if (bridge) {
        await session.send('before rewind');
        firstQuery.stream.emit({ type: 'stream_event',
          event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } } });
        firstQuery.stream.emit({ type: 'result', stop_reason: 'end_turn', total_cost_usd: 0,
          usage: { input_tokens: 400_000, output_tokens: 1 } });
        await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
        events.length = 0;
      }
      await session.commitRewindFiles('user-uuid-1', 'assistant-uuid-1');
      sdkMock.query.mockImplementationOnce(() => {
        void session.setModel('claude-sonnet-5');
        return blocked;
      }).mockReturnValue(retry);
      sending = session.send('stop before dispatch');
      await vi.waitFor(() => expect(waiting).toBe(true));
      const rebuilt = sdkMock.query.mock.calls[1][0];
      if (bridge) {
        expect(rebuilt.prompt.pending).toBe(1);
        expect((await rebuilt.prompt[Symbol.asyncIterator]().next()).value.message.content).toBe('/compact');
        blocked.stream.emit({ type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.42,
          usage: { input_tokens: 210_000, output_tokens: 10 } });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      const retryOrigin = { kind: 'user', surface: 'im' } as const;
      await session.abort();
      await expect(sending).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
      await expect(session.send('retry', { origin: retryOrigin, turnAttemptToken: 42 })).resolves.toEqual({ accepted: true });
      expect(blocked.close).toHaveBeenCalledOnce();
      expect(blocked.interrupt).not.toHaveBeenCalled();
      expect(rebuilt.prompt.pending).toBe(0);

      const { options, prompt } = sdkMock.query.mock.calls[2][0];
      expect(options).toMatchObject({ resume: rebuilt.options.resume,
        resumeSessionAt: 'assistant-uuid-1', forkSession: true });
      const inputs = prompt[Symbol.asyncIterator]();
      expect(prompt.pending).toBe(bridge ? 2 : 1);
      if (bridge) expect((await inputs.next()).value.message.content).toBe('/compact');
      expect((await inputs.next()).value.message.content).toBe('retry');
      release();
      blocked.stream.emit({ type: 'result', stop_reason: 'end_turn', total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 } });
      blocked.stream.end();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(blocked.setModel).not.toHaveBeenCalled();
      expect(retry.setModel).not.toHaveBeenCalled();
      const terminals = events.filter(event => event.type === 'done' || event.type === 'error');
      expect(terminals).toHaveLength(phase === 'rebuild' ? 0 : 1);
      if (phase === 'accept') expect(terminals[0]).toMatchObject({ type: 'done',
        data: { reason: 'send_cancelled_before_acceptance' } });
      if (bridge) expect(terminals[0]).toMatchObject({ type: 'done',
        data: { reason: 'bridge_aborted', total_cost_usd: 0.42, usage: { output_tokens: 10 } } });
      const retryGeneration = session.getTurnGeneration();
      if (phase !== 'rebuild') {
        expect(terminals[0]?.sessionTurnGeneration).toBeLessThan(retryGeneration);
      }
      expect(session.isTurnRunning()).toBe(true);
      expect(session.getObservedCurrentTurnTerminal()).toEqual({ kind: 'none' });
      expect(session.getTurnControlSnapshot()).toMatchObject({ active: true, turnGeneration: retryGeneration });
      expect(session.getCurrentTurnOrigin()).toEqual(retryOrigin);
      retry.stream.emit({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'retried reply' } },
      });
      await vi.waitFor(() => {
        expect(events.some(event => event.type === 'text'
          && (event.data as { text?: string }).text === 'retried reply')).toBe(true);
      });
      expect(events.find(event => event.type === 'text'
        && (event.data as { text?: string }).text === 'retried reply')).toMatchObject({
        sessionTurnGeneration: retryGeneration,
        turnOrigin: retryOrigin,
        turnAttemptToken: 42,
      });
    } finally {
      release();
      await sending;
      await session.close();
    }
  });

  it('keeps retried session open past manual abort recovery grace after stopping rewind rebuild replay', async () => {
    const { agent, handle, workingDir } = await startRewindableSession();
    const session = new Session({
      id: 'stop-replay-grace',
      agentKind: 'claude-code',
      workDir: workingDir,
      handle,
      capabilities: agent.capabilities,
      logger: createNoopLogger(),
      turnStallMs: 0,
    });
    const blocked = createFakeQuery();
    const retry = createFakeQuery();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let waiting = false;
    blocked.applyFlagSettings.mockImplementation(async () => {
      waiting = true;
      await hold;
    });
    let sending: ReturnType<Session['send']> | undefined;
    try {
      await session.commitRewindFiles('user-uuid-1', 'assistant-uuid-1');
      sdkMock.query.mockImplementationOnce(() => {
        void session.setModel('claude-sonnet-5');
        return blocked;
      }).mockReturnValue(retry);
      sending = session.send('stop before dispatch');
      await vi.waitFor(() => expect(waiting).toBe(true));

      vi.useFakeTimers();
      await session.abort();
      await expect(sending).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
      await expect(session.send('retry')).resolves.toEqual({ accepted: true });
      await vi.advanceTimersByTimeAsync(MANUAL_ABORT_RECOVERY_GRACE_MS + 1);

      expect(session.getStatus()).toBe('active');
      expect(session.isTurnRunning()).toBe(true);
      expect(retry.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      release();
      await sending;
      await session.close();
    }
  });

  it.each(['abort', 'signal'] as const)('reclaims pending steers when rewind accept replay is cancelled via %s', async (mode) => {
    const { agent, handle, workingDir } = await startRewindableSession();
    const session = new Session({
      id: `stop-accept-steer-${mode}`,
      agentKind: 'claude-code',
      workDir: workingDir,
      handle,
      capabilities: agent.capabilities,
      logger: createNoopLogger(),
      turnStallMs: 0,
    });
    const events: AgentEvent[] = [];
    session.onEvent(event => events.push(event));
    const blocked = createFakeQuery();
    const retry = createFakeQuery();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let failures = 5;
    let waiting = false;
    blocked.applyFlagSettings.mockImplementation(async () => {
      if (failures-- > 0) throw new Error('temporary replay failure');
      waiting = true;
      await hold;
    });
    const controller = new AbortController();
    let sending: ReturnType<Session['send']> | Promise<void> | undefined;
    try {
      await session.commitRewindFiles('user-uuid-1', 'assistant-uuid-1');
      sdkMock.query.mockImplementationOnce(() => {
        void session.setModel('claude-sonnet-5');
        return blocked;
      }).mockReturnValue(retry);
      sending = mode === 'abort'
        ? session.send('stop before dispatch')
        : handle.send({ type: 'user', content: 'stop before dispatch' }, { signal: controller.signal });
      await vi.waitFor(() => expect(waiting).toBe(true));
      const rebuilt = sdkMock.query.mock.calls[1][0];
      if (mode === 'abort') {
        await session.steer('steered during accept', { messageUuid: 'steer-accept-1' });
        expect(rebuilt.prompt.pending).toBe(1);
        await session.abort();
        await expect(sending).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
      } else {
        await handle.steer!({ type: 'user', content: 'steered during accept' }, { messageUuid: 'steer-accept-1' });
        expect(rebuilt.prompt.pending).toBe(1);
        controller.abort();
        await expect(sending).rejects.toThrow('Claude send cancelled before acceptance');
      }
      await vi.waitFor(() => {
        expect(events.some(event => event.type === 'done'
          && (event.data as { reason?: string }).reason === 'send_cancelled_before_acceptance')).toBe(true);
      });
      const discarded = events.flatMap(event =>
        (event.data as { discardedSteerMessageUuids?: string[] } | undefined)?.discardedSteerMessageUuids ?? [],
      );
      expect(discarded).toEqual(['steer-accept-1']);
      expect(blocked.close).toHaveBeenCalledOnce();
      expect(blocked.interrupt).not.toHaveBeenCalled();
      expect(rebuilt.prompt.pending).toBe(0);

      await expect(session.send('retry')).resolves.toEqual({ accepted: true });
      const { options, prompt } = sdkMock.query.mock.calls[2][0];
      expect(options).toMatchObject({
        resume: rebuilt.options.resume,
        resumeSessionAt: 'assistant-uuid-1',
        forkSession: true,
      });
      const inputs = prompt[Symbol.asyncIterator]();
      expect(prompt.pending).toBe(1);
      expect((await inputs.next()).value.message.content).toBe('retry');
    } finally {
      release();
      await Promise.resolve(sending).catch(() => undefined);
      await session.close();
    }
  });

  it('cancels a post-rebuild send if Stop arrives during accept replay', async () => {
    const { handle } = await startRewindableSession();
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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
    const { handle, firstQuery } = await startRewindableSession({ autoCompactThresholdPct: 50 });
    const events: AgentEvent[] = [];
    void (async () => {
      try { for await (const ev of handle.events()) events.push(ev); } catch { }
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

    secondQuery.stream.fail(new Error('Claude Code process exited with code 1. stderr: HTTP 429 rate limited private-body'));

    await vi.waitFor(() => {
      const error = events.find(e => e.type === 'error' &&
        (e.data as { reason?: string }).reason === 'bridge_sdk_stream_crashed');
      expect(error?.data).toMatchObject({
        isTerminal: true, errorStatus: 429, usageLimit: true, processExit: { exitCode: 1 },
      });
      expect(JSON.stringify(error?.data)).not.toContain('private-body');
    });
    await vi.waitFor(() => {
      expect(
        events.some((e) => e.type === 'done' && (e.data as { reason?: string }).reason === 'bridge_sdk_stream_crashed'),
      ).toBe(true);
    });
    expect(handle.isTurnRunning?.()).toBe(false);
  });
});
