import { describe, expect, it, vi } from 'vitest';

import type { ClaudeSubscriptionUsageSnapshot } from '../../../shared/claudeSubscriptionUsage.js';
import type { SystemPresence } from '../../sleepAware.js';
import { createClaudeSubscriptionUsageReader } from '../claudeSubscriptionUsageRefresh.js';

const SNAPSHOT: ClaudeSubscriptionUsageSnapshot = {
  fiveHour: { utilization: 5, resetsAt: 1 },
  sevenDay: { utilization: 2, resetsAt: 2 },
  scoped: [],
  source: 'oauth-endpoint',
  updatedAt: 0,
};

function setup(options: { account?: string | null; cached?: ClaudeSubscriptionUsageSnapshot | null } = {}) {
  const state = {
    account: options.account === undefined ? 'acct-a' : options.account,
    cached: options.cached ?? null,
    now: 1_000_000,
    presence: 'active' as SystemPresence,
    random: 0,
  };
  const deps = {
    readAccount: vi.fn(() => state.account),
    fetchSnapshot: vi.fn(async (): Promise<ClaudeSubscriptionUsageSnapshot | 'empty'> => SNAPSHOT),
    recordSnapshot: vi.fn(async (snapshot: ClaudeSubscriptionUsageSnapshot) => {
      state.cached = snapshot;
    }),
    clearSnapshot: vi.fn(async () => {
      state.cached = null;
    }),
    readCachedSnapshot: vi.fn(async () => state.cached),
    now: () => state.now,
    presence: () => state.presence,
    random: () => state.random,
    onRefreshError: vi.fn(),
  };
  const reader = createClaudeSubscriptionUsageReader(deps, {
    throttleMs: 1_000,
    failureBackoffInitialMs: 10_000,
    failureBackoffMaxMs: 40_000,
  });
  return { state, deps, reader };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('createClaudeSubscriptionUsageReader', () => {
  it('awaits a fresh exact reset snapshot for recovery while sharing the existing refresh', async () => {
    const { deps, reader, state } = setup();
    let finish!: (value: ClaudeSubscriptionUsageSnapshot) => void;
    deps.fetchSnapshot.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const waiting = reader.read({ fresh: true });
    await flush();
    expect(state.cached).toBeNull();
    finish({ ...SNAPSHOT, sevenDay: { utilization: 100, resetsAt: 9_000_000 } });
    expect(await waiting).toMatchObject({ sevenDay: { utilization: 100, resetsAt: 9_000_000 } });
    await reader.read({ fresh: true });
    expect(deps.fetchSnapshot).toHaveBeenCalledOnce();
  });

  it('cached-first:读立即返回缓存,后台拉取并附上账号指纹', async () => {
    const { deps, reader, state } = setup({ cached: { ...SNAPSHOT, source: 'unified-headers' } });
    await expect(reader.read()).resolves.toMatchObject({ source: 'unified-headers' });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);
    expect(state.cached).toMatchObject({ source: 'oauth-endpoint', accountFingerprint: 'acct-a' });
  });

  it.each([false, true])('waits for the current account after discarding its old cache; inFlight=%s', async (inFlight) => {
    const { deps, reader, state } = setup({ cached: { ...SNAPSHOT, accountFingerprint: 'acct-a' } });
    let release!: (value: ClaudeSubscriptionUsageSnapshot) => void;
    if (inFlight) {
      deps.fetchSnapshot.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      reader.triggerRefresh();
    }
    state.account = 'acct-b';
    const result = reader.read({ fresh: true });
    if (inFlight) { await flush(); release(SNAPSHOT); }
    expect(await result).toMatchObject({ accountFingerprint: 'acct-b', sevenDay: SNAPSHOT.sevenDay });
  });

  it('节流窗口内不重复拉起 CLI,过了窗口再拉', async () => {
    const { deps, reader, state } = setup();
    await reader.read();
    await flush();
    reader.triggerRefresh();
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);
    state.now += 1_001;
    reader.triggerRefresh();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);
  });

  it('失败指数退避,成功后复位', async () => {
    const { deps, reader, state } = setup();
    deps.fetchSnapshot.mockRejectedValue(new Error('claude get_usage timed out'));
    reader.triggerRefresh();
    await flush();
    expect(deps.onRefreshError).toHaveBeenCalledTimes(1);

    state.now += 5_000;
    reader.triggerRefresh();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);

    state.now += 6_000;
    reader.triggerRefresh();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);

    state.now += 15_000;
    reader.triggerRefresh();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);

    deps.fetchSnapshot.mockResolvedValue(SNAPSHOT);
    state.now += 6_000;
    reader.triggerRefresh();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(3);
    expect(state.cached).toMatchObject({ accountFingerprint: 'acct-a' });
  });

  it("CLI 报账号没有套餐余量('empty')→ 清缓存", async () => {
    const { deps, reader, state } = setup({ cached: SNAPSHOT });
    deps.fetchSnapshot.mockResolvedValue('empty');
    reader.triggerRefresh();
    await flush();
    expect(state.cached).toBeNull();
  });

  it('未连接:读返回 null 且不拉起 CLI;syncForCredentialChange 无条件清快照', async () => {
    const { deps, reader } = setup({ account: null, cached: SNAPSHOT });
    await expect(reader.read()).resolves.toBeNull();
    reader.triggerRefresh();
    await flush();
    expect(deps.fetchSnapshot).not.toHaveBeenCalled();
    await reader.syncForCredentialChange();
    expect(deps.clearSnapshot).toHaveBeenCalledTimes(1);
  });

  it('换号:缓存属于别的账号时立即清除并为新账号拉取', async () => {
    const { deps, reader, state } = setup({ account: 'acct-b', cached: { ...SNAPSHOT, accountFingerprint: 'acct-a' } });
    await expect(reader.read()).resolves.toBeNull();
    await flush();
    expect(deps.clearSnapshot).toHaveBeenCalled();
    expect(state.cached).toMatchObject({ accountFingerprint: 'acct-b' });
  });

  it('拉取失败(含返回形状无法识别)保留已有缓存,不当成没有余量', async () => {
    const cached = { ...SNAPSHOT, source: 'unified-headers' as const };
    const { deps, reader, state } = setup({ cached });
    deps.fetchSnapshot.mockRejectedValue(new Error('claude get_usage returned unrecognized rate_limits'));
    reader.triggerRefresh();
    await flush();
    expect(deps.clearSnapshot).not.toHaveBeenCalled();
    expect(state.cached).toBe(cached);
  });

  it('读缓存期间换号:不返回也不清理,避免把旧账号余量给新账号或误删新账号快照', async () => {
    const { deps, reader, state } = setup({ cached: { ...SNAPSHOT, accountFingerprint: 'acct-a' } });
    deps.readCachedSnapshot.mockImplementationOnce(async () => {
      const snapshot = state.cached;
      state.account = 'acct-b';
      return snapshot;
    });
    await expect(reader.read()).resolves.toBeNull();
    expect(deps.clearSnapshot).not.toHaveBeenCalled();
    expect(deps.fetchSnapshot).not.toHaveBeenCalled();
  });

  it('syncForCredentialChange 读缓存期间又换号:交给新账号那次同步,本次不清理', async () => {
    const { deps, reader, state } = setup({ account: 'acct-b', cached: { ...SNAPSHOT, accountFingerprint: 'acct-b' } });
    deps.readCachedSnapshot.mockImplementationOnce(async () => {
      state.account = 'acct-c';
      return { ...SNAPSHOT, accountFingerprint: 'acct-a' };
    });
    await reader.syncForCredentialChange();
    expect(deps.clearSnapshot).not.toHaveBeenCalled();
    expect(deps.fetchSnapshot).not.toHaveBeenCalled();
  });

  it('拉取期间换号:旧账号的结果被丢弃,收尾后为新账号补拉', async () => {
    const { deps, reader, state } = setup();
    let release: (value: ClaudeSubscriptionUsageSnapshot) => void = () => {};
    deps.fetchSnapshot.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    reader.triggerRefresh();
    state.account = 'acct-b';
    const synced = reader.syncForCredentialChange();
    release(SNAPSHOT);
    await synced;
    await flush();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(state.cached).toMatchObject({ accountFingerprint: 'acct-b' });
  });

  it('默认策略:空闲轮询 30m 节流,真实活动/fresh 恢复走 3m,跨 resetsAt 提前重查一次不死循环', async () => {
    let now = 1_000_000;
    const resetSec = Math.floor((now + 10 * 60_000) / 1000);
    let cached: ClaudeSubscriptionUsageSnapshot | null = null;
    const deps = {
      readAccount: vi.fn(() => 'acct-a'),
      fetchSnapshot: vi.fn(async (): Promise<ClaudeSubscriptionUsageSnapshot> => ({
        ...SNAPSHOT,
        fiveHour: { utilization: 40, resetsAt: resetSec },
        sevenDay: { utilization: 10, resetsAt: resetSec + 86_400 },
      })),
      recordSnapshot: vi.fn(async (snap: ClaudeSubscriptionUsageSnapshot) => { cached = snap; }),
      clearSnapshot: vi.fn(async () => { cached = null; }),
      readCachedSnapshot: vi.fn(async () => cached),
      now: () => now,
      random: () => 0,
      onRefreshError: vi.fn(),
    };
    const reader = createClaudeSubscriptionUsageReader(deps);

    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);

    now += 8 * 60_000;
    reader.triggerRefresh({ activity: false });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);

    now += 2 * 60_000;
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);

    now += 20 * 60_000;
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);

    await reader.read({ fresh: true });
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(3);

    reader.markActivity();
    now += 2 * 60_000;
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(3);
    now += 60_000;
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(4);

    now += 29 * 60_000;
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(4);
    now += 60_000;
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(5);

    now += 10_000;
    reader.triggerRefresh({ manual: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(5);
    now += 5_000;
    reader.triggerRefresh({ manual: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(6);
  });

  it('登录失效后后台不再自动重试,真正用过 Claude 才再试一次', async () => {
    const { deps, reader, state } = setup();
    deps.fetchSnapshot.mockRejectedValue(new Error('claude get_usage failed: Request failed with status code 401'));
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);

    for (let hour = 0; hour < 24; hour++) {
      state.now += 60 * 60_000;
      await reader.read({ background: true });
      reader.triggerRefresh({ activity: false });
      await reader.read({ fresh: true });
      await flush();
    }
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);

    reader.markActivity();
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);

    state.now += 60 * 60_000;
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);
  });

  it('登录失效后有新 Claude 活动立即恢复,不等退避到期', async () => {
    const { deps, reader, state } = setup();
    deps.fetchSnapshot.mockRejectedValueOnce(new Error('claude get_usage failed: Request failed with status code 401'));
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);

    state.now += 1_000;
    reader.markActivity();
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);
  });

  it('探测进行期间发生的 Claude 活动也能解除本次 401 暂停', async () => {
    const { deps, reader, state } = setup();
    let failInFlight: (err: Error) => void = () => {};
    deps.fetchSnapshot.mockImplementationOnce(() => new Promise((_, reject) => { failInFlight = reject; }));
    await reader.read({ background: true });
    reader.markActivity();
    failInFlight(new Error('claude get_usage failed: Request failed with status code 401'));
    await flush();

    state.now += 1_000;
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);
  });

  it('同账号重新登录期间旧探测报 401 不覆盖新登录状态并补拉一次', async () => {
    const { deps, reader, state } = setup();
    let failInFlight: (err: Error) => void = () => {};
    deps.fetchSnapshot.mockImplementationOnce(() => new Promise((_, reject) => { failInFlight = reject; }));
    await reader.read({ background: true });

    const synced = reader.syncForCredentialChange();
    await synced;
    failInFlight(new Error('claude get_usage failed: Request failed with status code 401'));
    await flush();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(state.cached).toMatchObject({ accountFingerprint: 'acct-a' });

    state.now += 1_001;
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(3);
  });

  it.each(['manual', 'relogin'] as const)('登录失效暂停后可由 %s 立即恢复', async (recovery) => {
    const { deps, reader, state } = setup();
    deps.fetchSnapshot.mockRejectedValueOnce(new Error('claude get_usage failed: invalid_grant'));
    await reader.read({ background: true });
    await flush();

    state.now += 1_000;
    if (recovery === 'manual') reader.triggerRefresh({ manual: true });
    else await reader.syncForCredentialChange();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);

    state.now += 1_001;
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(3);
  });

  it('被限流后至少停一小时,期间有对话也不提前重试', async () => {
    const { deps, reader, state } = setup();
    deps.fetchSnapshot.mockRejectedValueOnce(new Error('claude get_usage failed: Request failed with status code 429'));
    await reader.read({ background: true });
    await flush();

    state.now += 60 * 60_000 - 1;
    reader.triggerRefresh();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);

    state.now += 1;
    reader.triggerRefresh();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);
  });

  it('锁屏且没有新对话时跳过后台查询,有人查看或有新对话时照常', async () => {
    const { deps, reader, state } = setup();
    state.presence = 'locked';
    await reader.read({ background: true });
    reader.triggerRefresh({ activity: false });
    await flush();
    expect(deps.fetchSnapshot).not.toHaveBeenCalled();

    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);

    state.now += 1_001;
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);

    reader.markActivity();
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);
  });

  it('休眠或刚唤醒未稳定时不自动查询,恢复后再查', async () => {
    const { deps, reader, state } = setup();
    state.presence = 'asleep';
    await reader.read();
    await reader.read({ background: true });
    await reader.read({ fresh: true });
    reader.triggerRefresh();
    await flush();
    expect(deps.fetchSnapshot).not.toHaveBeenCalled();

    state.presence = 'active';
    await reader.read({ background: true });
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);
  });

  it('随机错开查询间隔与失败退避,只会更晚不会更早', async () => {
    const { deps, reader, state } = setup();
    state.random = 0.75;
    await reader.read();
    await flush();
    state.now += 1_249;
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);

    deps.fetchSnapshot.mockRejectedValueOnce(new Error('claude get_usage timed out'));
    state.now += 1;
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);

    state.now += 12_499;
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);
    state.now += 1;
    await reader.read();
    await flush();
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(3);
  });

  it('cacheOnly 只返回当前账号缓存且不触发拉取或清空', async () => {
    const cached = { ...SNAPSHOT, accountFingerprint: 'acct-a' };
    const { deps, reader, state } = setup({ account: 'acct-a', cached });
    await expect(reader.read({ cacheOnly: true })).resolves.toEqual(cached);
    await flush();
    expect(deps.fetchSnapshot).not.toHaveBeenCalled();
    expect(deps.clearSnapshot).not.toHaveBeenCalled();

    state.account = 'acct-b';
    await expect(reader.read({ cacheOnly: true })).resolves.toBeNull();
    expect(deps.fetchSnapshot).not.toHaveBeenCalled();
    expect(deps.clearSnapshot).not.toHaveBeenCalled();

    state.account = '';
    await expect(reader.read({ cacheOnly: true })).resolves.toBeNull();
    expect(deps.fetchSnapshot).not.toHaveBeenCalled();

    state.account = null;
    await expect(reader.read({ cacheOnly: true })).resolves.toBeNull();
    expect(deps.fetchSnapshot).not.toHaveBeenCalled();
  });
});
