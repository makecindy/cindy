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

      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[0] - 1);
      expect(h.upgradeLink).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(h.upgradeLink).not.toHaveBeenCalled();

      h.setDrained(true);
      h.controller.notePeerDrained('mac-studio');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.upgradeLink).toHaveBeenCalledExactlyOnceWith('mac-studio');

      h.setOnSession(false);
      h.controller.noteSessionClosed('mac-studio');
      h.setDrained(false);
      h.controller.noteSessionReady('mac-studio');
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
      h.controller.noteSessionReady('mac-studio');
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[0]);
      expect(h.upgradeLink).toHaveBeenCalledTimes(1);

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

      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_FLAP_RESET_MS);
      h.setOnSession(false);
      h.controller.noteSessionClosed('mac-studio');
      h.controller.noteSessionReady('mac-studio');
      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_STABILITY_LADDER_MS[0]);
      expect(h.upgradeLink).toHaveBeenCalledTimes(4);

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

      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_FAILURE_LADDER_MS[0] - 1);
      expect(h.upgradeLink).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.upgradeLink).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(MOBILE_SESSION_UPGRADE_FAILURE_LADDER_MS[1] - 1);
      expect(h.upgradeLink).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.upgradeLink).toHaveBeenCalledTimes(3);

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
