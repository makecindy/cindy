import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Maker } from '@cindy/maker-core';
import { describe, expect, it, vi } from 'vitest';
import * as memory from './codex-memory-bridge.js';
import { runTask } from './host.js';
import { SqliteSessionStorage } from './session-storage.js';

describe.each(['pi', 'codex'] as const)('%s memory bridge cleanup', agentBackend => {
  it.each(['late', 'pending', 'normal', 'disabled'] as const)('leaves no listener when startup is %s', async mode => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'memory-bridge-'));
    const previous = process.listeners('SIGTERM');
    const interrupted = mode === 'late' || mode === 'pending';
    const release = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    const creation = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<number>();
    const start = memory.startCodexMemoryBridge;
    let bridge: memory.CodexMemoryBridge | undefined;
    let task: ReturnType<typeof runTask> | undefined;
    const terminate = () => process.listeners('SIGTERM').find(fn => !previous.includes(fn))!('SIGTERM');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const storageClose = vi.spyOn(SqliteSessionStorage.prototype, 'close');
      const open = vi.spyOn(memory, 'startCodexMemoryBridge').mockImplementation(async options => {
        if (mode === 'pending') {
          terminate();
          await release.promise;
        }
        bridge = await start(options);
        const active = bridge;
        return { ...active, shutdown: async () => {
          await active.shutdown();
          bridge = undefined;
          closed.resolve(active.port);
        } };
      });
      vi.spyOn(Maker.prototype, 'shutdown').mockImplementation(async () => {
        stopping.resolve();
        if (interrupted) await release.promise;
        return { sessionFailures: [] };
      });
      vi.spyOn(Maker.prototype, 'createSession').mockImplementationOnce(async function (this: Maker) {
        if (mode === 'late') {
          terminate();
          await release.promise;
        }
        const deps = this['agents'][agentBackend]!['deps'];
        if (agentBackend === 'pi') await deps.preparePiExtraSpawnConfig!([]);
        else await deps.prepareCodexExtraSpawnConfig!([], {});
        creation.resolve();
        let emit: (event: unknown) => void;
        return {
          id: 'offline', onEvent: (fn: typeof emit) => { emit = fn; },
          getObservedCurrentTurnTerminal: () => ({ kind: 'done' }),
          getUsageSnapshot: () => ({ tokenUsage: 0, costUsd: 0 }),
          close: async () => {},
          send: async () => {
            emit({ type: 'done', data: {}, turnAttemptToken: 1 });
            return { accepted: true };
          },
        } as unknown as Awaited<ReturnType<Maker['createSession']>>;
      });
      const profile = {
        agentBackend, agentBinaryPath: process.execPath, supportedModelIds: ['offline'],
        model: { requestedId: 'offline', provider: 'test', contextLimit: 8192 },
        makerMemory: mode !== 'disabled', nativeMemory: false,
      };
      task = runTask({ profile } as Parameters<typeof runTask>[0], 'offline', dir, dir, null);
      if (interrupted) {
        await Promise.race([stopping.promise, task]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(storageClose).toHaveBeenCalledOnce();
      }
      await task;
      const result = () => readFile(path.join(dir, 'result.json'), 'utf8');
      const saved = await result();
      expect(JSON.parse(saved)).toMatchObject(interrupted
        ? { status: 'infra-terminated-signal', error: 'HEADLESS_TERMINATED_SIGTERM', sessionId: null }
        : { status: 'valid-completed', sessionId: 'offline' });
      release.resolve();
      await creation.promise;
      const expected = mode === 'normal' || mode === 'pending';
      expect(open).toHaveBeenCalledTimes(expected ? 1 : 0);
      if (expected) {
        const port = await closed.promise;
        const connected = await new Promise<boolean>(resolve => {
          const socket = connect(port, '127.0.0.1');
          socket.once('connect', () => { socket.destroy(); resolve(true); });
          socket.once('error', () => resolve(false));
        });
        expect(connected).toBe(false);
      }
      expect(await result()).toBe(saved);
    } finally {
      release.resolve();
      vi.useRealTimers();
      await task;
      if (bridge) await bridge.shutdown();
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
