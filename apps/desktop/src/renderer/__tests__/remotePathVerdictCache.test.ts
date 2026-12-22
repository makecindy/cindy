import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '../contexts/dataOwnerGeneration';
import {
  _clearRemotePathVerdictCache,
  MAX_CONCURRENT_REMOTE_STATS,
  peekRemotePathVerdict,
  peekRemotePathVerdictForRender,
  remotePathVerdictKey,
  subscribeRemotePathVerdictChange,
  verifyRemotePathCached,
  type RemoteFileOrigin,
} from '../lib/remoteFileOpen';

const ORIGIN: RemoteFileOrigin = { kind: 'device', deviceId: 'dev-1' };
const WORKDIR = '/remote/proj';
const ABS = '/remote/proj/src/components';

function stubChatStat(impl: () => Promise<{ verdict: string }>) {
  const chatStat = vi.fn(impl);
  vi.stubGlobal('window', { electronAPI: { fileBrowser: { chatStat } } });
  return chatStat;
}

const verify = () => verifyRemotePathCached(ORIGIN, WORKDIR, ABS);
const peek = () => peekRemotePathVerdict(ORIGIN, WORKDIR, ABS);

beforeEach(() => {
  _clearRemotePathVerdictCache();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-31T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('unknown 的生命周期(不变量 A)', () => {
  it('does not reuse plain existence or another turn window as command-generation evidence', async () => {
    const stat = stubChatStat(async () => ({ verdict: 'file' }));
    await verify();
    const window = { startMs: 100, endMs: 200 };
    await verifyRemotePathCached(ORIGIN, WORKDIR, ABS, window);
    await verifyRemotePathCached(ORIGIN, WORKDIR, ABS, window);
    await verifyRemotePathCached(ORIGIN, WORKDIR, ABS, { startMs: 100, endMs: 300 });
    expect(stat).toHaveBeenCalledTimes(3);
    expect(stat).toHaveBeenNthCalledWith(2, {
      origin: ORIGIN, workdir: WORKDIR, absPath: ABS, modifiedWindow: window,
    });
  });
  it('IPC 异常 → unknown,且**不进 peek**(peek 有值 ⇔ 有确定结论)', async () => {
    stubChatStat(() => Promise.reject(new Error('link down')));
    await expect(verify()).resolves.toBe('unknown');
    expect(peek(), 'unknown 被当成已验证结论写进了 verdictCache').toBeUndefined();
  });

  it('TTL 内不重复打 IPC(限流仍在 —— 防重验风暴)', async () => {
    const chatStat = stubChatStat(() => Promise.reject(new Error('link down')));
    await verify();
    expect(chatStat).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-07-31T00:00:20Z'));
    await expect(verify()).resolves.toBe('unknown');
    expect(chatStat, 'TTL 内又发了一次 stat').toHaveBeenCalledTimes(1);
  });

  it('TTL 过后自愈重验:链路恢复即拿到真实结论并点亮', async () => {
    let down = true;
    const chatStat = stubChatStat(() =>
      down ? Promise.reject(new Error('link down')) : Promise.resolve({ verdict: 'directory' }),
    );
    await expect(verify()).resolves.toBe('unknown');

    down = false;
    vi.setSystemTime(new Date('2026-07-31T00:00:31Z'));
    await expect(verify(), '一次断链把该路径永久钉死了').resolves.toBe('directory');
    expect(chatStat).toHaveBeenCalledTimes(2);
    expect(peek()).toBe('directory');
  });
});

describe('确定态仍是无 TTL 永久缓存(切走再回来不闪烁)', () => {
  it('isolates same-path verdicts, in-flight reads and notifications by SSH host and session', async () => {
    const hostA = { ...ORIGIN, ssh: { remoteHostId: 'ssh-a', sessionId: 'session-a' } };
    const hostB = { ...ORIGIN, ssh: { remoteHostId: 'ssh-b', sessionId: 'session-a' } };
    const otherSession = { ...hostA, ssh: { ...hostA.ssh, sessionId: 'session-b' } };
    const chatStat = stubChatStat(async () => ({ verdict: 'nonfile' }));
    const keys: string[] = [];
    subscribeRemotePathVerdictChange((key) => keys.push(key));
    await expect(verify()).resolves.toBe('nonfile');

    let completeHostA!: (result: { verdict: string }) => void;
    chatStat.mockImplementationOnce(() => new Promise((resolve) => { completeHostA = resolve; }));
    chatStat.mockResolvedValueOnce({ verdict: 'directory' });
    chatStat.mockRejectedValueOnce(new Error('offline'));
    const checking = verifyRemotePathCached(hostA, WORKDIR, ABS);
    expect(verifyRemotePathCached(hostA, WORKDIR, ABS)).toBe(checking);
    await expect(verifyRemotePathCached(hostB, WORKDIR, ABS)).resolves.toBe('directory');
    await expect(verifyRemotePathCached(otherSession, WORKDIR, ABS)).resolves.toBe('unknown');
    completeHostA({ verdict: 'file' });
    await expect(checking).resolves.toBe('file');

    expect(chatStat).toHaveBeenCalledTimes(4);
    expect([ORIGIN, hostA, hostB, otherSession].map((origin) =>
      peekRemotePathVerdictForRender(origin, WORKDIR, ABS),
    )).toEqual(['nonfile', 'file', 'directory', 'unknown']);
    expect(keys).toEqual([ORIGIN, hostB, otherSession, hostA].map((origin) =>
      remotePathVerdictKey(origin, WORKDIR, ABS),
    ));
    expect(new Set(keys).size).toBe(4);
  });

  it('file / directory / nonfile 都进 peek,且远超 TTL 后也不再打 IPC', async () => {
    for (const [wire, expected] of [
      ['file', 'file'],
      ['directory', 'directory'],
      ['nonfile', 'nonfile'],
    ] as const) {
      _clearRemotePathVerdictCache();
      const chatStat = stubChatStat(() => Promise.resolve({ verdict: wire }));
      await expect(verify()).resolves.toBe(expected);
      expect(peek(), `${wire} 未进确定态缓存`).toBe(expected);

      vi.setSystemTime(new Date('2026-07-31T01:00:00Z'));
      await expect(verify()).resolves.toBe(expected);
      expect(chatStat, `${wire} 被当成短 TTL 缓存、过期后重发了 stat`).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date('2026-07-31T00:00:00Z'));
    }
  });
});

describe('缓存变化的通知(渲染态是缓存的纯派生,变化必须有通道)', () => {
  const mine = () => remotePathVerdictKey(ORIGIN, WORKDIR, ABS);

  it('确定态落库时通知本 key —— 另一挂载点的乐观点亮才能降级', () => {
    stubChatStat(() => Promise.resolve({ verdict: 'nonfile' }));
    const keys: string[] = [];
    subscribeRemotePathVerdictChange((k) => keys.push(k));
    return verify().then(() => {
      expect(keys, '确定态落库没有通知 —— 别处已点亮的引用永远不会退回纯文本')
        .toEqual([mine()]);
    });
  });

  it('unknown 落负缓存时也通知(其它挂载点才能画出乐观点亮态)', async () => {
    stubChatStat(() => Promise.reject(new Error('link down')));
    const keys: string[] = [];
    subscribeRemotePathVerdictChange((k) => keys.push(k));
    await verify();
    expect(keys).toEqual([mine()]);
  });

  it('TTL 到期时按 key 通知,且该 key 已可重验', async () => {
    const chatStat = stubChatStat(() => Promise.reject(new Error('link down')));
    const keys: string[] = [];
    subscribeRemotePathVerdictChange((k) => keys.push(k));
    await verify();
    expect(keys).toHaveLength(1);

    vi.setSystemTime(new Date('2026-07-31T00:00:31Z'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(keys, 'TTL 到期没通知 —— 挂载中的引用永远等不到重验').toEqual([mine(), mine()]);

    await verify();
    expect(chatStat).toHaveBeenCalledTimes(2);
  });

  it('通知**按 key**,订阅方自己过滤 —— 不是全量广播', async () => {
    stubChatStat(() => Promise.reject(new Error('link down')));
    const keys: string[] = [];
    subscribeRemotePathVerdictChange((k) => keys.push(k));
    await Promise.all([
      verifyRemotePathCached(ORIGIN, WORKDIR, '/remote/proj/a'),
      verifyRemotePathCached(ORIGIN, WORKDIR, '/remote/proj/b'),
    ]);
    expect(new Set(keys).size, '两个不同 key 的通知没有区分开').toBe(2);
    expect(keys).toContain(remotePathVerdictKey(ORIGIN, WORKDIR, '/remote/proj/a'));
    expect(keys).toContain(remotePathVerdictKey(ORIGIN, WORKDIR, '/remote/proj/b'));
  });

  it('没有 unknown 待期时零定时器(不轮询)', async () => {
    stubChatStat(() => Promise.resolve({ verdict: 'file' }));
    await verify();
    expect(vi.getTimerCount(), '确定态也排了到期定时器 —— 那就是在轮询').toBe(0);
  });

  it('退订后不再收到通知', async () => {
    stubChatStat(() => Promise.reject(new Error('link down')));
    let notified = 0;
    const off = subscribeRemotePathVerdictChange(() => { notified += 1; });
    await verify();
    expect(notified).toBe(1);
    off();
    vi.setSystemTime(new Date('2026-07-31T00:00:31Z'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(notified).toBe(1);
  });
});

describe('并发去重', () => {
  it('同一路径同屏多处出现时只发一次 stat(unknown 分支也不例外)', async () => {
    const chatStat = stubChatStat(() => Promise.reject(new Error('link down')));
    const [a, b, c] = await Promise.all([verify(), verify(), verify()]);
    expect([a, b, c]).toEqual(['unknown', 'unknown', 'unknown']);
    expect(chatStat).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrent chatStat calls per remote device while preserving per-path dedupe and independent origins', async () => {
    const resolvers: Array<() => void> = [];
    let inFlight = 0;
    let peakInFlight = 0;
    const chatStat = stubChatStat(() => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      return new Promise((resolve) => {
        resolvers.push(() => {
          inFlight -= 1;
          resolve({ verdict: 'file' });
        });
      });
    });

    const totalPaths = MAX_CONCURRENT_REMOTE_STATS * 3;
    const calls = Array.from({ length: totalPaths }, (_, index) =>
      verifyRemotePathCached(ORIGIN, WORKDIR, `/remote/proj/file-${index}.ts`),
    );
    const dupes = [
      verifyRemotePathCached(ORIGIN, WORKDIR, '/remote/proj/file-0.ts'),
      verifyRemotePathCached(ORIGIN, WORKDIR, `/remote/proj/file-${totalPaths - 1}.ts`),
    ];
    expect(dupes[0]).toBe(calls[0]);
    expect(dupes[1]).toBe(calls[totalPaths - 1]);
    expect(chatStat).toHaveBeenCalledTimes(MAX_CONCURRENT_REMOTE_STATS);
    expect(peakInFlight).toBe(MAX_CONCURRENT_REMOTE_STATS);

    const otherDevice: RemoteFileOrigin = { kind: 'device', deviceId: 'dev-2' };
    const otherCall = verifyRemotePathCached(otherDevice, WORKDIR, '/remote/proj/other.ts');
    expect(chatStat).toHaveBeenCalledTimes(MAX_CONCURRENT_REMOTE_STATS + 1);

    while (resolvers.length > 0) {
      const next = resolvers.shift()!;
      next();
      await Promise.resolve();
      await Promise.resolve();
    }

    const verdicts = await Promise.all([...calls, otherCall]);
    expect(verdicts.every((verdict) => verdict === 'file')).toBe(true);
    expect(chatStat).toHaveBeenCalledTimes(totalPaths + 1);
  });
});

describe('deleted remote workdir', () => {
  it('short-circuits queued and later siblings, then retries on demand at the original deadline', async () => {
    const until = Date.now() + 30_000;
    const stat = stubChatStat(async () => ({ verdict: 'nonfile', workdirMissingUntil: until }));
    const paths = Array.from({ length: 100 }, (_, i) => WORKDIR + '/' + i);
    const results = await Promise.all(paths.map(path => verifyRemotePathCached(ORIGIN, WORKDIR, path)));
    expect(results.every(result => result === 'nonfile')).toBe(true);
    expect(stat).toHaveBeenCalledTimes(MAX_CONCURRENT_REMOTE_STATS);
    await vi.advanceTimersByTimeAsync(29_999);
    await expect(verify()).resolves.toBe('nonfile');
    await expect(verifyRemotePathCached(ORIGIN, WORKDIR, ABS, { startMs: 0, endMs: null })).resolves.toBe('nonfile');
    expect(stat).toHaveBeenCalledTimes(MAX_CONCURRENT_REMOTE_STATS);
    expect(peekRemotePathVerdictForRender(ORIGIN, WORKDIR, ABS)).toBe('nonfile');
    const listener = vi.fn();
    subscribeRemotePathVerdictChange(listener);
    stat.mockResolvedValue({ verdict: 'file' });
    await vi.advanceTimersByTimeAsync(1);
    expect(listener).not.toHaveBeenCalled();
    expect(peekRemotePathVerdictForRender(ORIGIN, WORKDIR, ABS)).toBeUndefined();
    await expect(verify()).resolves.toBe('file');
    await expect(verifyRemotePathCached(ORIGIN, WORKDIR, paths[0])).resolves.toBe('file');
  });

  it.each(['unknown', 'nonfile'])('preserves %s and never polls a rejected root', async (verdict) => {
    const stat = stubChatStat(async () => ({ verdict, workdirMissingUntil: Date.now() + 30_000 }));
    await expect(verify()).resolves.toBe(verdict);
    const sibling = WORKDIR + '/other';
    await expect(verifyRemotePathCached(ORIGIN, WORKDIR, sibling)).resolves.toBe(verdict);
    expect(peekRemotePathVerdictForRender(ORIGIN, WORKDIR, sibling)).toBe(verdict);
    const onChange = vi.fn(() => { void verify(); });
    subscribeRemotePathVerdictChange(onChange);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(onChange).not.toHaveBeenCalled();
    expect(stat).toHaveBeenCalledTimes(1);
    stat.mockResolvedValue({ verdict: 'file' });
    await expect(verify()).resolves.toBe('file');
    expect(stat).toHaveBeenCalledTimes(2);
  });

  it('keeps outside paths, SSH and other devices independent of a missing root', async () => {
    const stat = stubChatStat(async () => ({ verdict: 'nonfile', workdirMissingUntil: Date.now() + 30_000 }));
    await verify();
    stat.mockResolvedValue({ verdict: 'unknown' });
    await expect(verifyRemotePathCached(ORIGIN, WORKDIR, '/other')).resolves.toBe('unknown');
    await expect(verifyRemotePathCached({ ...ORIGIN, deviceId: 'b' }, WORKDIR, ABS)).resolves.toBe('unknown');
    await expect(verifyRemotePathCached({ ...ORIGIN, ssh: { remoteHostId: 'h', sessionId: 's' } }, WORKDIR, ABS)).resolves.toBe('unknown');
    setDataOwnerGeneration('next');
    await expect(verify()).resolves.toBe('unknown');
    expect(stat).toHaveBeenCalledTimes(5);
  });

  it('drops previous generation verdicts, queued work and late replies while keeping subscriptions', async () => {
    const stat = stubChatStat(async () => ({ verdict: 'directory' }));
    await verify();
    let finish!: () => void;
    const pending = new Promise<{ verdict: string }>(resolve => {
      finish = () => resolve({ verdict: 'file' });
    });
    stat.mockReturnValue(pending);
    const old = Array.from({ length: 8 }, (_, i) => verifyRemotePathCached(ORIGIN, WORKDIR, WORKDIR + '/' + i));
    const listener = vi.fn();
    subscribeRemotePathVerdictChange(listener);
    setDataOwnerGeneration('next');
    stat.mockResolvedValue({ verdict: 'nonfile' });
    await expect(verify()).resolves.toBe('nonfile');
    finish();
    expect(await Promise.all(old)).toEqual(Array(8).fill('unknown'));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(stat).toHaveBeenCalledTimes(2 + MAX_CONCURRENT_REMOTE_STATS);
  });
});
