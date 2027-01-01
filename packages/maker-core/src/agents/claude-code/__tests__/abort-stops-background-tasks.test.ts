import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps, AgentSessionHandle } from '../../base-agent.js';
import { ASYNC_QUESTION_ANSWER } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { AgentEvent } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { ModelDescriptor } from '../../../types/capabilities.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));
const asyncQueueMock = vi.hoisted(() => ({
  rejectNextDone: false,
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

vi.mock('../../shared/async-queue.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/async-queue.js')>();
  return {
    ...actual,
    createAsyncQueue<T>() {
      const queue = actual.createAsyncQueue<T>();
      return {
        push(item: T) {
          if (
            asyncQueueMock.rejectNextDone &&
            typeof item === 'object' &&
            item !== null &&
            (item as { type?: unknown }).type === 'done'
          ) {
            asyncQueueMock.rejectNextDone = false;
            return false;
          }
          return queue.push(item);
        },
        end: () => queue.end(),
        clear: () => queue.clear(),
        get pending() {
          return queue.pending;
        },
        [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
      };
    },
  };
});

import { ClaudeCodeAgent, WAKE_CONTRACT_GRACE_MS } from '../index.js';
import { Session } from '../../../session.js';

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
    ...overrides,
  };
}

function createControlledStream() {
  const items: unknown[] = [];
  let waiter: { resolve: (r: IteratorResult<unknown>) => void; reject: (e: unknown) => void } | null = null;
  let ended = false;
  const failure: unknown = null;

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

function createFakeQuery(
  stream: ReturnType<typeof createControlledStream>,
  opts?: { omitStopTask?: boolean },
) {
  return {
    [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
    ...(opts?.omitStopTask
      ? {}
      : {
          stopTask: vi.fn(async (taskId: string) => {
            void taskId;
          }),
        }),
  };
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-stoptask-'));
  tempDirs.push(dir);
  return dir;
}

async function startSessionWithStream(
  queryOpts?: { omitStopTask?: boolean },
  opts?: {
    autoCollect?: boolean;
    mcpProviders?: AgentDeps['mcpProviders'];
    vendorOptions?: Record<string, unknown>;
    autoCompactThresholdPct?: number;
    capturePrompts?: boolean;
    resumeSessionId?: string;
    resolveModelContextLimit?: AgentDeps['resolveModelContextLimit'];
  },
) {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const workingDir = await makeTempDir();

  const streams: Array<ReturnType<typeof createControlledStream>> = [];
  const fakeQueries: Array<ReturnType<typeof createFakeQuery>> = [];
  const stream = {
    emit(message: unknown): void {
      const current = streams.at(-1);
      if (!current) throw new Error('query stream is not ready');
      current.emit(message);
    },
    end(): void {
      for (const queryStream of streams) queryStream.end();
    },
  };
  sdkMock.query.mockImplementation((options: unknown) => {
    const queryStream = createControlledStream();
    const fakeQuery = createFakeQuery(queryStream, queryOpts);
    streams.push(queryStream);
    fakeQueries.push(fakeQuery);
    const prompt = (options as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    if (prompt && !opts?.capturePrompts) {
      void (async () => {
        try {
          for await (const ignored of prompt) {
            void ignored;
          }
        } catch { }
      })();
    }
    return fakeQuery;
  });

  const agent = new ClaudeCodeAgent({
    ...createDeps({
      resolveModelContextLimit: opts?.resolveModelContextLimit,
      runtimeConfig: {
        ...(opts?.autoCompactThresholdPct === undefined
          ? {}
          : { autoCompactThresholdPct: opts.autoCompactThresholdPct }),
      },
    }),
    ...(opts?.mcpProviders && { mcpProviders: opts.mcpProviders }),
    capabilityAdditions: { availableModels: TEST_MODELS },
  });
  const handle = await agent.startSession({
    sessionId: 'session-stop-task',
    model: 'claude-opus-4-6',
    workingDir,
    permissionMode: 'acceptEdits',
    vendorOptions: opts?.vendorOptions,
    resumeSessionId: opts?.resumeSessionId,
  });

  const events: AgentEvent[] = [];
  const collected = opts?.autoCollect === false
    ? Promise.resolve()
    : (async () => {
        for await (const ev of handle.events()) {
          events.push(ev);
        }
      })();

  const fakeQuery = fakeQueries[0];
  if (!fakeQuery) throw new Error('initial fake query was not created');
  return {
    agent,
    handle,
    stream,
    streams,
    fakeQuery,
    fakeQueries,
    events,
    collected,
  };
}

async function startRemoteSessionWithStream(opts?: { autoCollect?: boolean }) {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const workingDir = await makeTempDir();
  const stream = createControlledStream();
  const fakeQuery = {
    ...createFakeQuery(stream),
    send: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
  };
  const remoteCcQueryFactory: NonNullable<AgentDeps['remoteCcQueryFactory']> = async () =>
    fakeQuery as never;
  const agent = new ClaudeCodeAgent(createDeps({ remoteCcQueryFactory }));
  const handle = await agent.startSession({
    sessionId: 'session-stop-task-remote',
    remoteHostId: 'remote-host',
    model: 'claude-opus-4-6',
    workingDir,
    permissionMode: 'acceptEdits',
  });
  const events: AgentEvent[] = [];
  const collected = opts?.autoCollect === false
    ? Promise.resolve()
    : (async () => {
        for await (const event of handle.events()) events.push(event);
      })();
  return { handle, stream, fakeQuery, events, collected };
}

function taskStarted(taskId: string, taskType: string): Record<string, unknown> {
  return {
    type: 'system',
    subtype: 'task_started',
    task_id: taskId,
    tool_use_id: `tu-${taskId}`,
    description: `bg work ${taskId}`,
    task_type: taskType,
  };
}

function taskNotification(taskId: string, status: 'completed' | 'failed' | 'stopped'): Record<string, unknown> {
  return {
    type: 'system',
    subtype: 'task_notification',
    task_id: taskId,
    status,
  };
}

function taskProgress(taskId: string, taskType = 'local_agent'): Record<string, unknown> {
  return {
    type: 'system',
    subtype: 'task_progress',
    task_id: taskId,
    task_type: taskType,
    description: `late progress ${taskId}`,
  };
}

function taskUpdatedRunning(taskId: string): Record<string, unknown> {
  return {
    type: 'system',
    subtype: 'task_updated',
    task_id: taskId,
    patch: { status: 'pending' },
  };
}

function turnResult(result = 'ok'): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'success',
    result,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function interruptedTurnResult(): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    stop_reason: null,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function assistantText(text: string, parentToolUseId?: string): Record<string, unknown> {
  return {
    type: 'assistant',
    parent_tool_use_id: parentToolUseId ?? null,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  };
}

async function waitFor(cond: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function taskEvents(events: AgentEvent[]): AgentEvent[] {
  return events.filter((e) => e.type === 'agent_task_update');
}

function isProductTerminal(event: AgentEvent): boolean {
  return (
    (event.type === 'done' && event.turnContinuationId === undefined) ||
    (event.type === 'error' &&
      (event.data as { isTerminal?: unknown } | null | undefined)?.isTerminal === true)
  );
}

function createEventReader(handle: AgentSessionHandle) {
  const iterator = handle.events()[Symbol.asyncIterator]();
  const seen: AgentEvent[] = [];
  const nextMatching = async (predicate: (event: AgentEvent) => boolean): Promise<AgentEvent> => {
    for (;;) {
      const result = await iterator.next();
      if (result.done) throw new Error('event stream ended before the expected event');
      seen.push(result.value);
      if (predicate(result.value)) return result.value;
    }
  };
  return { iterator, nextMatching, seen };
}

function wrapInSession(handle: AgentSessionHandle): Session {
  return new Session({
    id: 'session-continuation-cross-layer',
    agentKind: 'claude-code',
    workDir: path.join('workspace', 'repo'),
    handle,
    capabilities: {} as never,
    logger: createNoopLogger(),
    turnStallMs: 0,
  });
}

describe('background work survives automatic idle teardown', () => {
  it.each(['local_bash', 'local_agent'] as const)('keeps %s alive until its result is delivered', async (taskType) => {
    const { handle, stream, fakeQuery } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = wrapInSession(handle);
    const controller = sdkMock.query.mock.calls.at(-1)?.[0].options.abortController as AbortController;
    const seen: AgentEvent[] = [];
    session.onEvent(event => seen.push(event));
    try {
      await session.send('run background work');
      stream.emit(taskStarted('job', taskType));
      stream.emit(turnResult('started'));
      await waitFor(() => seen.some(event => event.type === 'done'), 'foreground result');
      await expect(session.closeIfIdle()).resolves.toBe(false);
      expect(fakeQuery.close).not.toHaveBeenCalled();
      expect(controller.signal.aborted).toBe(false);
      stream.emit(taskNotification('job', 'completed'));
      await waitFor(() => session.listBackgroundTasks().length === 0, 'background completion');
      if (taskType === 'local_agent') {
        await expect(session.closeIfIdle()).resolves.toBe(false);
        expect(session.countPendingWakeContinuations()).toBeGreaterThan(0);
      }
      stream.emit(assistantText('background result delivered'));
      stream.emit(turnResult('complete'));
      await waitFor(() => seen.filter(event => event.type === 'done').length === 2, 'result delivered');
      await expect(session.closeIfIdle()).resolves.toBe(true);
      expect(controller.signal.aborted).toBe(true);
      expect(session.getStatus()).toBe('closed');
    } finally {
      stream.end();
      await session.close();
    }
  });
});

afterEach(async () => {
  asyncQueueMock.rejectNextDone = false;
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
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

describe('ClaudeCodeAgent abort stops background wake tasks', () => {
  it.each([
    'graceful-result',
    'zero-usage-result',
    'zero-prompt-delta',
    'all-zero-delta',
    'output-only-result',
    'steered-abort',
  ] as const)('does not report zero context before API usage in a resumed session (%s)', async (mode) => {
    const resumeSessionId = 'fb-1008-resumed';
    const { handle, stream, events, collected, fakeQuery } = await startSessionWithStream(undefined, {
      resumeSessionId,
      resolveModelContextLimit: () => 1_048_576,
    });
    try {
      expect(sdkMock.query.mock.calls.at(-1)?.[0].options.resume).toBe(resumeSessionId);
      await handle.send({ type: 'user', content: 'resume conversation' });
      if (mode === 'steered-abort') {
        await handle.steer!({ type: 'user', content: 'additional input' });
        await handle.abort();
        await waitFor(() => events.some(isProductTerminal), 'steered stop terminal');
        expect(events.find(isProductTerminal)?.data).toMatchObject({ reason: 'user_stop_steered_query', replyInterrupted: true });
      } else {
        if (mode === 'zero-prompt-delta' || mode === 'all-zero-delta') {
          stream.emit({
            type: 'stream_event',
            event: {
              type: 'message_delta',
              usage: {
                input_tokens: 0,
                output_tokens: mode === 'zero-prompt-delta' ? 1 : 0,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
              },
            },
          });
          await waitFor(() => events.some(event => event.type === 'status' && (event.data as { status?: string }).status === 'Generating...'), 'zero-prompt delta');
        }
        await handle.requestGracefulStop?.();
        expect(fakeQuery.interrupt).toHaveBeenCalledOnce();
        stream.emit({
          ...turnResult('stopped'),
          usage: mode === 'zero-usage-result'
            ? { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
            : mode === 'output-only-result'
              ? { input_tokens: 0, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
              : undefined,
          session_id: resumeSessionId,
        });
      }
      await waitFor(() => events.some(isProductTerminal), 'stop terminal');
      const statuses = events.filter(event => event.type === 'status' && (event.data as { status?: string }).status === 'Done');
      expect(statuses.length).toBeGreaterThan(0);
      for (const status of statuses) {
        expect(status.data).toMatchObject({ contextWindow: 1_048_576, isRunning: false });
        expect(status.data).not.toHaveProperty('contextTokens');
      }
    } finally {
      stream.end();
      await handle.close();
      await collected;
    }
  });

  it.each([
    [320_000, 0, undefined, 320_000],
    [320_000, 0, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, 320_000],
    [300_000, 20_000, { input_tokens: 0, output_tokens: 0 }, 320_000],
  ] as const)('still reports measured context (%i input + %i cached tokens) after stop', async (inputTokens, cacheReadTokens, stopUsage, expectedContextTokens) => {
    const { handle, stream, events, collected } = await startSessionWithStream(undefined, {
      resumeSessionId: 'fb-1008-resumed',
      resolveModelContextLimit: () => 1_048_576,
    });
    try {
      await handle.send({ type: 'user', content: 'resume conversation' });
      stream.emit({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'measured-request', usage: { input_tokens: inputTokens } } },
      });
      stream.emit({
        type: 'stream_event',
        event: { type: 'message_delta', usage: { input_tokens: inputTokens, output_tokens: 1, cache_read_input_tokens: cacheReadTokens, cache_creation_input_tokens: 0 } },
      });
      await waitFor(() => events.some(event => event.type === 'status' && (event.data as { status?: string }).status === 'Generating...'), 'measured usage');
      await handle.requestGracefulStop?.();
      stream.emit({ ...turnResult('stopped'), usage: stopUsage });
      await waitFor(() => events.some(isProductTerminal), 'stop terminal');
      const status = events.find(event => event.type === 'status' && (event.data as { status?: string }).status === 'Done');
      expect(status?.data).toMatchObject({ contextTokens: expectedContextTokens, contextWindow: 1_048_576, isRunning: false });
    } finally {
      stream.end();
      await handle.close();
      await collected;
    }
  });

  it.each([
    ['zero-prompt delta', { input_tokens: 0, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, undefined],
    ['output-only result', { input_tokens: 320_000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, { input_tokens: 0, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }],
  ] as const)('keeps the measured context when a resumed turn stops with %s after message_start usage', async (_label, deltaUsage, stopUsage) => {
    const { handle, stream, events, collected } = await startSessionWithStream(undefined, {
      resumeSessionId: 'fb-1008-resumed',
      resolveModelContextLimit: () => 1_048_576,
    });
    try {
      await handle.send({ type: 'user', content: 'resume conversation' });
      stream.emit({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'measured-request', usage: { input_tokens: 320_000 } } },
      });
      stream.emit({
        type: 'stream_event',
        event: { type: 'message_delta', usage: deltaUsage },
      });
      await waitFor(() => events.some(event => event.type === 'status' && (event.data as { status?: string }).status === 'Generating...'), 'measured usage');
      await handle.requestGracefulStop?.();
      stream.emit({ ...turnResult('stopped'), usage: stopUsage, session_id: 'fb-1008-resumed' });
      await waitFor(() => events.some(isProductTerminal), 'stop terminal');
      const status = events.find(event => event.type === 'status' && (event.data as { status?: string }).status === 'Done');
      expect(status?.data).toMatchObject({ contextTokens: 320_000, contextWindow: 1_048_576, isRunning: false });
    } finally {
      stream.end();
      await handle.close();
      await collected;
    }
  });

  it('keeps the measured context when a later turn stops after a zero-prompt complete delta', async () => {
    const resumeSessionId = 'fb-1008-resumed';
    const { handle, stream, events, collected } = await startSessionWithStream(undefined, {
      resumeSessionId,
      resolveModelContextLimit: () => 1_048_576,
    });
    try {
      await handle.send({ type: 'user', content: 'first turn' });
      stream.emit({
        ...turnResult('ok'),
        usage: { input_tokens: 320_000, output_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        session_id: resumeSessionId,
      });
      await waitFor(() => events.some(isProductTerminal), 'first terminal');
      const firstDone = events.find(event => event.type === 'status' && (event.data as { status?: string }).status === 'Done');
      expect(firstDone?.data).toMatchObject({ contextTokens: 320_000, contextWindow: 1_048_576 });

      await handle.send({ type: 'user', content: 'second turn' });
      stream.emit({
        type: 'stream_event',
        event: {
          type: 'message_delta',
          usage: { input_tokens: 0, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      });
      await waitFor(() => events.some(event => event.type === 'status' && (event.data as { status?: string }).status === 'Generating...'), 'second delta');
      await handle.requestGracefulStop?.();
      stream.emit({ ...turnResult('stopped'), usage: undefined, session_id: resumeSessionId });
      await waitFor(() => events.filter(isProductTerminal).length === 2, 'second terminal');
      const doneStatuses = events.filter(event => event.type === 'status' && (event.data as { status?: string }).status === 'Done');
      expect(doneStatuses.at(-1)?.data).toMatchObject({ contextTokens: 320_000, contextWindow: 1_048_576 });
    } finally {
      stream.end();
      await handle.close();
      await collected;
    }
  });

  it('still reports measured context after resuming and completing a turn', async () => {
    const { handle, stream, events, collected } = await startSessionWithStream(undefined, {
      resumeSessionId: 'fb-1008-resumed',
      resolveModelContextLimit: () => 1_048_576,
    });
    try {
      await handle.send({ type: 'user', content: 'resume conversation' });
      stream.emit({ ...turnResult('ok'), usage: { input_tokens: 320_000, output_tokens: 12 } });
      await waitFor(() => events.some(isProductTerminal), 'normal terminal');
      const status = events.find(event => event.type === 'status' && (event.data as { status?: string }).status === 'Done');
      expect(status?.data).toMatchObject({ contextTokens: 320_000, contextWindow: 1_048_576, isRunning: false });
    } finally {
      stream.end();
      await handle.close();
      await collected;
    }
  });
  it.each(['assistant', 'stream_event', 'singular', 'batch', 'sidechain', 'unrelated', 'untagged-new-turn', 'request-receipt', 'request-reused-id', 'request-old-frame', 'request-only', 'request-sidechain', 'request-result', 'request-missing'] as const)('reclaims only unacknowledged steers after a %s consumption receipt', async (mode) => {
    const { handle, stream, events, collected } = await startSessionWithStream();
    try {
      await handle.send({ type: 'user', content: 'start' });
      stream.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'request-1' } } });
      stream.emit(assistantText('initial response ready'));
      await waitFor(() => events.some(e => e.type === 'text' && JSON.stringify(e.data).includes('initial response ready')), 'initial response');
      await handle.steer!({ type: 'user', content: 'consumed' }, { messageUuid: 'steer-a' });
      if (mode !== 'request-reused-id') await handle.steer!({ type: 'user', content: 'buffered' }, { messageUuid: 'steer-b' });
      const frame = mode !== 'stream_event' && mode !== 'request-reused-id'
        ? assistantText('acknowledged')
        : { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'request-2' } } };
      if (mode.startsWith('request-')) {
        stream.emit({ type: 'system', subtype: 'status', status: 'requesting', ...(mode === 'request-missing' ? {} : { user_message_uuids: ['steer-a'] }),
          ...(mode === 'request-sidechain' ? { parent_tool_use_id: 'child-tool' } : {}),
        });
        if (mode !== 'request-only' && mode !== 'request-reused-id') frame.message = { ...(frame.message as Record<string, unknown>), id: mode === 'request-old-frame' ? 'request-1' : 'request-2' };
        if (mode === 'request-reused-id') {
          await handle.steer!({ type: 'user', content: 'buffered' }, { messageUuid: 'steer-b' });
          frame.event = { type: 'message_start', message: { id: 'request-1' } };
        }
      }
      if (mode === 'untagged-new-turn' || mode === 'request-result') stream.emit(turnResult());
      const receipt = mode === 'untagged-new-turn' || mode.startsWith('request-') ? {}
        : mode === 'singular' ? { user_message_uuid: 'steer-a' }
        : mode === 'batch' ? { user_message_uuids: ['steer-a', 'steer-b'] }
        : mode === 'assistant' ? { user_message_uuid: 'unknown-input', user_message_uuids: ['steer-a'] }
        : { user_message_uuid: mode === 'unrelated' ? 'unknown-input' : 'steer-a' };
      stream.emit({ ...frame, ...receipt,
        ...(mode === 'sidechain' ? { parent_tool_use_id: 'child-tool' } : {}),
      });
      stream.emit(assistantText('receipt drained'));
      await waitFor(() => events.some(e => e.type === 'text' && JSON.stringify(e.data).includes('receipt drained')), 'receipt forwarded');
      const terminalsBeforeStop = events.filter(e => e.type === 'done').length;
      await handle.abort();
      await waitFor(() => events.filter(e => e.type === 'done').length > terminalsBeforeStop, 'stop terminal');
      const discarded = events.flatMap(e => (e.data as { discardedSteerMessageUuids?: string[] })?.discardedSteerMessageUuids ?? []);
      expect(discarded).toEqual(mode === 'batch' ? []
        : ['sidechain', 'unrelated', 'untagged-new-turn', 'request-old-frame', 'request-only', 'request-sidechain', 'request-result', 'request-missing'].includes(mode) ? ['steer-a', 'steer-b'] : ['steer-b']);
    } finally {
      stream.end();
      await handle.close();
      await collected;
    }
  });

  it('graceful stop cancels a Session send while Claude is still converting attachments', async () => {
    const { handle, stream, fakeQuery } = await startSessionWithStream();
    const session = wrapInSession(handle);
    let resolveResize!: (value: string) => void;
    imageResizerMock.process.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveResize = resolve; }),
    );

    const imagePath = path.join(os.tmpdir(), 'graceful-stop-pre-acceptance.png');
    const send = session.send({
      type: 'user',
      content: [{ type: 'image', path: imagePath }],
    });
    await waitFor(() => imageResizerMock.process.mock.calls.length > 0, 'attachment conversion started');

    const firstStop = session.requestGracefulStop();
    const secondStop = session.requestGracefulStop();
    expect(fakeQuery.interrupt).not.toHaveBeenCalled();
    resolveResize(imagePath);

    await expect(send).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
    await expect(Promise.all([firstStop, secondStop])).resolves.toEqual([
      { status: 'requested', turnGeneration: 1 },
      { status: 'requested', turnGeneration: 1 },
    ]);
    expect(fakeQuery.interrupt).not.toHaveBeenCalled();

    stream.end();
    await session.close().catch(() => undefined);
  });

  it.each(['completed', 'stopped'] as const)('accepts a steer while awaiting a background task that later %s', async (status) => {
    const { agent, handle, stream, fakeQuery } = await startSessionWithStream(undefined, {
      autoCollect: false, capturePrompts: true,
    });
    const session = new Session({
      id: 'background-steer', agentKind: 'claude-code', workDir: path.join('workspace', 'repo'),
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0,
    });
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));
    const prompt = sdkMock.query.mock.calls.at(-1)?.[0].prompt as AsyncIterable<unknown>;
    const submitted: unknown[] = [];
    const collecting = (async () => { for await (const value of prompt) submitted.push(value); })();
    try {
      await session.send('spawn background agent');
      stream.emit(taskStarted('worker', 'local_agent'));
      stream.emit(turnResult('waiting'));
      await waitFor(() => seen.some((event) => event.turnContinuationId !== undefined), 'awaiting background');
      await session.steer('reload the save without restarting');
      await waitFor(() => submitted.length === 2, 'steer accepted once');
      expect(submitted[1]).toMatchObject({ message: {
        content: expect.stringMatching(/^reload the save without restarting\n\n---\n\(Steer note: This message arrived during the current turn\.[\s\S]*Do not silently omit either\.\)$/),
      } });
      expect(handle.listBackgroundTasks?.().map((task) => task.taskId)).toEqual(['worker']);
      expect(fakeQuery.interrupt).not.toHaveBeenCalled();
      expect(fakeQuery.stopTask).not.toHaveBeenCalled();
      stream.emit(taskNotification('worker', status));
      await waitFor(() => taskEvents(seen).length === 2, 'background terminal');
      expect(seen.filter(isProductTerminal)).toHaveLength(0);
      stream.emit(assistantText('using your correction'));
      stream.emit(turnResult('complete'));
      await waitFor(() => seen.filter(isProductTerminal).length === 1, 'product terminal');
      expect(session.isTurnRunning()).toBe(false);
      expect(submitted).toHaveLength(2);
    } finally {
      stream.end();
      await session.close();
      await collecting;
    }
  });

  it('reports a background wait only between foreground segments with a wake task still running', async () => {
    const { agent, handle, stream } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({
      id: 'background-wait', agentKind: 'claude-code', workDir: path.join('workspace', 'repo'),
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0,
    });
    const seen: AgentEvent[] = [];
    const waitingAtBoundary: boolean[] = [];
    session.onEvent((event) => {
      seen.push(event);
      if (event.type === 'done') waitingAtBoundary.push(session.isAwaitingBackgroundTasks());
    });
    const boundaries = () => seen.filter((event) => event.type === 'done').length;
    try {
      expect(session.isAwaitingBackgroundTasks()).toBe(false);
      await session.send('spawn background agent');
      stream.emit(taskStarted('worker', 'local_agent'));
      await waitFor(() => taskEvents(seen).length === 1, 'background start');
      expect(session.isAwaitingBackgroundTasks()).toBe(false);
      stream.emit(turnResult('waiting'));
      await waitFor(() => boundaries() === 1, 'first boundary');
      expect(session.isTurnRunning()).toBe(true);

      await session.steer('how is it going');
      expect(session.isAwaitingBackgroundTasks()).toBe(false);
      stream.emit(assistantText('still working'));
      await waitFor(() => JSON.stringify(seen).includes('still working'), 'answer');
      expect(session.isAwaitingBackgroundTasks()).toBe(false);
      stream.emit(turnResult('answered'));
      await waitFor(() => boundaries() === 2, 'second boundary');

      stream.emit(taskNotification('worker', 'completed'));
      await waitFor(() => taskEvents(seen).length === 2, 'background completion');
      expect(session.isTurnRunning()).toBe(true);
      expect(session.isAwaitingBackgroundTasks()).toBe(false);
      stream.emit(assistantText('all done'));
      stream.emit(turnResult('complete'));
      await waitFor(() => seen.filter(isProductTerminal).length === 1, 'product terminal');
      expect(waitingAtBoundary).toEqual([true, true, false]);
    } finally {
      stream.end();
      await session.close();
    }
    expect(session.isAwaitingBackgroundTasks()).toBe(false);
  });

  it('does not deliver a waiting-turn steer when Stop wins during attachment conversion', async () => {
    const { handle, stream, events } = await startSessionWithStream();
    await handle.send({ type: 'user', content: 'background work' });
    stream.emit(taskStarted('worker', 'local_agent'));
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.turnContinuationId !== undefined), 'awaiting background');
    const resize = createDeferred<string>();
    const entered = createDeferred<void>();
    imageResizerMock.process.mockImplementationOnce(() => { entered.resolve(); return resize.promise; });
    const imagePath = path.join(os.tmpdir(), 'waiting-steer.png');
    const steer = handle.steer({ type: 'user', content: [{ type: 'image', path: imagePath }] });
    const rejected = expect(steer).rejects.toThrow('No active Claude turn to steer');
    await entered.promise;
    await handle.abort();
    resize.resolve(imagePath);
    await rejected;
    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(handle.isTurnRunning?.()).toBe(false);
    stream.end();
    await handle.close();
  });

  it('graceful stop sends only the SDK interrupt without closing or stopping background tasks', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();
    await handle.send({ type: 'user', content: 'long turn' });

    await expect(handle.requestGracefulStop?.()).resolves.toBeUndefined();
    expect(fakeQuery.interrupt).toHaveBeenCalledOnce();
    expect(fakeQuery.close).not.toHaveBeenCalled();
    expect(fakeQuery.stopTask).not.toHaveBeenCalled();

    stream.emit(turnResult('stopped'));
    await waitFor(
      () => events.some((event) => event.type === 'done'),
      'graceful stop terminal',
    );
    await handle.close();
  });

  it.each([1, 2])('retains the product for a batch of %i submitted async answers without adding a wake task', async (count) => {
    const { handle, stream, events } = await startSessionWithStream();
    try {
      await handle.send({ type: 'user', content: 'independent work' });
      for (let i = 0; i < count; i++) {
        await handle.steer({ type: 'user', content: `answer ${i}` }, { [ASYNC_QUESTION_ANSWER]: true });
      }
      stream.emit(turnResult('original work complete'));
      await waitFor(() => events.some((e) => e.type === 'done'), 'original SDK boundary');
      const boundary = events.find((e) => e.type === 'done')!;
      expect(boundary.turnContinuationId).toBeTypeOf('number');
      expect(handle.isTurnRunning?.()).toBe(true);
      expect(handle.listBackgroundTasks?.()).toEqual([]);
      expect(events.filter(isProductTerminal)).toHaveLength(0);
      stream.emit(assistantText('using the answers'));
      stream.emit(turnResult('answer work complete'));
      await waitFor(() => events.filter(isProductTerminal).length === 1, 'one product terminal');
      expect(handle.isTurnRunning?.()).toBe(false);
    } finally { await handle.close(); }
  });

  it.each(['abort', 'requestGracefulStop'] as const)('cancels accepted-answer continuation on %s without reviving it', async (action) => {
    const { handle, stream, streams, events } = await startSessionWithStream();
    try {
      await handle.send({ type: 'user', content: 'work' });
      await handle.steer({ type: 'user', content: 'answer' }, { [ASYNC_QUESTION_ANSWER]: true });
      stream.emit(turnResult());
      await waitFor(() => events.some((e) => e.type === 'done'), 'claimed SDK boundary');
      await handle[action]?.();
      await waitFor(() => events.filter(isProductTerminal).length === 1, 'cancelled product');
      streams[0].emit(assistantText('late answer processing'));
      streams[0].emit(turnResult());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(events.filter(isProductTerminal)).toHaveLength(1);
      expect(handle.isTurnRunning?.()).toBe(false);
    } finally { await handle.close(); }
  });

  it('graceful stop cancels an awaiting wake continuation and rebuilds before the next send', async () => {
    const { handle, stream, streams, events, fakeQuery, fakeQueries } =
      await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');

    await expect(handle.requestGracefulStop?.()).resolves.toBeUndefined();

    expect(fakeQuery.stopTask).toHaveBeenCalledWith('task-agent');
    expect(fakeQuery.interrupt).toHaveBeenCalledOnce();
    expect(fakeQuery.close).not.toHaveBeenCalled();
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === 'done' &&
            (event.data as { reason?: unknown } | null | undefined)?.reason ===
              'turn_continuation_cancelled',
        ),
      'graceful continuation cancellation observed',
    );
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();
    expect(handle.isTurnRunning?.()).toBe(false);

    const eventCountAfterStop = events.length;
    streams[0]?.emit(assistantText('late automatic continuation'));
    streams[0]?.emit(turnResult('late automatic result'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(eventCountAfterStop);

    await handle.send({ type: 'user', content: 'fresh turn after graceful stop' });
    expect(fakeQueries).toHaveLength(2);
    expect(fakeQuery.close).toHaveBeenCalledTimes(1);
    stream.emit(turnResult('fresh turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'fresh terminal observed');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('graceful stop cancels an awaiting claim after its wake task already completed', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');
    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task completion observed');

    await expect(handle.requestGracefulStop?.()).resolves.toBeUndefined();

    expect(fakeQuery.stopTask).not.toHaveBeenCalled();
    expect(fakeQuery.interrupt).toHaveBeenCalledOnce();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'cancellation terminal observed');
    expect(events.find(isProductTerminal)?.data).toMatchObject({ replyInterrupted: true });
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('wake contract reconciliation cancels an awaiting claim whose tasks are all terminal without continuation activity', async () => {
    vi.useFakeTimers();
    try {
      const { handle, stream, events, fakeQuery } = await startSessionWithStream();

      const cancelled = vi.fn();
      handle.onTurnContinuationChange?.(cancelled);
      await handle.send({ type: 'user', content: 'spawn background work' });
      stream.emit(taskStarted('task-agent', 'local_agent'));
      await vi.advanceTimersByTimeAsync(0);
      stream.emit(turnResult('waiting'));
      await vi.advanceTimersByTimeAsync(0);
      const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
      expect(continuationId).toBeTypeOf('number');
      stream.emit(taskNotification('task-agent', 'completed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(taskEvents(events).length).toBeGreaterThanOrEqual(2);

      expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');
      expect(events.filter(isProductTerminal)).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(WAKE_CONTRACT_GRACE_MS + 1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(events.filter(isProductTerminal).length).toBe(1);
      expect(
        events.find(
          (event) => event.type === 'done' && event.turnContinuationId === undefined,
        )?.data,
      ).toMatchObject({ reason: 'turn_continuation_cancelled' });
      expect(cancelled).toHaveBeenCalledWith(continuationId, 'cancelled', 'wake_contract_unfulfilled');
      expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();
      expect(handle.isTurnRunning?.()).toBe(false);
      expect(fakeQuery.stopTask).not.toHaveBeenCalled();
      expect(fakeQuery.interrupt).not.toHaveBeenCalled();

      stream.end();
      await handle.close().catch(() => undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps work that resumes from a background command after the wake contract timed out', async () => {
    vi.useFakeTimers();
    try {
      const { handle, stream, events, fakeQueries } = await startSessionWithStream();

      await handle.send({ type: 'user', content: 'spawn background work' });
      stream.emit(taskStarted('task-agent', 'local_agent'));
      stream.emit(taskStarted('task-build', 'local_bash'));
      await vi.advanceTimersByTimeAsync(0);
      stream.emit(taskNotification('task-agent', 'completed'));
      stream.emit(turnResult('waiting for the build'));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(WAKE_CONTRACT_GRACE_MS + 1_000);
      if (handle.isTurnRunning?.()) throw new Error('the wake contract should have settled the turn');
      const settled = events.length;

      stream.emit(taskNotification('task-build', 'completed'));
      stream.emit(assistantText('the build finished, here is the report'));
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.isTurnRunning?.()).toBe(true);
      stream.emit(turnResult('report delivered'));
      await vi.advanceTimersByTimeAsync(0);

      const late = events.slice(settled);
      expect(late).toContainEqual(expect.objectContaining({
        type: 'status',
        data: expect.objectContaining({ isRunning: true, providerInitiatedTurn: true }),
      }));
      expect(JSON.stringify(late.filter((event) => event.type === 'text'))).toContain('here is the report');
      expect(late.filter(isProductTerminal)).toHaveLength(1);
      expect(handle.isTurnRunning?.()).toBe(false);

      await handle.send({ type: 'user', content: 'next message' });
      expect(fakeQueries).toHaveLength(1);

      stream.end();
      await handle.close().catch(() => undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains the cancellation cause until the queued parent boundary is acknowledged (#10547)', async () => {
    vi.useFakeTimers();
    try {
      const { handle, stream } = await startSessionWithStream(undefined, { autoCollect: false });
      const changed = vi.fn();
      handle.onTurnContinuationChange?.(changed);
      await handle.send({ type: 'user', content: 'spawn background work' });
      stream.emit(taskStarted('task-agent', 'local_agent'));
      stream.emit(turnResult('waiting'));
      stream.emit(taskNotification('task-agent', 'completed'));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(WAKE_CONTRACT_GRACE_MS);
      const id = changed.mock.calls[0]?.[0] as number;
      expect(id).toBeTypeOf('number');
      expect(handle.beginTurnContinuationWait?.(id)).toBe('cancelled');
      expect(handle.getTurnContinuationCancellationReason?.(id)).toBe('wake_contract_unfulfilled');
      expect(handle.getTurnContinuationCancellationReason?.(id + 1)).toBeUndefined();
      const iterator = handle.events()[Symbol.asyncIterator]();
      for (;;) {
        const item = await iterator.next();
        if (item.done) throw new Error('missing parent boundary');
        if (item.value.type === 'done' && item.value.turnContinuationId === id) break;
      }
      expect(handle.getTurnContinuationCancellationReason?.(id)).toBe('wake_contract_unfulfilled');
      await iterator.next();
      expect(handle.getTurnContinuationCancellationReason?.(id)).toBeUndefined();
      stream.end();
      await handle.close().catch(() => undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it('wake contract reconciliation stands down once the continuation activates', async () => {
    vi.useFakeTimers();
    try {
      const { handle, stream, events } = await startSessionWithStream();

      await handle.send({ type: 'user', content: 'spawn background work' });
      stream.emit(taskStarted('task-agent', 'local_agent'));
      await vi.advanceTimersByTimeAsync(0);
      stream.emit(turnResult('waiting'));
      await vi.advanceTimersByTimeAsync(0);
      const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
      expect(continuationId).toBeTypeOf('number');
      stream.emit(taskNotification('task-agent', 'completed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');

      stream.emit(assistantText('automatic continuation started'));
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('active');

      await vi.advanceTimersByTimeAsync(WAKE_CONTRACT_GRACE_MS + 60_000);
      expect(events.filter(isProductTerminal)).toHaveLength(0);
      expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('active');

      stream.end();
      await handle.close().catch(() => undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it('graceful stop lets an already active continuation finish through its interrupted result', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');
    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task completion observed');
    stream.emit(assistantText('automatic continuation started'));
    await waitFor(() => handle.beginTurnContinuationWait?.(continuationId) === 'active', 'claim activated');

    await expect(handle.requestGracefulStop?.()).resolves.toBeUndefined();

    expect(fakeQuery.stopTask).not.toHaveBeenCalled();
    expect(fakeQuery.interrupt).toHaveBeenCalledOnce();
    expect(events.filter(isProductTerminal)).toHaveLength(0);
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('active');

    stream.emit(interruptedTurnResult());
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'interrupted continuation terminal');
    await waitFor(() => handle.isTurnRunning?.() === false, 'active continuation settled');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('provider stopped notification may cancel the awaiting claim before graceful-stop ACK', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');

    const stopTask = createDeferred<void>();
    const interrupt = createDeferred<void>();
    fakeQuery.stopTask!.mockImplementationOnce(() => stopTask.promise);
    fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
    const stop = handle.requestGracefulStop?.();
    await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'interrupt dispatched');

    stream.emit(taskNotification('task-agent', 'stopped'));
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'provider stop terminal observed');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();

    stopTask.resolve(undefined);
    interrupt.resolve(undefined);
    await expect(stop).resolves.toBeUndefined();
    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it.each([
    ['stopTask rejection', false],
    ['legacy query without stopTask', true],
  ] as const)(
    'graceful stop stays unconfirmed without hard-closing on %s',
    async (_label, omitStopTask) => {
      const { handle, stream, events, fakeQuery } = await startSessionWithStream({ omitStopTask });

      await handle.send({ type: 'user', content: 'spawn background work' });
      stream.emit(taskStarted('task-agent', 'local_agent'));
      await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
      stream.emit(turnResult('waiting'));
      await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
      const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
      expect(continuationId).toBeTypeOf('number');
      if (!omitStopTask) {
        fakeQuery.stopTask!.mockRejectedValueOnce(new Error('stop rejected'));
      }

      await expect(handle.requestGracefulStop?.()).rejects.toThrow(
        'could not confirm all background task stops',
      );

      expect(fakeQuery.interrupt).toHaveBeenCalledOnce();
      expect(fakeQuery.close).not.toHaveBeenCalled();
      expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');
      expect(handle.isTurnRunning?.()).toBe(true);
      expect(events.filter(isProductTerminal)).toHaveLength(0);

      stream.end();
      await handle.close().catch(() => undefined);
    },
  );

  it('graceful stop stays unconfirmed when a new wake task appears before interrupt ACK', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'ordinary foreground turn' });
    const interrupt = createDeferred<void>();
    fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
    const stop = handle.requestGracefulStop?.();
    await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'interrupt dispatched');

    stream.emit(taskStarted('task-late', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'late wake task observed');
    interrupt.resolve(undefined);

    await expect(stop).rejects.toThrow('could not confirm all background task stops');
    expect(fakeQuery.stopTask).not.toHaveBeenCalled();
    expect(fakeQuery.close).not.toHaveBeenCalled();
    expect(handle.listBackgroundTasks?.().map((task) => task.taskId)).toEqual(['task-late']);
    expect(handle.isTurnRunning?.()).toBe(true);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('concurrent Session graceful-stop requests share one continuation cancellation', async () => {
    const { handle, stream, fakeQuery } = await startSessionWithStream(undefined, {
      autoCollect: false,
    });
    const session = wrapInSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('spawn background work');
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(seen).length >= 1, 'Session observed wake task');
    stream.emit(turnResult('waiting'));
    await waitFor(
      () => seen.some((event) => event.type === 'done' && event.turnContinuationId !== undefined),
      'Session observed claimed parent done',
    );

    const interrupt = createDeferred<void>();
    fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
    const first = session.requestGracefulStop();
    const second = session.requestGracefulStop();
    await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'single interrupt dispatched');
    expect(fakeQuery.stopTask).toHaveBeenCalledTimes(1);
    interrupt.resolve(undefined);

    await expect(Promise.all([first, second])).resolves.toEqual([
      { status: 'requested', turnGeneration: 1 },
      { status: 'requested', turnGeneration: 1 },
    ]);
    await waitFor(() => session.isTurnRunning() === false, 'Session continuation settled');
    expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);
    expect(fakeQuery.stopTask).toHaveBeenCalledTimes(1);

    stream.end();
    await session.close().catch(() => undefined);
  });

  it('只给会触发 SDK 自动续 turn 的 wake 任务对应 done 附 continuation claim', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background bash' });
    stream.emit(taskStarted('task-bash', 'local_bash'));
    await waitFor(() => taskEvents(events).length >= 1, 'bash task observed');
    stream.emit(turnResult('bash continues without auto turn'));
    await waitFor(() => events.filter((event) => event.type === 'done').length >= 1, 'bash turn done');
    expect(events.filter((event) => event.type === 'done')[0]?.turnContinuationId).toBeUndefined();
    expect(handle.isTurnRunning?.()).toBe(false);

    await handle.send({ type: 'user', content: 'spawn background agent' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 2, 'agent task observed');

    stream.emit({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'task-agent',
      patch: { status: 'pending' },
    });
    await waitFor(() => taskEvents(events).length >= 3, 'agent patch observed');
    stream.emit(turnResult('waiting for agent'));
    await waitFor(() => events.filter((event) => event.type === 'done').length >= 2, 'agent turn done');
    const continuationId = events.filter((event) => event.type === 'done')[1]?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');
    const secondDoneIndex = events.findIndex(
      (event, index) => event.type === 'done' && index > events.findIndex((candidate) => candidate.type === 'done'),
    );
    const pairedStatus = [...events.slice(0, secondDoneIndex)]
      .reverse()
      .find((event) => event.type === 'status' && (event.data as { status?: unknown } | null)?.status === 'Done');
    expect(pairedStatus?.turnContinuationId).toBe(continuationId);
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');
    expect(handle.isTurnRunning?.()).toBe(true);

    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 4, 'agent completion observed');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');
    expect(handle.isTurnRunning?.()).toBe(true);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('父 turn done 后 wake task stopped 会发出 cancelled，而不是等待不存在的第二个 done', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');

    stream.emit(turnResult('waiting for background task'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');

    const changes: string[] = [];
    const off = handle.onTurnContinuationChange?.((id, state) => {
      if (id === continuationId) changes.push(state);
    });
    stream.emit(taskNotification('task-agent', 'stopped'));
    await waitFor(() => changes.includes('cancelled'), 'continuation cancellation observed');
    await waitFor(
      () => events.filter((event) => event.type === 'done').length >= 2,
      'synthetic cancellation done observed',
    );
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();
    expect(handle.isTurnRunning?.()).toBe(false);
    expect(changes).toContain('cancelled');
    const firstDoneIndex = events.findIndex((event) => event.type === 'done');
    const stoppedIndex = events.findIndex(
      (event) =>
        event.type === 'agent_task_update' &&
        (event.data as { status?: unknown } | null | undefined)?.status === 'stopped',
    );
    const cancellationDoneIndex = events.findIndex(
      (event) =>
        event.type === 'done' &&
        (event.data as { reason?: unknown } | null | undefined)?.reason ===
          'turn_continuation_cancelled',
    );
    expect(firstDoneIndex).toBeGreaterThanOrEqual(0);
    expect(stoppedIndex).toBeGreaterThan(firstDoneIndex);
    expect(cancellationDoneIndex).toBeGreaterThan(stoppedIndex);
    expect(events[cancellationDoneIndex]?.turnContinuationId).toBeUndefined();
    off?.();

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('多个 wake task 中只要一个 completed，另一个 stopped 仍保留 continuation', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn parallel background work' });
    stream.emit(taskStarted('task-agent-1', 'local_agent'));
    stream.emit(taskStarted('task-agent-2', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 2, 'parallel wake tasks observed');

    stream.emit(turnResult('waiting for parallel background tasks'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');

    const changes: string[] = [];
    const off = handle.onTurnContinuationChange?.((id, state) => {
      if (id === continuationId) changes.push(state);
    });
    stream.emit(taskNotification('task-agent-1', 'completed'));
    stream.emit(taskNotification('task-agent-2', 'stopped'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(changes).not.toContain('cancelled');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');
    off?.();

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('done 入队后 task completion 先到，boundary claim 仍保持 awaiting', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');
    const done = events.find((event) => event.type === 'done');
    const continuationId = done?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');

    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task completion observed');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('completed wake task 在用户 Stop 成功后显式取消 awaiting claim', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');

    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task completion observed');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');

    await handle.abort();
    expect(fakeQuery.stopTask).not.toHaveBeenCalled();
    expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === 'done' &&
            (event.data as { reason?: unknown } | null | undefined)?.reason ===
              'turn_continuation_cancelled',
        ),
      'user Stop cancellation boundary observed',
    );
    const completionIndex = events.findIndex(
      (event) =>
        event.type === 'agent_task_update' &&
        (event.data as { status?: unknown } | null | undefined)?.status === 'completed',
    );
    const cancellationDoneIndex = events.findIndex(
      (event) =>
        event.type === 'done' &&
        (event.data as { reason?: unknown } | null | undefined)?.reason ===
          'turn_continuation_cancelled',
    );
    expect(cancellationDoneIndex).toBeGreaterThan(completionIndex);
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('user Stop 取消 awaiting claim 后立即关闭旧 Query，并在下一次 send 使用 fresh Query', async () => {
    const { handle, stream, events, fakeQuery, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting for background task'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task completion observed');
    expect(handle.isTurnRunning?.()).toBe(true);

    await handle.abort();
    expect(fakeQuery.close).toHaveBeenCalledTimes(1);
    const closeCallsBeforeSend = fakeQuery.close.mock.calls.length;
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
    expect(events.find(isProductTerminal)?.data).toMatchObject({ replyInterrupted: true });
    await waitFor(() => handle.isTurnRunning?.() === false, 'synthetic terminal acknowledged');

    await handle.send({ type: 'user', content: 'fresh turn after cancellation' });
    expect(fakeQueries).toHaveLength(2);
    expect(closeCallsBeforeSend).toBe(1);
    expect(fakeQueries[1]?.close).not.toHaveBeenCalled();
    stream.emit(turnResult('fresh turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'fresh turn terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'fresh turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('立即关闭后旧 Query 的迟到 assistant/result 不会产生新事件或终态', async () => {
    const { handle, stream, streams, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting for background task'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task completion observed');

    await handle.abort();
    expect(fakeQuery.close).toHaveBeenCalledTimes(1);
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
    const eventCountAfterCancellation = events.length;

    streams[0]?.emit(assistantText('late old-query assistant'));
    streams[0]?.emit(turnResult('late old-query result'));
    streams[0]?.emit(taskProgress('task-agent'));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(events).toHaveLength(eventCountAfterCancellation);
    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(handle.beginTurnContinuationWait?.(1)).toBeNull();
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('interrupt ACK 前真实 continuation done 先到时不再追加 synthetic 终态', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');

    const stopTask = createDeferred<void>();
    const interrupt = createDeferred<void>();
    fakeQuery.stopTask!.mockImplementationOnce(() => stopTask.promise);
    fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
    const abortPromise = handle.abort();
    await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'interrupt dispatched');

    stream.emit(assistantText('real continuation wins'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');
    stream.emit(turnResult('real interrupted result'));
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'real product terminal observed');

    stopTask.resolve(undefined);
    interrupt.resolve(undefined);
    await abortPromise;
    await waitFor(() => handle.isTurnRunning?.() === false, 'real terminal acknowledged');

    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(
      events.filter(
        (event) =>
          event.type === 'done' &&
          (event.data as { reason?: unknown } | null | undefined)?.reason ===
            'turn_continuation_cancelled',
      ),
    ).toHaveLength(0);
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    await handle.send({ type: 'user', content: 'next turn after real terminal' });
    stream.emit(turnResult('next turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'next product terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'next turn settled');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it.each(['resolve', 'reject'] as const)(
    'interrupt pending 时 provider stopped 先收口，interrupt %s 后仍保持单终态并可继续发送',
    async (interruptOutcome) => {
      const { handle, stream, streams, events, fakeQuery, fakeQueries } =
        await startSessionWithStream();

      await handle.send({ type: 'user', content: 'spawn background work' });
      stream.emit(taskStarted('task-agent', 'local_agent'));
      await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
      stream.emit(turnResult('waiting'));
      await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
      const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
      expect(continuationId).toBeTypeOf('number');

      const interrupt = createDeferred<void>();
      fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
      const abortPromise = handle.abort();
      await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'interrupt dispatched');

      stream.emit(taskNotification('task-agent', 'stopped'));
      await waitFor(() => taskEvents(events).length >= 2, 'stopped notification observed');
      await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
      await waitFor(() => handle.isTurnRunning?.() === false, 'all-stopped claim settled');
      expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();
      expect(handle.listBackgroundTasks?.()).toEqual([]);

      const eventCountBeforeOldTail = events.length;
      streams[0]?.emit(assistantText('late old-query assistant'));
      streams[0]?.emit(turnResult('late old-query result'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events).toHaveLength(eventCountBeforeOldTail);
      expect(events.filter(isProductTerminal)).toHaveLength(1);

      if (interruptOutcome === 'resolve') {
        interrupt.resolve(undefined);
      } else {
        interrupt.reject(new Error('idle interrupt rejected'));
      }
      await abortPromise;
      expect(handle.isTurnRunning?.()).toBe(false);
      expect(events.filter(isProductTerminal)).toHaveLength(1);
      expect(handle.listBackgroundTasks?.()).toEqual([]);

      await handle.send({ type: 'user', content: 'next turn after stopped echo' });
      expect(fakeQueries).toHaveLength(2);
      stream.emit(assistantText('new-query output'));
      await waitFor(
        () => events.some((event) => event.type === 'text'),
        'replacement query output observed',
      );
      stream.emit(turnResult('replacement query complete'));
      await waitFor(() => events.filter(isProductTerminal).length === 2, 'replacement terminal observed');
      await waitFor(() => handle.isTurnRunning?.() === false, 'replacement turn settled');

      stream.end();
      await handle.close().catch(() => undefined);
    },
  );

  it.each([
    ['success', () => turnResult('late old-generation success')],
    ['is_error', interruptedTurnResult],
  ] as const)(
    '跨层 Session 丢弃 gen N 迟到的 %s result，不终结 gen N+1',
    async (_lateKind, lateResult) => {
      const { handle, stream, streams } = await startSessionWithStream(
        undefined,
        { autoCollect: false },
      );
      const session = wrapInSession(handle);
      const seen: AgentEvent[] = [];
      session.onEvent((event) => seen.push(event));

      const firstSend = await session.send('spawn background work', { turnAttemptToken: 101 });
      expect(firstSend).toEqual({ accepted: true });
      stream.emit(taskStarted('task-agent', 'local_agent'));
      await waitFor(() => taskEvents(seen).length >= 1, 'Session observed wake task');
      stream.emit(turnResult('waiting'));
      await waitFor(
        () => seen.some((event) => event.type === 'done' && event.turnContinuationId !== undefined),
        'Session observed claimed parent done',
      );
      expect(seen.filter(isProductTerminal)).toHaveLength(0);
      await expect(session.send('must remain blocked')).rejects.toThrow(/SESSION_RUNNING/);

      stream.emit(taskNotification('task-agent', 'completed'));
      await waitFor(() => taskEvents(seen).length >= 2, 'Session observed task completion');
      await session.abort();
      await waitFor(() => seen.filter(isProductTerminal).length === 1, 'Stop terminal observed');
      await waitFor(() => session.isTurnRunning() === false, 'generation N settled');
      expect(seen.filter(isProductTerminal)[0]?.turnAttemptToken).toBe(101);

      const secondSend = await session.send('start generation N+1', { turnAttemptToken: 202 });
      expect(secondSend).toEqual({ accepted: true });
      await waitFor(
        () =>
          seen.some(
            (event) =>
              event.type === 'status' &&
              event.turnAttemptToken === 202 &&
              (event.data as { isRunning?: unknown } | null | undefined)?.isRunning === true,
          ),
        'generation N+1 start status observed',
      );
      const eventCountBeforeLateResult = seen.length;
      streams[0]?.emit(lateResult());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(seen).toHaveLength(eventCountBeforeLateResult);
      expect(session.isTurnRunning()).toBe(true);

      stream.emit(assistantText('generation N+1 output'));
      await waitFor(
        () => seen.some((event) => event.type === 'text' && event.turnAttemptToken === 202),
        'generation N+1 assistant observed',
      );
      stream.emit(turnResult('generation N+1 complete'));
      await waitFor(() => seen.filter(isProductTerminal).length === 2, 'generation N+1 terminal observed');
      await waitFor(() => session.isTurnRunning() === false, 'generation N+1 settled');
      expect(seen.filter(isProductTerminal).map((event) => event.turnAttemptToken)).toEqual([
        101,
        202,
      ]);

      stream.end();
      await session.close().catch(() => undefined);
    },
  );

  it('旧 query 迟到 result 被隔离后，新 query 的 is_error result 仍正常收口', async () => {
    const { handle, stream, streams, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task completion observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'Stop terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'cancelled generation settled');

    const eventCountBeforeNewSend = events.length;
    await handle.send({ type: 'user', content: 'new failing turn' });
    await waitFor(
      () => events.length > eventCountBeforeNewSend,
      'new generation start status observed',
    );
    const eventCountBeforeOldTail = events.length;
    streams[0]?.emit(turnResult('late old result'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(eventCountBeforeOldTail);

    stream.emit(interruptedTurnResult());
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === 'error' &&
            (event.data as { isTerminal?: unknown } | null | undefined)?.isTerminal === true,
        ),
      'new generation terminal error observed',
    );
    await waitFor(() => handle.isTurnRunning?.() === false, 'new failing generation settled');
    expect(events.filter((event) => event.type === 'done').at(-1)?.turnContinuationId).toBeUndefined();

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('stopBackgroundTask RPC 在途时先收到 completion，成功回包仍能取消 claim', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');

    const stopTask = createDeferred<void>();
    fakeQuery.stopTask!.mockImplementationOnce(() => stopTask.promise);
    const stopPromise = handle.stopBackgroundTask!('task-agent');
    await waitFor(() => fakeQuery.stopTask!.mock.calls.length === 1, 'stopTask dispatched');

    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'completion raced ahead of RPC response');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');

    stopTask.resolve(undefined);
    await stopPromise;
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === 'done' &&
            (event.data as { reason?: unknown } | null | undefined)?.reason ===
              'turn_continuation_cancelled',
        ),
      'stopTask cancellation boundary observed',
    );
    expect(events.find(isProductTerminal)?.data).not.toHaveProperty('replyInterrupted');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('本代 Stop 后到达的 interrupted done 不会从残留 wake task 新建 claim', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');

    const stopTask = createDeferred<void>();
    const interrupt = createDeferred<void>();
    fakeQuery.stopTask!.mockImplementationOnce(() => stopTask.promise);
    fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
    const abortPromise = handle.abort();
    await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'interrupt dispatched');

    stream.emit(turnResult('interrupted turn'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'interrupted done observed');
    expect(events.find((event) => event.type === 'done')?.turnContinuationId).toBeUndefined();

    interrupt.resolve(undefined);
    stopTask.resolve(undefined);
    await abortPromise;
    await waitFor(() => handle.isTurnRunning?.() === false, 'interrupted turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it.each(
    (['completed', 'failed', 'stopped'] as const).flatMap((status) => [
      [status, 'task_started', (taskId: string) => taskStarted(taskId, 'local_agent')] as const,
      [status, 'task_progress', taskProgress] as const,
      [status, 'task_updated(pending)', taskUpdatedRunning] as const,
    ]),
  )('终态 %s 后迟到 %s 不会复活 wake task 或制造 claim', async (status, _lateType, lateEvent) => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    stream.emit(taskNotification('task-agent', status));
    await waitFor(() => taskEvents(events).length >= 2, 'task terminal observed');

    stream.emit(lateEvent('task-agent'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(taskEvents(events)).toHaveLength(2);
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    stream.emit(turnResult('foreground finished'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');
    expect(events.find((event) => event.type === 'done')?.turnContinuationId).toBeUndefined();
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('terminal latch 只压同 task，其他 running wake task 仍正常进入 claim', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn two background tasks' });
    stream.emit(taskStarted('task-a', 'local_agent'));
    stream.emit(taskStarted('task-b', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 2, 'parallel tasks observed');

    stream.emit(taskNotification('task-a', 'completed'));
    await waitFor(() => taskEvents(events).length >= 3, 'task a completed');
    stream.emit(taskProgress('task-a'));
    stream.emit(taskUpdatedRunning('task-a'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(taskEvents(events)).toHaveLength(3);
    expect(handle.listBackgroundTasks?.().map((task) => task.taskId)).toEqual(['task-b']);

    stream.emit(turnResult('task b is still running'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');

    stream.emit(taskNotification('task-b', 'stopped'));
    await waitFor(() => handle.isTurnRunning?.() === false, 'task b cancellation settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('四个并行 Agent 的相邻终态通知合并为一段 continuation', async () => {
    const { handle, stream, events } = await startSessionWithStream();
    const taskIds = ['task-1', 'task-2', 'task-3', 'task-4'];

    await handle.send({ type: 'user', content: 'spawn four background agents' });
    for (const taskId of taskIds) stream.emit(taskStarted(taskId, 'local_agent'));
    await waitFor(() => taskEvents(events).length >= taskIds.length, 'parallel tasks observed');
    stream.emit(turnResult('waiting for parallel tasks'));
    await waitFor(() => events.filter((event) => event.type === 'done').length >= 1, 'foreground done observed');

    stream.emit(taskNotification('task-1', 'completed'));
    stream.emit(taskNotification('task-2', 'failed'));
    stream.emit(taskNotification('task-3', 'completed'));
    stream.emit(taskNotification('task-4', 'failed'));
    await waitFor(
      () => taskEvents(events).length >= taskIds.length * 2,
      'adjacent task completions observed',
    );

    stream.emit(assistantText('all merged results'));
    stream.emit(turnResult(''));
    await waitFor(
      () => events.filter((event) => event.type === 'done').length >= 2,
      'single merged continuation done observed',
    );

    const doneEvents = events.filter((event) => event.type === 'done');
    expect(doneEvents).toHaveLength(2);
    expect(doneEvents.at(-1)?.turnContinuationId).toBeUndefined();
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('子 Agent 的 sidechain assistant 不会提前激活父 continuation 并制造第二个 claim', async () => {
    const { handle, stream } = await startSessionWithStream(
      undefined,
      { autoCollect: false },
    );
    const session = wrapInSession(handle);
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('spawn one background agent', { turnAttemptToken: 201 });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(seen).length >= 1, 'background agent observed');
    stream.emit(turnResult('background agent still running'));
    await waitFor(
      () => seen.some((event) => event.type === 'done' && event.turnContinuationId !== undefined),
      'parent continuation boundary observed',
    );
    const firstClaimId = seen.find((event) => event.type === 'done')?.turnContinuationId;
    expect(firstClaimId).toBeTypeOf('number');
    expect(handle.beginTurnContinuationWait?.(firstClaimId)).toBe('awaiting');

    stream.emit({
      type: 'stream_event',
      parent_tool_use_id: 'toolu-background-agent',
      event: {
        type: 'message_start',
        message: { model: 'claude-haiku-4-5', usage: { input_tokens: 0 } },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handle.beginTurnContinuationWait?.(firstClaimId)).toBe('awaiting');

    stream.emit(assistantText('subagent is invoking Bash', 'toolu-background-agent'));
    await waitFor(
      () => seen.some((event) => event.type === 'text'),
      'sidechain assistant output observed',
    );
    expect(handle.beginTurnContinuationWait?.(firstClaimId)).toBe('awaiting');

    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(seen).length >= 2, 'completion notification observed');
    expect(handle.beginTurnContinuationWait?.(firstClaimId)).toBe('awaiting');

    stream.emit(assistantText('E2E_TOP_DONE'));
    stream.emit(turnResult('E2E_TOP_DONE'));
    await waitFor(() => seen.filter(isProductTerminal).length === 1, 'product turn settled');

    const doneEvents = seen.filter((event) => event.type === 'done');
    expect(doneEvents).toHaveLength(2);
    expect(doneEvents[1]?.turnContinuationId).toBeUndefined();
    expect(handle.beginTurnContinuationWait?.(firstClaimId)).toBeNull();
    expect(session.isTurnRunning()).toBe(false);

    stream.end();
    await session.close().catch(() => undefined);
  });

  it('合并 continuation 只把仍 running 的任务带入下一 claim', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn three background agents' });
    for (const taskId of ['task-a', 'task-b', 'task-c']) {
      stream.emit(taskStarted(taskId, 'local_agent'));
    }
    await waitFor(() => taskEvents(events).length >= 3, 'parallel tasks observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.filter((event) => event.type === 'done').length >= 1, 'parent done observed');

    stream.emit(taskNotification('task-a', 'completed'));
    stream.emit(taskNotification('task-b', 'failed'));
    await waitFor(() => taskEvents(events).length >= 5, 'merged terminal notifications observed');
    stream.emit(assistantText('merged a and b'));
    stream.emit(turnResult(''));
    await waitFor(
      () => events.filter((event) => event.type === 'done').length >= 2,
      'merged continuation done observed',
    );

    const nextClaimId = events.filter((event) => event.type === 'done').at(-1)?.turnContinuationId;
    expect(nextClaimId).toBeTypeOf('number');
    expect(handle.beginTurnContinuationWait?.(nextClaimId)).toBe('awaiting');

    stream.emit(taskNotification('task-c', 'stopped'));
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === 'done' &&
            (event.data as { reason?: unknown } | null | undefined)?.reason ===
              'turn_continuation_cancelled',
        ),
      'remaining running task cancellation observed',
    );
    expect(handle.beginTurnContinuationWait?.(nextClaimId)).toBeNull();
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('remote detach 显式丢弃 awaiting claim', async () => {
    const { handle, stream, fakeQuery, events, collected } = await startRemoteSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn remote background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'remote wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'remote foreground done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');

    await handle.detach?.();
    expect(fakeQuery.detach).toHaveBeenCalledTimes(1);
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await collected;
  });

  it('remote detach 在 claim boundary 未 ACK 时也立即释放旧 continuation id', async () => {
    const { handle, stream, fakeQuery } = await startRemoteSessionWithStream({
      autoCollect: false,
    });
    const { iterator, nextMatching, seen } = createEventReader(handle);

    await handle.send({ type: 'user', content: 'spawn remote background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await nextMatching((event) => event.type === 'agent_task_update');
    stream.emit(turnResult('waiting'));
    const parentDone = await nextMatching((event) => event.type === 'done');
    expect(parentDone.turnContinuationId).toBeTypeOf('number');
    expect(handle.beginTurnContinuationWait?.(parentDone.turnContinuationId)).toBe('awaiting');

    await handle.detach?.();
    expect(fakeQuery.detach).toHaveBeenCalledTimes(1);
    expect(handle.beginTurnContinuationWait?.(parentDone.turnContinuationId)).toBeNull();
    expect(handle.isTurnRunning?.()).toBe(false);
    expect(seen.filter(isProductTerminal)).toHaveLength(0);

    stream.end();
    await iterator.return?.();
  });

  it('result-only 自动续 turn 会把旧 claim 标成 active，并由第二个 done 正常收口', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.filter((event) => event.type === 'done').length >= 1, 'foreground done observed');
    const firstDone = events.find((event) => event.type === 'done');
    const continuationId = firstDone?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');

    const changes: string[] = [];
    const off = handle.onTurnContinuationChange?.((id, state) => {
      if (id === continuationId) changes.push(state);
    });

    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task completion observed');
    stream.emit(turnResult(''));
    await waitFor(
      () => events.filter((event) => event.type === 'done').length >= 2,
      'result-only continuation done observed',
    );

    expect(changes).toContain('active');
    const doneEvents = events.filter((event) => event.type === 'done');
    expect(doneEvents[1]?.turnContinuationId).toBeUndefined();
    expect(handle.isTurnRunning?.()).toBe(false);
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();
    off?.();

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('active continuation 的最终 done 入队失败时回滚 terminal busy 计数', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.filter((event) => event.type === 'done').length >= 1, 'foreground done observed');

    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task completion observed');
    asyncQueueMock.rejectNextDone = true;
    stream.emit(turnResult(''));

    await waitFor(() => handle.isTurnRunning?.() === false, 'rejected final done counter rolled back');
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('claim-bearing parent done 入队失败时回滚 claim 的两条 boundary 账', async () => {
    const { handle, stream } = await startSessionWithStream(undefined, { autoCollect: false });
    const { iterator, nextMatching } = createEventReader(handle);

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await nextMatching((event) => event.type === 'agent_task_update');

    asyncQueueMock.rejectNextDone = true;
    stream.emit(turnResult('waiting'));
    const pairedStatus = await nextMatching(
      (event) =>
        event.type === 'status' &&
        event.turnContinuationId !== undefined &&
        (event.data as { isRunning?: unknown } | null | undefined)?.isRunning === false,
    );
    const continuationId = pairedStatus.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');
    expect(handle.isTurnRunning?.()).toBe(false);

    const drain = iterator.next();
    await waitFor(
      () => handle.beginTurnContinuationWait?.(continuationId) === null,
      'accepted paired status claim ledger acknowledged',
    );
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await drain;
    await handle.close().catch(() => undefined);
  });

  it.each(['completed', 'failed'] as const)(
    'active continuation 期间另一 wake task %s 会让当前 done 继续携带新 claim',
    async (status) => {
      const { handle, stream, events } = await startSessionWithStream();

      await handle.send({ type: 'user', content: 'spawn parallel background work' });
      stream.emit(taskStarted('task-agent-1', 'local_agent'));
      stream.emit(taskStarted('task-agent-2', 'local_agent'));
      await waitFor(() => taskEvents(events).length >= 2, 'parallel wake tasks observed');

      stream.emit(turnResult('waiting for parallel tasks'));
      await waitFor(
        () => events.filter((event) => event.type === 'done').length >= 1,
        'foreground done observed',
      );
      const firstContinuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
      expect(firstContinuationId).toBeTypeOf('number');

      stream.emit(taskNotification('task-agent-1', 'completed'));
      await waitFor(() => taskEvents(events).length >= 3, 'first task completion observed');
      stream.emit(assistantText('first continuation is active'));
      await waitFor(
        () => events.some((event) => event.type === 'text'),
        'first continuation assistant activity observed',
      );

      stream.emit(taskNotification('task-agent-2', status));
      await waitFor(() => taskEvents(events).length >= 4, 'second task terminal observed');
      stream.emit(turnResult('first continuation result'));
      await waitFor(
        () => events.filter((event) => event.type === 'done').length >= 2,
        'first continuation done observed',
      );

      const doneEvents = events.filter((event) => event.type === 'done');
      const secondContinuationId = doneEvents[1]?.turnContinuationId;
      expect(secondContinuationId).toBeTypeOf('number');
      expect(secondContinuationId).not.toBe(firstContinuationId);
      expect(handle.beginTurnContinuationWait?.(secondContinuationId)).toBe('awaiting');
      expect(handle.isTurnRunning?.()).toBe(true);

      stream.emit(assistantText('second continuation is active'));
      stream.emit(turnResult('second continuation result'));
      await waitFor(
        () => events.filter((event) => event.type === 'done').length >= 3,
        'second continuation done observed',
      );
      expect(events.filter((event) => event.type === 'done')[2]?.turnContinuationId).toBeUndefined();
      expect(handle.isTurnRunning?.()).toBe(false);

      stream.end();
      await handle.close().catch(() => undefined);
    },
  );

  it('active continuation 期间另一 wake task stopped 不会制造后续 claim', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn parallel background work' });
    stream.emit(taskStarted('task-agent-1', 'local_agent'));
    stream.emit(taskStarted('task-agent-2', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 2, 'parallel wake tasks observed');
    stream.emit(turnResult('waiting for parallel tasks'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');

    stream.emit(taskNotification('task-agent-1', 'completed'));
    await waitFor(() => taskEvents(events).length >= 3, 'first task completion observed');
    stream.emit(assistantText('continuation is active'));
    await waitFor(() => events.some((event) => event.type === 'text'), 'continuation activity observed');
    stream.emit(taskNotification('task-agent-2', 'stopped'));
    await waitFor(() => taskEvents(events).length >= 4, 'second task stopped observed');
    stream.emit(turnResult('continuation result'));
    await waitFor(
      () => events.filter((event) => event.type === 'done').length >= 2,
      'continuation done observed',
    );

    expect(events.filter((event) => event.type === 'done')[1]?.turnContinuationId).toBeUndefined();
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('stops running wake tasks (local_agent / local_workflow) and still interrupts; bash tasks are spared', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    stream.emit(taskStarted('task-wf', 'local_workflow'));
    stream.emit(taskStarted('task-bash', 'local_bash'));
    await waitFor(() => taskEvents(events).length >= 3, 'task_started events observed');

    await handle.abort();

    const stoppedIds = fakeQuery.stopTask!.mock.calls.map((c) => c[0]).sort();
    expect(stoppedIds).toEqual(['task-agent', 'task-wf']);
    expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('Stop ACK retires wake tasks without a stopped echo, so the next ordinary done stays unclaimed', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');

    await handle.abort();
    expect(fakeQuery.stopTask).toHaveBeenCalledWith('task-agent');
    expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    stream.emit(interruptedTurnResult());
    await waitFor(() => handle.isTurnRunning?.() === false, 'stopped foreground turn settled');

    await handle.send({ type: 'user', content: 'ordinary next turn' });
    stream.emit(turnResult('ordinary turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'ordinary terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'ordinary turn settled');
    expect(events.filter((event) => event.type === 'done').at(-1)?.turnContinuationId).toBeUndefined();
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('does not stop tasks that already reached a terminal status', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-1', 'local_agent'));
    stream.emit(taskNotification('task-1', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task terminal event observed');

    await handle.abort();

    expect(fakeQuery.stopTask).not.toHaveBeenCalled();
    expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('keeps an ordinary foreground Stop interrupt-only when no wake task was running', async () => {
    const { handle, stream, events, fakeQuery, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'ordinary foreground turn' });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await handle.abort();
    const limits = timers.mock.results.filter((_, index) => timers.mock.calls[index]![1] === 5_000);
    timers.mockRestore();
    expect(limits.map(({ value }) => (value as NodeJS.Timeout).hasRef())).toEqual([false]);

    expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);
    expect(fakeQuery.close).not.toHaveBeenCalled();
    expect(fakeQueries).toHaveLength(1);

    stream.emit(interruptedTurnResult());
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'ordinary stopped terminal observed');
    expect(events.find(isProductTerminal)?.data).toMatchObject({ replyInterrupted: true });
    await waitFor(() => handle.isTurnRunning?.() === false, 'ordinary stopped turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('keeps a reply that finished before Stop took effect', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'ordinary foreground turn' });
    await handle.abort();
    stream.emit(turnResult('finished reply'));
    await waitFor(() => events.some(isProductTerminal), 'finished terminal observed');

    expect(events.find(isProductTerminal)?.data).toMatchObject({ result: 'finished reply' });
    expect(events.find(isProductTerminal)?.data).not.toHaveProperty('replyInterrupted');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('keeps the wake latch across task_updated patches that omit task_type', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-1', 'local_agent'));
    stream.emit({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'task-1',
      patch: { status: 'pending' },
    });
    await waitFor(() => taskEvents(events).length >= 2, 'patch event observed');

    await handle.abort();

    expect(fakeQuery.stopTask!.mock.calls.map((c) => c[0])).toEqual(['task-1']);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('Stop closes a foreground Query when a wake stop is unconfirmed', async () => {
    const { handle, stream, events, fakeQuery, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'foreground turn with wake task' });
    stream.emit(taskStarted('task-unconfirmed', 'local_agent'));
    stream.emit(taskStarted('task-bash', 'local_bash'));
    await waitFor(() => taskEvents(events).length >= 2, 'wake and bash tasks observed');

    fakeQuery.stopTask!.mockRejectedValueOnce(new Error('remote stop rejected'));
    await handle.abort();

    expect(fakeQuery.close).toHaveBeenCalledTimes(1);
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic foreground terminal observed');
    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(handle.isTurnRunning?.()).toBe(false);
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    const eventCountAfterStop = events.length;
    stream.emit(assistantText('late old-query assistant'));
    stream.emit(turnResult('late old-query result'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(eventCountAfterStop);
    expect(events.filter(isProductTerminal)).toHaveLength(1);

    await handle.send({ type: 'user', content: 'fresh turn after query close' });
    expect(fakeQueries).toHaveLength(2);
    stream.emit(turnResult('fresh turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'fresh terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'fresh turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('Stop closes a foreground Query even after every wake stopTask succeeds', async () => {
    const { handle, stream, events, fakeQuery, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'foreground turn with wake task' });
    stream.emit(taskStarted('task-stopped', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');

    await handle.abort();

    expect(fakeQuery.stopTask).toHaveBeenCalledWith('task-stopped');
    expect(fakeQuery.close).toHaveBeenCalledTimes(1);
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic foreground terminal observed');

    const eventCountAfterStop = events.length;
    stream.emit(assistantText('late automatic continuation'));
    stream.emit(turnResult('late automatic result'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(eventCountAfterStop);

    await handle.send({ type: 'user', content: 'fresh turn after successful wake stop' });
    expect(fakeQueries).toHaveLength(2);
    stream.emit(turnResult('fresh turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'fresh terminal observed');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('successful wake Stop closes a mixed wake + local_bash Query before rebuild', async () => {
    const { handle, stream, streams, events, fakeQuery, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'foreground with wake and dev server' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    stream.emit(taskStarted('task-bash', 'local_bash'));
    await waitFor(() => taskEvents(events).length >= 2, 'wake and bash tasks observed');

    await handle.abort();

    expect(fakeQuery.stopTask).toHaveBeenCalledWith('task-agent');
    expect(fakeQuery.stopTask).not.toHaveBeenCalledWith('task-bash');
    expect(fakeQuery.close).toHaveBeenCalledTimes(1);
    expect(fakeQueries).toHaveLength(1);
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'single Stop terminal observed');
    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(handle.isTurnRunning?.()).toBe(false);

    await handle.send({ type: 'user', content: 'rebuild after mixed Stop' });
    expect(fakeQueries).toHaveLength(2);

    streams[0]?.emit(interruptedTurnResult());
    streams[0]?.emit(taskNotification('task-bash', 'completed'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    stream.emit(turnResult('rebuilt Query turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'rebuilt Query terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'rebuilt Query turn settled');
    expect(fakeQueries).toHaveLength(2);
    expect(fakeQuery.close).toHaveBeenCalledTimes(1);
    expect(handle.listBackgroundTasks?.()).toEqual([]);
  });

  it('fresh Query does not inherit a thinking-only marker from the aborted turn', async () => {
    const { handle, stream, events, fakeQuery, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'turn that will abort before result' });
    stream.emit({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'still working', signature: 'sig-stale' }],
      },
    });
    stream.emit(taskStarted('task-unconfirmed', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');

    fakeQuery.stopTask!.mockRejectedValueOnce(new Error('remote stop rejected'));
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic foreground terminal observed');

    await handle.send({ type: 'user', content: 'fresh result-only turn' });
    expect(fakeQueries).toHaveLength(2);
    stream.emit(turnResult(''));
    await waitFor(() => events.filter((event) => event.type === 'done').length >= 2, 'fresh done observed');

    const freshDone = events.filter((event) => event.type === 'done').at(-1);
    expect((freshDone?.data as { silentStop?: boolean } | undefined)?.silentStop).toBeUndefined();

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('Stop rebuild waits for an in-flight remote Query close before creating the replacement', async () => {
    const { handle, stream, events, fakeQuery, fakeQueries } = await startSessionWithStream();
    const closeDeferred = createDeferred<void>();

    await handle.send({ type: 'user', content: 'foreground turn with remote wake task' });
    stream.emit(taskStarted('task-unconfirmed', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    fakeQuery.stopTask!.mockRejectedValueOnce(new Error('remote stop rejected'));
    fakeQuery.close.mockImplementationOnce(() => closeDeferred.promise);

    await handle.abort();
    expect(fakeQuery.close).toHaveBeenCalledTimes(1);

    const sendPromise = handle.send({ type: 'user', content: 'send after remote close' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fakeQueries).toHaveLength(1);

    closeDeferred.resolve(undefined);
    await sendPromise;
    expect(fakeQueries).toHaveLength(2);
    stream.emit(turnResult('replacement turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'replacement terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'replacement turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('Stop rebuild proceeds when the retired remote Query close rejects', async () => {
    const { handle, stream, events, fakeQuery, fakeQueries } = await startSessionWithStream();
    const closeDeferred = createDeferred<void>();

    await handle.send({ type: 'user', content: 'foreground turn with rejected close' });
    stream.emit(taskStarted('task-unconfirmed', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    fakeQuery.stopTask!.mockRejectedValueOnce(new Error('remote stop rejected'));
    fakeQuery.close.mockImplementationOnce(() => closeDeferred.promise);

    await handle.abort();
    const sendPromise = handle.send({ type: 'user', content: 'send after rejected close' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fakeQueries).toHaveLength(1);

    closeDeferred.reject(new Error('remote close rejected'));
    await sendPromise;
    expect(fakeQueries).toHaveLength(2);
    stream.emit(turnResult('replacement after rejected close'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'replacement terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'replacement turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('Stop closes when a rejected stop is followed by completed notification before interrupt ACK', async () => {
    const { handle, stream, events, fakeQuery, fakeQueries } = await startSessionWithStream();
    const interrupt = createDeferred<void>();

    await handle.send({ type: 'user', content: 'foreground turn with racing completion' });
    stream.emit(taskStarted('task-completed-during-stop', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    fakeQuery.stopTask!.mockRejectedValueOnce(new Error('task already completed remotely'));
    fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);

    const abortPromise = handle.abort();
    await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'interrupt dispatched');
    stream.emit(taskNotification('task-completed-during-stop', 'completed'));
    await waitFor(
      () => taskEvents(events).some((event) =>
        (event.data as { taskId?: unknown; status?: unknown } | null | undefined)?.taskId === 'task-completed-during-stop' &&
        (event.data as { status?: unknown } | null | undefined)?.status === 'completed',
      ),
      'completed notification observed before interrupt ACK',
    );
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    interrupt.resolve(undefined);
    await abortPromise;
    expect(fakeQuery.close).toHaveBeenCalledTimes(1);
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(handle.isTurnRunning?.()).toBe(false);

    await handle.send({ type: 'user', content: 'fresh turn after rejected stop' });
    expect(fakeQueries).toHaveLength(2);
    stream.emit(turnResult('fresh turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'fresh terminal observed');
    expect(events.filter(isProductTerminal)).toHaveLength(2);
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('natural foreground result before Stop ACK is not duplicated when the Query closes', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'natural result races Stop' });
    stream.emit(taskStarted('task-unconfirmed', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');

    fakeQuery.stopTask!.mockRejectedValueOnce(new Error('remote stop rejected'));
    const interrupt = createDeferred<void>();
    fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
    const abortPromise = handle.abort();
    await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'interrupt dispatched');

    stream.emit(turnResult('natural completion'));
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'natural terminal observed');
    interrupt.resolve(undefined);
    await abortPromise;

    expect(fakeQuery.close).toHaveBeenCalledTimes(1);
    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('exposes the SDK output file of running background tasks and drops it on terminal', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'run a background command' });
    stream.emit({
      ...taskStarted('bash-1', 'local_bash'),
      output_file: '/tmp/claude-501/project/session/tasks/bash-1.output',
    });
    await waitFor(() => taskEvents(events).length >= 1, 'task_started observed');
    stream.emit(taskUpdatedRunning('bash-1'));
    await waitFor(() => taskEvents(events).length >= 2, 'task_updated observed');
    expect(handle.listBackgroundTasks?.()).toEqual([
      expect.objectContaining({
        taskId: 'bash-1',
        taskType: 'local_bash',
        outputFile: '/tmp/claude-501/project/session/tasks/bash-1.output',
      }),
    ]);

    stream.emit(taskNotification('bash-1', 'completed'));
    await waitFor(() => (handle.listBackgroundTasks?.() ?? []).length === 0, 'terminal task removed');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('labels a background command as work or service from the Bash call that launched it', async () => {
    const { handle, stream, events } = await startSessionWithStream();
    const bashToolUse = (taskId: string, command: string): Record<string, unknown> => ({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: `tu-${taskId}`, name: 'Bash', input: { command, run_in_background: true } },
        ],
      },
    });

    await handle.send({ type: 'user', content: 'run the tests and start the preview' });
    stream.emit(bashToolUse('bash-tests', 'pnpm test:unit:related'));
    stream.emit(taskStarted('bash-tests', 'local_bash'));
    stream.emit(bashToolUse('bash-server', 'cd apps/web && pnpm dev'));
    stream.emit(taskStarted('bash-server', 'local_bash'));
    stream.emit(taskStarted('bash-unknown', 'local_bash'));
    await waitFor(() => taskEvents(events).length >= 3, 'task_started observed');

    const kindByTask = (list: Array<{ taskId: string; backgroundCommandKind?: string }>) =>
      Object.fromEntries(list.map((task) => [task.taskId, task.backgroundCommandKind]));
    const expected = { 'bash-tests': 'work', 'bash-server': 'service', 'bash-unknown': undefined };
    expect(kindByTask(handle.listBackgroundTasks?.() ?? [])).toEqual(expected);
    expect(
      kindByTask(taskEvents(events).map((event) => event.data as { taskId: string; backgroundCommandKind?: string })),
    ).toEqual(expected);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('rewind commit closes the Query and drops its background commands from the snapshot', async () => {
    const { handle, stream, events, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'run the tests in the background' });
    stream.emit(taskStarted('bash-1', 'local_bash'));
    await waitFor(() => taskEvents(events).length >= 1, 'task_started observed');
    stream.emit(turnResult('tests started'));
    await waitFor(() => handle.isTurnRunning?.() === false, 'turn settled');
    expect(handle.listBackgroundTasks?.()).toHaveLength(1);

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    expect(fakeQueries[0]?.close).toHaveBeenCalledTimes(1);
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('stopTask rejection does not leak an awaiting claim after interrupt succeeds', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-1', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'task_started observed');
    stream.emit(turnResult('waiting for task'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');

    fakeQuery.stopTask!.mockRejectedValueOnce(new Error('task already finished'));
    await expect(handle.abort()).resolves.toBeUndefined();
    expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 20));
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === 'done' &&
            (event.data as { reason?: unknown } | null | undefined)?.reason ===
              'turn_continuation_cancelled',
        ),
      'interrupt-authoritative cancellation observed',
    );
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBeNull();
    expect(handle.isTurnRunning?.()).toBe(false);

    const eventCountAfterCancellation = events.length;
    stream.emit(taskStarted('task-late', 'local_agent'));
    stream.emit({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'late assistant output' }] },
    });
    stream.emit({
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: { model: 'claude-opus-4-6', usage: { input_tokens: 0 } },
      },
    });
    stream.emit(turnResult('late interrupted result'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(eventCountAfterCancellation);
    expect(handle.listBackgroundTasks?.()).toEqual([]);
    expect(handle.isTurnRunning?.()).toBe(false);

    await handle.send({ type: 'user', content: 'start a new turn' });
    expect(handle.isTurnRunning?.()).toBe(true);
    stream.emit(turnResult('new turn finished'));
    await waitFor(
      () => events.filter((event) => event.type === 'done').length >= 3,
      'new explicit turn completed',
    );
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('Stop 成功后关闭 Query，stopTask 失败任务不再留在本地表', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn parallel background work' });
    stream.emit(taskStarted('task-success', 'local_agent'));
    stream.emit(taskStarted('task-failed', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 2, 'parallel wake tasks observed');

    const successfulStop = createDeferred<void>();
    const failedStop = createDeferred<void>();
    fakeQuery.stopTask!.mockImplementation((taskId: string) =>
      taskId === 'task-success' ? successfulStop.promise : failedStop.promise,
    );
    const abortPromise = handle.abort();
    await waitFor(() => fakeQuery.stopTask!.mock.calls.length === 2, 'both stopTask RPCs dispatched');
    expect(handle.listBackgroundTasks?.().map((task) => task.taskId).sort()).toEqual([
      'task-failed',
      'task-success',
    ]);

    successfulStop.resolve(undefined);
    failedStop.reject(new Error('task still running remotely'));
    await abortPromise;

    expect(handle.listBackgroundTasks?.()).toEqual([]);

    stream.emit(interruptedTurnResult());
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'stopped foreground terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'stopped foreground turn settled');

    stream.emit(taskNotification('task-failed', 'completed'));
    await waitFor(
      () => taskEvents(events).some((event) =>
        (event.data as { taskId?: unknown; status?: unknown } | null | undefined)?.taskId === 'task-failed' &&
        (event.data as { status?: unknown } | null | undefined)?.status === 'completed',
      ),
      'failed stop task completion observed',
    );
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    await handle.send({ type: 'user', content: 'ordinary next turn' });
    stream.emit(turnResult('ordinary turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'ordinary terminal observed');
    expect(events.filter((event) => event.type === 'done').at(-1)?.turnContinuationId).toBeUndefined();
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('stopTask reject 后关闭 Query，合成终态并封住迟到续跑', async () => {
    const { handle, stream, events, fakeQuery, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-unconfirmed', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');

    fakeQuery.stopTask!.mockRejectedValueOnce(new Error('remote stop rejected'));
    await handle.abort();
    stream.emit(turnResult('natural completion raced with stop'));
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'foreground stop terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'foreground stop settled');

    stream.emit(taskNotification('task-unconfirmed', 'completed'));
    await waitFor(
      () => taskEvents(events).some((event) =>
        (event.data as { taskId?: unknown; status?: unknown } | null | undefined)?.taskId === 'task-unconfirmed' &&
        (event.data as { status?: unknown } | null | undefined)?.status === 'completed',
      ),
      'unconfirmed task completion observed',
    );
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    const eventCountBeforeLateTail = events.length;
    stream.emit(assistantText('late untracked continuation'));
    stream.emit(turnResult('late untracked result'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(eventCountBeforeLateTail);
    expect(handle.isTurnRunning?.()).toBe(false);

    await handle.send({ type: 'user', content: 'fresh turn after fenced continuation' });
    expect(fakeQueries).toHaveLength(2);
    stream.emit(turnResult('fresh turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'fresh turn terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'fresh turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('老 daemon 无 stopTask 时关闭 Query 并在下一 send 换代', async () => {
    const { handle, stream, events, fakeQueries } = await startSessionWithStream({ omitStopTask: true });

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-legacy', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'legacy wake task observed');

    await handle.abort();
    expect(fakeQueries[0]?.close).toHaveBeenCalledTimes(1);
    stream.emit(interruptedTurnResult());
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'legacy stop terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'legacy stop settled');

    stream.emit(taskNotification('task-legacy', 'completed'));
    await waitFor(
      () => taskEvents(events).some((event) =>
        (event.data as { taskId?: unknown; status?: unknown } | null | undefined)?.taskId === 'task-legacy' &&
        (event.data as { status?: unknown } | null | undefined)?.status === 'completed',
      ),
      'legacy task completion observed',
    );
    expect(handle.listBackgroundTasks?.()).toEqual([]);

    const eventCountBeforeLateTail = events.length;
    stream.emit(assistantText('late legacy continuation'));
    stream.emit(turnResult('late legacy result'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(eventCountBeforeLateTail);
    expect(handle.isTurnRunning?.()).toBe(false);

    await handle.send({ type: 'user', content: 'fresh turn after legacy fence' });
    expect(fakeQueries).toHaveLength(2);
    stream.emit(turnResult('fresh legacy turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'fresh legacy terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'fresh legacy turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('stopTask 成功但 interrupt 失败时不伪造 continuation 收口', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-1', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'task_started observed');
    stream.emit(turnResult('waiting for task'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');
    const productTerminalCountBeforeAbort = events.filter(isProductTerminal).length;
    const unclaimedIdleStatusCountBeforeAbort = events.filter(
      (event) =>
        event.type === 'status' &&
        event.turnContinuationId === undefined &&
        (event.data as { isRunning?: unknown } | null | undefined)?.isRunning === false,
    ).length;

    fakeQuery.interrupt.mockRejectedValueOnce(new Error('interrupt failed'));
    await expect(handle.abort()).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(handle.wasStopRejected?.()).toBe(true);
    expect(fakeQuery.stopTask).toHaveBeenCalledTimes(1);
    expect(handle.beginTurnContinuationWait?.(continuationId)).toBe('awaiting');
    expect(handle.isTurnRunning?.()).toBe(true);
    expect(events.filter(isProductTerminal)).toHaveLength(productTerminalCountBeforeAbort);
    expect(
      events.filter(
        (event) =>
          event.type === 'status' &&
          event.turnContinuationId === undefined &&
          (event.data as { isRunning?: unknown } | null | undefined)?.isRunning === false,
      ),
    ).toHaveLength(unclaimedIdleStatusCountBeforeAbort);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('stopBackgroundTask stops a single running task (including local_bash) without interrupting the turn', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-bash', 'local_bash'));
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 2, 'task_started events observed');

    await handle.stopBackgroundTask!('task-bash');

    expect(fakeQuery.stopTask!.mock.calls.map((c) => c[0])).toEqual(['task-bash']);
    expect(fakeQuery.interrupt).not.toHaveBeenCalled();

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('stopBackgroundTask success closes an awaiting continuation without a task notification', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'task_started observed');
    stream.emit(turnResult('waiting for task'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done observed');
    const continuationId = events.find((event) => event.type === 'done')?.turnContinuationId;
    expect(continuationId).toBeTypeOf('number');

    await handle.stopBackgroundTask!('task-agent');
    expect(fakeQuery.stopTask!.mock.calls.map((call) => call[0])).toEqual(['task-agent']);
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === 'done' &&
            (event.data as { reason?: unknown } | null | undefined)?.reason ===
              'turn_continuation_cancelled',
        ),
      'synthetic cancellation done observed',
    );
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.emit(taskNotification('task-agent', 'stopped'));
    await waitFor(() => taskEvents(events).length >= 2, 'late stopped notification observed');
    expect(
      events.filter(
        (event) =>
          event.type === 'done' &&
          (event.data as { reason?: unknown } | null | undefined)?.reason ===
            'turn_continuation_cancelled',
      ),
    ).toHaveLength(1);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('keeps the handle busy until the synthetic cancellation done is consumed', async () => {
    const { handle, stream } = await startSessionWithStream(undefined, { autoCollect: false });
    const iterator = handle.events()[Symbol.asyncIterator]();
    const nextMatching = async (predicate: (event: AgentEvent) => boolean): Promise<AgentEvent> => {
      for (;;) {
        const result = await iterator.next();
        if (result.done) throw new Error('event stream ended before the expected event');
        if (predicate(result.value)) return result.value;
      }
    };

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await nextMatching(
      (event) =>
        event.type === 'agent_task_update' &&
        (event.data as { status?: unknown } | null | undefined)?.status === 'running',
    );
    stream.emit(turnResult('waiting for task'));
    const foregroundDone = await nextMatching((event) => event.type === 'done');
    expect(foregroundDone.turnContinuationId).toBeTypeOf('number');

    const stoppedEvent = nextMatching(
      (event) =>
        event.type === 'agent_task_update' &&
        (event.data as { status?: unknown } | null | undefined)?.status === 'stopped',
    );
    stream.emit(taskNotification('task-agent', 'stopped'));
    await stoppedEvent;
    expect(handle.isTurnRunning?.()).toBe(true);

    const cancellationDone = await nextMatching(
      (event) =>
        event.type === 'done' &&
        (event.data as { reason?: unknown } | null | undefined)?.reason ===
          'turn_continuation_cancelled',
    );
    expect(cancellationDone.turnContinuationId).toBeUndefined();
    expect(handle.isTurnRunning?.()).toBe(true);

    const drain = iterator.next();
    await waitFor(() => handle.isTurnRunning?.() === false, 'cancellation done consumed');
    stream.end();
    await drain;
    await handle.close().catch(() => undefined);
  });

  it('completed claim stays busy until Stop synthetic terminal is acknowledged', async () => {
    const { handle, stream, fakeQuery } = await startSessionWithStream(
      undefined,
      { autoCollect: false },
    );
    const { iterator, nextMatching, seen } = createEventReader(handle);

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await nextMatching(
      (event) =>
        event.type === 'agent_task_update' &&
        (event.data as { status?: unknown } | null | undefined)?.status === 'running',
    );
    stream.emit(turnResult('waiting for task'));
    const foregroundDone = await nextMatching((event) => event.type === 'done');
    expect(foregroundDone.turnContinuationId).toBeTypeOf('number');

    const completedEvent = nextMatching(
      (event) =>
        event.type === 'agent_task_update' &&
        (event.data as { status?: unknown } | null | undefined)?.status === 'completed',
    );
    stream.emit(taskNotification('task-agent', 'completed'));
    await completedEvent;
    expect(handle.beginTurnContinuationWait?.(foregroundDone.turnContinuationId)).toBe('awaiting');

    await handle.abort();
    expect(fakeQuery.stopTask).not.toHaveBeenCalled();
    expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);
    expect(handle.isTurnRunning?.()).toBe(true);

    stream.emit(assistantText('late provider assistant after interrupt ACK'));
    stream.emit(turnResult('late provider result after interrupt ACK'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const cancellationDone = await nextMatching(
      (event) =>
        event.type === 'done' &&
        (event.data as { reason?: unknown } | null | undefined)?.reason ===
          'turn_continuation_cancelled',
    );
    expect(cancellationDone.turnContinuationId).toBeUndefined();
    expect(handle.isTurnRunning?.()).toBe(true);
    expect(seen.filter(isProductTerminal)).toHaveLength(1);

    const drain = iterator.next();
    await waitFor(() => handle.isTurnRunning?.() === false, 'cancellation done consumed');
    expect(handle.beginTurnContinuationWait?.(foregroundDone.turnContinuationId)).toBeNull();
    const nextState = await Promise.race([
      drain.then(() => 'event' as const),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 30)),
    ]);
    expect(nextState).toBe('pending');
    stream.end();
    await handle.close().catch(() => undefined);
    await drain;
  });

  it.each(['user Stop', 'stopped notification', 'single-task Stop'] as const)(
    '%s synthetic 收口后无旧 result，新一代 result-only 仍正常结束',
    async (source) => {
      const { handle, stream, events, fakeQueries } = await startSessionWithStream();

      await handle.send({ type: 'user', content: 'spawn background work' });
      stream.emit(taskStarted('task-agent', 'local_agent'));
      await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
      stream.emit(turnResult('waiting'));
      await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
      expect(events.find((event) => event.type === 'done')?.turnContinuationId).toBeTypeOf('number');

      if (source === 'user Stop') {
        await handle.abort();
      } else if (source === 'stopped notification') {
        stream.emit(taskNotification('task-agent', 'stopped'));
      } else {
        await handle.stopBackgroundTask?.('task-agent');
      }
      await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
      await waitFor(() => handle.isTurnRunning?.() === false, 'synthetic terminal acknowledged');

      await handle.send({ type: 'user', content: 'result-only next turn' });
      expect(fakeQueries).toHaveLength(2);
      stream.emit(turnResult('next turn complete'));
      await waitFor(() => events.filter(isProductTerminal).length === 2, 'new result-only terminal observed');
      await waitFor(() => handle.isTurnRunning?.() === false, 'new result-only turn settled');

      stream.end();
      await handle.close().catch(() => undefined);
    },
  );

  it('synthetic cancellation 后先 rewind 保持 checkpoint 重建链路', async () => {
    const { handle, stream, events, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'completion observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    await handle.send({ type: 'user', content: 'send after rewind' });
    expect(fakeQueries).toHaveLength(3);
    expect(fakeQueries[1]?.close).toHaveBeenCalledTimes(1);
    expect(fakeQueries[2]?.close).not.toHaveBeenCalled();

    stream.emit(turnResult('rewound turn complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'rewound turn terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'rewound turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('Stop 后直接 previewRewindFiles 会先换 fresh Query 再访问 rewindFiles', async () => {
    const { handle, stream, events, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting for task'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');

    const preview = await handle.previewRewindFiles?.('user-uuid-1');
    expect(preview?.canRewind).toBe(false);
    expect(fakeQueries).toHaveLength(2);
    expect(fakeQueries[0]?.rewindFiles).not.toHaveBeenCalled();
    expect(fakeQueries[1]?.rewindFiles).toHaveBeenCalledWith('user-uuid-1', { dryRun: true });
    expect(fakeQueries[0]?.close).toHaveBeenCalledTimes(1);
    expect(fakeQueries[1]?.close).not.toHaveBeenCalled();

    await handle.send({ type: 'user', content: 'send after rewind preview' });
    expect(fakeQueries).toHaveLength(2);
    stream.emit(turnResult('preview follow-up complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'preview follow-up terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'preview follow-up settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('releases SDK MCP instances when a send is cancelled during continuation rebuild', async () => {
    const create = vi.fn(() => ({ type: 'sdk' as const, name: 'custom', instance: { close: vi.fn() } }));
    const { handle, stream, events } = await startSessionWithStream(undefined, {
      mcpProviders: [{ name: 'custom', toClaudeSdkConfig: create }],
    });
    try {
      await handle.send({ type: 'user', content: 'spawn background work' });
      stream.emit(taskStarted('task-agent', 'local_agent'));
      await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
      stream.emit(turnResult('waiting for task'));
      await waitFor(() => events.some(event => event.type === 'done'), 'parent done observed');
      await handle.abort();
      await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');

      const controller = new AbortController();
      const build = sdkMock.query.getMockImplementation()!;
      sdkMock.query.mockImplementationOnce((options: unknown) => {
        const replacement = build(options);
        controller.abort();
        return replacement;
      });
      await expect(handle.send({ type: 'user', content: 'resume' }, {
        signal: controller.signal,
      })).rejects.toThrow('cancelled before acceptance');
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.results[1]!.value.instance.close).toHaveBeenCalledOnce();
    } finally {
      stream.end();
      await handle.close();
    }
  });

  it('并发 cancellation rebuild 只创建一个 Query 和一条事件流', async () => {
    const { handle, stream, events, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting for task'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');

    const buildDeferred = createDeferred<void>();
    const buildReplacement = sdkMock.query.getMockImplementation();
    if (!buildReplacement) throw new Error('query mock implementation is unavailable');
    sdkMock.query.mockImplementationOnce((options: unknown) =>
      buildDeferred.promise.then(() => buildReplacement(options)),
    );

    const firstPreview = handle.previewRewindFiles?.('user-uuid-1');
    await waitFor(() => sdkMock.query.mock.calls.length === 2, 'replacement query build started');
    const secondPreview = handle.previewRewindFiles?.('user-uuid-2');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(sdkMock.query).toHaveBeenCalledTimes(2);
    expect(fakeQueries).toHaveLength(1);
    expect(fakeQueries[0]?.close).toHaveBeenCalledTimes(1);

    buildDeferred.resolve(undefined);
    await Promise.all([firstPreview, secondPreview]);

    expect(sdkMock.query).toHaveBeenCalledTimes(2);
    expect(fakeQueries).toHaveLength(2);
    expect(fakeQueries[0]?.close).toHaveBeenCalledTimes(1);
    expect(fakeQueries[1]?.rewindFiles).toHaveBeenCalledTimes(2);

    await handle.send({ type: 'user', content: 'send after concurrent previews' });
    expect(fakeQueries).toHaveLength(2);
    stream.emit(turnResult('concurrent preview follow-up complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'follow-up terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'follow-up turn settled');
    expect(events.filter(isProductTerminal)).toHaveLength(2);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('Stop 后直接 commitRewindFiles 会在可用 Query 上回滚并保留后续重建状态', async () => {
    const { handle, stream, events, fakeQueries } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting for task'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');

    await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-1');
    expect(fakeQueries).toHaveLength(2);
    expect(fakeQueries[0]?.rewindFiles).not.toHaveBeenCalled();
    expect(fakeQueries[1]?.rewindFiles).toHaveBeenCalledWith('user-uuid-1', { dryRun: false });
    expect(fakeQueries[0]?.close).toHaveBeenCalledTimes(1);
    expect(fakeQueries[1]?.close).toHaveBeenCalledTimes(1);

    await handle.send({ type: 'user', content: 'send after direct rewind commit' });
    expect(fakeQueries).toHaveLength(3);
    stream.emit(turnResult('rewind follow-up complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'rewind follow-up terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'rewind follow-up settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('preview 重建跳过 compact 后，下一 send 仍先补 compact 再入队消息', async () => {
    const { handle, stream, streams, events, fakeQueries } = await startSessionWithStream(
      undefined,
      { autoCompactThresholdPct: 50, capturePrompts: true },
    );

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit({ ...turnResult('waiting'), usage: { input_tokens: 400_000, output_tokens: 1 } });
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');

    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
    await handle.setModel?.('claude-sonnet-5');
    expect(handle.getUsageSnapshot().contextWindow).toBe(500_000);

    const preview = await handle.previewRewindFiles?.('user-uuid-1');
    expect(preview?.canRewind).toBe(false);
    expect(fakeQueries).toHaveLength(2);
    expect(fakeQueries[1]?.rewindFiles).toHaveBeenCalledWith('user-uuid-1', { dryRun: true });
    expect(handle.isTurnRunning?.()).toBe(false);

    await handle.send({ type: 'user', content: 'send after preview compact rearm' });
    expect(fakeQueries).toHaveLength(3);
    const sendPrompt = (sdkMock.query.mock.calls[2]?.[0] as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    expect(sendPrompt).toBeDefined();
    const sendPromptIter = sendPrompt![Symbol.asyncIterator]();
    expect((await sendPromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await sendPromptIter.next()).value?.message?.content).toBe('send after preview compact rearm');

    streams[2]?.emit(turnResult('compact complete'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(handle.isTurnRunning?.()).toBe(true);
    streams[2]?.emit(turnResult('user complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'user terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'user turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('synthetic cancellation rebuilds with compact before the next user message after a small-window switch', async () => {
    const { handle, stream, streams, events, fakeQueries } = await startSessionWithStream(
      undefined,
      { autoCompactThresholdPct: 50, capturePrompts: true },
    );

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    await vi.waitFor(() => {
      expect(handle.getUsageSnapshot().contextTokens).toBe(400_000);
    });
    expect(handle.getUsageSnapshot().contextWindow).toBe(1_000_000);
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit({ ...turnResult('waiting'), usage: { input_tokens: 400_000, output_tokens: 1 } });
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');

    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'synthetic terminal acknowledged');

    await expect(handle.setModel?.('claude-sonnet-5')).resolves.toBeUndefined();
    expect(handle.getUsageSnapshot().contextWindow).toBe(500_000);
    expect(handle.isTurnRunning?.()).toBe(false);

    await handle.send({ type: 'user', content: 'user after cancellation' });
    expect(fakeQueries).toHaveLength(2);
    expect(streams).toHaveLength(2);
    const prompt = (sdkMock.query.mock.calls[1]?.[0] as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    expect(prompt).toBeDefined();
    const promptIter = prompt![Symbol.asyncIterator]();
    expect((await promptIter.next()).value?.message?.content).toBe('/compact');
    expect((await promptIter.next()).value?.message?.content).toBe('user after cancellation');

    streams[1]?.emit(turnResult('compact complete'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter(isProductTerminal)).toHaveLength(1);
    expect(handle.isTurnRunning?.()).toBe(true);

    streams[1]?.emit(turnResult('user complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'user terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'user turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it.each(['enter', 'fallback', 'restore'])('cleans up a compact bridge during Plan cancellation at %s', async (stage) => {
    const { handle, stream, events, fakeQueries } = await startSessionWithStream(
      undefined,
      { autoCompactThresholdPct: 50, capturePrompts: true },
    );

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit({ ...turnResult('waiting'), usage: { input_tokens: 400_000, output_tokens: 1 } });
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'synthetic terminal acknowledged');

    await handle.setModel?.('claude-sonnet-5');
    const controller = new AbortController();
    const build = sdkMock.query.getMockImplementation()!;
    sdkMock.query.mockImplementationOnce((options: unknown) => {
      const query = build(options);
      const mode = fakeQueries.at(-1)!.setPermissionMode;
      mode.mockImplementationOnce(async () => {
        controller.abort();
        if (stage !== 'enter') throw new Error('entry rejected');
      });
      if (stage === 'restore') mode.mockRejectedValueOnce(new Error('restore rejected'));
      return query;
    });
    await expect(handle.send({ type: 'user', content: 'Plan' }, {
      planMode: true, signal: controller.signal,
    })).rejects.toThrow('cancelled before acceptance');
    expect(fakeQueries[1]?.close).toHaveBeenCalledOnce();
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'cancelled Plan terminal');
    expect(handle.isTurnRunning?.()).toBe(false);
    await handle.send({ type: 'user', content: 'Retry' });
    expect(fakeQueries).toHaveLength(3);
    const prompt = (sdkMock.query.mock.calls[2]?.[0] as { prompt: AsyncIterable<unknown> }).prompt;
    const inputs = prompt[Symbol.asyncIterator]();
    expect((await inputs.next()).value?.message?.content).toBe('/compact');
    expect((await inputs.next()).value?.message?.content).toBe('Retry');
    stream.end();
    await handle.close();
  });

  it('Stop during a cancellation compact bridge retries with a fresh query and no rewind target', async () => {
    const { handle, stream, streams, events, fakeQueries } = await startSessionWithStream(
      undefined,
      { autoCompactThresholdPct: 50, capturePrompts: true },
    );

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit({ ...turnResult('waiting'), usage: { input_tokens: 400_000, output_tokens: 1 } });
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'synthetic terminal acknowledged');

    await handle.setModel?.('claude-sonnet-5');
    await handle.send({ type: 'user', content: 'must be cancelled with compact' });
    expect(fakeQueries).toHaveLength(2);
    const bridgePrompt = (sdkMock.query.mock.calls[1]?.[0] as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    expect(bridgePrompt).toBeDefined();
    const bridgePromptIter = bridgePrompt![Symbol.asyncIterator]();
    expect((await bridgePromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await bridgePromptIter.next()).value?.message?.content).toBe(
      'must be cancelled with compact',
    );

    await handle.abort();
    expect(fakeQueries[1]?.close).toHaveBeenCalledTimes(1);
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'bridge Stop terminal observed');
    expect(handle.isTurnRunning?.()).toBe(false);

    await handle.send({ type: 'user', content: 'retry after cancellation bridge Stop' });
    expect(fakeQueries).toHaveLength(3);
    const retryArgs = sdkMock.query.mock.calls[2]?.[0] as {
      options?: Record<string, unknown>;
    };
    expect(retryArgs.options).not.toHaveProperty('resumeSessionAt');
    expect(retryArgs.options).not.toHaveProperty('forkSession');
    const retryPrompt = (sdkMock.query.mock.calls[2]?.[0] as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    expect(retryPrompt).toBeDefined();
    const retryPromptIter = retryPrompt![Symbol.asyncIterator]();
    expect((await retryPromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await retryPromptIter.next()).value?.message?.content).toBe(
      'retry after cancellation bridge Stop',
    );

    streams[2]?.emit(turnResult('retry compact complete'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter(isProductTerminal)).toHaveLength(2);
    expect(handle.isTurnRunning?.()).toBe(true);
    streams[2]?.emit(turnResult('retry user complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 3, 'retry terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'retry settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('bridge Stop waits for the retired Query close before retry rebuild', async () => {
    const { handle, stream, streams, events, fakeQueries } = await startSessionWithStream(
      undefined,
      { autoCompactThresholdPct: 50, capturePrompts: true },
    );

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit({ ...turnResult('waiting'), usage: { input_tokens: 400_000, output_tokens: 1 } });
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'synthetic terminal acknowledged');

    await handle.setModel?.('claude-sonnet-5');
    await handle.send({ type: 'user', content: 'must be cancelled with compact' });
    expect(fakeQueries).toHaveLength(2);
    const bridgePrompt = (sdkMock.query.mock.calls[1]?.[0] as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    expect(bridgePrompt).toBeDefined();
    const bridgePromptIter = bridgePrompt![Symbol.asyncIterator]();
    expect((await bridgePromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await bridgePromptIter.next()).value?.message?.content).toBe('must be cancelled with compact');
    streams[1]?.emit(turnResult('compact complete'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handle.isTurnRunning?.()).toBe(true);

    const closeDeferred = createDeferred<void>();
    fakeQueries[1]?.close.mockImplementationOnce(() => closeDeferred.promise);
    await handle.abort();
    expect(fakeQueries[1]?.close).toHaveBeenCalledTimes(1);

    const retryPromise = handle.send({ type: 'user', content: 'retry after deferred bridge close' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fakeQueries).toHaveLength(2);

    closeDeferred.resolve(undefined);
    await retryPromise;
    expect(fakeQueries).toHaveLength(3);

    streams[2]?.emit(turnResult('retry compact complete'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter(isProductTerminal)).toHaveLength(2);
    streams[2]?.emit(turnResult('retry user complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 3, 'retry terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'retry settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('watchdog bridge waits for the retired Query close before retry rebuild', async () => {
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '50';
    const { handle, stream, streams, events, fakeQueries } = await startSessionWithStream(
      undefined,
      { autoCompactThresholdPct: 50, capturePrompts: true },
    );

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit({ ...turnResult('waiting'), usage: { input_tokens: 400_000, output_tokens: 1 } });
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'synthetic terminal acknowledged');

    await handle.setModel?.('claude-sonnet-5');
    await handle.send({ type: 'user', content: 'must be cancelled by watchdog' });
    expect(fakeQueries).toHaveLength(2);
    const bridgePrompt = (sdkMock.query.mock.calls[1]?.[0] as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    expect(bridgePrompt).toBeDefined();
    const bridgePromptIter = bridgePrompt![Symbol.asyncIterator]();
    expect((await bridgePromptIter.next()).value?.message?.content).toBe('/compact');
    expect((await bridgePromptIter.next()).value?.message?.content).toBe('must be cancelled by watchdog');

    const closeDeferred = createDeferred<void>();
    fakeQueries[1]?.close.mockImplementationOnce(() => closeDeferred.promise);
    await waitFor(
      () => events.some(
        (event) => event.type === 'error' &&
          (event.data as { reason?: unknown } | null | undefined)?.reason ===
            'bridge_upstream_response_idle_timeout',
      ),
      'watchdog timeout observed',
    );
    expect(fakeQueries[1]?.close).toHaveBeenCalledTimes(1);

    const retryPromise = handle.send({ type: 'user', content: 'retry after watchdog close' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fakeQueries).toHaveLength(2);

    closeDeferred.resolve(undefined);
    await retryPromise;
    expect(fakeQueries).toHaveLength(3);

    streams[2]?.emit(turnResult('retry compact complete'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    streams[2]?.emit(turnResult('retry user complete'));
    await waitFor(() => handle.isTurnRunning?.() === false, 'watchdog retry settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('abandoned bridge send waits for the retired Query close before retry rebuild', async () => {
    const { handle, stream, streams, events, fakeQueries } = await startSessionWithStream(
      undefined,
      { autoCompactThresholdPct: 50, capturePrompts: true },
    );

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: 400_000, output_tokens: 0 } },
    });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit({ ...turnResult('waiting'), usage: { input_tokens: 400_000, output_tokens: 1 } });
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'synthetic terminal acknowledged');

    await handle.setModel?.('claude-sonnet-5');
    let resolveResize!: (value: string) => void;
    imageResizerMock.process.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveResize = resolve; }),
    );
    const controller = new AbortController();
    const sendPromise = handle.send(
      { type: 'user', content: [{ type: 'image', path: path.join(os.tmpdir(), 'abandoned-send.png') }] },
      { signal: controller.signal },
    );
    await waitFor(() => fakeQueries.length === 2, 'cancellation bridge query created');
    const bridgePrompt = (sdkMock.query.mock.calls[1]?.[0] as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    expect(bridgePrompt).toBeDefined();
    const bridgePromptIter = bridgePrompt![Symbol.asyncIterator]();
    expect((await bridgePromptIter.next()).value?.message?.content).toBe('/compact');

    const closeDeferred = createDeferred<void>();
    fakeQueries[1]?.close.mockImplementationOnce(() => closeDeferred.promise);
    controller.abort();
    resolveResize(path.join(os.tmpdir(), 'abandoned-send.png'));
    await expect(sendPromise).rejects.toThrow('Claude send cancelled before acceptance');
    expect(fakeQueries[1]?.close).toHaveBeenCalledTimes(1);

    const retryPromise = handle.send({ type: 'user', content: 'retry after abandoned send close' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fakeQueries).toHaveLength(2);

    closeDeferred.resolve(undefined);
    await retryPromise;
    expect(fakeQueries).toHaveLength(3);

    streams[2]?.emit(turnResult('retry compact complete'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    streams[2]?.emit(turnResult('retry user complete'));
    await waitFor(() => handle.isTurnRunning?.() === false, 'abandoned send retry settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('cancellation rebuild 不重复初始 resumeSessionAt / forkSession', async () => {
    const { handle, stream, events, fakeQueries } = await startSessionWithStream(undefined, {
      vendorOptions: {
        resumeSessionAt: 'initial-assistant-uuid',
        forkSession: true,
      },
    });

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-agent', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'wake task observed');
    stream.emit(turnResult('waiting'));
    await waitFor(() => events.some((event) => event.type === 'done'), 'parent done observed');
    stream.emit(taskNotification('task-agent', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'completion observed');
    await handle.abort();
    await waitFor(() => events.filter(isProductTerminal).length === 1, 'synthetic terminal observed');

    await handle.send({ type: 'user', content: 'send after cancellation' });
    expect(fakeQueries).toHaveLength(2);
    const rebuiltOptions = (sdkMock.query.mock.calls[1]?.[0] as {
      options?: Record<string, unknown>;
    } | undefined)?.options;
    expect(rebuiltOptions).not.toHaveProperty('resumeSessionAt');
    expect(rebuiltOptions).not.toHaveProperty('forkSession');

    stream.emit(turnResult('replacement query complete'));
    await waitFor(() => events.filter(isProductTerminal).length === 2, 'replacement terminal observed');
    await waitFor(() => handle.isTurnRunning?.() === false, 'replacement turn settled');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('stopBackgroundTask is idempotent for terminal / unknown tasks', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-1', 'local_bash'));
    stream.emit(taskNotification('task-1', 'completed'));
    await waitFor(() => taskEvents(events).length >= 2, 'task terminal event observed');

    await expect(handle.stopBackgroundTask!('task-1')).resolves.toBeUndefined();
    await expect(handle.stopBackgroundTask!('task-unknown')).resolves.toBeUndefined();
    expect(fakeQuery.stopTask).not.toHaveBeenCalled();

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('stopBackgroundTask rejects when the query has no stopTask (old SDK / old remote daemon)', async () => {
    const { handle, stream, events } = await startSessionWithStream({ omitStopTask: true });

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-1', 'local_bash'));
    await waitFor(() => taskEvents(events).length >= 1, 'task_started observed');

    await expect(handle.stopBackgroundTask!('task-1')).rejects.toThrow(/not supported/);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('degrades to interrupt-only when the query has no stopTask (old SDK / old remote daemon)', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream({ omitStopTask: true });

    await handle.send({ type: 'user', content: 'spawn background work' });
    stream.emit(taskStarted('task-1', 'local_agent'));
    await waitFor(() => taskEvents(events).length >= 1, 'task_started observed');

    await expect(handle.abort()).resolves.toBeUndefined();
    expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('keeps turnInFlight true during interrupt, clears after (P1-A fix)', async () => {
    const { handle, stream, fakeQuery } = await startSessionWithStream();

    let interruptResolved = false;
    fakeQuery.interrupt.mockImplementation(async () => {
      // real-wait: keep interrupt pending to assert the in-flight guard.
      await new Promise((r) => setTimeout(r, 200));
      interruptResolved = true;
    });

    await handle.send({ type: 'user', content: 'test' });
    stream.emit(assistantText('thinking...'));
    await waitFor(() => handle.isTurnRunning?.() === true, 'turn is running');

    const abortPromise = handle.abort();

    await new Promise((r) => setTimeout(r, 10));
    expect(handle.isTurnRunning?.()).toBe(true);
    expect(interruptResolved).toBe(false);

    await abortPromise;
    expect(interruptResolved).toBe(true);
    expect(handle.isTurnRunning?.()).toBe(false);
    expect(fakeQuery.interrupt).toHaveBeenCalled();

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('keeps turnInFlight true until timeout then closes query', async () => {
    vi.useFakeTimers();
    try {
      const { handle, stream, fakeQuery } = await startSessionWithStream();

      fakeQuery.interrupt.mockImplementation(() => new Promise(() => {}));

      await handle.send({ type: 'user', content: 'test' });
      stream.emit(assistantText('thinking...'));
      await waitFor(() => handle.isTurnRunning?.() === true, 'turn is running');

      const abortPromise = handle.abort();

      await vi.advanceTimersByTimeAsync(10);
      expect(handle.isTurnRunning?.()).toBe(true);

      await vi.advanceTimersByTimeAsync(6_000);
      expect(handle.isTurnRunning?.()).toBe(false);

      stream.end();
      await abortPromise;
      await handle.close().catch(() => undefined);
    } finally {
      vi.useRealTimers();
    }
  });
});


it('applies an explicit model window to Claude runtime and compression accounting', async () => {
  const { handle, fakeQueries } = await startSessionWithStream(undefined, {
    resolveModelContextLimit: (_provider, model) => model === 'claude-opus-4-6' ? 600_000 : null,
  });
  expect(handle.getUsageSnapshot().contextWindow).toBe(600_000);
  await handle.send({ type: 'user', content: 'hello' });
  expect(fakeQueries).toHaveLength(1);
  const query = sdkMock.query.mock.calls[0]![0] as { options: { env: Record<string, string> } };
  expect(JSON.parse(query.options.env.XDT_MAKER_MODEL_CONTEXT_WINDOWS)).toMatchObject({ 'claude-opus-4-6[1m]': 600_000 });
  expect(query.options.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('600000');
  await handle.close();
});

describe('completed Bash runtime retention', () => {
  it.each([true, false])('keeps the next turn running when the stopped result arrives late (streamed=%s)', async streamed => {
    const { agent, handle, stream } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({ id: 'late-stop', agentKind: 'claude-code', workDir: 'synthetic-workspace',
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0 });
    const terminals: Array<{ generation?: number; result: unknown }> = [];
    session.onEvent(e => {
      if (e.type === 'done' || e.type === 'error') terminals.push({ generation: e.sessionTurnGeneration, result: (e.data as { result?: unknown }).result });
    });
    try {
      await session.send('first');
      if (streamed) stream.emit(assistantText('half a reply'));
      await new Promise(resolve => setImmediate(resolve));
      await session.abort();
      expect(session.isTurnRunning()).toBe(false);
      await session.send('second');
      stream.emit(interruptedTurnResult());
      await new Promise(resolve => setImmediate(resolve));
      expect(session.isTurnRunning()).toBe(true);
      expect(terminals.filter(terminal => terminal.generation === session.getTurnGeneration())).toEqual([]);
      stream.emit(assistantText('second reply'));
      stream.emit(turnResult('second reply'));
      await waitFor(() => terminals.some(terminal => terminal.result === 'second reply'), 'second turn completed');
      expect(terminals.at(-1)).toEqual({ generation: session.getTurnGeneration(), result: 'second reply' });
    } finally { stream.end(); await session.close(); }
  });

  it('reports a rejected Stop until the next stop or turn', async () => {
    const { agent, handle, stream, fakeQuery } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({ id: 'rejected-stop', agentKind: 'claude-code', workDir: 'synthetic-workspace',
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0 });
    fakeQuery.interrupt.mockRejectedValueOnce(new Error('control rejected'));
    try {
      await session.send('first');
      expect(session.wasStopRejected()).toBe(false);
      await session.abort();
      expect(session.wasStopRejected()).toBe(true);
      await session.abort();
      expect(session.wasStopRejected()).toBe(false);
    } finally { stream.end(); await session.close(); }
  });

  it('keeps reporting repeated rejected Stops until the turn ends', async () => {
    const { agent, handle, stream, fakeQuery } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({ id: 'repeated-rejected-stop', agentKind: 'claude-code', workDir: 'synthetic-workspace',
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0 });
    const results: unknown[] = [];
    session.onEvent(e => { if (e.type === 'done') results.push((e.data as { result?: unknown }).result); });
    fakeQuery.interrupt.mockRejectedValue(new Error('control rejected'));
    try {
      await session.send('first');
      await session.abort();
      expect(session.wasStopRejected()).toBe(true);
      await session.abort();
      expect(session.wasStopRejected()).toBe(true);
      stream.emit(assistantText('finished reply'));
      stream.emit(turnResult('finished reply'));
      await waitFor(() => results.length > 0, 'the finished reply');
      expect(results).toEqual(['finished reply']);
      await session.abort();
      expect(session.wasStopRejected()).toBe(false);
    } finally { stream.end(); await session.close(); }
  });

  it.each([false, true])('remembers a rejected Stop while later ones overlap (last one succeeds=%s)', async succeeds => {
    const { agent, handle, stream, fakeQuery } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({ id: 'three-stops', agentKind: 'claude-code', workDir: 'synthetic-workspace',
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0 });
    const terminals: Array<{ type: string; result: unknown }> = [];
    session.onEvent(e => {
      if (e.type === 'done' || e.type === 'error') terminals.push({ type: e.type, result: (e.data as { result?: unknown }).result });
    });
    const slow = createDeferred<void>();
    fakeQuery.interrupt.mockRejectedValueOnce(new Error('control rejected'))
      .mockImplementationOnce(() => slow.promise)
      .mockRejectedValueOnce(new Error('control rejected'));
    try {
      await session.send('first');
      stream.emit(assistantText('half a reply'));
      await new Promise(resolve => setImmediate(resolve));
      await session.abort();
      const second = session.abort();
      await session.abort();
      expect(session.wasStopRejected()).toBe(true);
      if (succeeds) slow.resolve(); else slow.reject(new Error('control rejected'));
      await second;
      expect(session.wasStopRejected()).toBe(!succeeds);
      expect(terminals).toEqual([]);
      stream.emit(succeeds ? interruptedTurnResult() : turnResult('finished reply'));
      await waitFor(() => terminals.length > 0, 'the end of the turn');
      await new Promise(resolve => setImmediate(resolve));
      expect(terminals.map(terminal => terminal.type)).toEqual(['done']);
      if (!succeeds) expect(terminals[0].result).toBe('finished reply');
    } finally { stream.end(); await session.close(); }
  });

  it.each(['aborted_streaming', undefined])('ends as interrupted when a Stop succeeds after a rejected one (%s)', async terminalReason => {
    const { agent, handle, stream, fakeQuery } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({ id: 'rejected-then-stopped', agentKind: 'claude-code', workDir: 'synthetic-workspace',
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0 });
    const terminals: string[] = [];
    session.onEvent(e => { if (e.type === 'done' || e.type === 'error') terminals.push(e.type); });
    fakeQuery.interrupt.mockRejectedValueOnce(new Error('control rejected'));
    try {
      await session.send('first');
      stream.emit(assistantText('half a reply'));
      await new Promise(resolve => setImmediate(resolve));
      await session.abort();
      await session.abort();
      stream.emit({ ...interruptedTurnResult(), is_error: true, ...(terminalReason && { terminal_reason: terminalReason }) } as never);
      await waitFor(() => terminals.length > 0, 'the interrupted turn');
      await new Promise(resolve => setImmediate(resolve));
      expect(terminals).toEqual(['done']);
    } finally { stream.end(); await session.close(); }
  });

  it.each([
    ['earlier Stop rejected first', 0, true],
    ['earlier Stop rejected last', 0, false],
    ['later Stop rejected first', 1, true],
    ['later Stop rejected last', 1, false],
  ] as const)('keeps the next turn intact after overlapping Stops (%s)', async (_order, rejected, rejectedFirst) => {
    const { agent, handle, stream, fakeQuery } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({ id: 'overlapping-stops', agentKind: 'claude-code', workDir: 'synthetic-workspace',
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0 });
    const terminals: Array<{ type: string; result: unknown }> = [];
    session.onEvent(e => {
      if (e.type === 'done' || e.type === 'error') terminals.push({ type: e.type, result: (e.data as { result?: unknown }).result });
    });
    const attempts = [createDeferred<void>(), createDeferred<void>()];
    fakeQuery.interrupt.mockImplementationOnce(() => attempts[0].promise).mockImplementationOnce(() => attempts[1].promise);
    try {
      await session.send('first');
      stream.emit(assistantText('half a reply'));
      await new Promise(resolve => setImmediate(resolve));
      const stops = [session.abort(), session.abort()];
      const reject = async () => { attempts[rejected].reject(new Error('control rejected')); await stops[rejected]; };
      const confirm = async () => { attempts[1 - rejected].resolve(); await stops[1 - rejected]; };
      if (rejectedFirst) await reject();
      await confirm();
      expect(session.wasStopRejected()).toBe(false);
      await session.send('second');
      if (!rejectedFirst) await reject();
      stream.emit(interruptedTurnResult());
      await new Promise(resolve => setImmediate(resolve));
      expect(session.isTurnRunning()).toBe(true);
      expect(terminals).toEqual([]);
      stream.emit(assistantText('second reply'));
      stream.emit(turnResult('second reply'));
      await waitFor(() => terminals.length > 0, 'second turn completed');
      expect(terminals).toEqual([{ type: 'done', result: 'second reply' }]);
    } finally { stream.end(); await session.close(); }
  });

  it('ignores an unanswered Stop that times out after the next turn started', async () => {
    vi.useFakeTimers();
    const { handle, stream, fakeQuery } = await startSessionWithStream();
    try {
      fakeQuery.interrupt.mockImplementationOnce(() => new Promise<void>(() => {}));
      await handle.send({ type: 'user', content: 'first' });
      const unanswered = handle.abort();
      await handle.abort();
      await handle.send({ type: 'user', content: 'second' });
      await vi.advanceTimersByTimeAsync(5_000);
      await unanswered;
      expect(fakeQuery.close).not.toHaveBeenCalled();
      expect(handle.isTurnRunning?.()).toBe(true);
    } finally { vi.useRealTimers(); stream.end(); await handle.close(); }
  });

  it('settles once at the interrupt timeout while a confirmed Stop still waits for background work', async () => {
    const { handle, stream, events, fakeQuery } = await startSessionWithStream();
    const stopTask = createDeferred<void>();
    try {
      await handle.send({ type: 'user', content: 'spawn background work' });
      stream.emit(taskStarted('task-1', 'local_agent'));
      await waitFor(() => taskEvents(events).length >= 1, 'task_started observed');
      stream.emit(turnResult('waiting for task'));
      await waitFor(() => events.some(event => event.type === 'done'), 'foreground done observed');
      handle.beginTurnContinuationWait?.(events.find(event => event.type === 'done')!.turnContinuationId!);
      const terminalsBefore = events.filter(isProductTerminal).length;
      vi.useFakeTimers();
      fakeQuery.interrupt.mockImplementationOnce(() => new Promise<void>(() => {}));
      fakeQuery.stopTask!.mockImplementation(() => stopTask.promise);
      const unanswered = handle.abort();
      const confirmed = handle.abort();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(handle.isTurnRunning?.()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await unanswered;
      expect(handle.isTurnRunning?.()).toBe(false);
      expect(handle.wasStopRejected?.()).toBe(false);
      const stopped = events.filter(isProductTerminal).slice(terminalsBefore);
      expect(stopped).toHaveLength(1);
      expect(stopped[0].data).toMatchObject({ replyInterrupted: true });
      await handle.send({ type: 'user', content: 'second' });
      const closes = fakeQuery.close.mock.calls.length;
      stopTask.resolve();
      await confirmed;
      expect(handle.isTurnRunning?.()).toBe(true);
      expect(fakeQuery.close).toHaveBeenCalledTimes(closes);
      expect(events.filter(isProductTerminal)).toHaveLength(terminalsBefore + 1);
    } finally { vi.useRealTimers(); stopTask.resolve(); stream.end(); await handle.close(); }
  });

  it('releases a foreground turn at the interrupt timeout while a confirmed Stop still waits for background work', async () => {
    const { agent, handle, stream, fakeQuery } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({ id: 'foreground-timeout', agentKind: 'claude-code', workDir: 'synthetic-workspace',
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0 });
    const done: unknown[] = [];
    let taskSeen = false;
    session.onEvent(e => {
      if (e.type === 'done') done.push(e.data);
      if (JSON.stringify(e.data ?? null).includes('task-1')) taskSeen = true;
    });
    const stopTask = createDeferred<void>();
    try {
      await session.send('first', { turnAttemptToken: 1 });
      stream.emit(taskStarted('task-1', 'local_agent'));
      stream.emit(assistantText('half a reply'));
      await waitFor(() => taskSeen, 'task_started observed');
      vi.useFakeTimers();
      fakeQuery.interrupt.mockImplementationOnce(() => new Promise<void>(() => {}));
      fakeQuery.stopTask!.mockImplementation(() => stopTask.promise);
      const unanswered = session.abort();
      const confirmed = session.abort();
      await vi.advanceTimersByTimeAsync(5_000);
      await unanswered;
      expect(done).toHaveLength(1);
      expect(done[0]).toMatchObject({ replyInterrupted: true });
      stopTask.resolve();
      await confirmed;
      await session.send('second');
      expect(session.isTurnRunning()).toBe(true);
      expect(done).toHaveLength(1);
    } finally { vi.useRealTimers(); stopTask.resolve(); stream.end(); await session.close(); }
  });

  it('delivers a completed result received with the interrupt receipt by the next tick', async () => {
    const { agent, handle, stream, fakeQuery } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({ id: 'raced-stop', agentKind: 'claude-code', workDir: 'synthetic-workspace',
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0 });
    const done: unknown[] = [];
    session.onEvent(e => { if (e.type === 'done') done.push(e.data); });
    const interrupt = createDeferred<void>();
    fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
    try {
      await session.send('first');
      stream.emit(assistantText('whole reply'));
      await new Promise(resolve => setImmediate(resolve));
      const stopped = session.abort();
      stream.emit(turnResult('whole reply'));
      interrupt.resolve();
      await stopped;
      await new Promise(resolve => setImmediate(resolve));
      expect(done).toHaveLength(1);
      expect(done[0]).toMatchObject({ result: 'whole reply' });
      expect(done[0]).not.toHaveProperty('replyInterrupted');
    } finally { stream.end(); await session.close(); }
  });

  it('bounds Bash retention if rejected Stop leaves no provider terminal', async () => {
    const { handle, stream, events, collected, fakeQuery } = await startSessionWithStream();
    const interrupt = createDeferred<void>();
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      await handle.send({ type: 'user', content: 'background command' });
      stream.emit(taskStarted('bash', 'local_bash'));
      await waitFor(() => handle.listBackgroundTasks?.().length === 1, 'Bash started');
      fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
      const stop = handle.abort();
      await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'Stop requested');
      stream.emit(taskNotification('bash', 'completed'));
      await waitFor(() => handle.listBackgroundTasks?.().length === 0, 'Bash completed');
      interrupt.reject(new Error('control rejected'));
      await stop;
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      now += WAKE_CONTRACT_GRACE_MS;
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
      await handle.send({ type: 'user', content: 'new user turn after expired retention' });
      stream.emit(assistantText('new user answer'));
      stream.emit(turnResult('done'));
      await waitFor(() => events.some((e) => e.type === 'done'), 'new user turn completed');
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
    } finally { vi.restoreAllMocks(); stream.end(); await handle.close(); await collected; }
  });

  it.each(['foreground', 'native follow-up', 'user send'] as const)('starts Bash startup grace after a long %s settles', async (segment) => {
    const { handle, stream, events, collected } = await startSessionWithStream();
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      await handle.send({ type: 'user', content: 'two background commands' });
      if (segment === 'native follow-up') stream.emit(taskStarted('a', 'local_bash'));
      stream.emit(taskStarted('b', 'local_bash'));
      await waitFor(() => handle.listBackgroundTasks?.().length === (segment === 'native follow-up' ? 2 : 1), 'tasks started');
      if (segment !== 'foreground') {
        stream.emit(turnResult('waiting'));
        await waitFor(() => events.some((e) => e.type === 'done'), 'foreground done');
      }
      if (segment === 'native follow-up') {
        stream.emit(taskNotification('a', 'completed'));
        stream.emit(assistantText('first native follow-up'));
        await waitFor(() => handle.isTurnRunning?.() === true, 'native segment started');
      }
      stream.emit(taskNotification('b', 'completed'));
      await waitFor(() => handle.listBackgroundTasks?.().length === 0, 'all Bash tasks completed');
      if (segment === 'user send') await handle.send({ type: 'user', content: 'new input before native follow-up' });
      now += WAKE_CONTRACT_GRACE_MS + 1;
      const doneCount = events.filter((e) => e.type === 'done').length;
      stream.emit(turnResult('long segment done'));
      await waitFor(() => events.filter((e) => e.type === 'done').length === doneCount + 1, 'long segment settled');
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      now += WAKE_CONTRACT_GRACE_MS - 1;
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      if (segment !== 'native follow-up') {
        now += 1;
        expect(handle.countPendingWakeContinuations?.()).toBe(0);
      } else {
        stream.emit(assistantText('queued Bash follow-up'));
        stream.emit(turnResult('queued follow-up done'));
        await waitFor(() => events.filter((e) => e.type === 'done').length === doneCount + 2, 'queued follow-up delivered');
        expect(events.some((e) => e.type === 'text' && JSON.stringify(e.data).includes('queued Bash follow-up'))).toBe(true);
        expect(handle.countPendingWakeContinuations?.()).toBe(0);
      }
    } finally { vi.restoreAllMocks(); stream.end(); await handle.close(); await collected; }
  });

  it.each(['hard', 'graceful'] as const)('retains a Bash completion arriving before rejected %s Stop', async (mode) => {
    const { handle, stream, events, collected, fakeQuery } = await startSessionWithStream();
    const interrupt = createDeferred<void>();
    try {
      await handle.send({ type: 'user', content: 'background command' });
      stream.emit(taskStarted('bash', 'local_bash'));
      await waitFor(() => handle.listBackgroundTasks?.().length === 1, 'Bash started');
      fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
      const stop = mode === 'hard' ? handle.abort() : handle.requestGracefulStop!();
      await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'Stop requested');
      stream.emit(taskNotification('bash', 'completed'));
      await waitFor(() => handle.listBackgroundTasks?.().length === 0, 'Bash completed before control response');
      interrupt.reject(new Error('control rejected'));
      if (mode === 'hard') await stop;
      else await expect(stop).rejects.toThrow('control rejected');
      stream.emit(turnResult('foreground settled after rejected Stop'));
      await waitFor(() => events.some((e) => e.type === 'done'), 'foreground terminal');
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      stream.emit(assistantText('follow-up after rejected Stop'));
      stream.emit(turnResult('done'));
      await waitFor(() => events.filter((e) => e.type === 'done').length === 2, 'follow-up delivered');
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
    } finally { stream.end(); await handle.close(); await collected; }
  });

  it.each(['completed', 'failed'] as const)('keeps the runtime through %s notification until native follow-up', async (status) => {
    const { agent, handle, stream } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({ id: 'bash-retention', agentKind: 'claude-code', workDir: 'synthetic-workspace',
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0 });
    const seen: AgentEvent[] = [];
    session.onEvent(e => { seen.push(e); });
    try {
      await session.send('background work');
      stream.emit(taskStarted('bash', 'local_bash'));
      stream.emit(turnResult('waiting'));
      await waitFor(() => seen.some(e => e.type === 'done'), 'foreground completed');
      expect(session.isTurnRunning()).toBe(false);
      expect(session.countPendingWakeContinuations()).toBe(0);
      stream.emit(taskNotification('bash', status));
      await waitFor(() => session.listBackgroundTasks().length === 0, 'Bash finished');
      expect(session.countPendingWakeContinuations()).toBeGreaterThan(0);
      expect(await session.closeIfIdle()).toBe(false);
      stream.emit(assistantText('native follow-up'));
      stream.emit(turnResult('checked'));
      await waitFor(() => seen.filter(e => e.type === 'done').length === 2, 'follow-up completed');
      expect(seen.some(e => e.type === 'text' && JSON.stringify(e.data).includes('native follow-up'))).toBe(true);
      expect(session.countPendingWakeContinuations()).toBe(0);
      expect(await session.closeIfIdle()).toBe(true);
    } finally { stream.end(); await session.close(); }
  });

  it('retains a burst follow-up until its queued terminal reaches the consumer', async () => {
    const { handle, stream } = await startSessionWithStream(undefined, { autoCollect: false });
    const reader = handle.events()[Symbol.asyncIterator]();
    try {
      await handle.send({ type: 'user', content: 'background work' });
      stream.emit(taskStarted('bash', 'local_bash'));
      stream.emit(turnResult('waiting'));
      while ((await reader.next()).value?.type !== 'done') { }
      stream.emit(taskNotification('bash', 'completed'));
      stream.emit(assistantText('burst follow-up'));
      stream.emit(turnResult('checked'));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      const seen: AgentEvent[] = [];
      for (;;) {
        const next = await reader.next();
        if (next.done) throw new Error('native stream ended before follow-up');
        seen.push(next.value);
        if (next.value.type === 'done') break;
      }
      expect(seen.some(e => e.type === 'text' && JSON.stringify(e.data).includes('burst follow-up'))).toBe(true);
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
    } finally { stream.end(); await handle.close(); await reader.return?.(); }
  });

  it('retains a later Bash notification across an active follow-up and ignores sidechain activity', async () => {
    const { handle, stream, events, collected } = await startSessionWithStream();
    try {
      await handle.send({ type: 'user', content: 'two background commands' });
      stream.emit(taskStarted('a', 'local_bash'));
      stream.emit(taskStarted('b', 'local_bash'));
      stream.emit(turnResult('waiting'));
      await waitFor(() => events.some(e => e.type === 'done'), 'foreground done');
      stream.emit(taskNotification('b', 'completed'));
      stream.emit(assistantText('child activity', 'unrelated-child'));
      await waitFor(() => handle.listBackgroundTasks?.().length === 1, 'first completion');
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      expect(handle.isTurnRunning?.()).toBe(false);
      stream.emit(assistantText('first native follow-up'));
      await waitFor(() => handle.isTurnRunning?.() === true, 'native segment started');
      stream.emit(taskNotification('a', 'failed'));
      stream.emit(turnResult('first check'));
      await waitFor(() => events.filter(e => e.type === 'done').length === 2, 'first check done');
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      stream.emit(turnResult('result-only second follow-up'));
      await waitFor(() => events.filter(e => e.type === 'done').length === 3, 'second check done');
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
    } finally { stream.end(); await handle.close(); await collected; }
  });

  it('allows a new send in the completion gap and releases retention on Stop and the next turn', async () => {
    const { handle, stream, events, collected } = await startSessionWithStream();
    try {
      await handle.send({ type: 'user', content: 'background command' });
      stream.emit(taskStarted('bash', 'local_bash'));
      stream.emit(turnResult('waiting'));
      await waitFor(() => events.some(e => e.type === 'done'), 'foreground done');
      stream.emit(taskNotification('bash', 'completed'));
      await waitFor(() => handle.listBackgroundTasks?.().length === 0, 'Bash finished');
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      await handle.send({ type: 'user', content: 'new user input' });
      expect(handle.isTurnRunning?.()).toBe(true);
      stream.emit(assistantText('user reply'));
      stream.emit(turnResult('user reply done'));
      await waitFor(() => events.filter(e => e.type === 'done').length === 2, 'user send succeeded');
      await handle.abort();
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
      await handle.send({ type: 'user', content: 'continue after Stop' });
      stream.emit(assistantText('new turn after Stop'));
      stream.emit(turnResult('done'));
      await waitFor(() => events.some(e => e.type === 'text' && JSON.stringify(e.data).includes('new turn after Stop')), 'next send succeeded');
    } finally { stream.end(); await handle.close(); await collected; }
  });

  it('bounds missing follow-up without extending the deadline on duplicate notifications', async () => {
    const { handle, stream, events, collected } = await startSessionWithStream();
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      await handle.send({ type: 'user', content: 'background work' });
      stream.emit(taskStarted('bash', 'local_bash'));
      stream.emit(turnResult('waiting'));
      await waitFor(() => events.some(e => e.type === 'done'), 'foreground done');
      stream.emit(taskNotification('bash', 'completed'));
      await waitFor(() => handle.listBackgroundTasks?.().length === 0, 'Bash finished');
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      now += WAKE_CONTRACT_GRACE_MS - 1;
      stream.emit(taskNotification('bash', 'completed'));
      await waitFor(() => events.filter(e => e.type === 'agent_task_update' && (e.data as { status?: string }).status === 'completed').length === 2, 'duplicate consumed');
      now += 1;
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
      expect(handle.isTurnRunning?.()).toBe(false);
    } finally { vi.restoreAllMocks(); stream.end(); await handle.close(); await collected; }
  });

  it('releases active Bash retention after a confirmed Stop even without a provider terminal', async () => {
    const { handle, stream, events, collected } = await startSessionWithStream();
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      await handle.send({ type: 'user', content: 'background work' });
      stream.emit(taskStarted('bash', 'local_bash'));
      stream.emit(turnResult('waiting'));
      await waitFor(() => events.some(e => e.type === 'done'), 'foreground done');
      stream.emit(taskNotification('bash', 'completed'));
      stream.emit(assistantText('native follow-up'));
      await waitFor(() => handle.isTurnRunning?.() === true, 'native follow-up started');
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      await handle.abort();
      expect(handle.isTurnRunning?.()).toBe(false);
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
      now += WAKE_CONTRACT_GRACE_MS + 1;
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
      await handle.send({ type: 'user', content: 'new request after Stop' });
      stream.emit(assistantText('new answer'));
      stream.emit(turnResult('done'));
      await waitFor(() => events.some(e => e.type === 'text' && JSON.stringify(e.data).includes('new answer')), 'next send delivered');
    } finally { vi.restoreAllMocks(); stream.end(); await handle.close(); await collected; }
  });

  it.each(['native continuation', 'new user send'] as const)('settles only pre-Stop Bash retention when ACK races %s', async (race) => {
    const { handle, stream, events, collected, fakeQuery } = await startSessionWithStream();
    const interrupt = createDeferred<void>();
    try {
      await handle.send({ type: 'user', content: 'background work' });
      stream.emit(taskStarted('bash', 'local_bash'));
      stream.emit(turnResult('waiting'));
      await waitFor(() => events.some((event) => event.type === 'done'), 'foreground done');
      stream.emit(taskNotification('bash', 'completed'));
      await waitFor(() => handle.listBackgroundTasks?.().length === 0, 'Bash completed');
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);

      fakeQuery.interrupt.mockImplementationOnce(() => interrupt.promise);
      const stop = handle.abort();
      await waitFor(() => fakeQuery.interrupt.mock.calls.length === 1, 'Stop interrupt dispatched');

      if (race === 'new user send') {
        await handle.send({ type: 'user', content: 'new request before Stop ACK' });
      }
      stream.emit(assistantText('late provider activity before Stop ACK'));
      await waitFor(() => events.some((event) => event.type === 'text' && JSON.stringify(event.data).includes('late provider activity before Stop ACK')), 'provider activity processed during Stop');
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);

      interrupt.resolve(undefined);
      await stop;
      if (race === 'native continuation') expect(handle.countPendingWakeContinuations?.()).toBe(0);
      else expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      expect(handle.isTurnRunning?.()).toBe(false);
      await handle.send({ type: 'user', content: 'new request after raced Stop' });
      stream.emit(assistantText('fresh answer after raced Stop'));
      stream.emit(turnResult('done'));
      await waitFor(() => events.some((event) => event.type === 'text' && JSON.stringify(event.data).includes('fresh answer after raced Stop')), 'next send delivered');
    } finally {
      stream.end();
      await handle.close();
      await collected;
    }
  });

  it.each(['no-active-turn', 'interrupt-rejected', 'hard-stop-rejected'] as const)('keeps unconfirmed Bash follow-up when Stop is %s', async (failure) => {
    const { handle, stream, events, collected, fakeQuery } = await startSessionWithStream();
    try {
      await handle.send({ type: 'user', content: 'background work' });
      stream.emit(taskStarted('bash', 'local_bash'));
      stream.emit(turnResult('waiting'));
      await waitFor(() => events.some(e => e.type === 'done'), 'foreground done');
      stream.emit(taskNotification('bash', 'completed'));
      await waitFor(() => handle.listBackgroundTasks?.().length === 0, 'Bash completed');
      if (failure === 'interrupt-rejected') {
        await handle.send({ type: 'user', content: 'ordinary next request' });
        fakeQuery.interrupt.mockRejectedValueOnce(new Error('control rejected'));
      }
      if (failure === 'hard-stop-rejected') {
        fakeQuery.interrupt.mockRejectedValueOnce(new Error('control rejected'));
        await handle.abort();
      } else {
        await expect(handle.requestGracefulStop?.()).rejects.toThrow(failure === 'no-active-turn' ? 'No active Claude turn' : 'control rejected');
      }
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      stream.emit(assistantText('native follow-up remains'));
      stream.emit(turnResult('done'));
      await waitFor(() => events.some(e => e.type === 'text' && JSON.stringify(e.data).includes('native follow-up remains')), 'follow-up delivered');
    } finally { stream.end(); await handle.close(); await collected; }
  });


  it('releases active Bash retention when the native follow-up ends with empty-response error', async () => {
    const { handle, stream, events, collected } = await startSessionWithStream();
    try {
      await handle.send({ type: 'user', content: 'background work' });
      stream.emit(taskStarted('bash', 'local_bash'));
      stream.emit(turnResult('waiting'));
      await waitFor(() => events.some(e => e.type === 'done'), 'foreground done');
      stream.emit(taskNotification('bash', 'completed'));
      stream.emit(assistantText('native follow-up'));
      await waitFor(() => handle.isTurnRunning?.() === true, 'native follow-up started');
      expect(handle.countPendingWakeContinuations?.()).toBeGreaterThan(0);
      stream.emit({
        type: 'result', subtype: 'error', is_error: true, result: '',
        total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 },
      });
      await waitFor(() => events.some(e => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal === true), 'empty-response error');
      expect(handle.countPendingWakeContinuations?.()).toBe(0);
      expect(handle.isTurnRunning?.()).toBe(false);
    } finally { stream.end(); await handle.close(); await collected; }
  });

  it('keeps the output file of an ended background command readable until the session closes', async () => {
    const { agent, handle, stream } = await startSessionWithStream(undefined, { autoCollect: false });
    const session = new Session({ id: 'bash-ended-output', agentKind: 'claude-code', workDir: 'synthetic-workspace',
      handle, capabilities: agent.capabilities, logger: createNoopLogger(), turnStallMs: 0 });
    session.onEvent(() => {});
    try {
      await session.send('background work');
      stream.emit({ ...taskStarted('bash', 'local_bash'), output_file: '/tmp/claude/tasks/bash.output' });
      await waitFor(() => session.listBackgroundTasks().length === 1, 'Bash started');
      expect(session.findBackgroundTaskOutputFile('bash')).toBe('/tmp/claude/tasks/bash.output');
      stream.emit(taskNotification('bash', 'failed'));
      await waitFor(() => session.listBackgroundTasks().length === 0, 'Bash finished');
      expect(session.findBackgroundTaskOutputFile('bash')).toBe('/tmp/claude/tasks/bash.output');
      expect(session.findBackgroundTaskOutputFile('unknown')).toBeUndefined();
    } finally { stream.end(); await session.close(); }
    expect(session.findBackgroundTaskOutputFile('bash')).toBeUndefined();
  });

});
