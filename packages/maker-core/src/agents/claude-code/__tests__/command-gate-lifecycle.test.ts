import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  AgentDeps,
  ClaudeCommandGateAdapter,
  ClaudeQueryCommandGateBinding,
} from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { AgentEvent } from '../../../types/events.js';
import type { ModelDescriptor } from '../../../types/capabilities.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

import { ClaudeCodeAgent } from '../index.js';

const tempDirs: string[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

const TEST_MODELS: ModelDescriptor[] = [
  {
    id: 'claude-opus-4-6',
    displayName: 'Claude Opus 4.6',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high', 'max'],
    defaultEffort: 'high',
  },
];

function createNoopLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createControlledStream() {
  const items: unknown[] = [];
  let waiter: { resolve: (r: IteratorResult<unknown>) => void; reject: (e: unknown) => void } | null = null;
  let ended = false;
  let failure: unknown = null;

  function pump(): void {
    if (!waiter) return;
    if (items.length > 0) {
      const w = waiter;
      waiter = null;
      w.resolve({ done: false, value: items.shift() });
    } else if (failure !== null) {
      const w = waiter;
      waiter = null;
      w.reject(failure);
    } else if (ended) {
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
    end(): void {
      ended = true;
      pump();
    },
    fail(err: unknown): void {
      failure = err;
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

interface TrackedBinding {
  scopeId: string;
  signal: AbortSignal;
  releaseTool: ReturnType<typeof vi.fn>;
  releaseLaunchedTool: ReturnType<typeof vi.fn>;
  moveToolToBackground: ReturnType<typeof vi.fn>;
  releaseScope: ReturnType<typeof vi.fn>;
  hooks: ClaudeQueryCommandGateBinding['hooks'];
}

function createTrackingGateAdapter() {
  const bindings: TrackedBinding[] = [];
  const activeSlots = new Map<string, { scopeId: string; subagentId?: string; heavy?: boolean; background?: boolean }>();
  const adapter: ClaudeCommandGateAdapter = {
    bindQuery(scope) {
      const releaseTool = vi.fn((toolUseId: string, _reason: string) => {
        const entry = activeSlots.get(toolUseId);
        if (entry && entry.scopeId === scope.scopeId) {
          activeSlots.delete(toolUseId);
        }
      });
      const releaseLaunchedTool = vi.fn((toolUseId: string, reason: string) => {
        if (!activeSlots.get(toolUseId)?.background) releaseTool(toolUseId, reason);
      });
      const moveToolToBackground = vi.fn((toolUseId: string, reason: string) => {
        const entry = activeSlots.get(toolUseId);
        if (entry?.heavy) entry.background = true;
        else releaseTool(toolUseId, reason);
      });
      const releaseScope = vi.fn(
        (_reason: string, options?: { mainThreadOnly?: boolean; subagentId?: string; foregroundOnly?: boolean }) => {
          for (const [id, entry] of activeSlots) {
            if (entry.scopeId !== scope.scopeId) continue;
            if (options?.foregroundOnly && entry.background) continue;
            if (options?.subagentId !== undefined && entry.subagentId !== options.subagentId) continue;
            if (options?.mainThreadOnly && entry.subagentId) continue;
            activeSlots.delete(id);
          }
        },
      );
      const preToolUse = vi.fn(async (input: { hook_event_name: string; tool_name?: string; agent_id?: string; tool_input?: { command?: string } }, toolUseID: string | undefined) => {
        if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash' || !toolUseID) {
          return { continue: true };
        }
        if (scope.signal.aborted) {
          return { continue: true };
        }
        activeSlots.set(toolUseID, {
          scopeId: scope.scopeId,
          heavy: input.tool_input?.command?.startsWith('cargo') === true,
          ...(typeof input.agent_id === 'string' && input.agent_id ? { subagentId: input.agent_id } : {}),
        });
        return { continue: true };
      });
      const sessionEnd = vi.fn(async () => {
        if (scope.signal.aborted) return { continue: true };
        releaseScope('session-end');
        return { continue: true };
      });
      const hooks: ClaudeQueryCommandGateBinding['hooks'] = {
        PreToolUse: [{ matcher: 'Bash', hooks: [preToolUse as never] }],
        SessionEnd: [{ hooks: [sessionEnd as never] }],
      };
      bindings.push({
        scopeId: scope.scopeId,
        signal: scope.signal,
        releaseTool,
        releaseLaunchedTool,
        moveToolToBackground,
        releaseScope,
        hooks,
      });
      return { hooks, releaseTool, releaseLaunchedTool, moveToolToBackground, releaseScope };
    },
  };
  return { adapter, bindings, activeSlots };
}

async function flushAsyncTurns(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-command-gate-'));
  tempDirs.push(dir);
  return dir;
}

function createDeps(overrides: Partial<AgentDeps> = {}): AgentDeps {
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
    runtimeConfig: {},
    binaryPath: process.execPath,
    logger: createNoopLogger(),
    capabilityAdditions: { availableModels: TEST_MODELS },
    ...overrides,
  };
}

function setupFakeSdkQueries() {
  const streams: Array<ReturnType<typeof createControlledStream>> = [];
  const capturedOptions: Array<Record<string, unknown>> = [];
  const closeFns: Array<ReturnType<typeof vi.fn>> = [];
  sdkMock.query.mockImplementation((args: { prompt?: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
    const stream = createControlledStream();
    const close = vi.fn(async () => {
      stream.end();
    });
    streams.push(stream);
    capturedOptions.push(args.options);
    closeFns.push(close);
    const prompt = args.prompt;
    if (prompt) {
      void (async () => {
        try {
          for await (const ignored of prompt) {
            void ignored;
          }
        } catch {}
      })();
    }
    return {
      [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
      setPermissionMode: vi.fn(async () => {}),
      setModel: vi.fn(async () => {}),
      applyFlagSettings: vi.fn(async () => {}),
      interrupt: vi.fn(async () => {}),
      close,
      rewindFiles: vi.fn(async () => ({ canRewind: false })),
      stopTask: vi.fn(async () => {}),
    };
  });
  return { streams, capturedOptions, closeFns };
}

afterEach(async () => {
  sdkMock.query.mockReset();
  sdkMock.forkSession.mockReset();
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('ClaudeCodeAgent command gate authoritative settlement and per-Query fence', () => {
  it('releases on CLI tool_result and never releases early inside canUseTool', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    const { streams, capturedOptions } = setupFakeSdkQueries();
    const gate = createTrackingGateAdapter();
    const agent = new ClaudeCodeAgent(createDeps({ claudeCommandGate: gate.adapter }));
    const handle = await agent.startSession({
      sessionId: 'sess-tool-result',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'default',
    });
    handle.setInteractionResolver(async () => ({
      kind: 'permission',
      behavior: 'deny',
      reason: 'user denied',
    }));
    const events: AgentEvent[] = [];
    const draining = (async () => {
      for await (const ev of handle.events()) events.push(ev);
    })();

    try {
      await handle.send({ type: 'user', content: 'run bash' });
      expect(gate.bindings).toHaveLength(1);
      const binding = gate.bindings[0]!;
      const preHook = binding.hooks.PreToolUse![0]!.hooks[0]!;
      await preHook(
        { hook_event_name: 'PreToolUse', session_id: 'sdk-1', tool_name: 'Bash', tool_input: { command: 'echo 1' } } as never,
        'tool-bash-1',
        { signal: new AbortController().signal },
      );
      expect(gate.activeSlots.has('tool-bash-1')).toBe(true);

      const canUseTool = capturedOptions[0]!.canUseTool as (
        toolName: string,
        input: Record<string, unknown>,
        opts: { signal: AbortSignal; toolUseID: string },
      ) => Promise<unknown>;
      await canUseTool('Bash', { command: 'echo 1' }, {
        signal: new AbortController().signal,
        toolUseID: 'tool-bash-1',
      });
      expect(binding.releaseTool).not.toHaveBeenCalled();
      expect(gate.activeSlots.has('tool-bash-1')).toBe(true);

      streams[0]!.emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tool-bash-1', content: 'denied', is_error: true }],
        },
      });
      await flushAsyncTurns();
      expect(binding.releaseTool).toHaveBeenCalledWith('tool-bash-1', 'tool-result');
      expect(gate.activeSlots.has('tool-bash-1')).toBe(false);
    } finally {
      await handle.close();
      streams[0]?.end();
      await draining;
    }
  });

  it('releases local_bash on background task_started and waits for task_updated when started in foreground', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    const { streams } = setupFakeSdkQueries();
    const gate = createTrackingGateAdapter();
    const agent = new ClaudeCodeAgent(createDeps({ claudeCommandGate: gate.adapter }));
    const handle = await agent.startSession({
      sessionId: 'sess-bg-bash',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'acceptEdits',
    });
    const draining = (async () => {
      for await (const _ev of handle.events()) {
      }
    })();

    try {
      await handle.send({ type: 'user', content: 'background bash' });
      const binding = gate.bindings[0]!;
      const preHook = binding.hooks.PreToolUse![0]!.hooks[0]!;
      await preHook(
        { hook_event_name: 'PreToolUse', session_id: 'sdk-1', tool_name: 'Bash', tool_input: { command: 'sleep 10' } } as never,
        'tool-bg-now',
        { signal: new AbortController().signal },
      );
      await preHook(
        { hook_event_name: 'PreToolUse', session_id: 'sdk-1', tool_name: 'Bash', tool_input: { command: 'sleep 20' } } as never,
        'tool-fg-then-bg',
        { signal: new AbortController().signal },
      );
      expect(gate.activeSlots.size).toBe(2);

      streams[0]!.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-bg-now',
        task_type: 'local_bash',
        tool_use_id: 'tool-bg-now',
        description: 'already backgrounded',
      });
      streams[0]!.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-fg-then-bg',
        task_type: 'local_bash',
        tool_use_id: 'tool-fg-then-bg',
        is_backgrounded: false,
        description: 'foreground first',
      });
      await flushAsyncTurns();
      expect(binding.releaseTool).toHaveBeenCalledWith('tool-bg-now', 'background-task-started');
      expect(gate.activeSlots.has('tool-bg-now')).toBe(false);
      expect(gate.activeSlots.has('tool-fg-then-bg')).toBe(true);

      streams[0]!.emit({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'task-fg-then-bg',
        patch: { is_backgrounded: true },
      });
      await flushAsyncTurns();
      expect(binding.releaseTool).toHaveBeenCalledWith('tool-fg-then-bg', 'background-task-updated');
      expect(gate.activeSlots.has('tool-fg-then-bg')).toBe(false);

      await preHook(
        { hook_event_name: 'PreToolUse', session_id: 'sdk-1', tool_name: 'Bash', tool_input: { command: 'sleep 30' } } as never,
        'tool-fg-ended-by-patch',
        { signal: new AbortController().signal },
      );
      await preHook(
        { hook_event_name: 'PreToolUse', session_id: 'sdk-1', tool_name: 'Bash', tool_input: { command: 'sleep 40' } } as never,
        'tool-fg-ended-by-notif',
        { signal: new AbortController().signal },
      );
      streams[0]!.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-fg-patch-end',
        task_type: 'local_bash',
        tool_use_id: 'tool-fg-ended-by-patch',
        is_backgrounded: false,
        description: 'foreground bash ending via task_updated',
      });
      streams[0]!.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-fg-notif-end',
        task_type: 'local_bash',
        tool_use_id: 'tool-fg-ended-by-notif',
        is_backgrounded: false,
        description: 'foreground bash ending via task_notification',
      });
      await flushAsyncTurns();
      expect(gate.activeSlots.has('tool-fg-ended-by-patch')).toBe(true);
      expect(gate.activeSlots.has('tool-fg-ended-by-notif')).toBe(true);

      streams[0]!.emit({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'task-fg-patch-end',
        patch: { status: 'killed' },
      });
      streams[0]!.emit({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-fg-notif-end',
        status: 'failed',
      });
      await flushAsyncTurns();
      expect(binding.releaseTool).toHaveBeenCalledWith('tool-fg-ended-by-patch', 'background-task-ended');
      expect(binding.releaseTool).toHaveBeenCalledWith('tool-fg-ended-by-notif', 'background-task-ended');
      expect(gate.activeSlots.has('tool-fg-ended-by-patch')).toBe(false);
      expect(gate.activeSlots.has('tool-fg-ended-by-notif')).toBe(false);

      await preHook(
        { hook_event_name: 'PreToolUse', session_id: 'sdk-1', tool_name: 'Bash', tool_input: { command: 'sleep 50' } } as never,
        'tool-fg-ended-by-error',
        { signal: new AbortController().signal },
      );
      streams[0]!.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-fg-error-end',
        task_type: 'local_bash',
        tool_use_id: 'tool-fg-ended-by-error',
        is_backgrounded: false,
        description: 'foreground bash ending via error-only patch',
      });
      await flushAsyncTurns();
      streams[0]!.emit({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'task-fg-error-end',
        patch: { status: 'running', error: 'transient warning' },
      });
      await flushAsyncTurns();
      expect(gate.activeSlots.has('tool-fg-ended-by-error')).toBe(true);

      streams[0]!.emit({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'task-fg-error-end',
        patch: { error: 'boom' },
      });
      await flushAsyncTurns();
      expect(binding.releaseTool).toHaveBeenCalledWith('tool-fg-ended-by-error', 'background-task-ended');
      expect(gate.activeSlots.has('tool-fg-ended-by-error')).toBe(false);
    } finally {
      await handle.close();
      streams[0]?.end();
      await draining;
    }
  });

  it('keeps a heavy background command counted until it ends, across its launch result and the end of the turn', async () => {
    process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
    const workingDir = await makeTempDir();
    const { streams } = setupFakeSdkQueries();
    const gate = createTrackingGateAdapter();
    const agent = new ClaudeCodeAgent(createDeps({ claudeCommandGate: gate.adapter }));
    const handle = await agent.startSession({
      sessionId: 'sess-heavy-bg', model: 'claude-opus-4-6', workingDir, permissionMode: 'acceptEdits',
    });
    const draining = (async () => {
      for await (const _ev of handle.events()) {
      }
    })();
    const emit = async (message: Record<string, unknown>) => {
      streams[0]!.emit(message);
      await flushAsyncTurns();
    };

    try {
      await handle.send({ type: 'user', content: 'background builds' });
      const preHook = gate.bindings[0]!.hooks.PreToolUse![0]!.hooks[0]!;
      for (const id of ['tool-notified', 'tool-patched', 'tool-query']) {
        await preHook(
          { hook_event_name: 'PreToolUse', session_id: 'sdk-1', tool_name: 'Bash', tool_input: { command: 'cargo test' } } as never,
          id,
          { signal: new AbortController().signal },
        );
        await emit({
          type: 'system', subtype: 'task_started', task_id: `task-${id}`, task_type: 'local_bash', tool_use_id: id, description: 'build',
        });
        await emit({
          type: 'user', parent_tool_use_id: null, session_id: 'sdk-1',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'started' }] },
        });
      }
      await emit({
        type: 'result', subtype: 'success', is_error: false, session_id: 'sdk-1', result: 'ok', usage: {}, num_turns: 1,
      });
      expect([...gate.activeSlots.keys()]).toEqual(['tool-notified', 'tool-patched', 'tool-query']);

      await emit({ type: 'system', subtype: 'task_notification', task_id: 'task-tool-notified', status: 'completed' });
      expect([...gate.activeSlots.keys()]).toEqual(['tool-patched', 'tool-query']);
      await emit({ type: 'system', subtype: 'task_updated', task_id: 'task-tool-patched', patch: { status: 'killed' } });
      expect([...gate.activeSlots.keys()]).toEqual(['tool-query']);
    } finally {
      await handle.close();
      streams[0]?.end();
      await draining;
    }
    expect(gate.activeSlots.size).toBe(0);
  });

  it('releases foreground main-thread slots on turn end while preserving active background subagent slots', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    const { streams } = setupFakeSdkQueries();
    const gate = createTrackingGateAdapter();
    const agent = new ClaudeCodeAgent(createDeps({ claudeCommandGate: gate.adapter }));
    const handle = await agent.startSession({
      sessionId: 'sess-turn-end',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'acceptEdits',
    });
    const draining = (async () => {
      for await (const _ev of handle.events()) {
      }
    })();

    try {
      await handle.send({ type: 'user', content: 'run with subagent' });
      const binding = gate.bindings[0]!;
      const preHook = binding.hooks.PreToolUse![0]!.hooks[0]!;

      await preHook(
        { hook_event_name: 'PreToolUse', session_id: 'sdk-1', tool_name: 'Bash', tool_input: { command: 'echo main' } } as never,
        'tool-main-leak',
        { signal: new AbortController().signal },
      );
      await preHook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'sdk-1',
          tool_name: 'Bash',
          tool_input: { command: 'echo sub1' },
          agent_id: 'task-sub-1',
        } as never,
        'tool-sub-1',
        { signal: new AbortController().signal },
      );
      await preHook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'sdk-1',
          tool_name: 'Bash',
          tool_input: { command: 'echo sub2' },
          agent_id: 'task-sub-2',
        } as never,
        'tool-sub-2',
        { signal: new AbortController().signal },
      );
      await preHook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'sdk-1',
          tool_name: 'Bash',
          tool_input: { command: 'echo sub3' },
          agent_id: 'task-sub-3',
        } as never,
        'tool-sub-3',
        { signal: new AbortController().signal },
      );

      streams[0]!.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-sub-1',
        task_type: 'local_agent',
        tool_use_id: 'tu-agent-1',
        description: 'background subagent 1',
      });
      streams[0]!.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-sub-2',
        task_type: 'local_agent',
        tool_use_id: 'tu-agent-2',
        description: 'background subagent 2',
      });
      streams[0]!.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-sub-3',
        task_type: 'local_agent',
        tool_use_id: 'tu-agent-3',
        description: 'background subagent 3',
      });
      streams[0]!.emit({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
      });
      await flushAsyncTurns();
      expect(binding.releaseScope).toHaveBeenCalledWith('turn-end', { mainThreadOnly: true, foregroundOnly: true });
      expect(gate.activeSlots.has('tool-main-leak')).toBe(false);
      expect(gate.activeSlots.has('tool-sub-1')).toBe(true);
      expect(gate.activeSlots.has('tool-sub-2')).toBe(true);
      expect(gate.activeSlots.has('tool-sub-3')).toBe(true);

      streams[0]!.emit({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-sub-1',
        status: 'completed',
      });
      await flushAsyncTurns();
      expect(binding.releaseScope).toHaveBeenCalledWith('subagent-ended', { foregroundOnly: true, subagentId: 'task-sub-1' });
      expect(gate.activeSlots.has('tool-sub-1')).toBe(false);
      expect(gate.activeSlots.has('tool-sub-2')).toBe(true);
      expect(gate.activeSlots.has('tool-sub-3')).toBe(true);

      streams[0]!.emit({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'task-sub-2',
        patch: { status: 'pending', error: 'transient retry' },
      });
      await flushAsyncTurns();
      expect(gate.activeSlots.has('tool-sub-2')).toBe(true);

      streams[0]!.emit({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'task-sub-2',
        patch: { error: 'subagent crashed' },
      });
      await flushAsyncTurns();
      expect(binding.releaseScope).toHaveBeenCalledWith('subagent-ended', { foregroundOnly: true, subagentId: 'task-sub-2' });
      expect(gate.activeSlots.has('tool-sub-2')).toBe(false);
      expect(gate.activeSlots.has('tool-sub-3')).toBe(true);

      streams[0]!.emit({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'task-sub-3',
        patch: { status: 'failed' },
      });
      await flushAsyncTurns();
      expect(binding.releaseScope).toHaveBeenCalledWith('subagent-ended', { foregroundOnly: true, subagentId: 'task-sub-3' });
      expect(gate.activeSlots.size).toBe(0);
    } finally {
      await handle.close();
      streams[0]?.end();
      await draining;
    }
  });

  it('retires query fence on rewind rebuild and blocks late callbacks from retired Query without affecting replacement Query', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    const { streams } = setupFakeSdkQueries();
    const gate = createTrackingGateAdapter();
    const agent = new ClaudeCodeAgent(createDeps({ claudeCommandGate: gate.adapter }));
    const handle = await agent.startSession({
      sessionId: 'sess-rebuild',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'acceptEdits',
    });
    const draining = (async () => {
      for await (const _ev of handle.events()) {
      }
    })();

    try {
      await handle.send({ type: 'user', content: 'first turn' });
      streams[0]!.emit({ type: 'system', subtype: 'init', session_id: 'sdk-shared' });
      const binding1 = gate.bindings[0]!;
      const pre1 = binding1.hooks.PreToolUse![0]!.hooks[0]!;
      const sessionEnd1 = binding1.hooks.SessionEnd![0]!.hooks[0]!;

      await pre1(
        { hook_event_name: 'PreToolUse', session_id: 'sdk-shared', tool_name: 'Bash', tool_input: { command: 'sleep 5' } } as never,
        'q1-tool-1',
        { signal: new AbortController().signal },
      );
      expect(gate.activeSlots.has('q1-tool-1')).toBe(true);

      await handle.commitRewindFiles!('user-uuid-1', 'assistant-uuid-1');
      expect(binding1.signal.aborted).toBe(true);
      expect(gate.activeSlots.size).toBe(0);

      await handle.send({ type: 'user', content: 'second turn after rewind' });
      expect(gate.bindings).toHaveLength(2);
      const binding2 = gate.bindings[1]!;
      expect(binding2.scopeId).not.toBe(binding1.scopeId);
      expect(binding2.signal.aborted).toBe(false);

      const pre2 = binding2.hooks.PreToolUse![0]!.hooks[0]!;
      await pre2(
        { hook_event_name: 'PreToolUse', session_id: 'sdk-shared', tool_name: 'Bash', tool_input: { command: 'echo q2' } } as never,
        'q2-tool-1',
        { signal: new AbortController().signal },
      );
      expect(gate.activeSlots.has('q2-tool-1')).toBe(true);

      await pre1(
        { hook_event_name: 'PreToolUse', session_id: 'sdk-shared', tool_name: 'Bash', tool_input: { command: 'echo late' } } as never,
        'q1-late-tool',
        { signal: new AbortController().signal },
      );
      await sessionEnd1(
        { hook_event_name: 'SessionEnd', session_id: 'sdk-shared', reason: 'other' } as never,
        undefined,
        { signal: new AbortController().signal },
      );
      expect(gate.activeSlots.has('q1-late-tool')).toBe(false);
      expect(gate.activeSlots.has('q2-tool-1')).toBe(true);
    } finally {
      await handle.close();
      for (const s of streams) s.end();
      await draining;
    }
    expect(gate.bindings[1]!.signal.aborted).toBe(true);
    expect(gate.activeSlots.size).toBe(0);
  });

  it('does not bind local claudeCommandGate for hardReadOnly review sessions or remote sessions', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    const { streams } = setupFakeSdkQueries();
    const gate = createTrackingGateAdapter();
    const remoteStream = createControlledStream();
    const remoteAgent = new ClaudeCodeAgent(
      createDeps({
        claudeCommandGate: gate.adapter,
        remoteCcQueryFactory: async () =>
          ({
            [Symbol.asyncIterator]: () => remoteStream[Symbol.asyncIterator](),
            setPermissionMode: vi.fn(async () => {}),
            setModel: vi.fn(async () => {}),
            interrupt: vi.fn(async () => {}),
            close: vi.fn(async () => {
              remoteStream.end();
            }),
            detach: vi.fn(async () => {
              remoteStream.end();
            }),
          }) as never,
      }),
    );

    const reviewHandle = await remoteAgent.startSession({
      sessionId: 'sess-review',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'default',
      reviewMode: true,
    });
    const remoteHandle = await remoteAgent.startSession({
      sessionId: 'sess-remote',
      remoteHostId: 'remote-1',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'acceptEdits',
    });

    try {
      expect(gate.bindings).toHaveLength(0);
    } finally {
      await reviewHandle.close();
      await remoteHandle.close();
      for (const s of streams) s.end();
      remoteStream.end();
    }
  });

  it('ignores late task events for a tool_use_id already settled by tool_result and reused by a later Bash call', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    const { streams } = setupFakeSdkQueries();
    const gate = createTrackingGateAdapter();
    const agent = new ClaudeCodeAgent(createDeps({ claudeCommandGate: gate.adapter }));
    const handle = await agent.startSession({
      sessionId: 'sess-reused-tool-id',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'acceptEdits',
    });
    const draining = (async () => {
      for await (const _ev of handle.events()) {
      }
    })();

    try {
      await handle.send({ type: 'user', content: 'reuse tool id' });
      const binding = gate.bindings[0]!;
      const preHook = binding.hooks.PreToolUse![0]!.hooks[0]!;
      const acquire = (toolUseId: string) =>
        preHook(
          { hook_event_name: 'PreToolUse', session_id: 'sdk-1', tool_name: 'Bash', tool_input: { command: 'sleep 5' } } as never,
          toolUseId,
          { signal: new AbortController().signal },
        );

      await acquire('call_42');
      streams[0]!.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-old',
        task_type: 'local_bash',
        tool_use_id: 'call_42',
        is_backgrounded: false,
        description: 'first foreground bash',
      });
      streams[0]!.emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_42', content: 'done' }],
        },
      });
      await flushAsyncTurns();
      expect(gate.activeSlots.has('call_42')).toBe(false);

      streams[0]!.emit({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_42', name: 'Bash', input: { command: 'sleep 5' } }],
        },
      });
      await flushAsyncTurns();
      await acquire('call_42');
      expect(gate.activeSlots.has('call_42')).toBe(true);
      binding.releaseTool.mockClear();

      streams[0]!.emit({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'task-old',
        patch: { status: 'completed' },
      });
      streams[0]!.emit({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-old',
        status: 'completed',
      });
      await flushAsyncTurns();
      expect(binding.releaseTool).not.toHaveBeenCalled();
      expect(gate.activeSlots.has('call_42')).toBe(true);
    } finally {
      await handle.close();
      for (const s of streams) s.end();
      await draining;
    }
  });
});
