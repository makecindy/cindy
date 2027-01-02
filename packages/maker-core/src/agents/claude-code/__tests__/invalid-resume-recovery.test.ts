import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps, StartSessionOptions } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { AgentEvent } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';
import { sanitizeClaudeProjectKey } from '../claude-projects-fs.js';

const sdkMock = vi.hoisted(() => ({ query: vi.fn(), forkSession: vi.fn() }));

const imageResizerMock = vi.hoisted(() => ({
  process: vi.fn(async (p: string) => p),
  validateBuffer: vi.fn(async () => true),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: sdkMock.query,
  forkSession: sdkMock.forkSession,
}));

vi.mock('../../shared/image-resizer.js', () => ({
  getDefaultImageResizer: () => imageResizerMock,
}));

import { ClaudeCodeAgent } from '../index.js';

const tempDirs: string[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

function createLogger(): Logger {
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
    logger: createLogger(),
    ...overrides,
  };
}

function createControlledStream() {
  const items: unknown[] = [];
  let waiter: {
    resolve: (value: IteratorResult<unknown>) => void;
    reject: (error: unknown) => void;
  } | null = null;
  let failure: unknown;
  let ended = false;
  const pump = (): void => {
    if (!waiter) return;
    const current = waiter;
    if (items.length > 0) {
      waiter = null;
      current.resolve({ done: false, value: items.shift() });
    } else if (failure !== undefined) {
      waiter = null;
      current.reject(failure);
    } else if (ended) {
      waiter = null;
      current.resolve({ done: true, value: undefined });
    }
  };
  return {
    emit(value: unknown): void {
      items.push(value);
      pump();
    },
    fail(error: unknown): void {
      failure = error;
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
    close: vi.fn(async () => {
      stream.end();
    }),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-invalid-resume-'));
  tempDirs.push(dir);
  return dir;
}

async function seedTranscript(configDir: string, workingDir: string, sdkSessionId: string): Promise<void> {
  const normalized = await fs.realpath(workingDir);
  const projectDir = path.join(configDir, 'projects', sanitizeClaudeProjectKey(normalized));
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, `${sdkSessionId}.jsonl`), '{"type":"summary"}\n', 'utf8');
}

async function startHarness(args: {
  resumeSessionId?: string;
  transcriptExists: boolean;
  onInvalidResumeSession: StartSessionOptions['onInvalidResumeSession'];
  forkSession?: boolean;
  requireNativeResume?: boolean;
  initialize?: (stream: ReturnType<typeof createControlledStream>) => Promise<void>;
}) {
  const configDir = await makeTempDir();
  const workingDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  if (args.transcriptExists && args.resumeSessionId) {
    await seedTranscript(configDir, workingDir, args.resumeSessionId);
  }

  const streams = [createControlledStream(), createControlledStream(), createControlledStream()];
  const queries = streams.map(createFakeQuery);
  const initializationResult = vi.fn(() => args.initialize?.(streams[0]) ?? Promise.resolve());
  Object.assign(queries[0], { initializationResult });
  const queryOptions: Array<Record<string, unknown>> = [];
  const consumedInputs: unknown[][] = [];
  sdkMock.query.mockImplementation((options: unknown) => {
    const index = queryOptions.length;
    queryOptions.push((options as { options?: Record<string, unknown> }).options ?? {});
    const consumed: unknown[] = [];
    consumedInputs.push(consumed);
    const prompt = (options as { prompt?: AsyncIterable<unknown> }).prompt;
    if (prompt) {
      void (async () => {
        try {
          for await (const input of prompt) consumed.push(input);
        } catch {
        }
      })();
    }
    return queries[index];
  });

  const openRequestSessions: string[] = [];
  const deps = createDeps({ trackClaudeRequestSession: sid => {
    openRequestSessions.push(sid);
    return () => { openRequestSessions.splice(openRequestSessions.indexOf(sid), 1); };
  } });
  const debug = vi.spyOn(deps.logger!, 'debug');
  const agent = new ClaudeCodeAgent(deps);
  const handle = await agent.startSession({
    sessionId: 'local-session',
    model: 'claude-opus-4-6',
    workingDir,
    permissionMode: 'acceptEdits',
    resumeSessionId: args.resumeSessionId,
    onInvalidResumeSession: args.onInvalidResumeSession,
    vendorOptions: {
      ...(args.forkSession ? { forkSession: true } : {}),
      ...(args.requireNativeResume ? { _cindyRequireNativeResume: true } : {}),
    },
  });
  const events: AgentEvent[] = [];
  const collected = (async () => {
    for await (const event of handle.events()) events.push(event);
  })();
  return {
    handle,
    streams,
    queries,
    queryOptions,
    consumedInputs,
    events,
    collected,
    debug,
    initializationResult,
    openRequestSessions,
  };
}

async function waitForDone(events: AgentEvent[]): Promise<void> {
  await vi.waitFor(() => expect(events.some((event) => event.type === 'done')).toBe(true));
}

afterEach(async () => {
  sdkMock.query.mockReset();
  sdkMock.forkSession.mockReset();
  imageResizerMock.process.mockClear();
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Claude invalid-resume recovery', () => {
  it('does not publish transferred history before the CLI accepts its resume', async () => {
    let release!: () => void;
    const handshake = new Promise<void>(resolve => { release = resolve; });
    const initialize = vi.fn(() => handshake);
    let published = false;
    const starting = startHarness({ resumeSessionId: 'sdk-source', transcriptExists: true,
      onInvalidResumeSession: vi.fn(async () => true), requireNativeResume: true, initialize })
      .then(h => { published = true; return h; });
    await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce());
    expect(published).toBe(false);
    release();
    const h = await starting;
    expect(h.handle.id).toBe('sdk-source');
    await h.handle.close();
    h.streams[0].end();
    await h.collected;
  });

  it.each(['rejected', 'different-id'] as const)('returns a %s native resume to the host without a fresh retry', async failure => {
    const onInvalidResumeSession = vi.fn(async () => true);
    await expect(startHarness({ resumeSessionId: 'sdk-source', transcriptExists: true,
      onInvalidResumeSession, requireNativeResume: true,
      initialize: async stream => {
        if (failure === 'rejected') {
          const error = new Error('No conversation found with session ID: sdk-source');
          stream.fail(error);
          await Promise.resolve();
          throw error;
        }
        stream.emit({ type: 'system', subtype: 'init', session_id: 'fresh-empty' });
        await Promise.resolve();
        await Promise.resolve();
      },
    })).rejects.toThrow(failure === 'rejected' ? 'No conversation found' : 'Native history resume');
    expect(onInvalidResumeSession).not.toHaveBeenCalled();
    expect(sdkMock.query).toHaveBeenCalledOnce();
    expect(sdkMock.query.mock.calls[0][0].options.abortController.signal.aborted).toBe(true);
  });

  it('binds a new native session before SDK init so its first request can resolve the provider', async () => {
    const h = await startHarness({ transcriptExists: false, onInvalidResumeSession: undefined });
    const sessionId = h.queryOptions[0].sessionId;
    expect(sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(h.handle.id).toBe(sessionId);
    expect(h.queryOptions[0]).not.toHaveProperty('resume');
    h.streams[0].emit({ type: 'system', subtype: 'init', session_id: sessionId });
    await vi.waitFor(() => expect(h.events).toContainEqual({
      type: 'session_id', data: sessionId, source: 'claude-code',
    }));
    await h.handle.close();
    h.streams[0].end();
    await h.collected;
    expect(h.events.filter((event) => event.type === 'session_id')).toHaveLength(1);
  });

  it('gives up the request ids of a task as soon as it closes, including one Claude switched to by itself', async () => {
    const h = await startHarness({ transcriptExists: false, onInvalidResumeSession: undefined });
    const assigned = h.queryOptions[0].sessionId;
    expect(h.openRequestSessions).toEqual([assigned]);
    h.streams[0].emit({ type: 'system', subtype: 'init', session_id: 'sdk-after-clear' });
    await vi.waitFor(() => expect(h.openRequestSessions).toEqual([assigned, 'sdk-after-clear']));
    const closing = h.handle.close();
    expect(h.openRequestSessions).toEqual([]);
    await closing;
    h.streams[0].end();
    await h.collected;
  });

  it('gives up the old request id once a rewound task continues in a new Claude process', async () => {
    const h = await startHarness({ resumeSessionId: 'sdk-source', transcriptExists: true, onInvalidResumeSession: undefined });
    expect(h.openRequestSessions).toEqual(['sdk-source']);
    await h.handle.commitRewindFiles?.('user-anchor', 'assistant-anchor');
    expect(h.openRequestSessions).toEqual(['sdk-source']);
    await h.handle.send({ type: 'user', content: 'continue from here' });
    expect(h.openRequestSessions).toEqual([h.queryOptions[1].sessionId]);
    await h.handle.close();
    expect(h.openRequestSessions).toEqual([]);
    for (const stream of h.streams) stream.end();
    await h.collected;
  });

  it('gives up the request id of a rewound process when its message is cancelled before Claude accepts it', async () => {
    const h = await startHarness({ resumeSessionId: 'sdk-source', transcriptExists: true, onInvalidResumeSession: undefined });
    await h.handle.commitRewindFiles?.('user-anchor', 'assistant-anchor');
    let releaseConversion!: (value: string) => void;
    imageResizerMock.process.mockImplementationOnce(() => new Promise<string>(resolve => { releaseConversion = resolve; }));
    const cancel = new AbortController();
    const image = path.join(os.tmpdir(), 'fixture-cancelled-rewind.png');
    const sending = h.handle.send({ type: 'user', content: [{ type: 'image', path: image }] }, { signal: cancel.signal });
    const rejected = expect(sending).rejects.toThrow(/cancelled|aborted/i);
    await vi.waitFor(() => expect(releaseConversion).toEqual(expect.any(Function)));
    expect(h.openRequestSessions).toEqual([h.queryOptions[1].sessionId]);
    cancel.abort();
    releaseConversion(image);
    await rejected;
    expect(h.handle.requestSessionId).toBe('sdk-source');
    expect(h.openRequestSessions).toEqual([]);
    await h.handle.send({ type: 'user', content: 'retry with original context' });
    expect(h.openRequestSessions).toEqual([h.queryOptions[2].sessionId]);
    await h.handle.close();
    expect(h.openRequestSessions).toEqual([]);
    for (const stream of h.streams) stream.end();
    await h.collected;
  });

  it('keeps the durable source while prebinding an initial fork request', async () => {
    for (const forkSession of [false, true]) {
      const h = await startHarness({
        resumeSessionId: 'sdk-source', transcriptExists: true,
        onInvalidResumeSession: undefined, forkSession,
      });
      expect(h.queryOptions[0].resume).toBe('sdk-source');
      if (forkSession) {
        expect(h.queryOptions[0].forkSession).toBe(true);
        expect(h.queryOptions[0].sessionId).toEqual(expect.any(String));
        expect(h.handle.id).toBe('sdk-source');
        expect(h.handle.requestSessionId).toBe(h.queryOptions[0].sessionId);
        expect(h.handle.requestSessionId).not.toBe('sdk-source');
      } else {
        expect(h.queryOptions[0]).not.toHaveProperty('sessionId');
        expect(h.handle.id).toBe('sdk-source');
      }
      await h.handle.close();
      h.streams[0].end();
      await h.collected;
    }
  });

  it.each(['constructor', 'cancel-after-build', 'conversion', 'cancel-during-conversion', 'cancel-after-init'] as const)(
    'retries the source after an unaccepted fork fails at %s', async (failure) => {
      const clear = vi.fn(async () => true);
      const h = await startHarness({ resumeSessionId: 'sdk-source', transcriptExists: true, onInvalidResumeSession: clear });
      await h.handle.commitRewindFiles?.('user-anchor', 'assistant-anchor');
      const controller = new AbortController();
      if (failure === 'constructor') {
        sdkMock.query.mockImplementationOnce(() => { throw new Error('fixture query construction failed'); });
      } else if (failure === 'cancel-after-build') {
        const createQuery = sdkMock.query.getMockImplementation()!;
        sdkMock.query.mockImplementationOnce((...args) => {
          const result = createQuery(...args);
          controller.abort();
          return result;
        });
      } else if (failure === 'conversion') {
        imageResizerMock.process.mockRejectedValueOnce(new Error('fixture conversion failed'));
      } else {
        imageResizerMock.process.mockImplementationOnce(async p => {
          if (failure === 'cancel-after-init') {
            const destination = sdkMock.query.mock.calls.at(-1)?.[0]?.options?.sessionId;
            h.streams[1].emit({ type: 'system', subtype: 'init', session_id: destination });
            await vi.waitFor(() => expect(h.debug).toHaveBeenCalledWith(
              'SDK ▶ turn start (system init)', expect.objectContaining({ sdkSessionId: destination }),
            ));
          }
          controller.abort();
          return p;
        });
      }
      await expect(h.handle.send({
        type: 'user', content: failure === 'conversion' || failure.startsWith('cancel-during') || failure === 'cancel-after-init'
          ? [{ type: 'image', path: path.join(os.tmpdir(), 'fixture-fork-image.png') }]
          : 'cancelled input',
      }, { signal: controller.signal })).rejects.toThrow(/fixture|cancelled/);
      expect(h.handle.id).toBe('sdk-source');
      expect(h.events.filter(e => e.type === 'session_id' && e.data !== 'sdk-source')).toEqual([]);
      await h.handle.send({ type: 'user', content: 'retry with original context' });
      const retry = sdkMock.query.mock.calls.at(-1)?.[0]?.options;
      expect(retry).toMatchObject({ resume: 'sdk-source', resumeSessionAt: 'assistant-anchor', forkSession: true });
      expect(retry.sessionId).not.toBe('sdk-source');
      expect(clear).not.toHaveBeenCalled();
      await h.handle.close();
      for (const stream of h.streams) stream.end();
      await h.collected;
    },
  );

  it('keeps a directory grant retry as a full-source fork after cancellation', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({ resumeSessionId: 'sdk-source', transcriptExists: true, onInvalidResumeSession: clear });
    await h.handle.setExtraDirs?.([await makeTempDir()]);
    const controller = new AbortController();
    const createQuery = sdkMock.query.getMockImplementation()!;
    sdkMock.query.mockImplementationOnce((...args) => {
      const result = createQuery(...args);
      controller.abort();
      return result;
    });
    await expect(h.handle.send({ type: 'user', content: 'cancelled grant' }, { signal: controller.signal })).rejects.toThrow('cancelled');
    expect(h.handle.id).toBe('sdk-source');
    await h.handle.send({ type: 'user', content: 'retry grant with context' });
    const retry = sdkMock.query.mock.calls.at(-1)?.[0]?.options;
    expect(retry).toMatchObject({ resume: 'sdk-source', forkSession: true });
    expect(retry).not.toHaveProperty('resumeSessionAt');
    expect(clear).not.toHaveBeenCalled();
    await h.handle.close();
    for (const stream of h.streams) stream.end();
    await h.collected;
  });

  it.each([false, true])('does not publish an unaccepted fork before close (initial fork %s)', async (initialFork) => {
    const h = await startHarness({
      resumeSessionId: 'sdk-source', transcriptExists: true,
      onInvalidResumeSession: undefined, forkSession: initialFork,
    });
    if (!initialFork) await h.handle.commitRewindFiles?.('user-anchor', 'assistant-anchor');
    let releaseConversion!: (value: string) => void;
    imageResizerMock.process.mockImplementationOnce(p => new Promise<string>(resolve => { releaseConversion = resolve; void p; }));
    const sending = h.handle.send({ type: 'user', content: [{ type: 'image', path: path.join(os.tmpdir(), 'fixture-pending-fork.png') }] });
    const rejected = expect(sending).rejects.toThrow(/closed|cancelled/);
    await vi.waitFor(() => expect(releaseConversion).toEqual(expect.any(Function)));
    const destination = h.handle.requestSessionId;
    expect(destination).not.toBe('sdk-source');
    const currentStream = h.streams[initialFork ? 0 : 1];
    currentStream.emit({ type: 'system', subtype: 'init', session_id: destination });
    await vi.waitFor(() => expect(h.debug).toHaveBeenCalledWith(
      'SDK ▶ turn start (system init)', expect.objectContaining({ sdkSessionId: destination }),
    ));
    expect(h.handle.id).toBe('sdk-source');
    expect(h.events.filter(e => e.type === 'session_id')).toEqual([]);
    await h.handle.close();
    releaseConversion(path.join(os.tmpdir(), 'fixture-pending-fork.png'));
    await rejected;
    for (const stream of h.streams) stream.end();
    await h.collected;
    expect(h.handle.id).toBe('sdk-source');
    expect(h.events.filter(e => e.type === 'session_id')).toEqual([]);
  });

  it('commits an initial fork exactly once after accepting input, even if init arrived first', async () => {
    const h = await startHarness({ resumeSessionId: 'sdk-source', transcriptExists: true, onInvalidResumeSession: undefined, forkSession: true });
    const destination = h.handle.requestSessionId;
    h.streams[0].emit({ type: 'system', subtype: 'init', session_id: destination });
    await vi.waitFor(() => expect(h.debug).toHaveBeenCalledWith(
      'SDK ▶ turn start (system init)', expect.objectContaining({ sdkSessionId: destination }),
    ));
    expect(h.handle.id).toBe('sdk-source');
    expect(h.events.filter(e => e.type === 'session_id')).toEqual([]);
    await h.handle.send({ type: 'user', content: 'accepted fork input' });
    await vi.waitFor(() => expect(h.events.filter(e => e.type === 'session_id')).toEqual([
      { type: 'session_id', data: destination, source: 'claude-code' },
    ]));
    expect(h.handle.id).toBe(destination);
    h.streams[0].emit({ type: 'system', subtype: 'init', session_id: destination });
    await h.handle.close();
    for (const stream of h.streams) stream.end();
    await h.collected;
    expect(h.events.filter(e => e.type === 'session_id')).toHaveLength(1);
  });

  it('rebuilds an unaccepted initial fork from the durable source after a directory change', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({ resumeSessionId: 'sdk-source', transcriptExists: true, onInvalidResumeSession: clear, forkSession: true });
    const initialDestination = h.handle.requestSessionId;
    await h.handle.setExtraDirs?.([await makeTempDir()]);
    await h.handle.send({ type: 'user', content: 'accept after changing directories' });
    expect(h.queryOptions[1]).toMatchObject({ resume: 'sdk-source', forkSession: true });
    expect(h.queryOptions[1]).not.toHaveProperty('resumeSessionAt');
    expect(h.queryOptions[1].sessionId).not.toBe(initialDestination);
    expect(h.handle.id).toBe(h.queryOptions[1].sessionId);
    expect(clear).not.toHaveBeenCalled();
    await h.handle.close();
    for (const stream of h.streams) stream.end();
    await h.collected;
  });

  it('preflight missing clears the old id and starts fresh before any turn is sent', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-missing',
      transcriptExists: false,
      onInvalidResumeSession: clear,
    });

    expect(clear).toHaveBeenCalledWith('sdk-missing');
    expect(h.queryOptions).toHaveLength(1);
    expect(h.queryOptions[0]).not.toHaveProperty('resume');
    expect(h.handle.id).toBe(h.queryOptions[0].sessionId);
    expect(h.handle.id).not.toBe('sdk-missing');
    await h.handle.close();
    h.streams[0].end();
    await h.collected;
  });

  it('recovers silently when resume fails before any user turn (present-but-unresumable transcript)', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-orphan',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });

    expect(h.queryOptions).toHaveLength(1);
    expect(h.queryOptions[0]).toHaveProperty('resume', 'sdk-orphan');

    h.streams[0].fail(
      new Error('Claude Code returned an error result: No conversation found with session ID: sdk-orphan'),
    );
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));

    expect(clear).toHaveBeenCalledWith('sdk-orphan');
    expect(h.queryOptions[1]).not.toHaveProperty('resume');
    expect(h.handle.id).toBe(h.queryOptions[1].sessionId);
    expect(h.handle.id).not.toBe('sdk-orphan');
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(h.events.some((event) => event.type === 'done')).toBe(false);
    await vi.waitFor(() =>
      expect(h.consumedInputs.map((inputs) => inputs.length)).toEqual([0, 0]),
    );

    await h.handle.send({ type: 'user', content: 'first real message' });
    h.streams[1].emit({ type: 'system', subtype: 'init', session_id: 'sdk-fresh' });
    h.streams[1].emit({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'fresh ok' }] },
      session_id: 'sdk-fresh',
    });
    h.streams[1].emit({
      type: 'result',
      is_error: false,
      result: 'fresh ok',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await waitForDone(h.events);

    expect(clear).toHaveBeenCalledTimes(1);
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(h.events).toContainEqual({ type: 'session_id', data: 'sdk-fresh', source: 'claude-code' });
    expect(
      (h.events.find((event) => event.type === 'done')?.data as {
        modelUsageCumulativeStartsAtZero?: boolean;
      }).modelUsageCumulativeStartsAtZero,
    ).toBe(true);
    await vi.waitFor(() => expect(h.consumedInputs[1]?.length).toBe(1));

    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('cleans up the in-flight send turn when it collides with the no-replay rebuild window', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-orphan',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });

    let releaseResize!: (value: string) => void;
    imageResizerMock.process.mockImplementationOnce(
      () => new Promise<string>((resolve) => { releaseResize = resolve; }),
    );
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    h.queries[0].close.mockImplementation(async () => { await closeGate; });

    const sendPromise = h.handle.send({
      type: 'user',
      content: [
        { type: 'text', text: 'with attachment' },
        { type: 'image', path: '/tmp/pic.png' },
      ],
    });
    sendPromise.catch(() => { });
    await vi.waitFor(() => expect(imageResizerMock.process).toHaveBeenCalledTimes(1));
    expect(h.handle.isTurnRunning?.()).toBe(true);

    h.streams[0].fail(
      new Error('Claude Code returned an error result: No conversation found with session ID: sdk-orphan'),
    );
    await vi.waitFor(() => expect(h.queries[0].close).toHaveBeenCalledTimes(1));

    releaseResize('/tmp/pic-resized.png');
    await expect(sendPromise).rejects.toThrow('Claude input queue is closed');
    expect(h.handle.isTurnRunning?.()).toBe(false);
    await vi.waitFor(() =>
      expect(
        h.events.some(
          (event) =>
            event.type === 'done' &&
            (event.data as { reason?: string }).reason === 'send_failed_before_user_input',
        ),
      ).toBe(true),
    );

    releaseClose();
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));
    expect(clear).toHaveBeenCalledWith('sdk-orphan');
    expect(h.queryOptions[1]).not.toHaveProperty('resume');
    await h.handle.send({ type: 'user', content: 'after recovery' });
    h.streams[1].emit({ type: 'system', subtype: 'init', session_id: 'sdk-fresh' });
    h.streams[1].emit({
      type: 'result',
      is_error: false,
      result: 'ok',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await vi.waitFor(() => expect(h.consumedInputs[1]?.length).toBe(1));
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);

    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('parks a send arriving during the idle resume rebuild window and delivers it on the fresh query', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-orphan',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });

    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    h.queries[0].close.mockImplementation(async () => { await closeGate; });

    h.streams[0].fail(
      new Error('Claude Code returned an error result: No conversation found with session ID: sdk-orphan'),
    );
    await vi.waitFor(() => expect(h.queries[0].close).toHaveBeenCalledTimes(1));

    let sendSettled = false;
    const sendPromise = h.handle
      .send({ type: 'user', content: 'queued during rebuild' })
      .finally(() => { sendSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sendSettled).toBe(false);

    releaseClose();
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));
    await sendPromise;
    await vi.waitFor(() => expect(h.consumedInputs[1]?.length).toBe(1));
    h.streams[1].emit({ type: 'system', subtype: 'init', session_id: 'sdk-fresh' });
    h.streams[1].emit({
      type: 'result',
      is_error: false,
      result: 'ok',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await waitForDone(h.events);
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);

    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('stops rebuilding when the session is closed mid-fallback', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-orphan',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });

    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    h.queries[0].close.mockImplementation(async () => { await closeGate; });

    h.streams[0].fail(
      new Error('Claude Code returned an error result: No conversation found with session ID: sdk-orphan'),
    );
    await vi.waitFor(() => expect(h.queries[0].close).toHaveBeenCalledTimes(1));

    await h.handle.close();
    releaseClose();
    await h.collected;

    expect(clear).toHaveBeenCalledTimes(1);
    expect(h.queryOptions).toHaveLength(1);
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);
  });

  it('parks a send that arrives while the CAS clear is still awaiting', async () => {
    let releaseClear!: () => void;
    const clearGate = new Promise<void>((resolve) => { releaseClear = resolve; });
    const clear = vi.fn(async () => { await clearGate; return true; });
    const h = await startHarness({
      resumeSessionId: 'sdk-orphan',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    h.queries[0].close.mockImplementation(async () => { await closeGate; });

    h.streams[0].fail(
      new Error('Claude Code returned an error result: No conversation found with session ID: sdk-orphan'),
    );
    await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1));

    let sendSettled = false;
    const sendPromise = h.handle
      .send({
        type: 'user',
        content: [
          { type: 'text', text: 'during cas' },
          { type: 'image', path: '/tmp/cas-pic.png' },
        ],
      })
      .finally(() => { sendSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sendSettled).toBe(false);
    expect(imageResizerMock.process).not.toHaveBeenCalled();
    expect(h.handle.isTurnRunning?.()).toBe(false);

    releaseClear();
    await vi.waitFor(() => expect(h.queries[0].close).toHaveBeenCalledTimes(1));
    expect(imageResizerMock.process).not.toHaveBeenCalled();

    releaseClose();
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));
    await sendPromise;
    await vi.waitFor(() => expect(h.consumedInputs[1]?.length).toBe(1));
    h.streams[1].emit({ type: 'system', subtype: 'init', session_id: 'sdk-fresh' });
    h.streams[1].emit({
      type: 'result',
      is_error: false,
      result: 'ok',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await waitForDone(h.events);
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);

    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('keeps the deferred resume failure suppressed while a slow CAS clear is in flight', async () => {
    let releaseClear!: () => void;
    const clearGate = new Promise<void>((resolve) => { releaseClear = resolve; });
    const clear = vi.fn(async () => { await clearGate; return true; });
    const h = await startHarness({
      resumeSessionId: 'sdk-orphan',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });

    h.streams[0].emit({
      type: 'result',
      is_error: true,
      subtype: 'error_during_execution',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    h.streams[0].fail(
      new Error('Claude Code returned an error result: No conversation found with session ID: sdk-orphan'),
    );
    await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1));

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(h.events.some((event) => event.type === 'done')).toBe(false);

    releaseClear();
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);

    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('parks rewind preview until the idle rebuild finishes', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-orphan',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    h.queries[0].close.mockImplementation(async () => { await closeGate; });

    h.streams[0].fail(
      new Error('Claude Code returned an error result: No conversation found with session ID: sdk-orphan'),
    );
    await vi.waitFor(() => expect(h.queries[0].close).toHaveBeenCalledTimes(1));

    const previewPromise = h.handle.previewRewindFiles?.('user-uuid-1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.queries[0].rewindFiles).not.toHaveBeenCalled();

    releaseClose();
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));
    const result = await previewPromise!;
    expect(h.queries[1].rewindFiles).toHaveBeenCalledWith('user-uuid-1', { dryRun: true });
    expect(h.queries[0].rewindFiles).not.toHaveBeenCalled();
    expect(result.canRewind).toBe(false);

    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('suppresses the failed resume boundary, replays one input, and finishes on a fresh query', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-old',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });

    await h.handle.send({ type: 'user', content: 'hello once' });
    h.streams[0].emit({
      type: 'result',
      is_error: true,
      subtype: 'error_during_execution',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    h.streams[0].fail(
      new Error('Claude Code returned an error result: No conversation found with session ID: sdk-old'),
    );
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));
    h.streams[1].emit({
      type: 'system',
      subtype: 'init',
      session_id: 'sdk-new',
    });
    h.streams[1].emit({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'recovered' }] },
      session_id: 'sdk-new',
    });
    h.streams[1].emit({
      type: 'result',
      is_error: false,
      result: 'recovered',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await waitForDone(h.events);

    expect(clear).toHaveBeenCalledTimes(1);
    expect(h.queryOptions[0]).toHaveProperty('resume', 'sdk-old');
    expect(h.queryOptions[1]).not.toHaveProperty('resume');
    await vi.waitFor(() => expect(h.consumedInputs.map((inputs) => inputs.length)).toEqual([1, 1]));
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(h.events.filter((event) => event.type === 'done')).toHaveLength(1);
    expect(h.events).toContainEqual({
      type: 'session_id',
      data: 'sdk-new',
      source: 'claude-code',
    });

    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('recovers a fresh session whose own assigned id the CLI reports as not found', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: undefined,
      transcriptExists: false,
      onInvalidResumeSession: clear,
    });

    expect(h.queryOptions).toHaveLength(1);
    expect(h.queryOptions[0]).not.toHaveProperty('resume');

    await h.handle.send({ type: 'user', content: 'hello once' });
    h.streams[0].emit({ type: 'system', subtype: 'init', session_id: 'sdk-fresh-phantom' });
    h.streams[0].fail(
      new Error(
        'Claude Code returned an error result: No conversation found with session ID: sdk-fresh-phantom',
      ),
    );
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));

    expect(clear).toHaveBeenCalledWith('sdk-fresh-phantom');
    expect(h.queryOptions[1]).not.toHaveProperty('resume');

    h.streams[1].emit({ type: 'system', subtype: 'init', session_id: 'sdk-fresh-2' });
    h.streams[1].emit({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'recovered' }] },
      session_id: 'sdk-fresh-2',
    });
    h.streams[1].emit({
      type: 'result',
      is_error: false,
      result: 'recovered',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await waitForDone(h.events);

    expect(clear).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(h.consumedInputs.map((inputs) => inputs.length)).toEqual([1, 1]));
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(h.events).toContainEqual({ type: 'session_id', data: 'sdk-fresh-2', source: 'claude-code' });

    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('stops after one fresh fallback when the replacement query also crashes', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-old',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });
    await h.handle.send({ type: 'user', content: 'hello once' });
    h.streams[0].fail(new Error('No conversation found with session ID: sdk-old'));
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));
    h.streams[1].fail(new Error('fresh query crashed'));
    await h.collected;

    expect(clear).toHaveBeenCalledTimes(1);
    expect(h.queryOptions).toHaveLength(2);
    expect(h.events.filter((event) => event.type === 'done')).toHaveLength(1);
    expect(h.events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'sdk_stream_crashed',
      isTerminal: true,
    });
  });

  it('does not overwrite a concurrently replaced id when compare-and-clear misses', async () => {
    const clear = vi.fn(async () => false);
    const h = await startHarness({
      resumeSessionId: 'sdk-old',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });
    await h.handle.send({ type: 'user', content: 'hello once' });
    h.streams[0].fail(new Error('No conversation found with session ID: sdk-old'));
    await h.collected;

    expect(clear).toHaveBeenCalledTimes(1);
    expect(h.queryOptions).toHaveLength(1);
    expect(h.events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'resume_session_not_found',
      isTerminal: true,
    });
  });

  it('keeps a valid resumed conversation on the original query without invoking recovery', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-valid',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });
    await h.handle.send({ type: 'user', content: 'hello once' });
    h.streams[0].emit({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'valid response' }] },
      session_id: 'sdk-valid',
    });
    h.streams[0].emit({
      type: 'result',
      is_error: false,
      result: 'valid response',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await waitForDone(h.events);

    expect(clear).not.toHaveBeenCalled();
    expect(h.queryOptions).toHaveLength(1);
    expect(h.queryOptions[0]).toHaveProperty('resume', 'sdk-valid');
    expect(h.events.filter((event) => event.type === 'error')).toHaveLength(0);
    await h.handle.close();
    h.streams[0].end();
    await h.collected;
  });

  it('does not clear or retry unrelated HTTP failures', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-old',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });
    await h.handle.send({ type: 'user', content: 'hello once' });
    h.streams[0].fail(new Error('HTTP 404 from upstream gateway'));
    await h.collected;

    expect(clear).not.toHaveBeenCalled();
    expect(h.queryOptions).toHaveLength(1);
    expect(h.events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'sdk_stream_crashed',
      isTerminal: true,
    });
  });

  it('releases a non-resume is_error result after the short correlation window', async () => {
    const clear = vi.fn(async () => true);
    const h = await startHarness({
      resumeSessionId: 'sdk-valid',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });
    await h.handle.send({ type: 'user', content: 'hello once' });
    h.streams[0].emit({
      type: 'result',
      is_error: true,
      result: 'rate limit reached',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await waitForDone(h.events);

    expect(clear).not.toHaveBeenCalled();
    expect(h.queryOptions).toHaveLength(1);
    expect(h.events.find((event) => event.type === 'error')?.data).toMatchObject({
      message: 'rate limit reached',
      isTerminal: true,
    });
    await h.handle.close();
    h.streams[0].end();
    await h.collected;
  });

  it('uses the same one-shot fresh fallback for remote Claude sessions', async () => {
    const workingDir = await makeTempDir();
    const streams = [createControlledStream(), createControlledStream()];
    const queries = streams.map((stream) => ({
      ...createFakeQuery(stream),
      send: vi.fn(async () => {}),
    }));
    const startParams: Array<Record<string, unknown>> = [];
    const remoteCcQueryFactory = vi.fn(async (options: { startParams: Record<string, unknown> }) => {
      startParams.push(options.startParams);
      return queries[startParams.length - 1] as never;
    });
    const clear = vi.fn(async () => true);
    const agent = new ClaudeCodeAgent(
      createDeps({
        runtimeConfig: { remoteEndpoint: 'https://gateway.example' },
        remoteCcQueryFactory,
      }),
    );
    const handle = await agent.startSession({
      sessionId: 'remote-local-session',
      remoteHostId: 'remote-host',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'acceptEdits',
      resumeSessionId: 'remote-sdk-old',
      onInvalidResumeSession: clear,
    });
    const events: AgentEvent[] = [];
    const collected = (async () => {
      for await (const event of handle.events()) events.push(event);
    })();

    await handle.send({ type: 'user', content: 'remote hello' });
    await vi.waitFor(() => expect(queries[0].send).toHaveBeenCalledTimes(1));
    streams[0].fail(new Error('No conversation found with session ID: remote-sdk-old'));
    await vi.waitFor(() => expect(remoteCcQueryFactory).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(queries[1].send).toHaveBeenCalledTimes(1));
    streams[1].emit({
      type: 'system',
      subtype: 'init',
      session_id: 'remote-sdk-new',
    });
    streams[1].emit({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'remote recovered' }] },
      session_id: 'remote-sdk-new',
    });
    streams[1].emit({
      type: 'result',
      is_error: false,
      result: 'remote recovered',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await waitForDone(events);

    expect(clear).toHaveBeenCalledTimes(1);
    expect(startParams[0]).toHaveProperty('resumeSdkSessionId', 'remote-sdk-old');
    expect(startParams[1]).not.toHaveProperty('resumeSdkSessionId');
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    await handle.close();
    streams[1].end();
    await collected;
  });

  it('replays runtime drift that arrives during the remote rebuild RPC window', async () => {
    const workingDir = await makeTempDir();
    const streams = [createControlledStream(), createControlledStream()];
    const queries = streams.map((stream) => ({
      ...createFakeQuery(stream),
      send: vi.fn(async () => {}),
    }));
    const startParams: Array<Record<string, unknown>> = [];
    let releaseFactory!: () => void;
    const factoryGate = new Promise<void>((resolve) => { releaseFactory = resolve; });
    const remoteCcQueryFactory = vi.fn(async (options: { startParams: Record<string, unknown> }) => {
      startParams.push(options.startParams);
      const index = startParams.length - 1;
      if (index === 1) await factoryGate;
      return queries[index] as never;
    });
    const clear = vi.fn(async () => true);
    const agent = new ClaudeCodeAgent(
      createDeps({
        runtimeConfig: { remoteEndpoint: 'https://gateway.example' },
        remoteCcQueryFactory,
      }),
    );
    const handle = await agent.startSession({
      sessionId: 'remote-drift-session',
      remoteHostId: 'remote-host',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'acceptEdits',
      resumeSessionId: 'remote-sdk-old',
      onInvalidResumeSession: clear,
    });
    const events: AgentEvent[] = [];
    const collected = (async () => {
      for await (const event of handle.events()) events.push(event);
    })();

    streams[0].fail(new Error('No conversation found with session ID: remote-sdk-old'));
    await vi.waitFor(() => expect(remoteCcQueryFactory).toHaveBeenCalledTimes(2));

    await handle.setPermissionMode?.('default');
    expect(queries[1].setPermissionMode).not.toHaveBeenCalled();

    releaseFactory();
    await vi.waitFor(() => expect(queries[1].setPermissionMode).toHaveBeenCalledWith('default'));
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);

    await handle.close();
    streams[1].end();
    await collected;
  });
});

describe('permission changes across a Claude rebuild', () => {
  async function startRemoteAuto() {
    const workingDir = await makeTempDir();
    const streams = [createControlledStream(), createControlledStream()];
    const queries = streams.map((stream) => ({
      ...createFakeQuery(stream),
      send: vi.fn(async () => {}),
      mcpServerStatus: vi.fn(async () => []),
    }));
    const startParams: Array<Record<string, unknown>> = [];
    let releaseRebuild!: () => void;
    const rebuildGate = new Promise<void>((resolve) => { releaseRebuild = resolve; });
    const agent = new ClaudeCodeAgent(createDeps({
      auth: {
        ...createDeps().auth,
        getState: async () => ({ authenticated: true, authSource: 'oauth' }),
      },
      resolveRemoteClaudeRoute: async () => ({
        endpoint: 'https://api.anthropic.com',
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'test-token' },
      }),
      remoteCcQueryFactory: async (options) => {
        startParams.push(options.startParams);
        const index = startParams.length - 1;
        if (index === 1) await rebuildGate;
        return queries[index] as never;
      },
    }));
    const handle = await agent.startSession({
      sessionId: 'remote-auto-session',
      remoteHostId: 'remote-host',
      model: 'claude-opus-4-6',
      providerId: 'anthropic',
      workingDir,
      permissionMode: 'auto',
      resumeSessionId: 'remote-sdk-old',
      onInvalidResumeSession: async () => true,
    });
    const collected = (async () => {
      for await (const event of handle.events()) void event;
    })();
    return {
      handle, streams, queries, startParams, releaseRebuild,
      revealSettingsMcp: () => streams[0].emit({
        type: 'system',
        subtype: 'init',
        session_id: 'remote-sdk-old',
        mcp_servers: [{ name: 'settings_mcp', status: 'connected' }],
      }),
      finish: async () => {
        await handle.close();
        for (const stream of streams) stream.end();
        await collected;
      },
    };
  }

  it('rebuilds the running turn with the new permission and leaves Plan for the next message', async () => {
    let releaseClear!: () => void;
    const clearGate = new Promise<void>((resolve) => { releaseClear = resolve; });
    const clear = vi.fn(async () => { await clearGate; return true; });
    const h = await startHarness({
      resumeSessionId: 'sdk-old',
      transcriptExists: true,
      onInvalidResumeSession: clear,
    });
    await h.handle.send({ type: 'user', content: 'Apply the change.' });
    await h.handle.setPlanMode!(true);
    h.streams[0].fail(new Error('No conversation found with session ID: sdk-old'));
    await vi.waitFor(() => expect(clear).toHaveBeenCalled());
    await h.handle.setPermissionMode!('ask');
    releaseClear();
    await vi.waitFor(() => expect(h.consumedInputs[1]).toHaveLength(1));
    expect(h.queryOptions[1]?.permissionMode).toBe('default');
    await h.handle.setPermissionMode!('bypassPermissions');
    expect(h.queries[1].setPermissionMode.mock.calls).toEqual([['bypassPermissions']]);

    await h.handle.send({ type: 'user', content: 'Plan the next step.' });
    expect(h.queries[1].setPermissionMode).toHaveBeenLastCalledWith('plan');
    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('keeps the rebuilt query in step when an earlier plan switch settles late', async () => {
    const h = await startHarness({
      resumeSessionId: 'sdk-old',
      transcriptExists: true,
      onInvalidResumeSession: async () => true,
    });
    let succeed!: () => void;
    h.queries[0].setPermissionMode.mockImplementationOnce(() => new Promise<void>((resolve) => { succeed = resolve; }));
    const arming = h.handle.setPlanMode!(true);
    h.streams[0].fail(new Error('No conversation found with session ID: sdk-old'));
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));
    await vi.waitFor(() => expect(h.handle.hasPendingHostOperation?.()).toBe(false));
    expect(h.queryOptions[1]?.permissionMode).toBe('acceptEdits');
    await h.handle.setPermissionMode!('ask');
    expect(h.queries[1].setPermissionMode.mock.calls).toEqual([['default']]);
    succeed();
    await arming;
    await h.handle.send({ type: 'user', content: 'Plan the change.' });
    expect(h.queries[1].setPermissionMode.mock.calls).toEqual([['default'], ['plan']]);
    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('enters Plan on the rebuilt query even when leaving Plan on the old one settles late', async () => {
    const h = await startHarness({
      resumeSessionId: 'sdk-old',
      transcriptExists: true,
      onInvalidResumeSession: async () => true,
    });
    await h.handle.setPlanMode!(true);
    let failCancel!: () => void;
    h.queries[0].setPermissionMode.mockImplementationOnce(() => new Promise<void>((_, reject) => {
      failCancel = () => reject(new Error('cancel rejected'));
    }));
    const cancelling = h.handle.setPlanMode!(false).catch((error: unknown) => error);
    h.streams[0].fail(new Error('No conversation found with session ID: sdk-old'));
    await vi.waitFor(() => expect(h.queryOptions).toHaveLength(2));
    await vi.waitFor(() => expect(h.handle.hasPendingHostOperation?.()).toBe(false));
    await h.handle.setPlanMode!(true);
    failCancel();
    expect(await cancelling).toBeInstanceOf(Error);
    await h.handle.setPermissionMode!('ask');
    await h.handle.send({ type: 'user', content: 'Plan the change.' });
    expect(h.queries[1].setPermissionMode.mock.calls).toEqual([['plan']]);
    await h.handle.close();
    h.streams[1].end();
    await h.collected;
  });

  it('returns a running Auto turn to Cindy review after new MCP servers appear while Plan is armed', async () => {
    const h = await startRemoteAuto();
    expect(h.startParams[0]?.permissionMode).toBe('auto');
    await h.handle.send({ type: 'user', content: 'Inspect the project.' });
    await h.handle.setPlanMode!(true);
    h.revealSettingsMcp();
    await vi.waitFor(() => expect(h.queries[0].setPermissionMode.mock.calls).toEqual([['default']]));
    await h.finish();
  });

  it('applies Ask to a rebuilt query that started in native Auto', async () => {
    const h = await startRemoteAuto();
    h.revealSettingsMcp();
    await vi.waitFor(() => expect(h.queries[0].setPermissionMode).toHaveBeenCalledWith('default'));
    h.streams[0].fail(new Error('No conversation found with session ID: remote-sdk-old'));
    await vi.waitFor(() => expect(h.startParams).toHaveLength(2));
    expect(h.startParams[1]?.permissionMode).toBe('auto');
    await h.handle.setPermissionMode!('ask');
    h.releaseRebuild();
    await vi.waitFor(() => expect(h.queries[1].setPermissionMode).toHaveBeenLastCalledWith('default'));
    await h.finish();
  });
});
