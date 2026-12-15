import { beforeEach, expect, it, vi } from 'vitest';
import { remoteSessionStore } from '@/session/remoteSessionStore';

beforeEach(() => remoteSessionStore.clear());

it('tracks Worker activity support per computer and wakes Home only when it changes', () => {
  const notifyHome = vi.fn();
  const stop = remoteSessionStore.subscribeHomeStatus(notifyHome);
  try {
    const version = remoteSessionStore.getHomeStatusVersion();
    remoteSessionStore.setOrcaWorkerActivityHost('mac', true);
    expect(remoteSessionStore.hasOrcaWorkerActivity('mac')).toBe(true);
    expect(remoteSessionStore.hasOrcaWorkerActivity('win')).toBe(false);
    expect(remoteSessionStore.hasOrcaWorkerActivity(null)).toBe(false);
    expect(remoteSessionStore.getHomeStatusVersion()).toBeGreaterThan(version);
    expect(notifyHome).toHaveBeenCalledTimes(1);

    remoteSessionStore.setOrcaWorkerActivityHost('mac', true);
    expect(notifyHome).toHaveBeenCalledTimes(1);

    remoteSessionStore.setOrcaWorkerActivityHost('mac', false);
    expect(remoteSessionStore.hasOrcaWorkerActivity('mac')).toBe(false);
    expect(notifyHome).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});

it('forgets Worker activity support when the account changes', () => {
  remoteSessionStore.setOrcaWorkerActivityHost('mac', true);
  remoteSessionStore.clear();
  expect(remoteSessionStore.hasOrcaWorkerActivity('mac')).toBe(false);
});
