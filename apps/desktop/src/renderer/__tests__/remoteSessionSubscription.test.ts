// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import {
  createRemoteSessionSubscription,
  ensureActiveRemoteSessionSubscription,
  hasAcknowledgedRemoteSessionSubscription,
} from '@/lib/remoteSessionSubscription';

const statusListeners = new Set<(p: { status: 'stopped' | 'connecting' | 'online' }) => void>();
const controlListeners = new Set<(p: { deviceId: string; enabled: boolean }) => void>();
const revokedListeners = new Set<(p: { deviceId: string }) => void>();
const subscribe = vi.fn(async (_deviceId: string, _topics: string[]) => ({ ok: true as const }));
const unsubscribe = vi.fn(async () => ({ ok: true }));
Object.assign(window, { electronAPI: { deviceLink: { subscribe, unsubscribe,
  onStatusChanged: (cb: (p: { status: 'stopped' | 'connecting' | 'online' }) => void) => { statusListeners.add(cb); return () => { statusListeners.delete(cb); }; },
  onControlTargetChanged: (cb: (p: { deviceId: string; enabled: boolean }) => void) => { controlListeners.add(cb); return () => { controlListeners.delete(cb); }; },
  onAccessRevoked: (cb: (p: { deviceId: string }) => void) => { revokedListeners.add(cb); return () => { revokedListeners.delete(cb); }; },
} } });
afterEach(() => { revokedDevicesStore.clearAll(); subscribe.mockReset().mockResolvedValue({ ok: true }); unsubscribe.mockClear(); });
const settle = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

it('reuses the creation-time subscription for first send until the link is stopped', async () => {
  const lease = createRemoteSessionSubscription('mac', 'creating');
  try {
    await lease.subscribe();
    expect(await hasAcknowledgedRemoteSessionSubscription('mac', 'creating')).toBe(true);
    expect(subscribe).toHaveBeenCalledTimes(1);
    for (const listener of statusListeners) listener({ status: 'stopped' });
    expect(await hasAcknowledgedRemoteSessionSubscription('mac', 'creating')).toBe(false);
  } finally { lease.release(); }
});

it('keeps a session stream until every history and live-view owner releases it', async () => {
  const first = createRemoteSessionSubscription('mac', 'shared');
  const second = createRemoteSessionSubscription('mac', 'shared');
  const live = createRemoteSessionSubscription('mac', 'shared');
  await Promise.all([first.subscribe(), second.subscribe(), live.subscribe()]);
  first.release(); second.release(); await settle();
  expect(unsubscribe).not.toHaveBeenCalled();
  live.release();
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('mac', ['session:shared']);
});

it('does not let a pending old cleanup remove its replacement during retry', async () => {
  let finish!: (value: { ok: true }) => void;
  subscribe.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const old = createRemoteSessionSubscription('mac', 'retry');
  const pending = old.subscribe();
  old.release();
  const replacement = createRemoteSessionSubscription('mac', 'retry');
  const replacementAck = replacement.subscribe();
  finish({ ok: true }); await Promise.all([pending, replacementAck]); await settle();
  expect(unsubscribe).not.toHaveBeenCalled();
  replacement.release(); await settle();
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('mac', ['session:retry']);
});

it('forwards a fresh recovery subscription without accumulating ownership', async () => {
  const recovering = createRemoteSessionSubscription('mac', 'recovering');
  const otherDevice = createRemoteSessionSubscription('other-mac', 'recovering');
  await recovering.subscribe(); await recovering.subscribe(); await otherDevice.subscribe();
  expect(subscribe).toHaveBeenCalledTimes(3);
  recovering.release(); recovering.release(); await settle();
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('mac', ['session:recovering']);
  otherDevice.release(); await settle();
  expect(unsubscribe).toHaveBeenCalledTimes(2);
});


it('waits for older pending acquisitions before cleaning up the final replacement', async () => {
  let finish!: (value: { ok: true }) => void;
  subscribe.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const old = createRemoteSessionSubscription('mac', 'slow-ack');
  const pending = old.subscribe();
  old.release();
  const replacement = createRemoteSessionSubscription('mac', 'slow-ack');
  const replacementAck = replacement.subscribe();
  await replacement.subscribe();
  replacement.release(); await settle();
  expect(unsubscribe).not.toHaveBeenCalled();
  finish({ ok: true }); await Promise.all([pending, replacementAck]); await settle();
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('mac', ['session:slow-ack']);
});

it('shares the first ACK and settled subscription across a page of history owners', async () => {
  let finish!: (value: { ok: true }) => void;
  subscribe.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const owners = Array.from({ length: 100 }, () => createRemoteSessionSubscription('mac', 'history-page'));
  const pending = owners.map(owner => owner.subscribe());
  try {
    expect(subscribe).toHaveBeenCalledExactlyOnceWith('mac', ['session:history-page']);
    expect(pending.every(ack => ack === pending[0])).toBe(true);
    finish({ ok: true });
    await Promise.all(pending);
    const later = createRemoteSessionSubscription('mac', 'history-page');
    try {
      await later.subscribe();
      expect(subscribe).toHaveBeenCalledTimes(1);
    } finally { later.release(); }
  } finally {
    finish({ ok: true });
    await Promise.all(pending);
    owners.forEach(owner => owner.release());
  }
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('mac', ['session:history-page']);
});

it('lets a new owner retry after the shared subscription fails', async () => {
  const unavailable = new Error('device offline');
  subscribe.mockRejectedValueOnce(unavailable);
  const first = createRemoteSessionSubscription('mac', 'failed-ack');
  const retry = createRemoteSessionSubscription('mac', 'failed-ack');
  try {
    await expect(first.subscribe()).rejects.toBe(unavailable);
    await expect(retry.subscribe()).resolves.toBeUndefined();
    expect(subscribe).toHaveBeenCalledTimes(2);
  } finally { first.release(); retry.release(); }
});

it('keeps the newer recovery ACK when an older acquisition fails late', async () => {
  let fail!: (error: Error) => void;
  let finish!: (value: { ok: true }) => void;
  subscribe.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  const live = createRemoteSessionSubscription('mac', 'recovery-race');
  const history = createRemoteSessionSubscription('mac', 'recovery-race');
  const old = live.subscribe();
  const failed = expect(old).rejects.toThrow('old link closed');
  subscribe.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const fresh = live.subscribe();
  try {
    fail(new Error('old link closed'));
    await failed;
    const shared = history.subscribe();
    expect(shared).toBe(fresh);
    expect(subscribe).toHaveBeenCalledTimes(2);
    finish({ ok: true });
    await Promise.all([fresh, shared]);
  } finally {
    finish({ ok: true });
    await fresh;
    live.release(); history.release();
  }
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('mac', ['session:recovery-race']);
});

it.each(['relay', 'device'])('reacquires one shared ACK after Main resets the %s subscription', async reset => {
  const refs = await import('../../main/device-link/subscriptionRefcount');
  refs.resetAll();
  subscribe.mockImplementation(async (deviceId, topics) => { refs.recordSubscribe(1, deviceId, topics); return { ok: true }; });
  const owners = [createRemoteSessionSubscription('mac', 'relay-reset'), createRemoteSessionSubscription('mac', 'relay-reset')];
  try {
    await Promise.all(owners.map(owner => owner.subscribe()));
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(refs.snapshotSubscriptions()).toEqual([{ deviceId: 'mac', topics: ['session:relay-reset'] }]);
    controlListeners.forEach(cb => cb({ deviceId: 'other-mac', enabled: false }));
    await owners[0].subscribe({ reuse: true });
    expect(subscribe).toHaveBeenCalledTimes(1);
    if (reset === 'relay') {
      refs.resetAll();
      statusListeners.forEach(cb => cb({ status: 'stopped' }));
      statusListeners.forEach(cb => cb({ status: 'connecting' }));
      statusListeners.forEach(cb => cb({ status: 'online' }));
    } else {
      refs.resetDevice('mac');
      controlListeners.forEach(cb => cb({ deviceId: 'mac', enabled: false }));
      controlListeners.forEach(cb => cb({ deviceId: 'mac', enabled: true }));
    }
    const later = createRemoteSessionSubscription('mac', 'relay-reset');
    owners.push(later);
    await later.subscribe();
    await Promise.all(owners.map(owner => owner.subscribe({ reuse: true })));
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(refs.snapshotSubscriptions()).toEqual([{ deviceId: 'mac', topics: ['session:relay-reset'] }]);
    await owners[0].subscribe({ reuse: true });
    expect(subscribe).toHaveBeenCalledTimes(2);
  } finally { owners.forEach(owner => owner.release()); refs.resetAll(); }
  expect(statusListeners.size).toBe(0);
  expect(controlListeners.size).toBe(0);
});

it('does not subscribe an orphaned session when no mounted view owns it, and cleans up if view leaves mid-ack', async () => {
  expect(await ensureActiveRemoteSessionSubscription('mac', 'already-left')).toBe(false);
  expect(subscribe).not.toHaveBeenCalled();

  const view = createRemoteSessionSubscription('mac', 'leaving-mid-ack');
  await view.subscribe();
  for (const listener of statusListeners) listener({ status: 'stopped' });
  let finish!: (value: { ok: true }) => void;
  subscribe.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const preflight = ensureActiveRemoteSessionSubscription('mac', 'leaving-mid-ack');
  view.release();
  finish({ ok: true });
  await expect(preflight).resolves.toBe(true);
  await settle();
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('mac', ['session:leaving-mid-ack']);
});

it('retries transient unsubscribe failures with bounded backoff and cancels retry if re-subscribed', async () => {
  vi.useFakeTimers();
  try {
    unsubscribe
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] slow'))
      .mockResolvedValueOnce({ ok: true });
    const lease = createRemoteSessionSubscription('mac', 'retry-unsub');
    await lease.subscribe();
    lease.release();
    await Promise.resolve();
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1500);
    expect(unsubscribe).toHaveBeenCalledTimes(2);

    unsubscribe.mockRejectedValueOnce(new Error('[DEVICE_LINK_BUSY] busy'));
    const second = createRemoteSessionSubscription('mac', 'cancel-retry');
    await second.subscribe();
    second.release();
    await Promise.resolve();
    expect(unsubscribe).toHaveBeenCalledTimes(3);

    const third = createRemoteSessionSubscription('mac', 'cancel-retry');
    await third.subscribe();
    await vi.advanceTimersByTimeAsync(5000);
    expect(unsubscribe).toHaveBeenCalledTimes(3);
    third.release();
  } finally {
    vi.useRealTimers();
  }
});

it('fails fast without wire subscribe when peer is revoked and clears ack on revocation', async () => {
  revokedDevicesStore.markRevoked('revoked-mac');
  const blocked = createRemoteSessionSubscription('revoked-mac', 'sess');
  await expect(blocked.subscribe()).rejects.toThrow('DEVICE_LINK_ACCESS_REVOKED');
  expect(subscribe).not.toHaveBeenCalled();
  blocked.release();

  revokedDevicesStore.clearRevoked('revoked-mac');
  const active = createRemoteSessionSubscription('revoked-mac', 'sess');
  try {
    await active.subscribe();
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(await hasAcknowledgedRemoteSessionSubscription('revoked-mac', 'sess')).toBe(true);
    revokedListeners.forEach(cb => cb({ deviceId: 'revoked-mac' }));
    expect(await hasAcknowledgedRemoteSessionSubscription('revoked-mac', 'sess')).toBe(false);
    revokedDevicesStore.markRevoked('revoked-mac');
    await expect(active.subscribe()).rejects.toThrow('DEVICE_LINK_ACCESS_REVOKED');
    expect(subscribe).toHaveBeenCalledTimes(1);
    revokedDevicesStore.clearRevoked('revoked-mac');
    await active.subscribe();
    expect(subscribe).toHaveBeenCalledTimes(2);
  } finally {
    active.release();
  }
});
