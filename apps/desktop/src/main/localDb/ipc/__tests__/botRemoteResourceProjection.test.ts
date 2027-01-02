import { describe, expect, it } from 'vitest';
import { companionHomes } from '../../../companion-cloud/homes.js';

import {
  botRemoteCollectionItemFromSource,
  visibleBotRemoteResourceSources,
} from '../botRemoteResourceProjection.js';

const source = {
  id: 'bot-1',
  name: 'Sora',
  description: 'Product designer',
  avatar: 'cindy://avatar/preset/whitecat',
  avatarColor: 'teal',
  status: 'active',
  canonicalSessionId: 'session-1',
  lastMessagePreview: 'The mobile flow is ready.',
  lastMessageAt: 1_725_000_000_000,
  lastMessageRole: 'assistant' as const,
  needsAttention: false,
  hiddenAt: null,
  pinnedAt: null,
  activityAt: 1_725_000_000_100,
  currentVersion: 3,
  updatedAt: 1_725_000_000_100,
};

describe('bot remote resource projection', () => {
  it('projects a cloud image avatar without changing its URL for desktop consumers', () => {
    const avatar = 'https://avatars.example.invalid/cloud.png';
    expect(botRemoteCollectionItemFromSource({ ...source, avatar }).display.avatar).toMatchObject({
      kind: 'image', value: avatar, fallbackText: 'S',
    });
  });

  it('projects user-facing primitives and a standard session link', () => {
    expect(botRemoteCollectionItemFromSource(source)).toMatchObject({
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
      display: {
        title: 'Sora',
        subtitle: 'Product designer',
        preview: 'The mobile flow is ready.',
        previewRole: 'assistant',
        timestamp: 1_725_000_000_100,
        avatar: {
          kind: 'asset',
          value: 'cindy://avatar/preset/whitecat',
          fallbackText: 'S',
        },
        status: { tone: 'positive' },
      },
      links: [{
        rel: 'conversation',
        target: { kind: 'session', sessionId: 'session-1' },
      }],
    });
  });

  it('carries main and topic counts separately without touching the main chat fields', () => {
    const main = { ...source, lastReplyAt: 1_725_000_000_000, lastReadAt: 1_724_000_000_000, unreadCount: 2 };
    const before = botRemoteCollectionItemFromSource({ ...main, topicUnreadCount: 0, topicPreview: null, topicTimestamp: null });
    const after = botRemoteCollectionItemFromSource({ ...main, topicUnreadCount: 3, topicPreview: 'Topic reply', topicTimestamp: 1_726_000_000_000 });
    expect(before.display).toMatchObject({ unreadCount: 2, topicUnreadCount: 0 });
    expect(before.display).not.toHaveProperty('topicPreview');
    expect(before.display).not.toHaveProperty('topicTimestamp');
    expect(after.display).toEqual({ ...before.display, topicUnreadCount: 3, topicPreview: 'Topic reply', topicTimestamp: 1_726_000_000_000 });
    expect(after.display).toMatchObject({ preview: 'The mobile flow is ready.', timestamp: 1_725_000_000_100,
      lastReplyAt: 1_725_000_000_000, lastReadAt: 1_724_000_000_000 });
    const revisions = [before, after,
      botRemoteCollectionItemFromSource({ ...main, topicUnreadCount: 3, topicPreview: 'Edited', topicTimestamp: 1_726_000_000_000 }),
      botRemoteCollectionItemFromSource({ ...main, topicUnreadCount: 3, topicPreview: 'Topic reply', topicTimestamp: 1_726_000_000_001 }),
      botRemoteCollectionItemFromSource({ ...main, unreadCount: 1, topicUnreadCount: 0 })].map(item => item.revision);
    expect(new Set(revisions).size).toBe(5);
    expect(botRemoteCollectionItemFromSource(source).display).not.toHaveProperty('topicUnreadCount');
  });

  it('links the open tasks a teammate looks after and revises the row when they change', () => {
    const before = botRemoteCollectionItemFromSource(source);
    const after = botRemoteCollectionItemFromSource({ ...source, followingSessionIds: ['task-a', 'task-b'] });
    expect(after.links).toEqual([
      { rel: 'conversation', target: { kind: 'session', sessionId: 'session-1' } },
      { rel: 'following', target: { kind: 'session', sessionId: 'task-a' } },
      { rel: 'following', target: { kind: 'session', sessionId: 'task-b' } },
    ]);
    expect(after.revision).not.toBe(before.revision);
  });

  it('projects pending choices across devices independently of turn completion', () => {
    const closed = botRemoteCollectionItemFromSource(source);
    const pending = botRemoteCollectionItemFromSource({ ...source, hasPendingChoice: true });
    expect(pending.display.teammateActivity).toEqual({ ...closed.display.teammateActivity, hasPendingChoice: true });
    expect(pending.revision).not.toBe(closed.revision);
    expect(closed.display.teammateActivity).not.toHaveProperty('hasPendingChoice');
  });

  it('carries the conversation snooze and revises the row when it changes', () => {
    const before = botRemoteCollectionItemFromSource(source);
    const inboxSnooze = { snoozedUntil: '2026-11-21T01:00:00.000Z', snoozedAt: '2026-11-20T01:00:00.000Z', userSendAt: null };
    const snoozed = botRemoteCollectionItemFromSource({ ...source, inboxSnooze });
    expect(before.display).not.toHaveProperty('inboxSnooze');
    expect(snoozed.display.inboxSnooze).toEqual(inboxSnooze);
    expect(snoozed.revision).not.toBe(before.revision);
    expect(botRemoteCollectionItemFromSource({ ...source, inboxSnooze: { ...inboxSnooze, userSendAt: '2026-11-20T02:00:00.000Z' } }).revision)
      .not.toBe(snoozed.revision);
  });

  it('uses generic attention presentation without exposing Bot internals', () => {
    const projected = botRemoteCollectionItemFromSource({
      ...source,
      needsAttention: true,
    });
    expect(projected.display.status).toMatchObject({ tone: 'warning' });
    expect(projected.display.badges).toHaveLength(1);
    expect(projected).not.toHaveProperty('identitySource');
    expect(projected).not.toHaveProperty('capabilities');
    expect(projected).not.toHaveProperty('homeDir');
    expect(projected).not.toHaveProperty('lastMessageRole');
  });

  it('keeps a resource discoverable while its replaceable canonical task is absent', () => {
    expect(botRemoteCollectionItemFromSource({
      ...source,
      canonicalSessionId: undefined,
    }).links).toEqual([]);
  });

  it('keeps managed artwork portable without rendering its address as emoji text', () => {
    const avatar = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    expect(botRemoteCollectionItemFromSource({ ...source, avatar }).display.avatar).toMatchObject({
      kind: 'media',
      value: avatar,
      fallbackText: 'S',
    });
  });

  it('hides desktop-hidden rows and keeps pinned order by pinnedAt then activity order', () => {
    const ordered = visibleBotRemoteResourceSources([
      { ...source, id: 'recent', activityAt: 90 },
      { ...source, id: 'hidden', hiddenAt: 1, activityAt: 100 },
      { ...source, id: 'pinned-first', pinnedAt: 500, activityAt: 200 },
      { ...source, id: 'pinned-latest', pinnedAt: 900, activityAt: 10 },
      { ...source, id: 'old', activityAt: 20 },
    ]);

    expect(ordered.map((item) => item.id)).toEqual(['pinned-latest', 'pinned-first', 'recent', 'old']);
  });

  it('projects pinned capability and pinnedAt timestamp and revises the row when pin changes', () => {
    const unpinned = botRemoteCollectionItemFromSource(source);
    const pinned = botRemoteCollectionItemFromSource({ ...source, pinnedAt: 1_725_000_005_000 });
    expect(unpinned.display.pinned).toBe(false);
    expect(unpinned.display).not.toHaveProperty('pinnedAt');
    expect(pinned.display.pinned).toBe(true);
    expect(pinned.display.pinnedAt).toBe(1_725_000_005_000);
    expect(pinned.revision).not.toBe(unpinned.revision);
  });

  it('does not list a demoted copy whose main computer is another device', () => {
    companionHomes.update({ enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: ['moved'],
      actors: [{ id: 'actor', externalId: 'moved', name: 'Moved', avatar: null, homeDeviceId: 'laptop' }] });
    try {
      const visible = visibleBotRemoteResourceSources([{ ...source, id: 'moved' }, { ...source, id: 'here' }]);
      expect(visible.map((item) => item.id)).toEqual(['here']);
    } finally {
      companionHomes.reset();
    }
  });
});
