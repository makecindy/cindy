import type { ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Maker } from '@cindy/maker-core';
import { expect, it, vi } from 'vitest';
import * as memory from './codex-memory-bridge.js';
import { runTask } from './host.js';
import { SqliteSessionStorage } from './session-storage.js';

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

it.each([
  ['SIGINT', 'late acceptance'],
  ['SIGTERM', 'late rejection'],
  ['deadline', 'late rejection'],
  ['SIGTERM', 'blocked abort'],
  ['deadline', 'blocked abort'],
  ['SIGTERM', 'PID only'],
  ['deadline', 'PID only'],
  ['SIGTERM', 'slow flush'],
  ['deadline', 'slow flush'],
  ['SIGINT', 'flush after stop'],
  ['SIGINT', 'flush at 6200ms'],
  ['deadline', 'flush at 6200ms'],
  ['SIGTERM', 'PID only flush at 6200ms'],
  ['SIGINT', 'shutdown pending'],
] as const)('cleans up on %s with %s', async (trigger, phase) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'turn-stop-'));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const home = process.env.HOME;
  const signal = trigger === 'deadline' ? 'SIGTERM' : trigger;
  const previous = process.listeners(signal);
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<{ accepted: true }>();
  const blocked = Promise.withResolvers<void>();
  const pidOnly = phase.startsWith('PID only');
  const lateFlush = phase.endsWith('6200ms');
  const slow = phase === 'slow flush' || phase === 'flush after stop' || lateFlush;
  const fastClose = slow || phase === 'shutdown pending';
  const kill = vi.fn(() => true);
  const killPid = vi.spyOn(process, 'kill').mockReturnValue(true);
  const stopBridge = vi.fn(() => fastClose ? Promise.resolve() : blocked.promise);
  const send = vi.fn(() => {
    started.resolve();
    return phase.startsWith('late') ? pending.promise : Promise.resolve({ accepted: true });
  });
  let tokens = 4;
  const abort = vi.fn(async () => {
    if (phase === 'blocked abort') await blocked.promise;
    if (slow) { await delay(2_250); tokens = 92; }
  });
  const close = vi.fn(async () => {
    if (phase === 'late acceptance') await delay(1_300);
    else if (!fastClose) await blocked.promise;
  });
  let isolated: string | undefined;
  let task: ReturnType<typeof runTask> | undefined;
  try {
    vi.spyOn(memory, 'startCodexMemoryBridge').mockResolvedValue({
      extraArgs: [], extraEnv: {}, token: '', port: 0, url: '', shutdown: stopBridge,
    });
    vi.spyOn(Maker.prototype, 'createSession').mockImplementationOnce(async function (this: Maker) {
      isolated = process.env.HOME;
      const deps = this['agents'].codex!['deps'];
      await deps.prepareCodexExtraSpawnConfig!([], {});
      deps.registerLocalCodexAppServerProcess!({
        pid: 34567, role: 'task-host',
        child: pidOnly ? undefined : { kill } as unknown as ChildProcess,
      });
      return {
        id: 'turn', onEvent: () => () => {}, send, abort, close,
        getUsageSnapshot: () => ({ tokenUsage: tokens, costUsd: 0 }),
      } as unknown as Awaited<ReturnType<Maker['createSession']>>;
    });
    const shutdown = vi.spyOn(Maker.prototype, 'shutdown').mockImplementation(async function (this: Maker) {
      if (!slow) await blocked.promise;
      else {
        await delay(lateFlush ? 3_950 : phase === 'slow flush' ? 2_350 : 3_300);
        await this['storage'].create({ id: 'last', agentKind: 'codex', title: 'saved', model: 'offline', workDir: dir });
      }
      return { sessionFailures: [] };
    });
    const storageClose = vi.spyOn(SqliteSessionStorage.prototype, 'close');
    const resolved = {
      profile: {
        agentBackend: 'codex', agentBinaryPath: process.execPath, supportedModelIds: ['offline'],
        model: { requestedId: 'offline', provider: 'test' }, makerMemory: true, nativeMemory: false,
      },
    } as Parameters<typeof runTask>[0];
    task = runTask(resolved, 'one', dir, dir, trigger === 'deadline' ? 100 : null, ['one', 'two']);
    await Promise.race([started.promise, task]);
    await vi.advanceTimersByTimeAsync(0);
    if (trigger === 'deadline') await vi.advanceTimersByTimeAsync(100);
    else process.listeners(signal).find(fn => !previous.includes(fn))!(signal);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(kill).not.toHaveBeenCalled();
    expect(killPid).not.toHaveBeenCalled();
    if (phase !== 'slow flush') expect(storageClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const force = !pidOnly && phase !== 'slow flush';
    expect(kill.mock.calls).toEqual(force ? [['SIGTERM']] : []);
    await vi.advanceTimersByTimeAsync(999);
    if (!slow) expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledOnce();
    if (fastClose) expect(stopBridge).toHaveBeenCalledOnce();
    if (lateFlush) {
      await vi.advanceTimersByTimeAsync(200);
      expect(storageClose).toHaveBeenCalledOnce();
    }
    await vi.advanceTimersByTimeAsync(lateFlush ? 2_799 : 2_999);
    if (!slow) expect(storageClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(storageClose).toHaveBeenCalledOnce();
    expect(stopBridge).toHaveBeenCalledOnce();
    expect(kill.mock.calls).toEqual(force ? [['SIGTERM'], ['SIGKILL']] : []);
    expect(killPid).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledOnce();
    expect(shutdown).toHaveBeenCalledOnce();
    await task;
    if (slow) {
      const db = new SqliteSessionStorage(path.join(dir, 'state/headless-sessions.sqlite'));
      try { expect(await db.get('last')).toMatchObject({ title: 'saved' }); } finally { db.close(); }
    }
    const result = () => readFile(path.join(dir, 'result.json'), 'utf8');
    const saved = await result();
    expect(JSON.parse(saved)).toMatchObject(trigger === 'deadline'
      ? { status: 'valid-deadline-killed', timedOut: true, error: 'HEADLESS_DEADLINE_EXCEEDED' }
      : { status: 'infra-terminated-signal', timedOut: false, error: 'HEADLESS_TERMINATED_' + signal });
    const usage = JSON.parse(await readFile(path.join(dir, 'usage.json'), 'utf8'));
    expect(usage.sessionSnapshot.tokenUsage).toBe(slow ? 92 : 4);
    if (phase === 'shutdown pending') blocked.reject(new Error('late shutdown'));
    if (phase === 'late rejection') pending.reject(new Error('late send'));
    else pending.resolve({ accepted: true });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await result()).toBe(saved);
    expect(send).toHaveBeenCalledOnce();
    expect(process.env.HOME).toBe(home);
    expect(process.listeners(signal)).toEqual(previous);
    await expect(stat(isolated!)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    blocked.resolve();
    pending.resolve({ accepted: true });
    vi.useRealTimers();
    await task;
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
