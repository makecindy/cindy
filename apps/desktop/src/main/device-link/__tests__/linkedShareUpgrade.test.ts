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

    env.controller.noteSocketClosed(peer);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(env.prepareSession).not.toHaveBeenCalled();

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

    env.setDrained(true);
    env.controller.notePeerDrained(peer);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.prepareSession).toHaveBeenCalledTimes(1);
    expect(env.openLink).not.toHaveBeenCalled();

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

    env.controller.noteSocketReady(peer);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.openLink).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    env.setOnSession(false);
    env.setSessionAvailable(false);
    env.setHasOldDl(true);
    env.controller.noteSocketClosed(peer);

    env.controller.noteSocketReady(peer);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.openLink).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[1] - LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.openLink).toHaveBeenCalledTimes(2);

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

    expect(env.controller.canUpgradeOnBackgroundInvoke(peer)).toBe(false);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0] - 100);
    expect(env.controller.canUpgradeOnBackgroundInvoke(peer)).toBe(false);

    env.controller.reset();
    env.setEligible(true);
    env.controller.noteSocketReady(peer);
    env.setDrained(false);
    await vi.advanceTimersByTimeAsync(LINKED_UPGRADE_STABILITY_LADDER_MS[0]);
    expect(env.openLink).not.toHaveBeenCalled();
    env.setDrained(true);
    expect(env.controller.canUpgradeOnBackgroundInvoke(peer)).toBe(true);
    expect(env.controller.canUpgradeOnBackgroundInvoke(peer)).toBe(false);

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

    env.controller.noteSocketClosed(peer);
    env.setSessionAvailable(false);
    env.controller.noteSocketReady(peer);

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
