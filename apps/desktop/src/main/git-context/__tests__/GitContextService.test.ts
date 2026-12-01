/**
 * GitContextService.test.ts — HEAD watcher 的 refcount + unwatch 宽限期回归。
 *
 * 与 file-browser watcher 同一崩溃背景:切 session 时 per-session 徽标组件
 * 先卸载再挂载,同一 gitdir 毫秒级 unwatch→watch。锁死宽限期语义:
 * 宽限内 re-watch 零 native 操作;宽限过后才真正 unsubscribe。
 */
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const h = vi.hoisted(() => ({
  gitDir: '',
  headPath: '',
}));

vi.mock('../headReader', () => ({
  resolveHeadLocation: vi.fn(async () => ({ gitDir: h.gitDir, headPath: h.headPath })),
  readGitHead: vi.fn(async () => ({ kind: 'branch', branch: 'main', shortSha: 'abc1234' })),
}));

import { GitContextService } from '../GitContextService';
import { createGitContextCore } from '../gitContextCore';
import type { DataOwnerBroadcastScope } from '../../device-link/broadcastTapCore';

function setup() {
  h.gitDir = path.resolve('/repo/.git');
  h.headPath = path.resolve('/repo/.git/HEAD');
  const unsubscribe = vi.fn(async () => undefined);
  const subscribeFn = vi.fn(async () => ({ unsubscribe }));
  const onChanged = vi.fn();
  const service = new GitContextService({ onChanged, subscribeFn });
  return { service, subscribeFn, unsubscribe, onChanged };
}

describe('GitContextService unwatch 宽限期', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('watch:向 host 订阅 gitDir 并带 ignore 预剪列表', async () => {
    const { service, subscribeFn } = setup();
    await service.watch('/repo');
    expect(subscribeFn).toHaveBeenCalledTimes(1);
    const [dir, ignore] = (subscribeFn as ReturnType<typeof vi.fn>).mock.calls[0] as [string, string[]];
    expect(dir).toBe(h.gitDir);
    expect(ignore).toContain(path.join(h.gitDir, 'objects'));
  });

  it('unwatch→宽限内 re-watch:零 native 操作(切 session 抖动回归)', async () => {
    const { service, subscribeFn, unsubscribe } = setup();
    await service.watch('/repo');
    await service.unwatch('/repo');
    await vi.advanceTimersByTimeAsync(10);
    await service.watch('/repo'); // 宽限内复活
    await vi.advanceTimersByTimeAsync(60_000);
    expect(subscribeFn).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it('unwatch 宽限过后真正 unsubscribe', async () => {
    const { service, unsubscribe } = setup();
    await service.watch('/repo');
    await service.unwatch('/repo');
    await vi.advanceTimersByTimeAsync(2_000); // > UNWATCH_GRACE_MS(1500)
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('refcount:多 watcher 叠加时中途 unwatch 不拆订阅', async () => {
    const { service, unsubscribe } = setup();
    await service.watch('/repo');
    await service.watch('/repo');
    await service.unwatch('/repo');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(unsubscribe).not.toHaveBeenCalled();
    await service.unwatch('/repo');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('dispose 无视宽限期立即清理', async () => {
    const { service, unsubscribe } = setup();
    await service.watch('/repo');
    await service.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  // Regression (multi-account-database-architecture.md#L327):
  // - Production entry: createGitContextCore({ watchOwnerScope, onChanged }) -> watch / invalidateOwnerWatches
  // - Coverage gap: previous tests did not exercise account-scoped push stamp binding or
  //   account-switch teardown when a watch was registered under Account A and a HEAD change fires under Account B.
  // - Minimal failing input: watch('/repo') under Account A, switch to Account B, trigger HEAD event.
  // - Tier: unit (fake timers + injected subscribeFn).
  it('binds git-context:changed pushes to the registering account and drops late events after account switch', async () => {
    h.gitDir = path.resolve('/repo/.git');
    h.headPath = path.resolve('/repo/.git/HEAD');
    const watcherSink: { emit: ((events: Array<{ path: string; type: 'update' }>) => void) | null } = { emit: null };
    const unsubscribe = vi.fn(async () => undefined);
    const subscribeFn = vi.fn(async (_dir: string, _ignore: string[], onEvents: (events: Array<{ path: string; type: 'update' }>) => void) => {
      watcherSink.emit = onEvents;
      return { unsubscribe };
    });

    let activeOwnerId = 'acct-a';
    let ownerGeneration = 1;
    const onChanged = vi.fn();
    const core = createGitContextCore({
      onChanged,
      subscribeFn,
      watchOwnerScope: {
        capture: (): DataOwnerBroadcastScope => ({
          ownerScopeKey: activeOwnerId,
          ownerStamp: { dataOwnerId: activeOwnerId, ownerGeneration },
        }),
        isCurrent: (scope) =>
          scope.ownerScopeKey === activeOwnerId &&
          scope.ownerStamp?.ownerGeneration === ownerGeneration,
      },
    });

    await core.watch('/repo');
    await vi.advanceTimersByTimeAsync(100);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenLastCalledWith(
      { workdir: path.resolve('/repo'), head: { kind: 'branch', branch: 'main', shortSha: 'abc1234' } },
      { dataOwnerId: 'acct-a', ownerGeneration: 1 },
    );

    // Account switch invalidates Account A's watches and flips the active owner to Account B.
    activeOwnerId = 'acct-b';
    ownerGeneration = 2;
    await core.invalidateOwnerWatches();
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    // Even if a late watcher callback fires for Account A's dir, it must never emit under Account B.
    onChanged.mockClear();
    expect(watcherSink.emit).not.toBeNull();
    watcherSink.emit?.([{ path: h.headPath, type: 'update' }]);
    await vi.advanceTimersByTimeAsync(100);
    expect(onChanged).not.toHaveBeenCalled();
  });

  // Regression: Desktop and Host share per-controller watch isolation so a remote
  // controller cannot decrement local window or sibling controller refcounts, and
  // permanent controller disconnect releases only that controller's tokens.
  // - Production entry: createGitContextCore -> watch / watchForController / unwatchForController / releaseController
  // - Coverage gap: remote Desktop watch/unwatch previously shared the global refcount directly.
  // - Minimal failing input: local window + ctrl-a watch '/repo', ctrl-a calls unwatch twice or disconnects.
  // - Tier: unit (fake timers + injected subscribeFn).
  it('isolates remote controller watch refcounts from local windows and releases them on disconnect', async () => {
    h.gitDir = path.resolve('/repo/.git');
    h.headPath = path.resolve('/repo/.git/HEAD');
    const unsubscribe = vi.fn(async () => undefined);
    const subscribeFn = vi.fn(async () => ({ unsubscribe }));

    const core = createGitContextCore({
      onChanged: () => undefined,
      subscribeFn,
    });

    // Local window and remote controller A both watch `/repo`.
    await core.watch('/repo');
    await core.watchForController('ctrl-a', '/repo');
    expect(subscribeFn).toHaveBeenCalledTimes(1);

    // Extra unwatch calls from ctrl-a must NOT steal the local window's refcount.
    await core.unwatchForController('ctrl-a', '/repo');
    await core.unwatchForController('ctrl-a', '/repo');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(unsubscribe).not.toHaveBeenCalled();

    // Remote controller B watches `/repo`; local window unwatches; watcher stays alive for ctrl-b.
    await core.watchForController('ctrl-b', '/repo');
    await core.unwatch('/repo');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(unsubscribe).not.toHaveBeenCalled();

    // Permanent disconnect of ctrl-b releases the final watch reference and tears down after grace.
    core.releaseController('ctrl-b');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
