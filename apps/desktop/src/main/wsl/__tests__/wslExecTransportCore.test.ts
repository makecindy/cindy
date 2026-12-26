import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildWslChildEnv,
  buildWslExecArgs,
  createWslExecTransport,
} from '../wslExecTransportCore.js';

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
}

function createFakeChild(pid = 4242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

describe('wslExecTransportCore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('validates distro and builds safe wsl.exe exec argv without shell interpolation', () => {
    expect(buildWslExecArgs('Ubuntu', ['node', '-v'])).toEqual([
      '-d',
      'Ubuntu',
      '--exec',
      'node',
      '-v',
    ]);
    expect(buildWslExecArgs('Ubuntu', ['ls', '-la'], '/home/pc/repo')).toEqual([
      '-d',
      'Ubuntu',
      '--cd',
      '/home/pc/repo',
      '--exec',
      'ls',
      '-la',
    ]);
    expect(() => buildWslExecArgs('-bad', ['id'])).toThrow(/WSL_INVALID_DISTRO/);
    expect(() => buildWslExecArgs('Ubuntu', [])).toThrow(/WSL_INVALID_ARGV/);
    expect(() => buildWslExecArgs('Ubuntu', ['id'], '/home/pc/../etc')).toThrow(/WSL_INVALID_CWD/);
    expect(() => createWslExecTransport('--exec')).toThrow(/WSL_INVALID_DISTRO/);
  });

  it('whitelists forwarded env vars via WSLENV and strips sensitive host vars', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      SYSTEMROOT: 'C:\\Windows',
      PATH: 'C:\\Windows\\System32',
      OPENAI_API_KEY: 'sk-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
    };
    const childEnv = buildWslChildEnv(
      {
        CINDY_MODE: 'wsl',
        'BAD-KEY': 'ignored',
        WSLENV: 'injected',
      },
      baseEnv,
    );
    expect(childEnv.WSL_UTF8).toBe('1');
    expect(childEnv.CINDY_MODE).toBe('wsl');
    expect(childEnv.WSLENV).toBe('CINDY_MODE/u');
    expect(childEnv.OPENAI_API_KEY).toBeUndefined();
    expect(childEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(childEnv['BAD-KEY']).toBeUndefined();
  });

  it('executes argv with shell=false, streams stdin, and collects stdout/stderr', async () => {
    const child = createFakeChild();
    let capturedStdin = '';
    child.stdin.on('data', (chunk) => {
      capturedStdin += chunk.toString('utf8');
    });

    const spawnCalls: Array<{ cmd: string; args: readonly string[]; options: SpawnOptions }> = [];
    const transport = createWslExecTransport('Ubuntu', {
      spawnFn: (cmd, args, options) => {
        spawnCalls.push({ cmd, args, options });
        queueMicrotask(() => {
          child.stdout.write('hello wsl\n');
          child.stderr.write('minor warn\n');
          child.exitCode = 0;
          child.emit('close', 0, null);
        });
        return child as unknown as ChildProcess;
      },
    });

    const result = await transport.execArgv(['cat'], { input: 'payload-123' });
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.cmd).toBe('wsl.exe');
    expect(spawnCalls[0]!.args).toEqual(['-d', 'Ubuntu', '--exec', 'cat']);
    expect(spawnCalls[0]!.options.shell).toBe(false);
    expect(spawnCalls[0]!.options.windowsHide).toBe(true);
    expect(capturedStdin).toBe('payload-123');
    expect(result).toEqual({
      stdout: 'hello wsl\n',
      stderr: 'minor warn\n',
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
    });
  });

  it('enforces timeout and abort with graceful stdin close followed by process tree kill', async () => {
    vi.useFakeTimers();
    const child = createFakeChild(777);
    const killTreeFn = vi.fn(() => {
      child.signalCode = 'SIGKILL';
      child.emit('exit', null, 'SIGKILL');
      child.emit('close', null, 'SIGKILL');
    });
    const transport = createWslExecTransport('Ubuntu', {
      spawnFn: () => child as unknown as ChildProcess,
      killTreeFn,
      gracefulShutdownMs: 250,
    });

    const promise = transport.exec('sleep 60', { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(child.stdin.writableEnded).toBe(true);
    expect(killTreeFn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(250);
    const result = await promise;
    expect(killTreeFn).toHaveBeenCalledWith(777, child);
    expect(result.timedOut).toBe(true);
    expect(result.aborted).toBe(false);
  });

  it('aborts cleanly via AbortSignal', async () => {
    vi.useFakeTimers();
    const child = createFakeChild(888);
    const killTreeFn = vi.fn(() => {
      child.emit('exit', null, 'SIGKILL');
      child.emit('close', null, 'SIGKILL');
    });
    const controller = new AbortController();
    const transport = createWslExecTransport('Ubuntu', {
      spawnFn: () => child as unknown as ChildProcess,
      killTreeFn,
      gracefulShutdownMs: 100,
    });

    const promise = transport.exec('sleep 60', { signal: controller.signal, timeoutMs: 20_000 });
    controller.abort();
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;
    expect(result.aborted).toBe(true);
    expect(killTreeFn).toHaveBeenCalledWith(888, child);
  });

  it('exposes FileServiceStream over execStream and cleans up on kill', async () => {
    vi.useFakeTimers();
    const child = createFakeChild(999);
    const killTreeFn = vi.fn();
    const transport = createWslExecTransport('Ubuntu', {
      spawnFn: () => child as unknown as ChildProcess,
      killTreeFn,
      gracefulShutdownMs: 200,
    });

    const stream = await transport.execStream('/usr/bin/node /home/pc/file-service.mjs');
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const closeEvents: Array<{ code: number | null; signal: string | null }> = [];
    let stdinReceived = '';
    child.stdin.on('data', (chunk) => {
      stdinReceived += chunk.toString('utf8');
    });

    const offOut = stream.onStdout((c) => stdoutChunks.push(c));
    stream.onStderr((c) => stderrChunks.push(c));
    stream.onClose((info) => closeEvents.push(info));

    stream.write('{"id":1}\n');
    child.stdout.write('{"id":1,"ok":true}\n');
    child.stderr.write('ready\n');
    offOut();
    child.stdout.write('ignored-after-unsubscribe\n');

    expect(stdinReceived).toBe('{"id":1}\n');
    expect(stdoutChunks).toEqual(['{"id":1,"ok":true}\n']);
    expect(stderrChunks).toEqual(['ready\n']);

    stream.kill();
    expect(child.stdin.writableEnded).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(killTreeFn).toHaveBeenCalledWith(999, child);

    child.emit('close', 0, null);
    expect(closeEvents).toEqual([{ code: 0, signal: null }]);
  });
});
