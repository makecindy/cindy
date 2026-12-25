import { describe, expect, it } from 'vitest';
import { botGroupViewTopic } from '@cindy/device-link';
import {
  DeviceLinkTopicRegistry,
  markHeldRemoteTopicsSubscribed,
  markRemoteTopicsSubscribed,
  markRemoteTopicsUnsubscribed,
  resolvePeerRecoveryPlan,
  topicsMissingRemoteAck,
} from '@/device-link/topicRegistry';

describe('DeviceLinkTopicRegistry', () => {
  it('only recovers lightweight activity owned by a live background scene', () => {
    const registry = new DeviceLinkTopicRegistry();
    registry.trackSubscribe('home', 'pc', ['sessions', 'session:work']);
    registry.trackSubscribe('home', 'other', ['sessions']);
    expect(registry.backgroundSessionDevices()).toEqual([]);
    registry.trackSubscribe('scene', 'pc', ['sessions', 'session:work'], { backgroundSessions: true });
    expect(registry.backgroundSessionDevices()).toEqual(['pc']);
    expect(registry.backgroundSessionDevices('other')).toEqual([]);
    expect(registry.allowsBackgroundSubscription('pc', ['sessions'])).toBe(true);
    expect(registry.allowsBackgroundSubscription('pc', ['sessions', 'session:work'])).toBe(false);
    expect(registry.allowsBackgroundSubscription('pc', ['session:work'])).toBe(false);
    expect(registry.allowsBackgroundSubscription('other', ['sessions'])).toBe(false);
    expect(registry.untrackSubscribe('scene', 'pc')).toEqual([]);
    expect(registry.hasTopic('pc', 'sessions')).toBe(true);
    expect(registry.allowsBackgroundSubscription('pc', ['sessions'])).toBe(false);
    expect(registry.backgroundSessionDevices()).toEqual([]);
  });

  it('retains the new scene on late cleanup and drops background recovery on account reset', () => {
    const registry = new DeviceLinkTopicRegistry();
    for (const owner of ['old', 'new']) {
      registry.trackSubscribe(owner, 'pc', ['sessions'], { backgroundSessions: true });
    }
    registry.untrackSubscribe('old', 'pc');
    expect(registry.backgroundSessionDevices('pc')).toEqual(['pc']);
    registry.clear();
    expect(registry.backgroundSessionDevices()).toEqual([]);
    expect(registry.allowsBackgroundSubscription('pc', ['sessions'])).toBe(false);
  });

  it('records open links and subscribed topics as a replayable plan', () => {
    const registry = new DeviceLinkTopicRegistry();

    registry.trackOpenLink('dev-1');
    registry.trackSubscribe('session:s1', 'dev-1', ['sessions', 'session:s1']);
    registry.trackSubscribe('session:s1', 'dev-1', ['session:s1', 'unsafe']);

    expect(registry.snapshot()).toEqual([
      { deviceId: 'dev-1', openLink: true, topics: ['session:s1', 'sessions'] },
    ]);
  });

  it('replays a focused group view on reconnect and drops it independently of session topics', () => {
    const registry = new DeviceLinkTopicRegistry();
    const list = botGroupViewTopic();
    const room = botGroupViewTopic('33333333-3333-4333-8333-333333333333');
    registry.trackSubscribe('list', 'host', ['sessions', list]);
    registry.trackSubscribe('room', 'host', [room, botGroupViewTopic('invalid-id')]);
    expect(registry.snapshotDevice('host')?.topics).toEqual([list, room, 'sessions']);
    expect(registry.untrackSubscribe('room', 'host', [room])).toEqual([room]);
    expect(registry.snapshotDevice('host')?.topics).toEqual([list, 'sessions']);
  });

  it('builds one peer recovery plan without reading neighboring peers', () => {
    const registry = new DeviceLinkTopicRegistry();
    registry.trackOpenLink('dev-b');
    registry.trackSubscribe('list-a', 'dev-a', ['sessions']);
    registry.trackSubscribe('session-b', 'dev-b', ['session:s2']);

    expect(registry.snapshotDevice('dev-a')).toEqual({
      deviceId: 'dev-a',
      openLink: false,
      topics: ['sessions'],
    });
    expect(registry.snapshotDevice('dev-b')).toEqual({
      deviceId: 'dev-b',
      openLink: true,
      topics: ['session:s2'],
    });
    expect(registry.snapshotDevice('dev-missing')).toBeNull();
    expect(registry.deviceIds()).toEqual(['dev-a', 'dev-b']);
  });

  it('queues visible topic holders before historical open-link-only peers', () => {
    const registry = new DeviceLinkTopicRegistry();
    registry.trackOpenLink('dev-a-hidden');
    registry.trackOpenLink('dev-z-visible');
    registry.trackSubscribe('device-list', 'dev-z-visible', ['sessions']);

    expect(registry.deviceIds()).toEqual(['dev-z-visible', 'dev-a-hidden']);
  });

  it('removes topics independently from the open link intent', () => {
    const registry = new DeviceLinkTopicRegistry();

    registry.trackOpenLink('dev-1');
    registry.trackSubscribe('session:s1', 'dev-1', ['sessions', 'session:s1']);
    registry.untrackSubscribe('session:s1', 'dev-1', ['session:s1']);

    expect(registry.snapshot()).toEqual([
      { deviceId: 'dev-1', openLink: true, topics: ['sessions'] },
    ]);

    registry.untrackOpenLink('dev-1');
    expect(registry.snapshot()).toEqual([
      { deviceId: 'dev-1', openLink: false, topics: ['sessions'] },
    ]);
  });

  it('keeps a shared topic until the last owner releases it', () => {
    const registry = new DeviceLinkTopicRegistry();

    registry.trackSubscribe('device-list', 'dev-1', ['sessions']);
    registry.trackSubscribe('session:s1', 'dev-1', ['sessions', 'session:s1']);

    expect(registry.untrackSubscribe('session:s1', 'dev-1', ['sessions', 'session:s1'])).toEqual([
      'session:s1',
    ]);
    expect(registry.snapshot()).toEqual([
      { deviceId: 'dev-1', openLink: false, topics: ['sessions'] },
    ]);

    expect(registry.untrackSubscribe('device-list', 'dev-1', ['sessions'])).toEqual(['sessions']);
    expect(registry.snapshot()).toEqual([]);
  });

  it('lets Home release a hidden device without interrupting its focused session owner', () => {
    const registry = new DeviceLinkTopicRegistry();

    registry.trackSubscribe('device-list', 'dev-1', ['sessions']);
    registry.trackSubscribe('session:s1', 'dev-1', ['sessions', 'session:s1']);

    expect(registry.untrackSubscribe('device-list', 'dev-1', ['sessions'])).toEqual([]);
    expect(registry.snapshot()).toEqual([
      { deviceId: 'dev-1', openLink: false, topics: ['session:s1', 'sessions'] },
    ]);
  });

  it('releases a focused session stream without dropping the list subscription', () => {
    const registry = new DeviceLinkTopicRegistry();

    registry.trackSubscribe('session:s1', 'dev-1', ['sessions']);
    registry.trackSubscribe('session:s1:focus:1', 'dev-1', ['session:s1']);
    expect(registry.hasTopic('dev-1', 'session:s1')).toBe(true);

    expect(registry.untrackSubscribe('session:s1:focus:1', 'dev-1', ['session:s1'])).toEqual(['session:s1']);
    expect(registry.hasTopic('dev-1', 'session:s1')).toBe(false);
    expect(registry.hasTopic('dev-1', 'sessions')).toBe(true);
    expect(registry.snapshot()).toEqual([
      { deviceId: 'dev-1', openLink: false, topics: ['sessions'] },
    ]);
  });

  it('treats repeated subscribes from the same owner as idempotent (no over-count leak)', () => {
    const registry = new DeviceLinkTopicRegistry();

    for (let i = 0; i < 5; i += 1) {
      registry.trackSubscribe('session:s1', 'dev-1', ['sessions', 'session:s1']);
    }

    expect(registry.untrackSubscribe('session:s1', 'dev-1', ['sessions', 'session:s1']).sort()).toEqual([
      'session:s1',
      'sessions',
    ]);
    expect(registry.snapshot()).toEqual([]);
  });

  it('releases all of an owner\'s topics when topics are omitted (unmount cleanup)', () => {
    const registry = new DeviceLinkTopicRegistry();
    registry.trackSubscribe('device-list', 'dev-1', ['sessions']);
    registry.trackSubscribe('session:s1', 'dev-1', ['sessions', 'session:s1']);

    expect(registry.untrackSubscribe('session:s1', 'dev-1')).toEqual(['session:s1']);
    expect(registry.snapshot()).toEqual([
      { deviceId: 'dev-1', openLink: false, topics: ['sessions'] },
    ]);
  });

  it('returns no released topics when another owner still holds them or they were never tracked', () => {
    const registry = new DeviceLinkTopicRegistry();
    registry.trackSubscribe('device-list', 'dev-1', ['sessions']);
    registry.trackSubscribe('automations:dev-1', 'dev-1', ['sessions']);

    expect(registry.untrackSubscribe('automations:dev-1', 'dev-1', ['sessions'])).toEqual([]);
    expect(registry.untrackSubscribe('device-list', 'dev-1', ['session:never'])).toEqual([]);
    expect(registry.snapshot()).toEqual([
      { deviceId: 'dev-1', openLink: false, topics: ['sessions'] },
    ]);
  });

  it('tracks remote topic acknowledgements separately from local intent', () => {
    const acked = new Map();

    expect(topicsMissingRemoteAck(acked, 'dev-1', ['sessions', 'sessions'])).toEqual(['sessions']);

    markRemoteTopicsSubscribed(acked, 'dev-1', ['sessions']);
    expect(topicsMissingRemoteAck(acked, 'dev-1', ['sessions', 'session:s1'])).toEqual(['session:s1']);

    markRemoteTopicsUnsubscribed(acked, 'dev-1', ['sessions']);
    expect(topicsMissingRemoteAck(acked, 'dev-1', ['sessions'])).toEqual(['sessions']);
  });

  it('does not keep a remote ack when the local owner left before subscribe resolves', () => {
    const acked = new Map();
    const registry = new DeviceLinkTopicRegistry();

    registry.trackSubscribe('session:s1', 'dev-1', ['sessions', 'session:s1']);
    registry.untrackSubscribe('session:s1', 'dev-1', ['sessions']);

    expect(markHeldRemoteTopicsSubscribed(acked, registry, 'dev-1', ['sessions', 'session:s1'])).toEqual([
      'session:s1',
    ]);
    expect(topicsMissingRemoteAck(acked, 'dev-1', ['sessions', 'session:s1'])).toEqual(['sessions']);
  });

  it('builds an open-only recovery plan when ACK reset outlives durable owners', () => {
    expect(resolvePeerRecoveryPlan('dev-1', null, false)).toBeNull();
    expect(resolvePeerRecoveryPlan('dev-1', null, true)).toEqual({
      deviceId: 'dev-1',
      openLink: true,
      topics: [],
    });
    expect(resolvePeerRecoveryPlan(
      'dev-1',
      { deviceId: 'dev-1', openLink: false, topics: ['sessions'] },
      true,
    )).toEqual({
      deviceId: 'dev-1',
      openLink: true,
      topics: ['sessions'],
    });
  });
});
