import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { AgentEvent } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

import { ClaudeCodeAgent } from '../index.js';
import { sanitizeClaudeProjectKey } from '../claude-projects-fs.js';
import { Session } from '../../../session.js';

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
    isIdle(): boolean {
      return items.length === 0 && waiter !== null;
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-autoturn-'));
  tempDirs.push(dir);
  return dir;
}

async function startSessionWithStream(
  throughSession = false,
  opts?: { resumeSessionId?: string; providerId?: string; model?: string },
) {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const workingDir = await makeTempDir();
  if (opts?.resumeSessionId) {
    const normalized = await fs.realpath(workingDir);
    const projectDir = path.join(configDir, 'projects', sanitizeClaudeProjectKey(normalized));
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, `${opts.resumeSessionId}.jsonl`), '{"type":"summary"}\n', 'utf8');
  }

  const stream = createControlledStream();
  const fakeQuery = createFakeQuery(stream);
  sdkMock.query.mockImplementation((options: unknown) => {
    const prompt = (options as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    if (prompt) {
      void (async () => {
        try {
          for await (const _ of prompt) { }
        } catch { }
      })();
    }
    return fakeQuery;
  });

  const agent = new ClaudeCodeAgent(createDeps());
  const handle = await agent.startSession({
    sessionId: 'session-auto-turn',
    model: opts?.model ?? 'claude-opus-4-6',
    providerId: opts?.providerId,
    workingDir,
    permissionMode: 'acceptEdits',
    ...(opts?.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
  });

  const events: AgentEvent[] = [];
  const session = throughSession ? new Session({
    id: 'session-auto-turn', agentKind: 'claude-code', workDir: workingDir,
    handle, capabilities: {} as never, logger: createNoopLogger(),
  }) : undefined;
  session?.onEvent((event) => events.push(event));
  const collected = session ? Promise.resolve() : (async () => {
    for await (const ev of handle.events()) {
      events.push(ev);
    }
  })();

  return { agent, handle, stream, fakeQuery, events, collected, session };
}

function emptyZeroTurnStartupResult(sessionId = 'sdk-resumed'): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 0,
    stop_reason: null,
    duration_ms: 30,
    duration_api_ms: 0,
    result: '',
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    session_id: sessionId,
  };
}

function successResult(): Record<string, unknown> {
  return {
    type: 'result',
    is_error: false,
    subtype: 'success',
    result: 'ok',
    stop_reason: 'end_turn',
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

function assistantText(text: string): Record<string, unknown> {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  };
}

async function waitFor(cond: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 2000;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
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

describe('ClaudeCodeAgent auto-continued turn in-flight tracking', () => {
  it.each([
    { generic: 1, opus: 48, overage: 0, expected: 48 },
    { generic: 48, opus: 1, overage: 0, expected: 48 },
    { generic: 1, opus: 2, overage: 48, expected: 48 },
  ])('uses the last applicable Opus weekly reset ($generic / $opus / $overage)', async ({ generic, opus, overage, expected }) => {
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model: 'claude-sonnet-4-6' });
    const now = Math.floor(Date.now() / 1000);
    const reject = (rateLimitType: string, resetsAt: number) => stream.emit({
      type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType, resetsAt },
    });
    try {
      await session!.send('start');
      reject('seven_day_overage_included', now + 72 * 3600);
      stream.emit(successResult());
      await waitFor(() => events.some(e => e.type === 'done'), 'earlier turn');
      events.length = 0;
      await session!.send('quota');
      reject('seven_day', now + generic * 3600);
      reject('seven_day_opus', (now + opus * 3600) * 1000);
      if (overage) reject('seven_day_overage_included', now + overage * 3600);
      reject('seven_day_sonnet', now + 96 * 3600);
      reject('five_hour', now + 100 * 3600);
      const result = "You've hit your weekly limit";
      stream.emit({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: null,
        message: { id: 'main', model: 'claude-opus-4-6', content: [{ type: 'text', text: result }] } });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result });
      await waitFor(() => events.some(e => e.type === 'done'), 'Opus settled');
      expect(events.filter(e => e.type === 'error').map(e => e.data)).toEqual([
        expect.objectContaining({ isTerminal: true, sdkError: 'rate_limit', usageLimit: true, usageResetAt: (now + expected * 3600) * 1000 }),
      ]);
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it.each([
    { window: 'seven_day', assistant: 'weekly', result: 'weekly', match: true },
    { window: 'five_hour', assistant: '', result: 'session', state: 'result-only', match: true },
    { window: 'seven_day', assistant: 'weekly', result: 'weekly', state: 'multiple', match: true },
    { window: 'seven_day', assistant: 'weekly', result: '', state: 'network' },
    { window: 'seven_day', assistant: 'weekly', result: '', match: true },
    { window: 'seven_day_opus', assistant: 'weekly', result: 'weekly', match: true },
    { window: 'five_hour', assistant: 'session', result: 'session', match: true },
    { window: 'seven_day_sonnet', assistant: 'weekly', result: 'weekly' },
    { window: 'five_hour', assistant: 'weekly', result: 'weekly' },
    { window: 'seven_day', assistant: 'session', result: 'weekly' },
    { window: 'seven_day', assistant: '', result: '' },
    { window: 'seven_day', assistant: 'weekly', result: 'weekly', state: 'expired' },
    { window: 'seven_day', assistant: 'weekly', result: 'weekly', state: 'allowed' },
    { window: 'seven_day', assistant: 'weekly', result: 'weekly', state: 'child' },
    { window: 'seven_day', assistant: 'weekly', result: 'weekly', state: 'refusal' },
    { window: 'seven_day', assistant: 'weekly', result: 'weekly', state: 'abort' },
  ])('checks explicit HTTP 429 period against a previous turn (%#)', async ({ window, assistant, result, match, state }) => {
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model: 'claude-sonnet-4-6' });
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const info = { rateLimitType: window, resetsAt };
    const text = (period: string) => period ? "You've hit your " + period + ' limit' : 'Too Many Requests';
    const clock = vi.spyOn(Date, 'now');
    try {
      await session!.send('first');
      stream.emit({ type: 'rate_limit_event', rate_limit_info: { ...info, status: 'rejected' } });
      if (state === 'multiple') {
        stream.emit({ type: 'rate_limit_event', rate_limit_info: { ...info, status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: resetsAt + 100 } });
      }
      stream.emit(successResult());
      await waitFor(() => events.some(e => e.type === 'done'), 'previous turn settled');
      events.length = 0;
      if (state === 'expired') clock.mockReturnValue(resetsAt * 1000);
      await session!.send('retry');
      if (state === 'allowed') stream.emit({ type: 'rate_limit_event', rate_limit_info: { ...info, status: 'allowed' } });
      const parent = state === 'child' ? 'task' : null;
      if (state !== 'result-only') {
        stream.emit({ type: 'system', subtype: 'api_retry', error_status: 429, error: 'rate_limit_error',
          attempt: 1, max_retries: 3, parent_tool_use_id: parent });
        stream.emit({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: parent,
          message: { id: 'request', model: 'claude-opus-4-6', content: [{ type: 'text', text: text(assistant) }] } });
      }
      if (state === 'abort') await session!.abort();
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error',
        stop_reason: state === 'refusal' ? 'refusal' : 'stop_sequence',
        result: state === 'network' ? 'API Error: Connection closed mid-response.' :
          result ? 'API Error: HTTP 429: ' + text(result) : 'Usage limit reached' });
      await waitFor(() => events.some(e => e.type === 'done'), '429 settled');
      const errors = events.filter(e => e.type === 'error');
      if (state === 'result-only') {
        expect(errors.map(e => e.data)).toEqual([expect.objectContaining({ isTerminal: true, errorStatus: 429, usageResetAt: resetsAt * 1000 })]);
        return;
      }
      expect(errors[0].data).toMatchObject({ isTerminal: false, willRetry: true, errorStatus: 429 });
      expect(errors).toHaveLength(state === 'abort' ? 1 : 2);
      if (state === 'abort') return;
      const terminal = errors[1].data;
      expect(terminal).toMatchObject({ isTerminal: true, errorStatus: 429 });
      if (match) expect(terminal).toHaveProperty('usageResetAt', (resetsAt + (state === 'multiple' ? 100 : 0)) * 1000);
      else expect(terminal).not.toHaveProperty('usageResetAt');
    } finally {
      clock.mockRestore();
      stream.end();
      await session!.close();
    }
  });

  it.each([
    { label: 'same-turn-subagent-quota', source: 'same-turn', childError: 'rate_limit', childText: "You've hit your weekly limit", mainFailed: true, expectedReset: true, expectedSdkError: 'rate_limit', expectedMessage: "You've hit your weekly limit" },
    { label: 'cached-subagent-quota', source: 'cached', childError: 'rate_limit', childText: "You've hit your weekly limit", mainFailed: true, expectedReset: true, expectedSdkError: 'rate_limit', expectedMessage: "You've hit your weekly limit" },
    { label: 'same-turn-subagent-500', source: 'same-turn', childError: 'server_error', childText: 'API Error: 500', mainFailed: true, expectedReset: true, expectedSdkError: 'rate_limit', expectedMessage: "You've hit your weekly limit" },
    { label: 'cached-subagent-500', source: 'cached', childError: 'server_error', childText: 'API Error: 500', mainFailed: true, expectedReset: true, expectedSdkError: 'rate_limit', expectedMessage: "You've hit your weekly limit" },
    { label: 'subagent-only-quota', source: 'same-turn', childError: 'rate_limit', childText: "You've hit your weekly limit", mainFailed: false, expectedReset: false, expectedSdkError: 'rate_limit', expectedMessage: "You've hit your weekly limit" },
  ] as const)('preserves main quota error when a subagent assistant error arrives before result ($label)', async ({ source, childError, childText, mainFailed, expectedReset, expectedSdkError, expectedMessage }) => {
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model: 'claude-opus-4-6' });
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const weekly = "You've hit your weekly limit";
    try {
      if (source === 'cached') {
        await session!.send('first');
        stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt } });
        stream.emit(successResult());
        await waitFor(() => events.some(e => e.type === 'done'), 'cached turn settled');
        events.length = 0;
      }
      await session!.send('quota');
      if (source === 'same-turn') {
        stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt } });
      }
      if (mainFailed) {
        stream.emit({
          type: 'assistant',
          error: 'rate_limit',
          parent_tool_use_id: null,
          request_id: 'req-main-1',
          message: { id: 'main', model: 'claude-opus-4-6', content: [{ type: 'text', text: weekly }] },
        });
      }
      stream.emit({
        type: 'assistant',
        error: childError,
        parent_tool_use_id: 'sub-task',
        request_id: 'req-sub-1',
        message: { id: 'sub', model: 'claude-opus-4-6', content: [{ type: 'text', text: childText }] },
      });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result: weekly });
      await waitFor(() => events.some(e => e.type === 'done'), 'subagent assistant error turn settled');
      const terminal = events.filter(e => e.type === 'error').at(-1)?.data as Record<string, unknown>;
      expect(terminal).toMatchObject({ isTerminal: true, sdkError: expectedSdkError, message: expectedMessage });
      if (expectedReset) {
        expect(terminal).toHaveProperty('usageResetAt', resetsAt * 1000);
        expect(terminal.errorStatus).not.toBe(500);
        if (source === 'same-turn') expect(terminal.usageLimit).toBe(true);
      } else {
        expect(terminal).not.toHaveProperty('usageResetAt');
      }
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it('keeps a subagent login error when an api_retry preceded it and result is empty', async () => {
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model: 'claude-opus-4-6' });
    try {
      await session!.send('subagent-retry-login');
      stream.emit({
        type: 'system',
        subtype: 'api_retry',
        error_status: 429,
        error: 'rate_limit',
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 1000,
      });
      stream.emit({
        type: 'assistant',
        error: 'authentication_failed',
        parent_tool_use_id: 'sub-task',
        request_id: 'req-sub-login',
        message: { id: 'sub-login', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'Please run /login' }] },
      });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result: '' });
      await waitFor(() => events.some(e => e.type === 'done'), 'subagent login error settled');
      const terminal = events.filter(e => e.type === 'error').at(-1)?.data as Record<string, unknown>;
      expect(terminal).toMatchObject({ isTerminal: true, sdkError: 'authentication_failed', message: 'Please run /login' });
      expect(terminal).not.toHaveProperty('usageResetAt');
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it('omits usageResetAt when a subagent weekly limit follows an api_retry without a main assistant error', async () => {
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model: 'claude-opus-4-6' });
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const weekly = "You've hit your weekly limit";
    try {
      await session!.send('first');
      stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt } });
      stream.emit(successResult());
      await waitFor(() => events.some(e => e.type === 'done'), 'cached turn settled');
      events.length = 0;

      await session!.send('subagent-retry-weekly');
      stream.emit({
        type: 'system',
        subtype: 'api_retry',
        error_status: 429,
        error: 'rate_limit',
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 1000,
      });
      stream.emit({
        type: 'assistant',
        error: 'rate_limit',
        parent_tool_use_id: 'sub-task',
        request_id: 'req-sub-weekly',
        message: { id: 'sub-weekly', model: 'claude-opus-4-6', content: [{ type: 'text', text: weekly }] },
      });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result: weekly });
      await waitFor(() => events.some(e => e.type === 'done'), 'subagent weekly error settled');
      const terminal = events.filter(e => e.type === 'error').at(-1)?.data as Record<string, unknown>;
      expect(terminal).toMatchObject({ isTerminal: true, sdkError: 'rate_limit', message: weekly });
      expect(terminal).not.toHaveProperty('usageResetAt');
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it('replaces an earlier main error when the main conversation emits a newer assistant error', async () => {
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model: 'claude-opus-4-6' });
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    try {
      await session!.send('quota-then-500');
      stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt } });
      stream.emit({
        type: 'assistant',
        error: 'rate_limit',
        parent_tool_use_id: null,
        request_id: 'req-main-1',
        message: { id: 'main-1', model: 'claude-opus-4-6', content: [{ type: 'text', text: "You've hit your weekly limit" }] },
      });
      stream.emit({
        type: 'assistant',
        error: 'server_error',
        parent_tool_use_id: null,
        request_id: 'req-main-2',
        message: { id: 'main-2', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'API Error: 500' }] },
      });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result: 'API Error: 500' });
      await waitFor(() => events.some(e => e.type === 'done'), 'newer main error settled');
      const terminal = events.filter(e => e.type === 'error').at(-1)?.data as Record<string, unknown>;
      expect(terminal).toMatchObject({ isTerminal: true, sdkError: 'server_error', message: 'API Error: 500' });
      expect(terminal).not.toHaveProperty('usageResetAt');
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it('uses the 5-hour reset instead of a previous turn weekly reset on a subsequent session limit', async () => {
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model: 'claude-opus-4-6' });
    const now = Math.floor(Date.now() / 1000);
    const weeklyReset = now + 72 * 3600;
    const fiveHourReset = now + 5 * 3600;
    try {
      await session!.send('weekly-turn');
      stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: weeklyReset } });
      stream.emit({
        type: 'assistant',
        error: 'rate_limit',
        parent_tool_use_id: null,
        message: { id: 'weekly-1', model: 'claude-opus-4-6', content: [{ type: 'text', text: "You've hit your weekly limit" }] },
      });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result: "You've hit your weekly limit" });
      await waitFor(() => events.some(e => e.type === 'done'), 'weekly turn settled');
      const firstTerminal = events.filter(e => e.type === 'error').at(-1)?.data as Record<string, unknown>;
      expect(firstTerminal).toMatchObject({ isTerminal: true, usageResetAt: weeklyReset * 1000 });

      events.length = 0;
      await session!.send('session-turn');
      stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: fiveHourReset } });
      stream.emit({
        type: 'assistant',
        error: 'rate_limit',
        parent_tool_use_id: null,
        message: { id: 'session-2', model: 'claude-opus-4-6', content: [{ type: 'text', text: "You've hit your session limit" }] },
      });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result: "You've hit your session limit" });
      await waitFor(() => events.some(e => e.type === 'done'), 'session turn settled');
      const secondTerminal = events.filter(e => e.type === 'error').at(-1)?.data as Record<string, unknown>;
      expect(secondTerminal).toMatchObject({ isTerminal: true, sdkError: 'rate_limit', usageResetAt: fiveHourReset * 1000 });
      expect(secondTerminal.usageResetAt).not.toBe(weeklyReset * 1000);
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it('does not carry a previous turn weekly reset into a subsequent HTTP 500 error', async () => {
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model: 'claude-opus-4-6' });
    const weeklyReset = Math.floor(Date.now() / 1000) + 72 * 3600;
    try {
      await session!.send('weekly-turn');
      stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: weeklyReset } });
      stream.emit({
        type: 'assistant',
        error: 'rate_limit',
        parent_tool_use_id: null,
        message: { id: 'weekly-1', model: 'claude-opus-4-6', content: [{ type: 'text', text: "You've hit your weekly limit" }] },
      });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result: "You've hit your weekly limit" });
      await waitFor(() => events.some(e => e.type === 'done'), 'weekly turn settled');
      const firstTerminal = events.filter(e => e.type === 'error').at(-1)?.data as Record<string, unknown>;
      expect(firstTerminal).toMatchObject({ isTerminal: true, usageResetAt: weeklyReset * 1000 });

      events.length = 0;
      await session!.send('server-500-turn');
      stream.emit({
        type: 'assistant',
        error: 'server_error',
        parent_tool_use_id: null,
        message: { id: 'err-500', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'API Error: 500' }] },
      });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result: 'API Error: 500' });
      await waitFor(() => events.some(e => e.type === 'done'), '500 turn settled');
      const secondTerminal = events.filter(e => e.type === 'error').at(-1)?.data as Record<string, unknown>;
      expect(secondTerminal).toMatchObject({ isTerminal: true, sdkError: 'server_error', message: 'API Error: 500' });
      expect(secondTerminal).not.toHaveProperty('usageResetAt');
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it('delivers a quota failure and reset deadline when an automatic turn produces no text', async () => {
    const { session, stream, events } = await startSessionWithStream(true);
    const resetAtSec = Math.floor(Date.now() / 1000) + 3600;
    const message = "You've reached your Fable limit. Switch to another model to continue.";
    try {
      await session!.send('kick off background work');
      stream.emit(successResult());
      await waitFor(() => events.some(e => e.type === 'done'), 'initial success');
      events.length = 0;
      stream.emit({ type: 'rate_limit_event', rate_limit_info: {
        status: 'rejected', rateLimitType: 'seven_day_overage_included', resetsAt: resetAtSec,
      } });
      stream.emit({ ...assistantText(message), error: 'rate_limit' });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result: message });
      await waitFor(() => events.some(e => e.type === 'done'), 'quota turn done');
      expect(events.filter(e => e.type === 'error').map(e => e.data)).toEqual([
        expect.objectContaining({ message, sdkError: 'rate_limit', isTerminal: true,
          usageResetAt: resetAtSec * 1000 }),
      ]);
      expect(events.some(e => e.type === 'text')).toBe(false);
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it.each(['provider wake', 'provider wake with stream start', 'subagent rejection'] as const)(
    'settles native SDK quota and transport signals separately after %s', async scenario => {
      const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model: 'claude-sonnet-4-6' });
      const sdkSession = session!;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1794574745138);
      const resetsAt = 1794607200;
      const providerWake = scenario !== 'subagent rejection';
      const weekly = "You've hit your weekly limit · resets 5pm";
      const network = 'API Error: The operation timed out.';
      const errorEnvelope = {
        ...assistantText(network), error: 'server_error', parent_tool_use_id: null,
      };
      try {
        await sdkSession.send('start work');
        if (providerWake) {
          stream.emit(successResult());
          await waitFor(() => events.some(e => e.type === 'done'), 'initial turn settled');
          events.length = 0;
        }
        stream.emit({
          type: 'rate_limit_event', session_id: 'sdk-session',
          rate_limit_info: {
            status: 'rejected', resetsAt,
            rateLimitType: providerWake ? 'seven_day' : 'seven_day_opus',
          },
        });
        if (scenario === 'provider wake with stream start') {
          stream.emit({ type: 'stream_event', parent_tool_use_id: null, event: {
            type: 'message_start', message: { id: 'wake', model: 'claude-sonnet-4-6' },
          } });
        }
        if (scenario === 'subagent rejection') {
          stream.emit({
            ...assistantText(weekly), error: 'rate_limit', parent_tool_use_id: 'opus-task',
          });
          stream.emit({
            type: 'rate_limit_event', session_id: 'sdk-session',
            rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt },
          });
          stream.emit({ ...assistantText('Main Sonnet request continued.'), parent_tool_use_id: null });
        }
        stream.emit(errorEnvelope);
        stream.emit({
          ...successResult(), is_error: true, terminal_reason: 'api_error', stop_reason: 'stop_sequence',
          result: providerWake ? weekly : network,
        });
        await waitFor(() => events.some(e => e.type === 'done'), 'SDK error turn settled');
        const errors = events.filter(e => e.type === 'error');
        expect(errors).toHaveLength(1);
        if (providerWake) {
          expect(errors[0].data).toMatchObject({
            message: weekly, sdkError: 'rate_limit', isTerminal: true, usageLimit: true, usageResetAt: resetsAt * 1000,
          });
        } else {
          expect(errors[0].data).toMatchObject({ message: network, sdkError: 'server_error', isTerminal: true });
          expect(errors[0].data).not.toHaveProperty('usageLimit');
          expect(errors[0].data).not.toHaveProperty('usageResetAt');
        }
      } finally {
        clock.mockRestore();
        stream.end();
        await sdkSession.close();
      }
    },
  );

  it.each([
    { configured: 'sonnet', child: false, matches: false },
    { configured: 'sonnet', child: true, matches: false },
    { configured: 'opus', child: false, matches: true },
  ])('checks a single cached Opus window for a generic $configured rate limit (child=$child)', async ({
    configured, child, matches,
  }) => {
    const model = `claude-${configured}-4-6`;
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model });
    const resetsAt = Math.floor(Date.now() / 1000) + 168 * 3600;
    const result = 'Usage limit reached';
    try {
      await session!.send('start work');
      stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt } });
      if (child) stream.emit({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: 'opus-task',
        message: { id: 'child', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'Opus weekly limit' }] } });
      stream.emit({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: null,
        message: { id: 'main', model, content: [{ type: 'text', text: result }] } });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result });
      await waitFor(() => events.some(e => e.type === 'done'), 'generic limit settled');
      const errors = events.filter(e => e.type === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0].data).toMatchObject({ isTerminal: true, sdkError: 'rate_limit', usageLimit: true });
      if (matches) expect(errors[0].data).toHaveProperty('usageResetAt', resetsAt * 1000);
      else expect(errors[0].data).not.toHaveProperty('usageResetAt');
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it.each([
    { configured: 'opus', streamed: 'sonnet', id: 'main', matches: false },
    { configured: 'sonnet', streamed: 'opus', id: 'main', matches: true },
    { configured: 'sonnet', streamed: 'opus', id: 'other', matches: false },
  ])('matches a synthetic $id error to the streamed $streamed request on configured $configured', async ({
    configured, streamed, id, matches,
  }) => {
    const { session, stream, events } = await startSessionWithStream(true, {
      providerId: 'anthropic', model: `claude-${configured}-4-6`,
    });
    const resetsAt = Math.floor(Date.now() / 1000) + 168 * 3600;
    const network = 'API Error: Connection closed mid-response.';
    const result = "You've hit your weekly limit";
    try {
      await session!.send('start work');
      stream.emit({ type: 'stream_event', parent_tool_use_id: null, event: {
        type: 'message_start', message: { id: 'main', model: `claude-${streamed}-4-6` },
      } });
      stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt } });
      stream.emit({ type: 'assistant', error: 'server_error', parent_tool_use_id: null,
        message: { id, model: '<synthetic>', content: [{ type: 'text', text: network }] } });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result });
      await waitFor(() => events.some(e => e.type === 'done'), 'synthetic error settled');
      const errors = events.filter(e => e.type === 'error');
      expect(errors).toHaveLength(1);
      if (matches) {
        expect(errors[0].data).toMatchObject({ message: result, sdkError: 'rate_limit', usageLimit: true, usageResetAt: resetsAt * 1000 });
      } else {
        expect(errors[0].data).toMatchObject({ message: network, sdkError: 'server_error' });
        expect(errors[0].data).not.toHaveProperty('usageLimit');
        expect(errors[0].data).not.toHaveProperty('usageResetAt');
      }
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it.each([
    { window: 'seven_day_sonnet', limit: '5-hour', result: 'Usage limit reached' },
    { window: 'seven_day_sonnet', limit: '5-hour', result: '' },
    { window: 'five_hour', limit: 'weekly', result: 'Usage limit reached' },
    { window: 'seven_day_sonnet', limit: '5-hour', result: "You've hit your weekly limit" },
    { window: 'five_hour', limit: '5-hour', result: 'Usage limit reached', matches: true },
  ])('checks $window against a $limit assistant limit and result "$result"', async ({ window, limit, result, matches }) => {
    const model = 'claude-sonnet-4-6';
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model });
    const resetsAt = Math.floor(Date.now() / 1000) + (window === 'five_hour' ? 5 : 168) * 3600;
    const text = `You've hit your ${limit} limit`;
    try {
      await session!.send('start work');
      stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: window, resetsAt } });
      stream.emit({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: null,
        message: { id: 'main', model, content: [{ type: 'text', text }] } });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result });
      await waitFor(() => events.some(e => e.type === 'done'), 'assistant limit settled');
      const errors = events.filter(e => e.type === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0].data).toMatchObject({ isTerminal: true, sdkError: 'rate_limit', message: text });
      if (matches) expect(errors[0].data).toHaveProperty('usageResetAt', resetsAt * 1000);
      else expect(errors[0].data).not.toHaveProperty('usageResetAt');
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it.each([
    { configured: 'opus', streamed: 'sonnet', matches: false },
    { configured: 'sonnet', streamed: 'opus', matches: true },
    { configured: 'sonnet', streamed: 'sonnet', previous: true, matches: false },
    { configured: 'sonnet', streamed: 'sonnet', child: true, matches: false },
  ])('uses only the open main request for a result without an assistant (%#)', async ({
    configured, streamed, matches, previous, child,
  }) => {
    const { session, stream, events } = await startSessionWithStream(true, {
      providerId: 'anthropic', model: `claude-${configured}-4-6`,
    });
    const resetsAt = Math.floor(Date.now() / 1000) + 168 * 3600;
    const start = (id: string, family: string, parent: string | null = null) => stream.emit({
      type: 'stream_event', parent_tool_use_id: parent,
      event: { type: 'message_start', message: { id, model: `claude-${family}-4-6` } },
    });
    try {
      await session!.send('start work');
      if (previous) start('previous', 'opus');
      start('main', streamed);
      if (child) start('main', 'opus', 'child-task');
      stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt } });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result: "You've hit your weekly limit" });
      await waitFor(() => events.some(e => e.type === 'done'), 'result-only limit settled');
      const errors = events.filter(e => e.type === 'error');
      expect(errors).toHaveLength(1);
      if (matches) {
        expect(errors[0].data).toMatchObject({ sdkError: 'rate_limit', usageLimit: true, usageResetAt: resetsAt * 1000 });
      } else {
        expect(errors[0].data).not.toHaveProperty('usageResetAt');
      }
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it.each([
    { configured: 'opus', streamed: 'sonnet' },
    { configured: 'sonnet', streamed: 'opus' },
    { configured: 'opus', previous: 'opus', streamed: 'sonnet' },
    { configured: 'sonnet', previous: 'opus', streamed: 'sonnet' },
    { configured: 'sonnet', previous: 'sonnet', streamed: 'opus' },
    { configured: 'opus', previous: 'sonnet', streamed: 'opus' },
    { configured: 'sonnet', previous: 'sonnet', streamed: 'opus', child: true },
    { configured: 'opus', streamed: 'sonnet', childRetry: true },
    { configured: 'sonnet', previous: 'sonnet', streamed: 'opus', current: true },
    { configured: 'opus', previous: 'opus', streamed: 'sonnet', current: true, noEvidence: true },
  ])('matches a result after api_retry to the new main request (%#)', async ({
    configured, previous, streamed, child, childRetry, current, noEvidence,
  }) => {
    const { session, stream, events } = await startSessionWithStream(true, {
      providerId: 'anthropic', model: `claude-${configured}-4-6`,
    });
    const resetsAt = Math.floor(Date.now() / 1000) + 168 * 3600;
    const model = `claude-${streamed}-4-6`;
    const network = 'API Error: Connection closed mid-response.';
    const result = noEvidence ? network : "You've hit your weekly limit";
    try {
      await session!.send('start work');
      if (previous) stream.emit({ type: 'assistant', error: 'server_error', parent_tool_use_id: null, uuid: 'old-error',
        message: { id: 'old', model: `claude-${previous}-4-6`, content: [{ type: 'text', text: 'API Error: The operation timed out.' }] } });
      stream.emit({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, error: 'server_error',
        error_status: 500, parent_tool_use_id: childRetry ? 'task' : null });
      stream.emit({ type: 'stream_event', parent_tool_use_id: null, event: {
        type: 'message_start', message: { id: 'main', model },
      } });
      if (child) stream.emit({ type: 'stream_event', parent_tool_use_id: 'task', event: {
        type: 'message_start', message: { id: 'main', model: 'claude-sonnet-4-6' },
      } });
      if (!noEvidence) stream.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt } });
      if (current) stream.emit({ type: 'assistant', error: 'server_error', parent_tool_use_id: null, uuid: 'current-error',
        message: { id: 'main', model, content: [{ type: 'text', text: network }] } });
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', result });
      await waitFor(() => events.some(e => e.type === 'done'), 'retried request settled');
      const errors = events.filter(e => e.type === 'error');
      expect(errors).toHaveLength(2);
      expect(errors[0].data).toMatchObject({ isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 3 });
      const terminal = errors[1];
      if (streamed === 'opus') {
        expect(terminal.data).toMatchObject({ message: result, sdkError: 'rate_limit', isTerminal: true,
          usageLimit: true, usageResetAt: resetsAt * 1000 });
      } else {
        expect(terminal.data).toMatchObject({ sdkError: 'server_error', isTerminal: true });
        expect(terminal.data).not.toHaveProperty('usageLimit');
        expect(terminal.data).not.toHaveProperty('usageResetAt');
      }
      if (childRetry) {
        expect(terminal.agentMeta).toBeUndefined();
        return;
      }
      expect(terminal.agentMeta).toMatchObject({ requestId: 'main', model });
      if (current) expect(terminal.agentMeta).toHaveProperty('uuid', 'current-error');
      else expect(terminal.agentMeta).not.toHaveProperty('uuid');
      if (noEvidence) {
        expect(terminal.data).toHaveProperty('message', network);
        expect(terminal.data).not.toHaveProperty('errorStatus');
      }
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it.each([
    { scenario: 'Sonnet five-hour limit after Opus child', window: 'seven_day_opus', child: true, fiveHour: true, matches: true },
    { scenario: 'five-hour limit alongside a longer weekly rejection', window: 'seven_day', fiveHour: true, matches: true },
    { scenario: 'weekly result with only a five-hour rejection', window: 'five_hour' },
    { scenario: 'Sonnet request with only an Opus rejection', window: 'seven_day_opus' },
    { scenario: 'Sonnet request with a Sonnet rejection', window: 'seven_day_sonnet', matches: true },
    { scenario: 'failed Opus request on a configured Sonnet session', window: 'seven_day_opus', model: 'claude-opus-4-6', matches: true },
    { scenario: 'rejection consumed by a child request', window: 'seven_day', child: true },
    { scenario: 'weekly rejection followed by successful output', window: 'seven_day', recovered: true },
    { scenario: 'rejection for another request', window: 'seven_day', previousRequest: true },
  ])('scopes quota evidence to the failed request: $scenario', async ({
    window, child, fiveHour, matches, recovered, previousRequest, model,
  }) => {
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic', model: 'claude-sonnet-4-6' });
    const now = Math.floor(Date.now() / 1000);
    const network = 'API Error: Connection closed mid-response.';
    const result = fiveHour ? "You've hit your 5-hour limit" : "You've hit your weekly limit";
    const reject = (rateLimitType: string, hours: number) => stream.emit({
      type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType, resetsAt: now + hours * 3600 },
    });
    const failure = (id: string) => ({
      type: 'assistant', error: 'server_error', parent_tool_use_id: null,
      message: { id, model: model ?? 'claude-sonnet-4-6', content: [{ type: 'text', text: network }] },
    });
    try {
      await session!.send('start work');
      if (previousRequest) stream.emit(failure('request-1'));
      reject(window, window === 'five_hour' ? 5 : 168);
      if (child) stream.emit({ ...assistantText('Opus weekly limit'), error: 'rate_limit', parent_tool_use_id: 'opus-task' });
      if (recovered) stream.emit(assistantText('Main request continued.'));
      stream.emit(failure('request-2'));
      if (fiveHour) reject('five_hour', 5);
      stream.emit({ ...successResult(), is_error: true, terminal_reason: 'api_error', stop_reason: 'stop_sequence', result });
      await waitFor(() => events.some(e => e.type === 'done'), 'quota turn settled');
      const errors = events.filter(e => e.type === 'error');
      expect(errors).toHaveLength(1);
      if (matches) {
        expect(errors[0].data).toMatchObject({
          message: result, sdkError: 'rate_limit', usageLimit: true, usageResetAt: (now + (fiveHour ? 5 : 168) * 3600) * 1000,
        });
      } else {
        expect(errors[0].data).toMatchObject({ message: network, sdkError: 'server_error' });
        expect(errors[0].data).not.toHaveProperty('usageLimit');
        expect(errors[0].data).not.toHaveProperty('usageResetAt');
      }
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it.each([
    { boundary: 'settled', result: 'API Error: HTTP 429: Too Many Requests', http429: true },
    { boundary: 'stopped', result: 'API Error: HTTP 429: Too Many Requests', http429: true },
    { boundary: 'settled', result: 'API Error: The operation timed out.', http429: false },
    { boundary: 'settled', result: 'Too Many Requests', http429: false, tagged: true },
  ])('keeps SDK quota evidence out of $result after $boundary', async ({ boundary, result, http429, tagged }) => {
    const { session, stream, events } = await startSessionWithStream(true, { providerId: 'anthropic' });
    const sdkSession = session!;
    const resetsAt = 1794607200;
    const now = vi.spyOn(Date, 'now').mockReturnValue(1794574745138);
    const failure = {
      ...successResult(), is_error: true, terminal_reason: 'api_error', stop_reason: 'stop_sequence',
    };
    try {
      await sdkSession.send('quota-limited turn');
      stream.emit({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt },
      });
      await Promise.resolve();
      if (boundary === 'stopped') await sdkSession.abort();
      stream.emit({ ...failure, result: "You've hit your weekly limit · resets 5pm" });
      await waitFor(() => events.some(e => e.type === 'done'), 'first SDK turn settled');
      const firstErrors = events.filter(e => e.type === 'error');
      if (boundary === 'stopped') {
        expect(firstErrors).toHaveLength(0);
      } else {
        expect.soft(firstErrors.map(e => e.data)).toEqual([
          expect.objectContaining({ isTerminal: true, usageLimit: true, usageResetAt: resetsAt * 1000 }),
        ]);
      }

      events.length = 0;
      await sdkSession.send('next turn');
      if (tagged) stream.emit({ ...assistantText(result), error: 'rate_limit' });
      stream.emit({ ...failure, result });
      await waitFor(() => events.some(e => e.type === 'done'), 'second SDK turn settled');
      const nextErrors = events.filter(e => e.type === 'error');
      expect(nextErrors).toHaveLength(1);
      expect(nextErrors[0].data).toMatchObject({ isTerminal: true, message: result });
      expect(nextErrors[0].data).not.toHaveProperty('usageResetAt');
      if (http429) {
        expect(nextErrors[0].data).toMatchObject({ errorStatus: 429 });
      } else if (!tagged) {
        expect(nextErrors[0].data).not.toHaveProperty('usageLimit');
      }
    } finally {
      now.mockRestore();
      stream.end();
      await sdkSession.close();
    }
  });

  it('marks the turn in-flight when assistant activity arrives without a send, and clears on result', async () => {
    const { handle, stream, events } = await startSessionWithStream();

    await handle.send({ type: 'user', content: 'kick off background work' });
    expect(handle.isTurnRunning?.()).toBe(true);
    stream.emit(successResult());
    await waitFor(() => events.some((e) => e.type === 'done'), 'first turn done');
    expect(handle.isTurnRunning?.()).toBe(false);

    stream.emit(assistantText('background task finished, continuing'));
    await waitFor(() => handle.isTurnRunning?.() === true, 'auto-continued turn marked in-flight');

    stream.emit(successResult());
    await waitFor(() => handle.isTurnRunning?.() === false, 'auto-continued turn cleared on result');

    stream.end();
    await handle.close().catch(() => undefined);
  });

  it('does not re-arm in-flight for residual assistant messages after a watchdog interrupt', async () => {
    const originalIdleTimeout = process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '80';
    try {
      const { handle, stream, events, fakeQuery } = await startSessionWithStream();

      await handle.send({ type: 'user', content: 'long turn' });
      expect(handle.isTurnRunning?.()).toBe(true);

      await waitFor(() => fakeQuery.interrupt.mock.calls.length > 0, 'watchdog interrupt fires');
      expect(handle.isTurnRunning?.()).toBe(false);

      stream.emit(assistantText('late residual output'));
      await new Promise((r) => setTimeout(r, 100));
      expect(handle.isTurnRunning?.()).toBe(false);

      stream.emit({
        type: 'result',
        is_error: true,
        subtype: 'error_during_execution',
        stop_reason: null,
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      await waitFor(
        () => events.some((e) => e.type === 'done' || (e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal)),
        'interrupted turn reaches a terminal event',
      );
      expect(handle.isTurnRunning?.()).toBe(false);

      stream.end();
      await handle.close().catch(() => undefined);
    } finally {
      if (originalIdleTimeout === undefined) delete process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;
      else process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = originalIdleTimeout;
    }
  });

  it('suppresses an unsolicited empty zero-turn startup result before handle.send on a resumed session', async () => {
    const { session, handle, stream, events } = await startSessionWithStream(true, {
      resumeSessionId: 'sdk-resumed-pre',
    });
    let releaseAccepted!: () => void;
    const acceptedGate = new Promise<void>((resolve) => {
      releaseAccepted = resolve;
    });
    const origin = {
      kind: 'scheduler' as const,
      scheduleId: 'sched-1',
      scheduleName: 'scheduled-review',
      runId: 'run-1',
    };
    try {
      const sending = session!.send('scheduled review', {
        origin,
        onAccepted: () => acceptedGate,
      });
      await waitFor(() => session!.getTurnGeneration() === 1, 'session reserved turn 1');

      stream.emit({ type: 'system', subtype: 'init', session_id: 'sdk-resumed-pre' });
      stream.emit(emptyZeroTurnStartupResult('sdk-resumed-pre'));
      await waitFor(() => stream.isIdle(), 'startup result consumed');

      expect(handle.isTurnRunning?.()).toBe(false);
      expect(events.some((e) => e.type === 'done')).toBe(false);
      expect(
        events.some((e) => e.type === 'status' && (e.data as { isRunning?: unknown }).isRunning === false),
      ).toBe(false);

      releaseAccepted();
      await expect(sending).resolves.toEqual({ accepted: true });
      expect(handle.isTurnRunning?.()).toBe(true);

      stream.emit(assistantText('real scheduled output'));
      stream.emit(successResult());
      await waitFor(() => events.some((e) => e.type === 'done'), 'real turn done');

      const dones = events.filter((e) => e.type === 'done');
      expect(dones).toHaveLength(1);
      expect(dones[0]?.sessionTurnGeneration).toBe(1);
      expect(dones[0]?.turnOrigin).toEqual(origin);
      expect(handle.isTurnRunning?.()).toBe(false);
    } finally {
      stream.end();
      await session!.close();
    }
  });

  it('suppresses a one-shot empty zero-turn startup result after handle.send until the real resumed turn completes', async () => {
    const { handle, stream, events } = await startSessionWithStream(false, {
      resumeSessionId: 'sdk-resumed-post',
    });
    try {
      await handle.send({ type: 'user', content: 'run scheduled review' });
      expect(handle.isTurnRunning?.()).toBe(true);

      stream.emit({ type: 'system', subtype: 'init', session_id: 'sdk-resumed-post' });
      stream.emit(emptyZeroTurnStartupResult('sdk-resumed-post'));
      await waitFor(() => stream.isIdle(), 'resumed startup flush consumed');

      expect(handle.isTurnRunning?.()).toBe(true);
      expect(events.some((e) => e.type === 'done')).toBe(false);

      stream.emit({ type: 'system', subtype: 'init', session_id: 'sdk-resumed-post' });
      stream.emit(assistantText('review complete'));
      stream.emit(successResult());
      await waitFor(() => events.some((e) => e.type === 'done'), 'real resumed turn done');

      expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
      expect(events.some((e) => e.type === 'text' && (e.data as { text?: string }).text === 'review complete')).toBe(true);
      expect(handle.isTurnRunning?.()).toBe(false);
    } finally {
      stream.end();
      await handle.close().catch(() => undefined);
    }
  });

  it('does not suppress a legitimate zero-turn slash command or error result on a resumed session', async () => {
    const { handle, stream, events } = await startSessionWithStream(false, {
      resumeSessionId: 'sdk-resumed-slash',
    });
    try {
      await handle.send({ type: 'user', content: '/compact' });
      expect(handle.isTurnRunning?.()).toBe(true);

      stream.emit(emptyZeroTurnStartupResult('sdk-resumed-slash'));
      await waitFor(() => events.some((e) => e.type === 'done'), 'slash command done');
      expect(handle.isTurnRunning?.()).toBe(false);

      events.length = 0;
      await handle.send({ type: 'user', content: 'next normal turn' });
      stream.emit({
        ...emptyZeroTurnStartupResult('sdk-resumed-slash'),
        is_error: true,
        subtype: 'error_during_execution',
        result: 'upstream rejected',
      });
      await waitFor(
        () => events.some((e) => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal),
        'error result surfaces terminal error',
      );
      expect(handle.isTurnRunning?.()).toBe(false);
    } finally {
      stream.end();
      await handle.close().catch(() => undefined);
    }
  });
});
