/**
 * 测试价值（弱网优化 PR-5：移动端 Legacy V1 回落至 Agent-Net Session v2 的迟滞无感升级）
 * - 生产入口与可观察结果：`createMobileAgentNetSessionUpgradeController`（被 `DeviceLinkContext.tsx` 挂载于同账号 peer 的
 *   session attach / close / drain / 前后台切换与换网路径）。验证其在满足前台、稳定窗、旧链路完全排空且未显式关链后，
 *   调用原子升级 `upgradeLink` 切回 Agent-Net Session v2；并在快速掉线时逐级拉长稳定窗、失败时指数退避、换网/长稳后复位。
 * - Bug／规则依据：2026-12-07 航班弱网日志实测 iPhone 首建链落在 Legacy V1 后，即便后续 Agent-Net 会话就绪也因旧 DL
 *   `isLinkReady === true` 永远停留在 V1（无多优先级车道、无 binarySegments 剥离）。
 * - 现有覆盖缺口：移动端此前仅有 Desktop 跨账号 `linkedShareUpgrade`，缺少同账号弱网 V1 → Session v2 的迟滞升级与防震荡覆盖。
 * - 最小失败输入：旧 DL 活跃 + Agent-Net 会话就绪 → 稳定窗未满 / 旧 DL 有积压 / 升级后 <30s 闪断 / 升级报错 / 退后台 / 用户关链。
 * - tier：unit（纯假时钟，零真实等待）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMobileAgentNetSessionUpgradeController,
  MOBILE_SESSION_UPGRADE_DRAIN_RETRY_MS,
  MOBILE_SESSION_UPGRADE_FAILURE_LADDER_MS,
  MOBILE_SESSION_UPGRADE_FLAP_RESET_MS,
  MOBILE_SESSION_UPGRADE_FLAP_THRESHOLD_MS,
  MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS,
} from '@/device-link/agentNetSessionUpgrade';

describe('createMobileAgentNetSessionUpgradeController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createHarness() {
    let foreground = true;
    let eligible = true;
    let onSession = false;
    let sessionAvailable = true;
    let hasOldDl = true;
    let drained = true;
    let closeEpoch = 0;
    let upgradeImpl: (peer: string) => Promise<void> = async () => {
      onSession = true;
    };
    const upgradeLink = vi.fn((peer: string) => upgradeImpl(peer));

    const controller = createMobileAgentNetSessionUpgradeController({
      isForeground: () => foreground,
      isEligiblePeer: () => eligible,
      isOnSession: () => onSession,
      isSessionAvailable: () => sessionAvailable,
      hasOldDeviceLink: () => hasOldDl,
      isOldDeviceLinkDrained: () => drained,
      getCloseEpoch: () => closeEpoch,
      upgradeLink,
    });

    return {
      controller,
      upgradeLink,
      setForeground: (v: boolean) => { foreground = v; },
      setEligible: (v: boolean) => { eligible = v; },
      setOnSession: (v: boolean) => { onSession = v; },
      setSessionAvailable: (v: boolean) => { sessionAvailable = v; },
      setHasOldDl: (v: boolean) => { hasOldDl = v; },
      setDrained: (v: boolean) => { drained = v; },
      bumpCloseEpoch: () => { closeEpoch += 1; },
      setUpgradeImpl: (fn: (peer: string) => Promise<void>) => { upgradeImpl = fn; },
    };
  }

  it('waits for stability window and drained legacy Device Link before upgrading, then wakes promptly on drain', async () => {
    const h = createHarness();
    h.setDrained(false);
    try {
      h.controller.noteSessionReady('mac-studio');

      // Before stability window elapses, never upgrades.
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[0] - 1);
      expect(h.upgradeLink).not.toHaveBeenCalled();

      // Stability window elapses, but old DL still has queued frames / pending requests -> defers.
      await vi.advanceTimersByTimeAsync(1);
      expect(h.upgradeLink).not.toHaveBeenCalled();

      // Drain event wakes upgrade immediately without waiting the full 2s drain retry timer.
      h.setDrained(true);
      h.controller.notePeerDrained('mac-studio');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.upgradeLink).toHaveBeenCalledExactlyOnceWith('mac-studio');

      // Drain retry fallback also works when notePeerDrained is not fired explicitly.
      h.setOnSession(false);
      h.controller.noteSessionClosed('mac-studio');
      h.setDrained(false);
      h.controller.noteSessionReady('mac-studio');
      // Rapid drop (<30s) widened stability to tier 1 (30s).
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[1]);
      expect(h.upgradeLink).toHaveBeenCalledTimes(1);
      h.setDrained(true);
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_DRAIN_RETRY_MS);
      expect(h.upgradeLink).toHaveBeenCalledTimes(2);
    } finally {
      h.controller.dispose();
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('widens stability window on rapid flaps (<30s), resets after sustained health (>=60s) or networkChanged', async () => {
    const h = createHarness();
    try {
      // Initial upgrade at tier 0 (10s).
      h.controller.noteSessionReady('mac-studio');
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[0]);
      expect(h.upgradeLink).toHaveBeenCalledTimes(1);

      // Flap #1: drops after 5s (<30s) -> next stability window widens to tier 1 (30s).
      await vi.advanceTimersByTimeAsync(5_000);
      h.setOnSession(false);
      h.controller.noteSessionClosed('mac-studio');
      h.controller.noteSessionReady('mac-studio');
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[0]);
      expect(h.upgradeLink).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(
        MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[1] - MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[0],
      );
      expect(h.upgradeLink).toHaveBeenCalledTimes(2);

      // Flap #2: drops right before flap threshold -> widens to tier 2 (60s).
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_FLAP_THRESHOLD_MS - 1_000);
      h.setOnSession(false);
      h.controller.noteSessionClosed('mac-studio');
      h.controller.noteSessionReady('mac-studio');
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[1]);
      expect(h.upgradeLink).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(
        MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[2] - MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[1],
      );
      expect(h.upgradeLink).toHaveBeenCalledTimes(3);

      // Sustained health >= 60s resets flap ladder back to tier 0 (10s).
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_FLAP_RESET_MS);
      h.setOnSession(false);
      h.controller.noteSessionClosed('mac-studio');
      h.controller.noteSessionReady('mac-studio');
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[0]);
      expect(h.upgradeLink).toHaveBeenCalledTimes(4);

      // Rapid flap again -> widens to tier 1 (30s), then explicit networkChanged resets back to tier 0 (10s).
      await vi.advanceTimersByTimeAsync(2_000);
      h.setOnSession(false);
      h.controller.noteSessionClosed('mac-studio');
      h.controller.noteSessionReady('mac-studio');
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[0]);
      expect(h.upgradeLink).toHaveBeenCalledTimes(4);
      h.controller.noteNetworkChanged();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.upgradeLink).toHaveBeenCalledTimes(5);
    } finally {
      h.controller.dispose();
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('backs off progressively on failed handoffs, pauses in background, and respects explicit close races', async () => {
    const h = createHarness();
    h.setUpgradeImpl(async () => {
      throw new Error('INVOKE_TIMEOUT');
    });
    try {
      h.controller.noteSessionReady('mac-studio');
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[0]);
      expect(h.upgradeLink).toHaveBeenCalledTimes(1);

      // Failure #1 -> 15s cooldown (no immediate storm).
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_FAILURE_LADDER_MS[0] - 1);
      expect(h.upgradeLink).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.upgradeLink).toHaveBeenCalledTimes(2);

      // Failure #2 -> 30s cooldown.
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_FAILURE_LADDER_MS[1] - 1);
      expect(h.upgradeLink).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.upgradeLink).toHaveBeenCalledTimes(3);

      // Entering background cancels pending retries; returning to foreground resumes after remaining cooldown.
      h.setForeground(false);
      h.controller.noteBackground();
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_FAILURE_LADDER_MS[2] + 5_000);
      expect(h.upgradeLink).toHaveBeenCalledTimes(3);

      let resolveUpgrade!: () => void;
      h.setUpgradeImpl(() => new Promise<void>((resolve) => {
        resolveUpgrade = resolve;
      }));
      h.setForeground(true);
      h.controller.noteForeground();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.upgradeLink).toHaveBeenCalledTimes(4);

      // User explicitly closes the peer while upgrade is in flight -> settlement must not schedule retries.
      h.bumpCloseEpoch();
      h.controller.cancelPeer('mac-studio');
      resolveUpgrade();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.upgradeLink).toHaveBeenCalledTimes(4);
    } finally {
      h.controller.dispose();
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
