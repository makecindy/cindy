import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as subscriptions from '../subscriptions';

describe('subscriptions topic lifecycle listeners', () => {
  const subscribed = vi.fn();
  const released = vi.fn();

  beforeEach(() => {
    subscriptions.__testing.reset();
    subscribed.mockClear();
    released.mockClear();
    subscriptions.setTopicsSubscribedListener((t) => subscribed([...t]));
    subscriptions.setTopicsReleasedListener((t) => released([...t]));
  });

  afterEach(() => {
    subscriptions.setTopicsSubscribedListener(null);
    subscriptions.setTopicsReleasedListener(null);
    subscriptions.__testing.reset();
  });

  it('subscribe notifies (including idempotent replay after reconnect)', () => {
    subscriptions.subscribe('c1', ['fs-watch:/w1', 'sessions']);
    expect(subscribed).toHaveBeenCalledWith(['fs-watch:/w1', 'sessions']);
    subscriptions.subscribe('c1', ['fs-watch:/w1']);
    expect(subscribed).toHaveBeenCalledTimes(2);
  });

  it('keeps negotiated controller capabilities across disconnect, then clears on revocation', () => {
    subscriptions.subscribe('c1', ['sessions'], 'Phone', ['provider-logo-kinds-v2']);
    expect(subscriptions.controllerSupports('c1', 'provider-logo-kinds-v2')).toBe(true);
    subscriptions.subscribe('c1', ['session:s1'], 'Phone');
    expect(subscriptions.controllerSupports('c1', 'provider-logo-kinds-v2')).toBe(true);
    subscriptions.clearController('c1');
    expect(subscriptions.controllerSupports('c1', 'provider-logo-kinds-v2')).toBe(true);
    subscriptions.updateControllerMetadata('c1', 'Phone', []);
    expect(subscriptions.controllerSupports('c1', 'provider-logo-kinds-v2')).toBe(false);
    subscriptions.subscribe('c1', ['sessions'], 'Phone', ['provider-logo-kinds-v2']);
    subscriptions.clearController('c1');
    subscriptions.forgetKnownController('c1');
    expect(subscriptions.controllerSupports('c1', 'provider-logo-kinds-v2')).toBe(false);
  });

  it('unsubscribe releases only when no controller still holds the topic', () => {
    subscriptions.subscribe('c1', ['fs-watch:/w1']);
    subscriptions.subscribe('c2', ['fs-watch:/w1']);
    subscriptions.unsubscribe('c1', ['fs-watch:/w1']);
    expect(released).not.toHaveBeenCalled();
    subscriptions.unsubscribe('c2', ['fs-watch:/w1']);
    expect(released).toHaveBeenCalledWith(['fs-watch:/w1']);
  });

  it('clearController (link-close / presence-offline) releases orphaned topics', () => {
    subscriptions.subscribe('c1', ['fs-watch:/w1', 'session:s1']);
    subscriptions.subscribe('c2', ['session:s1']);
    subscriptions.clearController('c1');
    expect(released).toHaveBeenCalledWith(['fs-watch:/w1']);
  });

  it('clearAll releases every held topic once', () => {
    subscriptions.subscribe('c1', ['fs-watch:/w1']);
    subscriptions.subscribe('c2', ['fs-watch:/w2', 'sessions']);
    subscriptions.clearAll();
    expect(released).toHaveBeenCalledTimes(1);
    const releasedTopics = released.mock.calls[0][0] as string[];
    expect(new Set(releasedTopics)).toEqual(new Set(['fs-watch:/w1', 'fs-watch:/w2', 'sessions']));
  });

  it('retains topic routing across ordinary disconnect and forgets it on revocation', () => {
    subscriptions.subscribe('c1', ['sessions', 'session:s1']);
    subscriptions.subscribe('c2', ['session:s2']);
    subscriptions.clearController('c1');

    expect(subscriptions.getKnownControllersForTopic('sessions')).toEqual(['c1']);
    expect(subscriptions.getKnownControllersForTopic('session:s1')).toEqual(['c1']);
    expect(subscriptions.getKnownControllersForTopic('session:s2')).toEqual(['c2']);

    subscriptions.forgetKnownController('c1');
    expect(subscriptions.getKnownControllerIds()).toEqual(['c2']);
    expect(subscriptions.getKnownControllersForTopic('sessions')).toEqual([]);
    expect(subscriptions.getKnownControllersForTopic('session:s1')).toEqual([]);
  });

  it('revocation releases active topics before forgetting remembered routing', () => {
    subscriptions.subscribe('c1', ['fs-watch:/w1']);

    subscriptions.forgetKnownController('c1');

    expect(released).toHaveBeenCalledWith(['fs-watch:/w1']);
    expect(subscriptions.getControllerIds()).toEqual([]);
    expect(subscriptions.getKnownControllerIds()).toEqual([]);
  });

  it('reports remembered topic state across ordinary disconnect and revocation', () => {
    expect(subscriptions.hasRememberedTopics()).toBe(false);
    subscriptions.subscribe('c1', ['session:s1']);
    expect(subscriptions.hasRememberedTopics()).toBe(true);

    subscriptions.clearController('c1');
    expect(subscriptions.hasRememberedTopics()).toBe(true);

    subscriptions.forgetKnownController('c1');
    expect(subscriptions.hasRememberedTopics()).toBe(false);
  });

  it('explicit unsubscribe removes remembered topics from offline routing', () => {
    subscriptions.subscribe('c1', ['sessions', 'session:s1']);
    subscriptions.unsubscribe('c1', ['session:s1']);
    subscriptions.clearController('c1');

    expect(subscriptions.getKnownControllersForTopic('sessions')).toEqual(['c1']);
    expect(subscriptions.getKnownControllersForTopic('session:s1')).toEqual([]);
  });

  it('listener exceptions never break subscription bookkeeping', () => {
    subscriptions.setTopicsReleasedListener(() => {
      throw new Error('boom');
    });
    subscriptions.subscribe('c1', ['fs-watch:/w1']);
    expect(() => subscriptions.clearController('c1')).not.toThrow();
    expect(subscriptions.getControllerIds()).toEqual([]);
  });

  it('expires remembered offline controllers after TTL and preserves re-subscribed ones', () => {
    vi.useFakeTimers();
    const expired: string[][] = [];
    const off = subscriptions.onRememberedControllersExpired((ids) => expired.push([...ids]));
    try {
      subscriptions.subscribe('c-idle', ['session:s1'], 'Idle', ['cap-a']);
      subscriptions.subscribe('c-rejoin', ['session:s2'], 'Rejoin', ['cap-a']);
      subscriptions.clearController('c-idle');
      subscriptions.clearController('c-rejoin');
      expect(subscriptions.hasRememberedTopics()).toBe(true);

      vi.advanceTimersByTime(subscriptions.REMEMBERED_OFFLINE_CONTROLLER_TTL_MS - 1_000);
      subscriptions.subscribe('c-rejoin', ['session:s2'], 'Rejoin');
      vi.advanceTimersByTime(1_005);

      expect(expired).toEqual([['c-idle']]);
      expect(subscriptions.getKnownControllersForTopic('session:s1')).toEqual([]);
      expect(subscriptions.controllerSupports('c-idle', 'cap-a')).toBe(false);
      expect(subscriptions.getKnownControllersForTopic('session:s2')).toEqual(['c-rejoin']);
      expect(subscriptions.hasRememberedTopics()).toBe(true);
    } finally {
      off();
      vi.useRealTimers();
    }
  });

  it('expires remembered offline controllers on TTL when the wall clock moves backward', () => {
    vi.useFakeTimers();
    const expired: string[][] = [];
    const off = subscriptions.onRememberedControllersExpired((ids) => expired.push([...ids]));
    try {
      subscriptions.subscribe('c-rollback', ['session:s1'], 'Idle', ['cap-a']);
      subscriptions.clearController('c-rollback');
      vi.setSystemTime(Date.now() - 30 * 86_400_000);
      vi.advanceTimersByTime(subscriptions.REMEMBERED_OFFLINE_CONTROLLER_TTL_MS + 10);
      expect(expired).toEqual([['c-rollback']]);
      expect(subscriptions.controllerSupports('c-rollback', 'cap-a')).toBe(false);
    } finally {
      off();
      vi.useRealTimers();
    }
  });

  it('cancels offline expiry when controller reconnects via updateControllerMetadata before TTL', () => {
    vi.useFakeTimers();
    const expired: string[][] = [];
    const off = subscriptions.onRememberedControllersExpired((ids) => expired.push([...ids]));
    try {
      subscriptions.subscribe('c-meta-rejoin', ['session:s1'], 'Phone', ['cap-a']);
      subscriptions.clearController('c-meta-rejoin');

      vi.advanceTimersByTime(subscriptions.REMEMBERED_OFFLINE_CONTROLLER_TTL_MS - 5_000);
      subscriptions.updateControllerMetadata('c-meta-rejoin', 'Phone', ['cap-a']);

      vi.advanceTimersByTime(10_000);
      expect(expired).toEqual([]);
      expect(subscriptions.controllerSupports('c-meta-rejoin', 'cap-a')).toBe(true);
      expect(subscriptions.getKnownControllersForTopic('session:s1')).toEqual(['c-meta-rejoin']);
      expect(subscriptions.getKnownControllerIds()).toEqual(['c-meta-rejoin']);
    } finally {
      off();
      vi.useRealTimers();
    }
  });

  it('expires link-open-only controllers that disconnected before subscribing', () => {
    vi.useFakeTimers();
    const expired: string[][] = [];
    const off = subscriptions.onRememberedControllersExpired((ids) => expired.push([...ids]));
    try {
      subscriptions.updateControllerMetadata('c-link-only', 'Phone', ['cap-b']);
      expect(subscriptions.controllerSupports('c-link-only', 'cap-b')).toBe(true);

      expect(subscriptions.clearController('c-link-only')).toBe(false);
      vi.advanceTimersByTime(subscriptions.REMEMBERED_OFFLINE_CONTROLLER_TTL_MS + 10);

      expect(expired).toEqual([['c-link-only']]);
      expect(subscriptions.controllerSupports('c-link-only', 'cap-b')).toBe(false);
    } finally {
      off();
      vi.useRealTimers();
    }
  });

  it('notifies expired listeners when unsubscribe drops last remembered topic or forgetKnownController runs', () => {
    const expired: Array<{ ids: string[]; empty: boolean; hasRemembered: boolean }> = [];
    const off = subscriptions.onRememberedControllersExpired((ids) => {
      expired.push({
        ids: [...ids],
        empty: subscriptions.isEmpty(),
        hasRemembered: subscriptions.hasRememberedTopics(),
      });
    });
    try {
      subscriptions.subscribe('c-unsub-offline', ['fs-watch:/repo'], 'Phone', ['cap-1']);
      subscriptions.clearController('c-unsub-offline');
      subscriptions.unsubscribe('c-unsub-offline', ['fs-watch:/repo']);
      expect(expired).toEqual([
        { ids: ['c-unsub-offline'], empty: true, hasRemembered: false },
      ]);

      expired.length = 0;
      subscriptions.subscribe('c-forget-offline', ['session:s2'], 'Phone', ['cap-2']);
      subscriptions.clearController('c-forget-offline');
      subscriptions.forgetKnownController('c-forget-offline');
      expect(expired).toEqual([
        { ids: ['c-forget-offline'], empty: true, hasRemembered: false },
      ]);

      expired.length = 0;
      for (let i = 0; i < 64; i++) {
        subscriptions.subscribe(`c-off-${i}`, ['sessions'], `Phone-${i}`);
        subscriptions.clearController(`c-off-${i}`);
      }
      subscriptions.subscribe('c-online-forget', ['sessions'], 'Online');
      subscriptions.forgetKnownController('c-online-forget');
      expect(expired).toEqual([
        { ids: ['c-online-forget'], empty: true, hasRemembered: true },
      ]);
      expect(subscriptions.getKnownControllerIds()).toContain('c-off-0');
    } finally {
      off();
    }
  });

  it('distinguishes modern session subscriptions from legacy wildcards for archive protection', () => {
    expect(subscriptions.getRemoteArchiveProtection()).toEqual({
      viewed: new Set(),
      remoteUnknown: false,
    });

    subscriptions.subscribe('phone', ['sessions', 'fs-watch:/repo'], 'Phone');
    expect(subscriptions.getRemoteArchiveProtection()).toEqual({
      viewed: new Set(),
      remoteUnknown: false,
    });

    subscriptions.subscribe('phone', ['session:s1'], 'Phone');
    expect(subscriptions.getRemoteArchiveProtection()).toEqual({
      viewed: new Set(['s1']),
      remoteUnknown: false,
    });

    subscriptions.clearController('phone');
    expect(subscriptions.getRemoteArchiveProtection()).toEqual({
      viewed: new Set(['s1']),
      remoteUnknown: false,
    });

    subscriptions.subscribe('legacy', [subscriptions.LEGACY_TOPIC], 'Legacy');
    expect(subscriptions.getRemoteArchiveProtection()).toEqual({
      viewed: new Set(['s1']),
      remoteUnknown: true,
    });

    subscriptions.clearController('legacy');
    expect(subscriptions.getRemoteArchiveProtection()).toEqual({
      viewed: new Set(['s1']),
      remoteUnknown: true,
    });
  });

  it('notifies archive protection listeners only when remote protection actually relaxes', () => {
    vi.useFakeTimers();
    const relaxed = vi.fn();
    const off = subscriptions.onRemoteArchiveProtectionRelaxed(relaxed);
    try {
      subscriptions.subscribe('phone', ['sessions'], 'Phone');
      subscriptions.subscribe('phone', ['session:s1'], 'Phone');
      subscriptions.subscribe('desktop-2', ['session:s1'], 'Desktop 2');
      subscriptions.unsubscribe('phone', ['sessions']);
      subscriptions.unsubscribe('phone', ['session:s1']);
      expect(relaxed).not.toHaveBeenCalled();

      subscriptions.unsubscribe('desktop-2', ['session:s1']);
      expect(relaxed).toHaveBeenCalledTimes(1);

      subscriptions.subscribe('legacy-1', [subscriptions.LEGACY_TOPIC], 'Legacy 1');
      subscriptions.subscribe('legacy-2', [subscriptions.LEGACY_TOPIC], 'Legacy 2');
      subscriptions.subscribe('legacy-1', ['sessions'], 'Legacy 1');
      subscriptions.unsubscribe('legacy-1', [subscriptions.LEGACY_TOPIC]);
      expect(relaxed).toHaveBeenCalledTimes(1);

      subscriptions.clearController('legacy-2');
      expect(relaxed).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(subscriptions.REMEMBERED_OFFLINE_CONTROLLER_TTL_MS + 5);
      expect(relaxed).toHaveBeenCalledTimes(2);

      subscriptions.subscribe('phone-2', ['session:s2'], 'Phone 2');
      subscriptions.forgetKnownController('phone-2');
      expect(relaxed).toHaveBeenCalledTimes(3);

      subscriptions.subscribe('phone-3', ['session:s3'], 'Phone 3');
      subscriptions.clearAll();
      expect(relaxed).toHaveBeenCalledTimes(4);
    } finally {
      off();
      vi.useRealTimers();
    }
  });
});
