import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _clearRemotePathVerdictCache,
  peekRemotePathVerdict,
  remotePathVerdictKey,
  subscribeRemotePathVerdictChange,
  verifyRemotePathCached,
} from '@/session/remotePathVerdict';
import type { RemotePathStatResult } from '@/device-link/mobileMakerTransport';

const statOf = (kind: RemotePathStatResult['kind']) =>
  vi.fn(async (absPath: string): Promise<RemotePathStatResult> => ({ kind, resolvedPath: absPath }));

describe('remotePathVerdict', () => {
  beforeEach(() => {
    _clearRemotePathVerdictCache();
  });

  it('dir/file/missing → directory/file/nonfile,并落缓存供 peek 同步读', async () => {
    expect(await verifyRemotePathCached('dev', '/w', '/w/dir', statOf('dir'))).toBe('directory');
    expect(await verifyRemotePathCached('dev', '/w', '/w/a.ts', statOf('file'))).toBe('file');
    expect(await verifyRemotePathCached('dev', '/w', '/w/x', statOf('missing'))).toBe('nonfile');
    expect(peekRemotePathVerdict('dev', '/w', '/w/a.ts')).toBe('file');
    expect(peekRemotePathVerdict('dev', '/w', '/w/x')).toBe('nonfile');
  });

  it('keeps a device-local result and two SSH session results separate for the same path', async () => {
    const hostA = { deviceId: 'dev', remoteHostId: 'ssh-a', sessionId: 'session-a' };
    const hostB = { ...hostA, remoteHostId: 'ssh-b' };
    const otherSession = { ...hostA, sessionId: 'session-b' };
    const workdir = '/w';
    const absPath = '/w/same.txt';
    await expect(verifyRemotePathCached('dev', workdir, absPath, statOf('missing'))).resolves.toBe('nonfile');
    await expect(verifyRemotePathCached(hostA, workdir, absPath, statOf('file'))).resolves.toBe('file');
    await expect(verifyRemotePathCached(hostB, workdir, absPath, statOf('dir'))).resolves.toBe('directory');
    expect(peekRemotePathVerdict(otherSession, workdir, absPath)).toBeUndefined();
    expect(peekRemotePathVerdict(hostA, workdir, absPath)).toBe('file');
    expect(peekRemotePathVerdict('dev', workdir, absPath)).toBe('nonfile');
  });

  it('stat 异常(断链等)→ unknown,不 throw', async () => {
    const stat = vi.fn(async () => {
      throw new Error('link down');
    });
    await expect(verifyRemotePathCached('dev', '/w', '/w/a.ts', stat)).resolves.toBe('unknown');
  });

  it('unknown 落短 TTL 负缓存:TTL 内重挂不再发 stat,过期后自愈重验', async () => {
    vi.useFakeTimers();
    try {
      const failing = vi.fn(async (): Promise<RemotePathStatResult> => {
        throw new Error('link down');
      });
      await expect(verifyRemotePathCached('dev', '/w', '/w/x.ts', failing)).resolves.toBe('unknown');
      expect(failing).toHaveBeenCalledTimes(1);
      expect(peekRemotePathVerdict('dev', '/w', '/w/x.ts')).toBeUndefined();
      await expect(verifyRemotePathCached('dev', '/w', '/w/x.ts', failing)).resolves.toBe('unknown');
      expect(failing).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(30_000 + 1);
      expect(await verifyRemotePathCached('dev', '/w', '/w/x.ts', statOf('missing'))).toBe('nonfile');
      expect(peekRemotePathVerdict('dev', '/w', '/w/x.ts')).toBe('nonfile');
    } finally {
      vi.useRealTimers();
    }
  });

  it('缓存变化按 key 通知:确定态落库与 TTL 到期都要有通道', async () => {
    vi.useFakeTimers();
    try {
      const failing = vi.fn(async (): Promise<RemotePathStatResult> => {
        throw new Error('link down');
      });
      const keys: string[] = [];
      const off = subscribeRemotePathVerdictChange((k) => keys.push(k));
      const mine = remotePathVerdictKey('dev', '/w', '/w/a');

      await verifyRemotePathCached('dev', '/w', '/w/a', failing);
      expect(keys, 'unknown 落负缓存没通知').toEqual([mine]);

      await vi.advanceTimersByTimeAsync(30_000 + 1);
      expect(keys, 'TTL 到期没通知 —— 挂载中的 chip 永远等不到重验').toEqual([mine, mine]);

      expect(await verifyRemotePathCached('dev', '/w', '/w/a', statOf('file'))).toBe('file');
      expect(keys).toEqual([mine, mine, mine]);

      off();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(keys, '退订后仍收到通知').toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('不同 key 的通知互相区分(订阅方自己过滤)', async () => {
    const failing = vi.fn(async (): Promise<RemotePathStatResult> => {
      throw new Error('link down');
    });
    const keys: string[] = [];
    subscribeRemotePathVerdictChange((k) => keys.push(k));
    await Promise.all([
      verifyRemotePathCached('dev', '/w', '/w/a', failing),
      verifyRemotePathCached('dev', '/w', '/w/b', failing),
    ]);
    expect(new Set(keys).size).toBe(2);
    expect(keys).toContain(remotePathVerdictKey('dev', '/w', '/w/a'));
    expect(keys).toContain(remotePathVerdictKey('dev', '/w', '/w/b'));
  });

  it('确定态不排到期定时器(不轮询)', async () => {
    vi.useFakeTimers();
    try {
      await verifyRemotePathCached('dev', '/w', '/w/a.ts', statOf('file'));
      expect(vi.getTimerCount(), '确定态也排了定时器 —— 那就是在轮询').toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('不同 key 的 stat 全局限流:最多 3 条在飞,完成一条补位一条', async () => {
    const resolvers: Array<(v: RemotePathStatResult) => void> = [];
    const stat = vi.fn(
      (absPath: string) =>
        new Promise<RemotePathStatResult>((resolve) => {
          resolvers.push((v) => resolve({ ...v, resolvedPath: absPath }));
        }),
    );
    const promises = Array.from({ length: 5 }, (_, i) =>
      verifyRemotePathCached('dev', '/w', `/w/f${i}.ts`, stat),
    );
    await Promise.resolve();
    expect(stat).toHaveBeenCalledTimes(3);
    resolvers[0]({ kind: 'file', resolvedPath: '' });
    await promises[0];
    expect(stat).toHaveBeenCalledTimes(4);
    resolvers[1]({ kind: 'file', resolvedPath: '' });
    await promises[1];
    expect(stat).toHaveBeenCalledTimes(5);
    resolvers[2]({ kind: 'file', resolvedPath: '' });
    resolvers[3]({ kind: 'file', resolvedPath: '' });
    resolvers[4]({ kind: 'file', resolvedPath: '' });
    await expect(Promise.all(promises)).resolves.toEqual(Array(5).fill('file'));
  });

  it('缓存命中不再发 stat', async () => {
    const stat = statOf('file');
    await verifyRemotePathCached('dev', '/w', '/w/a.ts', stat);
    await verifyRemotePathCached('dev', '/w', '/w/a.ts', stat);
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it('并发同 key 去重为一次 stat', async () => {
    let release!: (v: RemotePathStatResult) => void;
    const gate = new Promise<RemotePathStatResult>((resolve) => {
      release = resolve;
    });
    const stat = vi.fn(() => gate);
    const p1 = verifyRemotePathCached('dev', '/w', '/w/a.ts', stat);
    const p2 = verifyRemotePathCached('dev', '/w', '/w/a.ts', stat);
    release({ kind: 'file', resolvedPath: '/w/a.ts' });
    expect(await p1).toBe('file');
    expect(await p2).toBe('file');
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it('不同 deviceId / workdir 互不串缓存', async () => {
    await verifyRemotePathCached('dev1', '/w', '/w/a.ts', statOf('file'));
    expect(peekRemotePathVerdict('dev2', '/w', '/w/a.ts')).toBeUndefined();
    expect(peekRemotePathVerdict('dev1', '/w2', '/w/a.ts')).toBeUndefined();
  });

  it('backs off repeated unknown failures exponentially and dispatches keyed listeners only for their own key', async () => {
    vi.useFakeTimers();
    try {
      const failing = vi.fn(async (): Promise<RemotePathStatResult> => {
        throw new Error('offline');
      });
      const keyA = remotePathVerdictKey('dev', '/w', '/w/a.ts');
      const keyB = remotePathVerdictKey('dev', '/w', '/w/b.ts');
      const seenA: string[] = [];
      const seenB: string[] = [];
      const offA = subscribeRemotePathVerdictChange((key) => seenA.push(key), keyA);
      const offB = subscribeRemotePathVerdictChange((key) => seenB.push(key), keyB);

      await verifyRemotePathCached('dev', '/w', '/w/a.ts', failing);
      expect(seenA).toEqual([keyA]);
      expect(seenB).toEqual([]);
      expect(failing).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_001);
      await verifyRemotePathCached('dev', '/w', '/w/a.ts', failing);
      expect(failing).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(30_001);
      await verifyRemotePathCached('dev', '/w', '/w/a.ts', failing);
      expect(failing).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(30_000);
      await verifyRemotePathCached('dev', '/w', '/w/a.ts', statOf('file'));
      expect(peekRemotePathVerdict('dev', '/w', '/w/a.ts')).toBe('file');
      expect(seenB).toEqual([]);
      offA();
      offB();
    } finally {
      vi.useRealTimers();
    }
  });
  it('notifies a newly failing path at its own deadline even when a longer sweep is already scheduled', async () => {
    vi.useFakeTimers();
    try {
      const failing = vi.fn(async (): Promise<RemotePathStatResult> => { throw new Error('offline'); });
      for (let i = 0; i < 3; i += 1) {
        await verifyRemotePathCached('dev', '/w', '/w/long', failing);
        vi.advanceTimersByTime(300_000);
      }
      await verifyRemotePathCached('dev', '/w', '/w/long', failing);
      const listener = vi.fn();
      subscribeRemotePathVerdictChange(listener, remotePathVerdictKey('dev', '/w', '/w/short'));
      await verifyRemotePathCached('dev', '/w', '/w/short', failing);
      listener.mockClear();
      vi.advanceTimersByTime(30_001);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
