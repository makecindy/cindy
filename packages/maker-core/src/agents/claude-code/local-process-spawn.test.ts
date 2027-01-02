import { EventEmitter } from 'node:events';
import { fstatSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));

import { spawnObservedClaudeProcess } from './local-process-spawn.js';

function makeChild(pid = 4321) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: EventEmitter;
    stdout: EventEmitter;
    stderr: EventEmitter;
    killed: boolean;
    exitCode: number | null;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = pid;
  child.stdin = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.exitCode = null;
  child.kill = vi.fn();
  return child;
}

function spawnProcess(overrides: {
  shouldTerminateAfterStdoutEnd?: () => boolean;
  registerProcess?: (pid: number) => void | (() => void);
  trackDebugFile?: () => () => void;
  onStderr?: (chunk: string) => void;
  onExit?: (details: {
    pid: number | undefined;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    abortRequested: boolean;
  }) => void;
  signal?: AbortSignal;
  oauthTokenFile?: string;
  onOAuthTokenVersion?: (version: string | null) => void;
} = {}) {
  return spawnObservedClaudeProcess({
    spawnOptions: {
      command: '/claude',
      args: ['--output-format', 'stream-json'],
      cwd: '/work',
      env: {},
      signal: overrides.signal ?? new AbortController().signal,
    },
    ...overrides,
  });
}

beforeEach(() => {
  mocks.spawn.mockReset();
});

describe('observed Claude task stdout', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function observe() {
    const child = makeChild();
    const controller = new AbortController();
    const shouldTerminateAfterStdoutEnd = vi.fn(() => true);
    const dispose = vi.fn();
    const onExit = vi.fn();
    mocks.spawn.mockReturnValueOnce(child);
    spawnProcess({ shouldTerminateAfterStdoutEnd, onExit, signal: controller.signal, registerProcess: () => dispose });
    return { child, controller, shouldTerminateAfterStdoutEnd, onExit, dispose };
  }

  it('retires only the child with a closed output and leaves exit reporting to the SDK', () => {
    const first = observe();
    const next = observe();
    first.child.stdout.emit('end');
    vi.advanceTimersByTime(249);
    expect(first.child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(first.shouldTerminateAfterStdoutEnd).toHaveBeenCalledOnce();
    expect(first.child.kill.mock.calls).toEqual([['SIGTERM']]);
    expect(first.dispose).not.toHaveBeenCalled();
    expect(first.onExit).not.toHaveBeenCalled();
    first.child.emit('exit', null, 'SIGTERM');
    vi.advanceTimersByTime(60_000);
    expect(first.child.kill).toHaveBeenCalledOnce();
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(first.onExit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stdoutDisconnected: true }));
    expect(next.child.kill).not.toHaveBeenCalled();
    expect(next.shouldTerminateAfterStdoutEnd).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('escalates once if the child ignores the termination request', () => {
    const { child, shouldTerminateAfterStdoutEnd } = observe();
    child.stdout.emit('end');
    vi.advanceTimersByTime(250);
    child.killed = true;
    vi.advanceTimersByTime(3_000);
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(shouldTerminateAfterStdoutEnd).toHaveBeenCalledOnce();
    child.emit('exit', null, 'SIGKILL');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 17, 'SIGKILL'] as const)('preserves a prompt exit (%s) after EOF', (status) => {
    const { child, onExit, shouldTerminateAfterStdoutEnd } = observe();
    child.stdout.emit('end');
    vi.advanceTimersByTime(200);
    const [code, signal] = typeof status === 'number' ? [status, null] : [null, status];
    child.emit('exit', code, signal);
    expect(vi.getTimerCount()).toBe(0);
    expect(onExit).toHaveBeenCalledWith(expect.objectContaining({ exitCode: code, signal }));
    expect(child.kill).not.toHaveBeenCalled();
    expect(shouldTerminateAfterStdoutEnd).not.toHaveBeenCalled();
  });

  it.each(['abort', 'closed input', 'exit before EOF', 'quiet'] as const)('leaves %s alone', (mode) => {
    const { child, controller, shouldTerminateAfterStdoutEnd } = observe();
    if (mode === 'exit before EOF') child.emit('exit', 0, null);
    if (mode !== 'quiet') child.stdout.emit('end');
    if (mode === 'abort') controller.abort();
    if (mode === 'closed input') Object.assign(child.stdin, { writableEnded: true });
    vi.advanceTimersByTime(60_000);
    expect(child.kill).not.toHaveBeenCalled();
    expect(shouldTerminateAfterStdoutEnd).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('spawnObservedClaudeProcess', () => {
  it('releases debug tracking once even when the process observer fails', () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const release = vi.fn();
    const trackDebugFile = vi.fn(() => release);
    spawnProcess({ registerProcess: () => { throw new Error('observer'); }, trackDebugFile });
    expect(trackDebugFile).toHaveBeenCalledOnce();
    child.emit('error', new Error('spawn'));
    child.emit('exit', 1, null);
    expect(release).toHaveBeenCalledOnce();
  });
  it('registers the concrete PID and disposes that generation once', () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const dispose = vi.fn();
    const registerProcess = vi.fn(() => dispose);

    spawnProcess({ registerProcess });
    expect(registerProcess).toHaveBeenCalledWith(4321);

    child.emit('exit', 0, null);
    child.emit('error', new Error('late error'));
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('drains and forwards stderr without making observer failures fatal', () => {
    const child = makeChild();
    mocks.spawn.mockReturnValue(child);
    const onStderr = vi.fn();

    expect(() =>
      spawnProcess({
        registerProcess: () => {
          throw new Error('observer failed');
        },
        onStderr,
      }),
    ).not.toThrow();
    child.stderr.emit('data', Buffer.from('diagnostic'));
    expect(onStderr).toHaveBeenCalledWith('diagnostic');
  });

  it('reports process exit details and whether a signal was requested by the host', () => {
    const child = makeChild(9876);
    mocks.spawn.mockReturnValue(child);
    const onExit = vi.fn();
    const controller = new AbortController();

    spawnProcess({ onExit, signal: controller.signal });
    child.emit('exit', null, 'SIGTERM');

    expect(onExit).toHaveBeenCalledWith({
      pid: 9876,
      exitCode: null,
      signal: 'SIGTERM',
      abortRequested: false,
    });

    const requestedChild = makeChild(9877);
    mocks.spawn.mockReturnValue(requestedChild);
    const requestedExit = vi.fn();
    const requestedController = new AbortController();
    requestedController.abort();

    spawnProcess({ onExit: requestedExit, signal: requestedController.signal });
    requestedChild.emit('exit', null, 'SIGTERM');

    expect(requestedExit).toHaveBeenCalledWith({
      pid: 9877,
      exitCode: null,
      signal: 'SIGTERM',
      abortRequested: true,
    });
  });

  it('hands the token file to the CLI as descriptor 3 and keeps no copy open', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'cindy-token-spawn-'));
    const file = path.join(directory, 'cindy-long-lived-token');
    writeFileSync(file, 'test-stub-first\n', { mode: 0o600 });
    try {
      const versions: Array<string | null> = [];
      mocks.spawn.mockReturnValueOnce(makeChild());
      spawnProcess({ oauthTokenFile: file, onOAuthTokenVersion: (v) => versions.push(v) });
      const options = mocks.spawn.mock.calls[0][2] as { stdio: unknown[]; env: Record<string, string> };
      expect(options.stdio.slice(0, 3)).toEqual(['pipe', 'pipe', 'pipe']);
      expect(typeof options.stdio[3]).toBe('number');
      expect(options.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' });
      expect(JSON.stringify(options.env)).not.toContain('test-stub-');
      expect(() => fstatSync(options.stdio[3] as number)).toThrow();
      expect(versions[0]).toMatch(/^descriptor:/);
      expect(versions[0]).not.toContain('test-stub-');

      const replacement = path.join(directory, 'cindy-long-lived-token.tmp');
      writeFileSync(replacement, 'test-stub-second\n', { mode: 0o600 });
      renameSync(replacement, file);
      mocks.spawn.mockReturnValueOnce(makeChild());
      spawnProcess({ oauthTokenFile: file, onOAuthTokenVersion: (v) => versions.push(v) });
      expect(versions[1]).toMatch(/^descriptor:/);
      expect(versions[1]).not.toBe(versions[0]);

      mocks.spawn.mockReturnValueOnce(makeChild());
      spawnProcess({ oauthTokenFile: path.join(directory, 'missing'), onOAuthTokenVersion: (v) => versions.push(v) });
      const fallback = mocks.spawn.mock.calls[2][2] as { stdio: unknown[]; env: Record<string, string> };
      expect(fallback.stdio).toEqual(['pipe', 'pipe', 'pipe']);
      expect(fallback.env).toEqual({});
      expect(versions[2]).toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
