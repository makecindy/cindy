import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));

import { isNetworkishErrorMessage } from '../shared/network-error.js';
import { isOverloadErrorMessage } from '../shared/overload-error.js';
import { PiRpcProcess, createPiStdioTransport } from './rpc-client.js';

function makeStream() {
  return new EventEmitter();
}

function makeChild(pid = 4321) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: EventEmitter & { write: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = pid;
  child.stdout = makeStream();
  child.stderr = makeStream();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn() });
  child.kill = vi.fn();
  return child;
}

function createProcess(onProcessSpawned?: (pid: number) => void | (() => void), localExtensionDiagnostics = true) {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  const transport = createPiStdioTransport({
    binaryPath: '/pi',
    args: ['--mode', 'rpc'],
    cwd: '/work',
    env: {},
    logger,
    onProcessSpawned,
  });
  return new PiRpcProcess({
    transport,
    logger,
    localExtensionDiagnostics,
    onEvent: vi.fn(),
    onExit: vi.fn(),
  });
}

beforeEach(() => {
  mocks.spawn.mockReset();
});

afterEach(() => { vi.useRealTimers(); });

describe('PiRpcProcess frame diagnostics (#3696)', () => {
  function createProcessWithMocks() {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      child: vi.fn(),
    };
    logger.child.mockReturnValue(logger);
    const transport = createPiStdioTransport({
      binaryPath: '/pi',
      args: ['--mode', 'rpc'],
      cwd: '/work',
      env: {},
      logger,
    });
    const onEvent = vi.fn();
    const onExit = vi.fn();
    const onDisconnect = vi.fn();
    const proc = new PiRpcProcess({ transport, logger, onEvent, onExit, onDisconnect });
    const feed = (frame: Record<string, unknown>): void => {
      child.stdout.emit('data', Buffer.from(`${JSON.stringify(frame)}\n`));
    };
    return { proc, logger, onEvent, feed, child, onExit, onDisconnect };
  }

  it('logs message_end frame metadata (block types + char counts) without message content', () => {
    const { logger, onEvent, feed } = createProcessWithMocks();
    feed({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          { type: 'thinking', thinking: '思考中' },
          { type: 'text', text: 'hello world' },
        ],
      },
    });

    expect(logger.info).toHaveBeenCalledWith('pi rpc message_end frame', {
      role: 'assistant',
      stopReason: 'stop',
      blockTypes: ['thinking', 'text'],
      textChars: 'hello world'.length,
      thinkingChars: '思考中'.length,
    });
    expect(onEvent).toHaveBeenCalledTimes(1);
    const serializedLogs = JSON.stringify([
      logger.info.mock.calls,
      logger.warn.mock.calls,
      logger.debug.mock.calls,
    ]);
    expect(serializedLogs).not.toContain('hello world');
    expect(serializedLogs).not.toContain('思考中');
  });

  it('flushes an unsettled turn histogram at the next agent_start (no cross-turn bleed)', () => {
    const { logger, feed } = createProcessWithMocks();
    feed({ type: 'agent_start' });
    feed({ type: 'message_update', assistantMessageEvent: { type: 'text_delta' } });
    feed({ type: 'agent_start' });
    expect(logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram (no agent_settled)', {
      frames: { agent_start: 1, message_update: 1 },
    });
    feed({ type: 'agent_settled' });
    expect(logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram', {
      frames: { agent_start: 1, agent_settled: 1 },
    });
  });

  it('normalizes non-identifier labels to (other) so hostile fields never reach logs', () => {
    const { logger, feed } = createProcessWithMocks();
    const smuggled = 'secret token value with spaces';
    feed({
      type: smuggled,
    });
    feed({
      type: 'message_end',
      message: {
        role: smuggled,
        stopReason: smuggled,
        content: [{ type: smuggled, text: 'x' }],
      },
    });
    feed({ type: 'agent_settled' });
    expect(logger.info).toHaveBeenCalledWith('pi rpc message_end frame', {
      role: '(other)',
      stopReason: '(other)',
      blockTypes: ['(other)'],
      textChars: 0,
      thinkingChars: 0,
    });
    const serializedLogs = JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls]);
    expect(serializedLogs).not.toContain(smuggled);
    expect(logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram', {
      frames: { '(other)': 1, message_end: 1, agent_settled: 1 },
    });
  });

  it('does not claim a later tool receipt preceded the assistant message', () => {
    const { feed, child, onExit } = createProcessWithMocks();
    feed({ type: 'agent_start' });
    feed({ type: 'tool_execution_start' });
    feed({ type: 'message_start', message: { role: 'assistant' } });
    feed({ type: 'tool_execution_end' });
    child.emit('close', 23, null);
    const diagnostic = onExit.mock.calls[0][0].turnDiagnostic;
    expect(diagnostic).toContain('Exit cause unknown');
    expect(diagnostic).not.toContain('following assistant reply');
  });

  it.each([502, 503, 504, 529])('keeps a count of %i out of retry classification', count => {
    const { feed, child, onExit, logger } = createProcessWithMocks();
    feed({ type: 'agent_start' });
    for (let i = 0; i < count; i++) {
      feed({ type: 'tool_execution_start' });
      feed({ type: 'tool_execution_end' });
    }
    feed({ type: 'message_start', message: { role: 'assistant' } });
    child.emit('close', 23, null);
    const diagnostic = onExit.mock.calls[0][0].turnDiagnostic;
    expect(logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram (no agent_settled)', {
      frames: { agent_start: 1, tool_execution_start: count, tool_execution_end: count, message_start: 1 },
    });
    expect(diagnostic).toContain('following assistant reply was interrupted');
    expect(isNetworkishErrorMessage(diagnostic)).toBe(false);
    expect(isOverloadErrorMessage(diagnostic)).toBe(false);
  });

  it('rejects pending RPC and flushes metadata at EOF without claiming executor exit', async () => {
    vi.useFakeTimers();
    const { proc, logger, feed, child, onExit, onDisconnect } = createProcessWithMocks();
    feed({ type: 'agent_start' });
    feed({ type: 'tool_execution_start', args: { command: 'PRIVATE_BUILD_COMMAND' } });
    const request = proc.request({ type: 'get_state' });
    const rejected = expect(request).rejects.toThrow('executor exit unconfirmed');
    child.stdout.emit('end');
    await vi.advanceTimersByTimeAsync(250);
    await rejected;
    expect(proc.isClosed).toBe(true);
    expect(onDisconnect).toHaveBeenCalledWith('stdout-ended');
    expect(onExit).not.toHaveBeenCalled();
    await expect(proc.request({ type: 'prompt' })).rejects.toThrow('RPC disconnected');
    expect(logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram (no agent_settled)', {
      frames: { agent_start: 1, tool_execution_start: 1 },
      unsettledToolCalls: 1,
    });
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('PRIVATE_BUILD_COMMAND');
    logger.info.mockClear();
    child.emit('close', 23, null);
    expect(onExit).toHaveBeenCalledOnce();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('logs a per-turn frame histogram at agent_settled and resets counts', () => {
    const { logger, feed } = createProcessWithMocks();
    feed({ type: 'agent_start' });
    feed({ type: 'message_update', assistantMessageEvent: { type: 'text_delta' } });
    feed({ type: 'message_update', assistantMessageEvent: { type: 'text_delta' } });
    feed({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } });
    feed({ type: 'agent_settled' });

    expect(logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram', {
      frames: {
        agent_start: 1,
        message_update: 2,
        message_end: 1,
        agent_settled: 1,
      },
    });

    logger.info.mockClear();
    feed({ type: 'agent_start' });
    feed({ type: 'agent_settled' });
    expect(logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram', {
      frames: { agent_start: 1, agent_settled: 1 },
    });
  });

  it('diagnoses exit during unsettled tool execution without claiming tool failure or leaking raw counts (#17057)', () => {
    const { feed, child, onExit, logger } = createProcessWithMocks();
    feed({ type: 'agent_start' });
    for (let i = 0; i < 6; i++) {
      feed({ type: 'tool_execution_start' });
      feed({ type: 'tool_execution_end' });
    }
    feed({ type: 'tool_execution_start' });
    child.emit('close', 1, null);

    expect(logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram (no agent_settled)', {
      frames: { agent_start: 1, tool_execution_start: 7, tool_execution_end: 6 },
      unsettledToolCalls: 1,
    });
    const diagnostic = onExit.mock.calls[0][0].turnDiagnostic as string;
    expect(diagnostic).toBe(
      'Interrupted during tool execution before receiving a tool completion receipt (execution outcome unknown). Exit cause unknown. Pi stderr: none observed',
    );
    expect(diagnostic).not.toContain('following assistant reply');
    expect(diagnostic).not.toMatch(/\bfailed\b/i);
    expect(diagnostic).not.toMatch(/\d/);
  });

  it.each([502, 503, 504, 529])(
    'keeps an unsettled tool count of %i in structured logs and out of network/overload classifiers (#17057)',
    (count) => {
      const { feed, child, onExit, logger } = createProcessWithMocks();
      feed({ type: 'agent_start' });
      feed({ type: 'tool_execution_start' });
      feed({ type: 'tool_execution_end' });
      for (let i = 0; i < count; i++) {
        feed({ type: 'tool_execution_start' });
      }
      child.emit('close', 1, null);

      expect(logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram (no agent_settled)', {
        frames: { agent_start: 1, tool_execution_start: count + 1, tool_execution_end: 1 },
        unsettledToolCalls: count,
      });
      const diagnostic = onExit.mock.calls[0][0].turnDiagnostic as string;
      const fullExitMessage = `pi process exited unexpectedly (code=1, signal=null)\nPi RPC: ${diagnostic}`;
      expect(diagnostic).toContain('Interrupted during tool execution before receiving a tool completion receipt (execution outcome unknown).');
      expect(diagnostic).toContain('Exit cause unknown. Pi stderr: none observed');
      expect(diagnostic).not.toContain(String(count));
      expect(diagnostic).not.toMatch(/\d/);
      expect(isNetworkishErrorMessage(diagnostic)).toBe(false);
      expect(isOverloadErrorMessage(diagnostic)).toBe(false);
      expect(isNetworkishErrorMessage(fullExitMessage)).toBe(false);
      expect(isOverloadErrorMessage(fullExitMessage)).toBe(false);
    },
  );

  it('preserves stderr kinds on unsettled tool exit and resets unsettled counters cleanly on agent_settled', () => {
    const first = createProcessWithMocks();
    first.feed({ type: 'agent_start' });
    first.feed({ type: 'tool_execution_start' });
    first.feed({ type: 'tool_execution_start' });
    first.feed({ type: 'tool_execution_end' });
    first.feed({ type: 'tool_execution_start' });
    first.child.stderr.emit('data', Buffer.from('TypeError: private details\n'));
    first.child.emit('close', 1, null);

    expect(first.logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram (no agent_settled)', {
      frames: { agent_start: 1, tool_execution_start: 3, tool_execution_end: 1 },
      unsettledToolCalls: 2,
    });
    expect(first.onExit.mock.calls[0][0].turnDiagnostic).toBe(
      'Interrupted during tool execution before receiving a tool completion receipt (execution outcome unknown). Exit cause unknown. Pi stderr: TypeError',
    );

    const second = createProcessWithMocks();
    second.feed({ type: 'agent_start' });
    second.feed({ type: 'tool_execution_start' });
    second.feed({ type: 'agent_settled' });
    second.logger.info.mockClear();
    second.feed({ type: 'agent_start' });
    second.feed({ type: 'tool_execution_start' });
    second.feed({ type: 'tool_execution_end' });
    second.feed({ type: 'message_start', message: { role: 'assistant' } });
    second.child.emit('close', 1, null);

    expect(second.logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram (no agent_settled)', {
      frames: { agent_start: 1, tool_execution_start: 1, tool_execution_end: 1, message_start: 1 },
    });
    expect(second.onExit.mock.calls[0][0].turnDiagnostic).toBe(
      'A tool result was received. The following assistant reply was interrupted. Exit cause unknown. Pi stderr: none observed',
    );

    const third = createProcessWithMocks();
    third.feed({ type: 'agent_start' });
    third.feed({ type: 'tool_execution_start' });
    third.feed({ type: 'agent_settled' });
    third.child.emit('close', 1, null);
    expect(third.onExit.mock.calls[0][0].turnDiagnostic).toBeUndefined();

    const fourth = createProcessWithMocks();
    fourth.feed({ type: 'agent_start' });
    fourth.feed({ type: 'tool_execution_start' });
    fourth.feed({ type: 'tool_execution_end' });
    fourth.feed({ type: 'message_start', message: { role: 'assistant' } });
    fourth.feed({ type: 'tool_execution_start' });
    fourth.child.emit('close', 1, null);
    expect(fourth.logger.info).toHaveBeenCalledWith('pi rpc turn frame histogram (no agent_settled)', {
      frames: { agent_start: 1, tool_execution_start: 2, tool_execution_end: 1, message_start: 1 },
      unsettledToolCalls: 1,
    });
    expect(fourth.onExit.mock.calls[0][0].turnDiagnostic).toBe(
      'Interrupted during tool execution before receiving a tool completion receipt (execution outcome unknown). Exit cause unknown. Pi stderr: none observed',
    );
  });
});

describe('PiRpcProcess process observer', () => {
  it('registers the concrete PID and disposes that generation once on close', () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const dispose = vi.fn();
    const onProcessSpawned = vi.fn(() => dispose);

    createProcess(onProcessSpawned);
    expect(onProcessSpawned).toHaveBeenCalledWith(4321);

    child.emit('close', 0, null);
    child.emit('close', 0, null);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('observer failure does not block process startup', () => {
    mocks.spawn.mockReturnValue(makeChild());
    expect(() =>
      createProcess(() => {
        throw new Error('observer failed');
      }),
    ).not.toThrow();
  });
});

describe('PiRpcProcess startup failure diagnostics (#4625)', () => {
  const bridgeConflict = 'Error: Failed to load extension "/pi-home/pi-foldable-tools/index.ts": Tool "bash" conflicts with /pi-home/cindy-bridge.ts';
  const toolConflictHint = 'Disable the conflicting extension in Pi Extensions settings, or turn off its tool override if supported, then retry.';

  it.each([
    [bridgeConflict, '"<path:index.ts>": Tool "bash" conflicts with <path:cindy-bridge.ts>'],
    [String.raw`Error: Failed to load extension "C:\Pi Home\cindy-bridge.ts": Tool "grep" conflicts with C:\Pi Home\pi-foldable-tools\index.ts`,
      '"<path:cindy-bridge.ts>": Tool "grep" conflicts with <path:index.ts>'],
  ])('adds recovery steps for a confirmed bridge tool conflict (%s)', async (stderr, sanitizedConflict) => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const proc = createProcess();
    const error = proc.request({ type: 'get_state' }).catch((err: Error) => err);
    const nativeHint = 'Hint: Start without extensions using "pi -ne".';
    child.stderr.emit('data', Buffer.from(`${stderr}\n${stderr}\n${nativeHint}\n`));
    child.emit('close', 1, null);
    const { message } = await error as Error;
    expect(message).toMatch(/^pi process exited \(code=1, signal=null\)\n/);
    expect(message.split(toolConflictHint)).toHaveLength(2);
    expect(message).toContain(`Pi startup stderr:\nError: Failed to load extension ${sanitizedConflict}`);
    expect(message).toContain(nativeHint);
    expect(message).not.toContain('pi-foldable-tools');
    await expect(proc.request({ type: 'get_state' })).rejects.toThrow(message);
  });

  it.each([
    ['unrelated tool conflict', bridgeConflict.replace('cindy-bridge.ts', 'another.ts'), 1, null],
    ['non-tool conflict', bridgeConflict.replace('Tool "bash"', 'Command "bash"'), 1, null],
    ['signal exit', bridgeConflict, null, 'SIGTERM'],
    ['successful exit', bridgeConflict, 0, null],
  ])('does not add bridge recovery guidance for %s', async (_scenario, stderr, code, signal) => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const proc = createProcess();
    const error = proc.request({ type: 'get_state' }).catch((err: Error) => err);
    child.stderr.emit('data', Buffer.from(`${stderr}\n`));
    child.emit('close', code, signal);
    const { message } = await error as Error;
    expect(message).toContain(`pi process exited (code=${code}, signal=${signal})\nPi startup stderr:`);
    expect(message).not.toContain(toolConflictHint);
  });

  it('preserves extension failure and native recovery hint when startup exits', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const proc = createProcess();
    const rejected = expect(proc.request({ type: 'get_state' })).rejects.toThrow(
      'Failed to load extension "placeholder"\nHint: Start without extensions using "pi -ne".',
    );
    child.stderr.emit('data', Buffer.from('Error: Failed to load extension "placeholder"\n'));
    child.stderr.emit('data', Buffer.from('Hint: Start without extensions using "pi -ne".\n'));
    child.emit('close', 1, null);
    await rejected;
    await expect(proc.request({ type: 'get_state' })).rejects.toThrow('Failed to load extension');
  });

  it('retains startup diagnostics if exit precedes the first request', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const proc = createProcess();
    child.stderr.emit('data', Buffer.from('Cannot find module placeholder\n'));
    child.emit('close', 1, null);
    await expect(proc.request({ type: 'get_state' })).rejects.toThrow(
      'pi process exited (code=1, signal=null)\nPi startup stderr:\nCannot find module placeholder',
    );
  });

  it('adds temp dir diagnostics when extension loading failed on a write error', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const proc = createProcess();
    const error = proc.request({ type: 'get_state' }).catch((err: Error) => err);
    child.stderr.emit('data', Buffer.from(
      'Error: Failed to load extension "cindy-bridge.ts": Failed to load extension: EDQUOT: unknown error, write\n',
    ));
    child.emit('close', 1, null);
    const result = await error as Error;
    expect(result.message).toContain('the failing location is unknown');
    expect(result.message).toContain('Local system temp directory diagnostics');
    expect(result.message).toContain('write probe');
  });

  // #14506: a remote error must not attribute the controller's disk state to the executor.
  it('does not add local filesystem diagnostics for a remote executor', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const proc = createProcess(undefined, false);
    const error = proc.request({ type: 'get_state' }).catch((err: Error) => err);
    child.stderr.emit('data', Buffer.from('Failed to load extension: EDQUOT: write\n'));
    child.emit('close', 1, null);
    const result = await error as Error;
    expect(result.message).toContain('EDQUOT');
    expect(result.message).not.toContain('Local system temp directory diagnostics');
  });

  it('redacts complete stderr lines before bounding the diagnostic tail', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const proc = createProcess();
    const error = proc.request({ type: 'get_state' }).catch((err: Error) => err);
    child.stderr.emit('data', Buffer.from('obsolete warning\n'));
    child.stderr.emit('data', Buffer.from(`sessionToken=${'a'.repeat(4000)}\n`));
    child.stderr.emit('data', Buffer.from(`${'x'.repeat(4000)}\n`));
    child.stderr.emit('data', Buffer.from('Error: Failed to load extension; api_key=sk-ant-'));
    child.stderr.emit('data', Buffer.from('FAKEONLY0123456789\n'));
    child.emit('close', 1, null);
    const result = await error as Error;
    expect(result.message).toContain('Failed to load extension');
    expect(result.message).toContain('[REDACTED]');
    expect(result.message).not.toContain('FAKEONLY');
    expect(result.message).not.toContain('aaaa');
    expect(result.message).not.toContain('obsolete warning');
    expect(result.message.length).toBeLessThan(2200);
  });

  it('does not attach old startup warnings or running stderr after a valid RPC response', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const proc = createProcess();
    child.stderr.emit('data', Buffer.from(`${bridgeConflict}\n`));
    const ready = proc.request({ type: 'get_state' });
    child.stdout.emit('data', Buffer.from(JSON.stringify({
      type: 'response', id: 'c1', command: 'get_state', success: true, data: {},
    }) + '\n'));
    await ready;
    const rejected = expect(proc.request({ type: 'get_state' })).rejects.toThrow(
      /^pi process exited \(code=1, signal=null\)$/,
    );
    child.stderr.emit('data', Buffer.from(`${bridgeConflict}\n`));
    child.emit('close', 1, null);
    await rejected;
  });

  it('redacts raw transport diagnostics including headers and quoted secrets', async () => {
    let stderr!: (line: string) => void;
    let exit!: (info: { code: number | null; signal: NodeJS.Signals | null; reason: string }) => void;
    const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(),
      error: vi.fn(), fatal: vi.fn(), child: vi.fn() };
    const proc = new PiRpcProcess({
      transport: {
        pid: undefined, isClosed: () => false, close: async () => {},
        writeLine: async () => {}, onLine: () => () => {},
        onStderr: (handler) => { stderr = handler; return () => {}; },
        onClose: (handler) => { exit = handler; return () => {}; },
      }, logger, onEvent: vi.fn(), onExit: vi.fn(),
    });
    const error = proc.request({ type: 'get_state' }).catch((err: Error) => err);
    stderr('Error: Failed to load extension placeholder');
    stderr('Cannot find module "/Users/fake user/private-project/node_modules/placeholder"');
    stderr(String.raw`from 'C:\Users\fake user\private-project\pi.exe'`);
    stderr('from /Users/fake user/private-project/pi.exe');
    stderr('/Users/alice/acme,secret/[private](one)/node_modules/bad.js: no such file');
    stderr(String.raw`C:\Users\alice\acme,secret\[private](one)\bad.js: permission denied`);
    stderr('/config.json: no such file');
    stderr('    at internalLoader (/private/build/internal.ts:123:4)');
    stderr('Authorization: Basic FAKEBASE64VALUE');
    stderr('password="fake spaced password"');
    stderr('sessionToken=FAKECUSTOMOPAQUEVALUE');
    exit({ code: 1, signal: null, reason: 'unused raw transport reason' });
    const result = await error as Error;
    expect(result.message).toContain('Failed to load extension placeholder');
    expect(result.message).toContain('[REDACTED]');
    expect(result.message).not.toContain('FAKE');
    expect(result.message).not.toContain('fake spaced password');
    expect(result.message).toContain('<path:placeholder>');
    expect(result.message).toContain('<path:pi.exe>');
    expect(result.message).not.toContain('fake user');
    expect(result.message).not.toContain('private-project');
    expect(result.message).not.toContain('internalLoader');
    expect(result.message).not.toContain('acme');
    expect(result.message).not.toContain('secret/');
    expect(result.message).not.toContain('[private]');
    expect(result.message).toContain('<path:bad.js>: no such file');
    expect(result.message).toContain('<path:bad.js>: permission denied');
    expect(result.message).toContain('<path:config.json>: no such file');
  });

  it('keeps the generic fallback for a fresh process with no stderr', async () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const proc = createProcess();
    const rejected = expect(proc.request({ type: 'get_state' })).rejects.toThrow(
      /^pi process exited \(code=1, signal=null\)$/,
    );
    child.emit('close', 1, null);
    await rejected;
  });
});
