/**
 * 测试价值
 * - 生产入口与可观察结果：createLinkedShareUpgradeController（已迁移旧 Device Link 供应商分享的
 *   迟滞无感升级控制器）的 noteSocketReady / noteSocketClosed / noteUpgraded / notePeerDrained /
 *   canUpgradeOnBackgroundInvoke / cancelPeer / reset / dispose 真实状态机。
 * - Bug／规则依据：旧实现 canUpgradeLinkedShareBackgroundLink 在 snapshotSubscriptions(peer).length > 0 时
 *   永久返回 false 导致带订阅分享永远锁死在老 Device Link，且缺少迟滞窗口与防抖动退避。
 * - 现有覆盖缺口：新增独立纯状态机模块，需覆盖稳态迟滞、在途排空保护、带订阅迁移、快断防抖动阶梯、
 *   显式关链/撤权代次栅栏及后台调用门控。
 * - 最小失败输入：socket 就绪未满 5s 即升级；旧链路有在途请求时抢跑换路；升级后 30s 内断开未加宽迟滞；
 *   prepareSession 期间用户显式关链仍重开控制链路。
 * - tier：unit；纯假时钟状态机，无 Electron、无网络、无真实等待。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { providerShareHostPeer } from '@cindy/device-link';
import {
  createLinkedShareUpgradeController,
  LINKED_UPGRADE_DRAIN_RETRY_MS,
  LINKED_UPGRADE_STABILITY_LADDER_MS,
  type LinkedShareUpgradeDeps,
} from '../linkedShareUpgrade.js';

function setup(overrides: Partial<LinkedShareUpgradeDeps> = {}) {
  let eligible = true;
  let onSession = false;
  let sessionAvailable = false;
  let hasOldDl = true;
  let drained = true;
  let closeEpoch = 0;
  const prepareSession = overrides.prepareSession ?? vi.fn(async () => { sessionAvailable = true; });
  const openLink = overrides.openLink ?? vi.fn(async () => { onSession = true; hasOldDl = false; });

  const controller = createLinkedShareUpgradeController({
    isEligiblePeer: () => eligible,
    isOnSession: () => onSession,
    isSessionAvailable: () => sessionAvailable,
    hasOldDeviceLink: () => hasOldDl,
    isOldDeviceLinkDrained: () => drained,
    getCloseEpoch: () => closeEpoch,
    now: () => Date.now(),
    ...overrides,
    prepareSession,
    openLink,
  });

  return {
    controller,
    prepareSession,
    openLink,
    setEligible: (v: boolean) => { eligible = v; },
    setOnSession: (v: boolean) => { onSession = v; },
    setSessionAvailable: (v: boolean) => { sessionAvailable = v; },
    setHasOldDl: (v: boolean) => { hasOldDl = v; },
    setDrained: (v: boolean) => { drained = v; },
    bumpCloseEpoch: () => { closeEpoch += 1; },
  };
}

describe('createLinkedShareUpgradeController', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('waits for the stability hysteresis window before upgrading and cancels if socket drops early', async () => {
    vi.useFakeTimers();
    const peer = providerShareHostPeer('share-1', 'host-a');
    const env = setup();

    env.controller.noteSocketReady(peer);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0] - 500);
    expect(env.prepareSession).not.toHaveBeenCalled();
    expect(env.openLink).not.toHaveBeenCalled();

    // Socket drops before stability window finishes: must reset without upgrading.
    env.controller.noteSocketClosed(peer);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(env.prepareSession).not.toHaveBeenCalled();

    // Comes back and stays healthy past 5s: upgrades seamlessly.
    env.controller.noteSocketReady(peer);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.prepareSession).toHaveBeenCalledTimes(1);
    expect(env.openLink).toHaveBeenCalledTimes(1);
  });

  it('defers upgrade while old Device Link has in-flight traffic (before or during prepareSession) and wakes on notePeerDrained', async () => {
    vi.useFakeTimers();
    const peer = providerShareHostPeer('share-1', 'host-a');
    let releasePrepare!: () => void;
    const env = setup({
      prepareSession: vi.fn(() => new Promise<void>((resolve) => {
        releasePrepare = () => { env.setSessionAvailable(true); resolve(); };
      })),
    });

    env.setDrained(false);
    env.controller.noteSocketReady(peer);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.prepareSession).not.toHaveBeenCalled();

    // Drain finishes: waking immediately starts prepareSession.
    env.setDrained(true);
    env.controller.notePeerDrained(peer);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.prepareSession).toHaveBeenCalledTimes(1);
    expect(env.openLink).not.toHaveBeenCalled();

    // A new request starts on old DL while prepareSession is in flight: must defer openLink until drained again.
    env.setDrained(false);
    releasePrepare();
    await vi.advanceTimersByTimeAsync(0);
    expect(env.openLink).not.toHaveBeenCalled();

    env.setDrained(true);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_DRAIN_RETRY_MS);
    expect(env.openLink).toHaveBeenCalledTimes(1);
  });

  it('widens hysteresis on rapid flaps (<30s) and resets after sustained healthy sessions (>=60s)', async () => {
    vi.useFakeTimers();
    const peer = providerShareHostPeer('share-1', 'host-a');
    const env = setup();

    // Initial upgrade after 5s.
    env.controller.noteSocketReady(peer);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.openLink).toHaveBeenCalledTimes(1);

    // Rapid drop 10s after upgrade (<30s) -> flapLevel widens from 5s to 15s.
    await vi.advanceTimersByTimeAsync(10_000);
    env.setOnSession(false);
    env.setSessionAvailable(false);
    env.setHasOldDl(true);
    env.controller.noteSocketClosed(peer);

    env.controller.noteSocketReady(peer);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.openLink).toHaveBeenCalledTimes(1); // still waiting for 15s stability
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[1] - LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.openLink).toHaveBeenCalledTimes(2);

    // Sustained session (>=60s) -> drop resets flapLevel back to 5s.
    await vi.advanceTimersByTimeAsync(65_000);
    env.setOnSession(false);
    env.setSessionAvailable(false);
    env.setHasOldDl(true);
    env.controller.noteSocketClosed(peer);

    env.controller.noteSocketReady(peer);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.openLink).toHaveBeenCalledTimes(3);
  });

  it('aborts in-flight upgrade when user explicitly closes link (closeEpoch / cancelPeer)', async () => {
    vi.useFakeTimers();
    const peer = providerShareHostPeer('share-1', 'host-a');
    let releasePrepare!: () => void;
    const env = setup({
      prepareSession: vi.fn(() => new Promise<void>((resolve) => {
        releasePrepare = () => { env.setSessionAvailable(true); resolve(); };
      })),
    });

    env.controller.noteSocketReady(peer);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.prepareSession).toHaveBeenCalledTimes(1);

    // Explicit user close arrives while prepareSession is awaiting.
    env.bumpCloseEpoch();
    env.controller.cancelPeer(peer);
    releasePrepare();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(env.openLink).not.toHaveBeenCalled();
  });

  it('enforces hysteresis and pacing on canUpgradeOnBackgroundInvoke and supports reset vs dispose', async () => {
    vi.useFakeTimers();
    const peer = providerShareHostPeer('share-1', 'host-a');
    const env = setup();

    // First background invoke starts hysteresis timer and returns false (never upgrades at 0ms).
    expect(env.controller.canUpgradeOnBackgroundInvoke(peer)).toBe(false);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0] - 100);
    expect(env.controller.canUpgradeOnBackgroundInvoke(peer)).toBe(false);

    // Once healthy >= 5s (and timer cleared by explicit test check via reset + manual ready), background invoke returns true once then paces.
    env.controller.reset();
    env.setEligible(true);
    env.controller.noteSocketReady(peer);
    // Pause just before timer fires won't work; advance past 5s when openLink is deferred because drained was false during timer.
    env.setDrained(false);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.openLink).not.toHaveBeenCalled();
    env.setDrained(true);
    expect(env.controller.canUpgradeOnBackgroundInvoke(peer)).toBe(true);
    expect(env.controller.canUpgradeOnBackgroundInvoke(peer)).toBe(false); // paced

    // dispose permanently disables controller.
    env.controller.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(env.controller.canUpgradeOnBackgroundInvoke(peer)).toBe(false);
  });

  it('restores upgrade scheduling when socket closes and reopens while a previous prepareSession is still in flight', async () => {
    vi.useFakeTimers();
    const peer = providerShareHostPeer('share-1', 'host-a');
    const prepares: Array<(becameAvailable: boolean) => void> = [];
    const env = setup({
      prepareSession: vi.fn(() => new Promise<void>((resolve) => {
        prepares.push((becameAvailable) => { env.setSessionAvailable(becameAvailable); resolve(); });
      })),
    });

    env.controller.noteSocketReady(peer);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.prepareSession).toHaveBeenCalledTimes(1);

    // Interleaving caught in review: socket drops and reconnects while the first prepareSession is still awaiting.
    env.controller.noteSocketClosed(peer);
    env.setSessionAvailable(false);
    env.controller.noteSocketReady(peer);

    // Superseded first prepareSession settles (without a live session on the closed socket):
    // finally must schedule the newer generation's check.
    prepares[0]!(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.openLink).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.prepareSession).toHaveBeenCalledTimes(2);
    prepares[1]!(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.openLink).toHaveBeenCalledTimes(1);
  });
});
