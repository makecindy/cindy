import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { Maker } from '@cindy/maker-core';
import { runTask } from './host.js';
import * as context from './project-context.js';
import * as inputs from './headless-integrations.js';

it.each(['SIGINT', 'SIGTERM'] as const)('records %s during startup and removes the isolated home', async signal => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'startup-signal-'));
  const previous = process.listeners(signal);
  const home = process.env.HOME;
  let isolated: string | undefined;
  const interrupt = async (): Promise<never> => {
    isolated = process.env.HOME;
    const handler = process.listeners(signal).find(fn => !previous.includes(fn));
    if (!handler) throw new Error('missing signal handler');
    handler(signal);
    await new Promise<void>(resolve => setImmediate(resolve));
    throw new Error('late preparation failure');
  };
  try {
    if (signal === 'SIGINT') vi.spyOn(context, 'readProjectContext').mockImplementationOnce(interrupt);
    else vi.spyOn(inputs, 'resolveTurns').mockImplementationOnce(interrupt);
    const resolved = { profile: { agentBackend: 'codex', model: { requestedId: 'offline' } } } as Parameters<typeof runTask>[0];
    await runTask(resolved, 'offline', dir, dir, null);
    expect(JSON.parse(await readFile(path.join(dir, 'result.json'), 'utf8'))).toMatchObject({
      status: 'infra-terminated-signal', error: 'HEADLESS_TERMINATED_' + signal, sessionId: null,
    });
    expect(isolated).toBeTruthy();
    expect(isolated).not.toBe(home);
    await expect(stat(isolated!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(process.env.HOME).toBe(home);
    expect(process.listeners(signal)).toEqual(previous);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it('records termination when session creation fails just after SIGTERM', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'startup-signal-'));
  const previous = process.listeners('SIGTERM');
  try {
    const create = vi.spyOn(Maker.prototype, 'createSession').mockImplementationOnce(async () => {
      const handler = process.listeners('SIGTERM').find(fn => !previous.includes(fn));
      if (!handler) throw new Error('missing signal handler');
      handler('SIGTERM');
      throw new Error('session creation failed');
    });
    const resolved = {
      profile: {
        agentBackend: 'codex', agentBinaryPath: process.execPath, supportedModelIds: ['offline'],
        model: { requestedId: 'offline', provider: 'test' }, makerMemory: false, nativeMemory: false,
      },
    } as Parameters<typeof runTask>[0];
    await runTask(resolved, 'offline', dir, dir, null);
    expect(create).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(path.join(dir, 'result.json'), 'utf8'))).toMatchObject({
      status: 'infra-terminated-signal', error: 'HEADLESS_TERMINATED_SIGTERM', sessionId: null,
    });
    expect(process.listeners('SIGTERM')).toEqual(previous);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['SIGTERM', 'SIGINT'] as const)('stops waiting for native startup on %s and closes a late session', async signal => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'native-start-'));
  const home = process.env.HOME;
  const previous = process.listeners(signal);
  const other = signal === 'SIGTERM' ? 'SIGINT' : 'SIGTERM';
  const previousOther = process.listeners(other);
  const pending = Promise.withResolvers<Awaited<ReturnType<Maker['createSession']>>>();
  const close = vi.fn(async () => {});
  const send = vi.fn();
  let isolated: string | undefined;
  let startup: AbortSignal | undefined;
  const interrupted = Promise.withResolvers<void>();
  const shuttingDown = Promise.withResolvers<void>();
  const release = () => pending.resolve({
    close, send, abort: async () => {}, getUsageSnapshot: () => ({ tokenUsage: 0, costUsd: 0 }),
  } as unknown as Awaited<typeof pending.promise>);
  let task: ReturnType<typeof runTask> | undefined;
  try {
    vi.spyOn(Maker.prototype, 'createSession').mockImplementationOnce((_opts, cancellation) => {
      isolated = process.env.HOME;
      startup = cancellation;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      process.listeners(signal).find(fn => !previous.includes(fn))!(signal);
      process.listeners(other).find(fn => !previousOther.includes(fn))!(other);
      interrupted.resolve();
      return pending.promise;
    });
    const shutdown = vi.spyOn(Maker.prototype, 'shutdown').mockImplementationOnce(async () => {
      shuttingDown.resolve();
      await pending.promise;
      return { sessionFailures: [] };
    });
    const resolved = {
      profile: {
        agentBackend: 'codex', agentBinaryPath: process.execPath, supportedModelIds: ['offline'],
        model: { requestedId: 'offline', provider: 'test' }, makerMemory: false, nativeMemory: false,
      },
    } as Parameters<typeof runTask>[0];
    task = runTask(resolved, 'offline', dir, dir, null);
    await Promise.race([interrupted.promise, task]);
    expect(startup?.aborted).toBe(true);
    await shuttingDown.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
    expect(close).not.toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(process.env.HOME).toBe(home);
    expect(process.listeners(signal)).toEqual(previous);
    expect(process.listeners(other)).toEqual(previousOther);
    await expect(stat(isolated!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await readFile(path.join(dir, 'result.json'), 'utf8'))).toMatchObject({
      status: 'infra-terminated-signal', error: 'HEADLESS_TERMINATED_' + signal, sessionId: null,
    });
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(close).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    release();
    await task;
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
