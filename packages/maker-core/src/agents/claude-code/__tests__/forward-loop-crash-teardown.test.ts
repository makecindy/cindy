import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';

import type { AgentDeps, StartSessionOptions } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { AgentEvent } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';
import { MODEL_REQUEST_SOURCE, MODEL_SUBAGENT_USAGE } from '../../shared/tool-lifecycle.js';
import { withProjectCheckout } from '../../shared/project-checkout.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  createSdkMcpServer: (config: unknown) => config,
  tool: (name: string, description: string, schema: unknown, invoke: () => unknown) => ({ name, description, schema, invoke }),
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

import { ClaudeCodeAgent } from '../index.js';

const tempDirs: string[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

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

function createDeps(): AgentDeps {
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
  };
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
    fail(err: unknown): void {
      failure = err;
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

function createFakeQuery(stream: ReturnType<typeof createControlledStream>) {
  return {
    [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-crash-'));
  tempDirs.push(dir);
  return dir;
}

type ProjectQuery = NonNullable<StartSessionOptions['imProjectQuery']>;

async function startCrashableSession(opts?: {
  collect?: boolean;
  snapshot?: boolean | ProjectQuery;
  agent?: ClaudeCodeAgent;
  workingDir?: string;
}) {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const workingDir = opts?.workingDir ?? await makeTempDir();

  const stream = createControlledStream();
  const fakeQuery = createFakeQuery(stream);
  const inputs: unknown[] = [];
  sdkMock.query.mockImplementation((options: unknown) => {
    const prompt = (options as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    if (prompt) {
      void (async () => {
        try {
          for await (const input of prompt) inputs.push(input);
        } catch { }
      })();
    }
    return fakeQuery;
  });

  const deps = createDeps();
  const logError = vi.spyOn(deps.logger, 'error');
  const agent = opts?.agent ?? new ClaudeCodeAgent({ ...deps, registerLocalAgentProcess: () => {} });
  const handle = await agent.startSession({
    sessionId: 'session-crash',
    model: 'claude-opus-4-6',
    workingDir,
    permissionMode: 'acceptEdits',
    ...(opts?.snapshot ? {
      readOnlyTools: true,
      imProjectQuery: typeof opts.snapshot === 'object' ? opts.snapshot : {
        requested: true,
        snapshot: { commit: 'a'.repeat(40), read: async () => '', activate: async () => {} },
      },
    } : {}),
  });

  const events: AgentEvent[] = [];
  const collected = opts?.collect === false
    ? Promise.resolve()
    : (async () => {
        for await (const ev of handle.events()) {
          events.push(ev);
        }
      })();

  return { agent, handle, stream, fakeQuery, events, collected, logError, workingDir, inputs };
}

async function withTimeout(p: Promise<void>, label: string): Promise<void> {
  await Promise.race([
    p,
    new Promise<void>((_, reject) => {
      setTimeout(() => reject(new Error(`timed out: ${label}`)), 2000);
    }),
  ]);
}

afterEach(async () => {
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('ClaudeCodeAgent forward loop crash teardown', () => {
  async function withObservedChild(run: (ctx: Awaited<ReturnType<typeof startCrashableSession>>, child: SpawnedProcess, kills: () => unknown[]) => Promise<void>) {
    const ctx = await startCrashableSession();
    const { handle, stream, workingDir } = ctx;
    await handle.send({ type: 'user', content: 'hello' });
    const { options } = sdkMock.query.mock.lastCall![0] as {
      options: { spawnClaudeCodeProcess: (options: SpawnOptions) => SpawnedProcess };
    };
    const child = options.spawnClaudeCodeProcess({
      command: process.execPath, args: ['-e', 'process.stdin.resume()'], cwd: workingDir,
      env: {}, signal: new AbortController().signal,
    });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    vi.useFakeTimers();
    try {
      await run(ctx, child, () => kill.mock.calls.map(([signal]) => signal));
    } finally {
      kill.mockRestore();
      child.kill('SIGTERM');
      await exited;
      vi.useRealTimers();
      stream.end();
      await handle.close();
    }
  }

  it.each([false, true])('handles local stdout EOF with user stop pending: %s', async (stopping) => {
    await withObservedChild(async ({ handle, fakeQuery }, child, kills) => {
      const interrupt = Promise.withResolvers<void>();
      fakeQuery.interrupt.mockReturnValueOnce(interrupt.promise);
      child.stdout.emit('end');
      const stopped = stopping ? handle.abort() : undefined;
      await vi.advanceTimersByTimeAsync(250);
      if (stopping) {
        expect(fakeQuery.interrupt).toHaveBeenCalledOnce();
        expect(kills()).toEqual([]);
      } else {
        expect(kills()).toEqual(['SIGTERM']);
      }
      interrupt.resolve();
      await stopped;
    });
  });

  it.each(['idle', 'preparing', 'steer'])('rejects %s input before enqueue on stdout EOF', async mode => {
    await withObservedChild(async ({ handle, stream, inputs }, child, kills) => {
      if (mode !== 'steer') {
        stream.emit({ type: 'result', subtype: 'success', result: 'ok' });
        await vi.advanceTimersByTimeAsync(0);
        expect(handle.isTurnRunning?.()).toBe(false);
      }
      const message = { type: 'user' as const, content: 'second' };
      const preparing = mode === 'preparing' ? handle.send(message) : null;
      child.stdout.emit('end');
      if (!preparing) await vi.advanceTimersByTimeAsync(60);
      const send = preparing ?? (mode === 'steer' ? handle.steer!(message) : handle.send(message));
      await expect(send).rejects.toMatchObject({ code: 'TURN_DISPATCH_REJECTED' });
      expect(inputs).toHaveLength(1);
      expect(kills()).toEqual([]);
    });
  });

  it('keeps the process alive until its graceful stop and exit finish', async () => {
    await withObservedChild(async ({ handle, fakeQuery }, child, kills) => {
      const interrupt = Promise.withResolvers<void>();
      fakeQuery.interrupt.mockReturnValueOnce(interrupt.promise);
      const stop = handle.requestGracefulStop!();
      await vi.advanceTimersByTimeAsync(0);
      child.stdout.emit('end');
      await vi.advanceTimersByTimeAsync(636);
      const exitCode = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
      child.stdin.end();
      expect(await exitCode).toBe(0);
      interrupt.resolve();
      await stop;
      expect(kills()).toEqual([]);
    });
  });

  it.each([false, true])('rechecks EOF after the last stop times out, overlapping abort: %s', async overlap => {
    await withObservedChild(async ({ handle, fakeQuery }, child, kills) => {
      const controller = new AbortController();
      const interrupt = Promise.withResolvers<void>();
      fakeQuery.interrupt.mockReturnValueOnce(interrupt.promise);
      const stop = handle.requestGracefulStop!({ signal: controller.signal });
      await vi.advanceTimersByTimeAsync(0);
      child.stdout.emit('end');
      if (overlap) await handle.abort();
      await vi.advanceTimersByTimeAsync(5000);
      expect(kills()).toEqual([]);
      controller.abort();
      await expect(stop).rejects.toMatchObject({ name: 'AbortError' });
      expect(kills()).toEqual(['SIGTERM']);
      interrupt.resolve();
    });
  });

  it('leaves session close in charge before the SDK propagates its abort signal', async () => {
    await withObservedChild(async ({ handle }, child, kills) => {
      child.stdout.emit('end');
      await vi.advanceTimersByTimeAsync(60);
      await handle.close();
      await vi.advanceTimersByTimeAsync(4000);
      expect(kills()).toEqual([]);
    });
  });

  it('joins a silent exit of the observed child to the active protocol frame exactly once', async () => {
    const { handle, stream, events, collected, logError } = await startCrashableSession();
    await handle.send({ type: 'user', content: 'private prompt' });
    stream.emit({
      type: 'stream_event', request_id: 'req_123abc', parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'visible reply' } },
    });
    await vi.waitFor(() => expect(events.some(e => e.type === 'text')).toBe(true));
    const { options } = sdkMock.query.mock.lastCall![0] as {
      options: { spawnClaudeCodeProcess: (options: SpawnOptions) => SpawnedProcess };
    };
    const child = options.spawnClaudeCodeProcess({
      command: process.execPath, args: ['-e', 'process.exit(1)'], cwd: process.cwd(),
      env: {}, signal: new AbortController().signal,
    });
    await new Promise<void>(resolve => child.on('exit', () => resolve()));
    stream.fail(new Error('Claude Code process exited with code 1'));
    await collected;

    const errors = events.filter(e => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({
      reason: 'sdk_stream_crashed', sdkError: 'unknown', isTerminal: true,
      message: expect.stringContaining('Cause unknown'),
      processExit: {
        pid: expect.any(Number), exitCode: 1, signal: null, abortRequested: false,
        lastEventType: 'content_block_delta', lastRequestId: 'req_123abc',
      },
    });
    expect(events.filter(e => e.type === 'done')).toHaveLength(1);
    expect(JSON.stringify([errors, logError.mock.calls])).not.toMatch(/private prompt|visible reply/);
  });

  it('drops SDK stderr and previous-turn evidence when the next turn exits before its first frame', async () => {
    const { handle, stream, events, collected, logError } = await startCrashableSession();
    await handle.send({ type: 'user', content: 'first' });
    stream.emit({ type: 'result', subtype: 'success', result: 'ok', request_id: 'req_previous' });
    await vi.waitFor(() => expect(handle.isTurnRunning?.()).toBe(false));
    await handle.send({ type: 'user', content: 'second' });
    stream.fail(new Error('Claude Code process exited with code 401. stderr: HTTP 429 private HTTP body with bearer token'));
    await collected;
    const errors = events.filter(e => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({
      errorStatus: 429,
      processExit: { pid: null, exitCode: 401, signal: null, abortRequested: null, lastEventType: null, lastRequestId: null },
    });
    expect(events.filter(e => e.type === 'done')).toHaveLength(2);
    expect(JSON.stringify([errors, logError.mock.calls])).not.toMatch(/req_previous|private HTTP body|bearer token/);
  });

  it('mid-turn stream crash tears the handle down with a full failure tail', async () => {
    const { handle, stream, events, collected } = await startCrashableSession();

    await handle.send({ type: 'user', content: 'hello' });
    expect(handle.isTurnRunning?.()).toBe(true);

    stream.fail(new Error('Claude Code returned an error result: No conversation found with session ID: dead-beef'));
    await withTimeout(collected, 'event stream should end after crash teardown');

    const errIdx = events.findIndex(
      (e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'sdk_stream_crashed',
    );
    expect(errIdx, 'crash must surface a structured terminal error').toBeGreaterThanOrEqual(0);
    expect(events[errIdx]?.data).toMatchObject({ isTerminal: true });
    expect((events[errIdx]?.data as { message: string }).message).toContain('No conversation found');

    const doneEvents = events.filter((e) => e.type === 'done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]?.data).toMatchObject({ reason: 'sdk_stream_crashed' });
    const endStatusIdx = events.findIndex(
      (e, i) => i > errIdx && e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false,
    );
    expect(endStatusIdx, 'running state must be closed out').toBeGreaterThan(errIdx);
    expect(events.findIndex((e) => e.type === 'done')).toBeGreaterThan(endStatusIdx);

    expect(handle.isTurnRunning?.()).toBe(false);
    await expect(handle.send({ type: 'user', content: 'are you there?' })).rejects.toThrow(
      /input queue is closed/i,
    );
  });

  it('stream crash after a translator-finalized turn does not double-emit done (incident shape)', async () => {
    const { handle, stream, events, collected } = await startCrashableSession();

    await handle.send({ type: 'user', content: 'hello' });

    stream.emit({
      type: 'result',
      is_error: true,
      subtype: 'error_during_execution',
      stop_reason: null,
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(false);
    });
    stream.fail(new Error('Claude Code returned an error result: No conversation found with session ID: dead-beef'));
    await withTimeout(collected, 'event stream should end after post-turn crash teardown');

    const doneEvents = events.filter((e) => e.type === 'done');
    expect(doneEvents).toHaveLength(1);
    expect((doneEvents[0]?.data as { reason?: string }).reason).not.toBe('sdk_stream_crashed');

    expect(
      events.some((e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'sdk_stream_crashed'),
    ).toBe(false);

    await expect(handle.send({ type: 'user', content: 'follow-up' })).rejects.toThrow(/input queue is closed/i);
  });

  it('idle process kill after a completed turn emits no terminal error (#8831)', async () => {
    const { handle, stream, events, collected } = await startCrashableSession();

    await handle.send({ type: 'user', content: 'hello' });

    stream.emit({
      type: 'result',
      is_error: false,
      subtype: 'success',
      result: 'ok',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await vi.waitFor(() => {
      expect(handle.isTurnRunning?.()).toBe(false);
    });
    stream.fail(new Error('Claude Code process exited with code 1'));
    await withTimeout(collected, 'event stream should end after idle kill teardown');

    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    const doneEvents = events.filter((e) => e.type === 'done');
    expect(doneEvents).toHaveLength(1);
    expect((doneEvents[0]?.data as { reason?: string }).reason).not.toBe('sdk_stream_crashed');

    expect(handle.isTurnRunning?.()).toBe(false);
    await expect(handle.send({ type: 'user', content: 'follow-up' })).rejects.toThrow(/input queue is closed/i);
  });

  it('keeps a user stop followed by process exit out of the crash terminal path', async () => {
    const { handle, stream, events, collected } = await startCrashableSession();
    await handle.send({ type: 'user', content: 'hello' });
    await handle.abort();
    stream.fail(new Error('Claude Code process exited with code 1'));
    await collected;
    expect(events.some(e => e.type === 'error')).toBe(false);
    expect(handle.isTurnRunning?.()).toBe(false);
  });

  it('does not re-emit a queued continuation terminal when the stream dies mid-dispatch', async () => {
    const { handle, stream } = await startCrashableSession({ collect: false });
    const iterator = handle.events()[Symbol.asyncIterator]();
    const events: AgentEvent[] = [];
    const pullNext = async (): Promise<boolean> => {
      const step = await iterator.next();
      if (step.done) return true;
      events.push(step.value);
      return false;
    };

    await handle.send({ type: 'user', content: 'kick off background work' });
    stream.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-1',
      task_type: 'local_agent',
      tool_use_id: 'toolu-bg',
      description: 'background work',
    });
    stream.emit({
      type: 'result',
      is_error: false,
      subtype: 'success',
      result: 'ok',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    stream.emit({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-1',
      status: 'stopped',
    });

    while (events.filter((e) => e.type === 'done').length < 2) {
      if (await pullNext()) throw new Error('stream ended before cancelled-continuation done');
    }
    expect(handle.isTurnRunning?.()).toBe(true);

    stream.fail(new Error('Claude Code process exited with code 1'));
    await new Promise((r) => setTimeout(r, 0));
    await withTimeout(
      (async () => {
        while (!(await pullNext())) { }
      })(),
      'event stream should end after mid-dispatch crash teardown',
    );

    expect(events.filter((e) => e.type === 'done')).toHaveLength(2);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(handle.isTurnRunning?.()).toBe(false);
    await handle.send({ type: 'user', content: 'follow-up' });
  });

  it('natural stream end without result keeps the U2 remote-daemon teardown behavior', async () => {
    const { handle, stream, events, collected } = await startCrashableSession();

    await handle.send({ type: 'user', content: 'hello' });
    stream.end();
    await withTimeout(collected, 'event stream should end after U2 teardown');

    expect(
      events.some((e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'remote_daemon_closed'),
    ).toBe(true);
    const doneEvents = events.filter((e) => e.type === 'done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]?.data).toMatchObject({ reason: 'remote_daemon_closed' });
    expect(events).not.toContainEqual(expect.objectContaining({
      type: 'status', data: expect.objectContaining({ status: 'Done' }),
    }));
    await expect(handle.send({ type: 'user', content: 'follow-up' })).rejects.toThrow(/input queue is closed/i);
  });

  it('does not publish a second terminal status when a settled stream closes', async () => {
    const { handle, stream, events, collected } = await startCrashableSession();
    await handle.send({ type: 'user', content: 'hello' });
    stream.emit({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 120 } } } });
    stream.emit({ type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 120, output_tokens: 0 } });
    await vi.waitFor(() => expect(handle.isTurnRunning?.()).toBe(false));
    await handle.close();
    stream.end();
    await withTimeout(collected, 'settled stream should close');

    expect(events.filter(event => event.type === 'status' && (event.data as { isRunning?: boolean }).isRunning === false))
      .toMatchObject([{ data: { contextTokens: 120, tokenUsage: 120 } }]);
  });

  it('keeps a cache-only turn at zero tokens after a completed turn', async () => {
    const { handle, stream, events, collected } = await startCrashableSession();
    await handle.send({ type: 'user', content: 'first' });
    stream.emit({ type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 500, output_tokens: 75 } });
    await vi.waitFor(() => expect(handle.isTurnRunning?.()).toBe(false));
    await handle.send({ type: 'user', content: 'next' });
    stream.emit({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'cached', usage: {
        input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 40,
      } } },
    });
    stream.end();
    await withTimeout(collected, 'cache-only turn should finish');

    expect(events.filter(event => event.type === 'status' && (event.data as { isRunning?: boolean }).isRunning === false))
      .toMatchObject([{ data: { tokenUsage: 575 } }, { data: { tokenUsage: 0, contextTokens: 40 } }]);
  });

  it.each([
    { reason: 'sdk_stream_crashed', before: 'none', expected: 120 },
    { reason: 'remote_daemon_closed', before: 'none', expected: 120 },
    { reason: 'stream_end', before: 'none', expected: 120 },
    { reason: 'sdk_stream_crashed', before: 'compact_boundary', expected: 80 },
    { reason: 'sdk_stream_crashed', before: 'api_retry', expected: 120 },
  ])('settles the deferred main context on $reason (prior event: $before)', async ({ reason, before, expected }) => {
    const { handle, stream, events, collected } = await startCrashableSession();
    await handle.send({ type: 'user', content: 'hello' });
    const send = (event: object, parentToolUseId: string | null = null) =>
      stream.emit({ type: 'stream_event', parent_tool_use_id: parentToolUseId, event });
    send({ type: 'message_start', message: { id: 'first', usage: { input_tokens: 500, cache_read_input_tokens: 200 } } });
    send({ type: 'message_stop' });
    send({ type: 'message_start', message: { id: 'main', usage: { input_tokens: 120 } } });
    send({ type: 'message_delta', usage: { output_tokens: 2 } });
    send({ type: 'message_start', message: { id: 'child', usage: { input_tokens: 40 } } }, 'tool-1');
    if (before === 'compact_boundary') stream.emit({ type: 'system', subtype: before, compact_metadata: { post_tokens: 80 } });
    if (before === 'api_retry') stream.emit({ type: 'system', subtype: before });
    if (reason === 'stream_end') {
      await vi.waitFor(() => expect(handle.getUsageSnapshot()).toMatchObject({ tokenUsage: 662, contextTokens: 700 }));
      await handle.close();
    }
    if (reason === 'sdk_stream_crashed') stream.fail(new Error('SDK stream crashed'));
    else stream.end();
    await withTimeout(collected, 'synthetic turn should finish');

    const statuses = events.filter(event => event.type === 'status').map(event => event.data);
    expect(statuses.findLast(data => (data as { isRunning?: boolean }).isRunning)).toMatchObject({
      contextTokens: before === 'api_retry' ? 120 : 700,
    });
    expect(statuses.filter(data => (data as { status?: string }).status === 'Done')).toMatchObject([
      { isRunning: false, contextTokens: expected, tokenUsage: 662 },
    ]);
    expect(events.slice(-2).map(event => event.type)).toEqual(['status', 'done']);
    expect(handle.getUsageSnapshot().contextTokens).toBe(expected);
    expect(events.filter(event => event.type === 'done').map(event => event.data)).toMatchObject([
      { reason, usage: { input_tokens: 660, cache_read_input_tokens: 200, output_tokens: 2 } },
    ]);
  });

  it.each(['sdk_stream_crashed', 'remote_daemon_closed'] as const)(
    'flushes unsettled usageSegments on mid-turn %s synthetic done without dropping tokens',
    async (mode) => {
      const { handle, stream, events, collected } = await startCrashableSession();

      await handle.send({ type: 'user', content: 'hello' });
      stream.emit({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'message_start',
          message: {
            id: 'msg_in_flight',
            model: 'claude-opus-4-6',
            usage: { input_tokens: 500, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 100 },
          },
        },
      });
      stream.emit({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'message_delta',
          usage: { input_tokens: 500, output_tokens: 75, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 100 },
        },
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === 'status' && (e.data as { tokenUsage?: number }).tokenUsage === 575)).toBe(true);
      });

      if (mode === 'sdk_stream_crashed') {
        stream.fail(new Error('Claude Code process exited with code 1'));
      } else {
        stream.end();
      }
      await withTimeout(collected, `event stream should end after ${mode}`);

      expect(events.filter(event => event.type === 'status' && (event.data as { status?: string }).status === 'Done'))
        .toMatchObject([{ data: { tokenUsage: 575 } }]);
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]?.data).toMatchObject({
        reason: mode,
        usage: {
          input_tokens: 500,
          output_tokens: 75,
          cache_read_input_tokens: 4_000,
          cache_creation_input_tokens: 100,
        },
        usageSegmentsComplete: true,
        usageSegments: [
          expect.objectContaining({
            model: 'claude-opus-4-6',
            inputTokens: 500,
            outputTokens: 75,
            cacheReadTokens: 4_000,
            cacheCreateTokens: 100,
            complete: true,
          }),
        ],
        requestUsage: {
          models: [
            expect.objectContaining({
              model: 'claude-opus-4-6',
              inputTokens: 500,
              outputTokens: 75,
              cacheReadTokens: 4_000,
              cacheCreateTokens: 100,
            }),
          ],
        },
      });
      const syntheticSegments = (doneEvents[0]?.data as {
        usageSegments: Array<{ [MODEL_REQUEST_SOURCE]?: unknown; [MODEL_SUBAGENT_USAGE]?: unknown }>;
      }).usageSegments;
      expect(syntheticSegments[0]?.[MODEL_REQUEST_SOURCE]).toEqual({ agent: 'claude-code', messageId: 'msg_in_flight' });
      expect(syntheticSegments[0]?.[MODEL_SUBAGENT_USAGE]).toBeUndefined();
    },
  );

  it('clears continuation listeners and reuses a shared empty background-task snapshot on close', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-close-hygiene-'));
    tempDirs.push(dir);
    const stream = createControlledStream();
    sdkMock.query.mockReturnValue(stream);

    const agent = new ClaudeCodeAgent(createDeps());
    const handle = await agent.startSession({
      sessionId: 'claude-close-hygiene',
      workingDir: dir,
      model: 'claude-opus-4-6',
    });

    const emptyA = handle.listBackgroundTasks?.();
    const emptyB = handle.listBackgroundTasks?.();
    expect(emptyA).toEqual([]);
    expect(emptyA).toBe(emptyB);

    const listener = vi.fn();
    handle.onTurnContinuationChange?.(listener);

    await handle.close();
    stream.end();

    expect(handle.listBackgroundTasks?.()).toBe(emptyA);
    expect(listener).not.toHaveBeenCalled();
  });
});

it('waits for the observed local Claude process to exit before closing a pending checkout', async () => {
  const { handle, stream, collected, workingDir } = await startCrashableSession({ snapshot: true });
  const { options } = sdkMock.query.mock.lastCall![0] as {
    options: { spawnClaudeCodeProcess: (options: SpawnOptions) => SpawnedProcess };
  };
  const earlyChild = options.spawnClaudeCodeProcess({
    command: process.execPath, args: ['-e', 'process.exit(0)'], cwd: workingDir,
    env: {}, signal: new AbortController().signal,
  });
  await new Promise<void>((resolve) => earlyChild.once('exit', () => resolve()));
  const child = options.spawnClaudeCodeProcess({
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: workingDir,
    env: {},
    signal: new AbortController().signal,
  });
  let didExit = false;
  const exited = new Promise<void>((resolve) => child.on('exit', () => {
    didExit = true;
    resolve();
  }));
  // real-wait: keep the real child alive across close until the delayed exit
  const release = setTimeout(() => child.kill('SIGTERM'), 250);
  try {
    await handle.close({ reason: 'navigation' });
    expect(didExit).toBe(true);
  } finally {
    clearTimeout(release);
    if (!didExit) child.kill('SIGTERM');
    await exited;
    stream.end();
    await collected;
  }
});

it('bounds pending checkout close and accepts the late exit before a later close', async () => {
  const { handle, stream, collected, workingDir } = await startCrashableSession({ snapshot: true });
  const { options } = sdkMock.query.mock.lastCall![0] as {
    options: { spawnClaudeCodeProcess: (options: SpawnOptions) => SpawnedProcess };
  };
  const spawnOptions: SpawnOptions = {
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: workingDir,
    env: {}, signal: new AbortController().signal,
  };
  const child = options.spawnClaudeCodeProcess(spawnOptions);
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  try {
    await expect(handle.close({ reason: 'navigation' })).rejects.toThrow('Timed out waiting for the local Claude process to exit');
    expect(() => options.spawnClaudeCodeProcess(spawnOptions)).toThrow('Claude checkout session is closed');
  } finally {
    child.kill('SIGTERM');
    await exited;
    stream.end();
    await collected;
  }
  await expect(handle.close({ reason: 'navigation' })).resolves.toBeUndefined();
});

it('waits for all earlier read-only Claude processes across checkout retries and cancellation', async () => {
  const workingDir = await makeTempDir();
  const children: Array<{ process: SpawnedProcess; exit: Promise<void>; exited: boolean }> = [];
  const exitsAtActivation: boolean[][] = [];
  const activate = vi.fn(async () => {
    exitsAtActivation.push(children.map(child => child.exited));
    await fs.rmdir(workingDir);
    await fs.mkdir(workingDir);
  });
  const query: ProjectQuery = {
    requested: false,
    snapshot: { commit: 'a'.repeat(40), read: async () => '', activate },
  };
  const initial = await startCrashableSession({ collect: false, snapshot: query, workingDir });
  const sessions = [initial];
  const reopen = vi.fn(async () => {
    const next = await startCrashableSession({ collect: false, snapshot: query, workingDir, agent: initial.agent });
    sessions.push(next);
    return next.handle;
  });
  const resume = vi.fn(async () => {
    const next = await startCrashableSession({ collect: false, workingDir, agent: initial.agent });
    sessions.push(next);
    return next.handle;
  });
  const handle = withProjectCheckout(initial.handle, query, resume, undefined, reopen);
  const events: AgentEvent[] = [];
  const collected = (async () => {
    for await (const event of handle.events()) events.push(event);
  })();
  const errors = () => events.filter(event => event.type === 'error');
  const preparing = () => events.filter(event => event.type === 'status' &&
    (event.data as { status?: string }).status === 'Preparing isolated worktree');
  const cancelled = () => events.filter(event => event.type === 'done' &&
    (event.data as { cancelled?: boolean }).cancelled);
  const requestCheckout = async () => {
    await handle.send({ type: 'user', content: 'Edit project' });
    const { options } = sdkMock.query.mock.lastCall![0] as {
      options: { spawnClaudeCodeProcess: (options: SpawnOptions) => SpawnedProcess };
    };
    const spawned = options.spawnClaudeCodeProcess({
      command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: workingDir, env: {}, signal: new AbortController().signal,
    });
    const child = { process: spawned, exited: false, exit: Promise.resolve() };
    child.exit = new Promise<void>(resolve => spawned.once('exit', () => {
      child.exited = true;
      resolve();
    }));
    children.push(child);
    query.requested = true;
    sessions.at(-1)!.stream.emit({
      type: 'result', subtype: 'success', is_error: false, result: 'ok',
      stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 },
    });
    return child;
  };
  try {
    const old = await requestCheckout();
    await vi.waitFor(() => {
      expect(errors()).toHaveLength(1);
      expect(handle.isTurnRunning?.()).toBe(false);
    }, { timeout: 4_000 });
    expect(old.exited).toBe(false);
    expect(activate).not.toHaveBeenCalled();
    expect(errors()[0].data).toMatchObject({ message: expect.stringContaining('Timed out waiting for the local Claude process to exit') });

    const retry = await requestCheckout();
    await vi.waitFor(() => expect(preparing()).toHaveLength(2));
    retry.process.kill('SIGTERM');
    await retry.exit;
    await vi.waitFor(() => {
      expect(errors()).toHaveLength(2);
      expect(handle.isTurnRunning?.()).toBe(false);
    }, { timeout: 4_000 });
    expect(old.exited).toBe(false);
    expect(activate).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(errors()[1].data).toMatchObject({ message: expect.stringContaining('Timed out waiting for the local Claude process to exit') });
    expect(await fs.readdir(workingDir)).toEqual([]);

    const interrupted = await requestCheckout();
    await vi.waitFor(() => expect(preparing()).toHaveLength(3));
    await handle.abort();
    interrupted.process.kill('SIGTERM');
    await interrupted.exit;
    await vi.waitFor(() => {
      expect(cancelled()).toHaveLength(1);
      expect(handle.isTurnRunning?.()).toBe(false);
    }, { timeout: 4_000 });
    expect(old.exited).toBe(false);
    expect(activate).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();

    const final = await requestCheckout();
    await vi.waitFor(() => expect(preparing()).toHaveLength(4));
    old.process.kill('SIGTERM');
    await old.exit;
    final.process.kill('SIGTERM');
    await final.exit;
    await vi.waitFor(() => expect(resume).toHaveBeenCalledOnce());
    expect(activate).toHaveBeenCalledOnce();
    expect(reopen).toHaveBeenCalledTimes(3);
    expect(exitsAtActivation).toEqual([[true, true, true, true]]);
    expect(children.every(child => child.exited)).toBe(true);
  } finally {
    for (const child of children) if (!child.exited) child.process.kill('SIGTERM');
    await Promise.all(children.map(child => child.exit));
    await handle.close({ reason: 'navigation' });
    for (const session of sessions) session.stream.end();
    await collected;
  }
}, 15_000);
