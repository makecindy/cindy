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
});
