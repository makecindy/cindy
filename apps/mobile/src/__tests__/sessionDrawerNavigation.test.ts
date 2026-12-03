import { describe, expect, it, vi } from 'vitest';
import { sessionSwipeReturnsToSource, pushSessionDrillDown, switchDrawerSessionInPlace } from '@/session/sessionDrawerNavigation';
import {
  collectVisibleHomeSessionItems,
  pickNextSessionAfterRemoval,
} from '@/session/sessionRemovalNavigation';
import type { HomeSection } from '@/session/homeSections';
import type { RemoteSessionListItem } from '@/session/sessionList';
import type { RemoteSession } from '@/session/types';

describe('wide session drawer navigation', () => {
  it('switches the current route in place with only the target session identity', () => {
    const replaceParams = vi.fn();

    switchDrawerSessionInPlace(
      { replaceParams },
      {
        deviceId: 'device-b',
        deviceName: 'Desktop B',
        sessionId: 'session-b',
      },
    );

    expect(replaceParams).toHaveBeenCalledOnce();
    expect(replaceParams).toHaveBeenCalledWith({
      deviceId: 'device-b',
      deviceName: 'Desktop B',
      sessionId: 'session-b',
      sessionEntry: 'taskList',
    });
  });

  it('keeps companion history identity and the matched message when opening a search result', () => {
    const replaceParams = vi.fn();
    const target = {
      deviceId: 'device-b',
      deviceName: 'Desktop B',
      sessionId: 'old-chat',
      focusClientId: 'matched-message',
      resourceCollectionId: 'teammates',
      resourceKind: 'bot',
      resourceId: 'companion-b',
      resourceHistorySessionId: 'old-chat',
    };

    switchDrawerSessionInPlace({ replaceParams }, target);

    expect(replaceParams).toHaveBeenCalledWith({ ...target, sessionEntry: 'taskList' });
  });
});

it('preserves sidebar presentation while replacing every old conversation parameter', () => {
  const replaceParams = vi.fn();
  switchDrawerSessionInPlace({ replaceParams }, { deviceId: 'mac', deviceName: 'Mac', sessionId: 'next', taskListEntry: 'sidebar' });
  expect(replaceParams).toHaveBeenCalledExactlyOnceWith({ deviceId: 'mac', deviceName: 'Mac', sessionId: 'next', taskListEntry: 'sidebar', sessionEntry: 'taskList' });
});

// Unit, #11621: every task drill-down must keep its source in the stack, even
// when the destination already exists. The prior fix only marked message links.
it('pushes drill-down destinations with return ownership and preserves the message anchor', () => {
  const push = vi.fn();
  pushSessionDrillDown({ push }, {
    deviceId: 'pc', deviceName: 'Mac', sessionId: 'origin',
    focusClientId: 'message-1', focusRequestKey: 'request-1',
  });
  const [href, options] = push.mock.calls[0];
  expect(href.params).toEqual({
    deviceId: 'pc', deviceName: 'Mac', sessionId: 'origin',
    focusClientId: 'message-1', focusRequestKey: 'request-1', sessionEntry: 'drillDown',
  });
  expect(options.dangerouslySingular('sessions/[sessionId]', href.params)).toBeUndefined();
});

// Unit, #11621: resource cards and companion cards pushed unmarked task routes.
// Read the real predecessor, including for a retained background route, and
// verify that selecting another task from its drawer resets swipe ownership.
it.each(['sessions/[sessionId]', 'companions/groups/[groupId]', 'resources/[collectionId]/[resourceId]'])(
  'returns to an unmarked source %s and restores list swiping after list selection', name => {
    const state = { routes: [
      { key: 'home', name: 'devices/index' },
      { key: 'source', name },
      { key: 'child', name: 'sessions/[sessionId]' },
    ] };
    expect(sessionSwipeReturnsToSource(state, 'child')).toBe(true);
    const replaceParams = vi.fn();
    switchDrawerSessionInPlace({ replaceParams }, { deviceId: 'pc', deviceName: 'Mac', sessionId: 'other' });
    state.routes[2] = { ...state.routes[2], params: replaceParams.mock.calls[0][0] } as typeof state.routes[2];
    expect(sessionSwipeReturnsToSource(state, 'child')).toBe(false);
  },
);
it.each(['index', 'devices/index', 'devices/[deviceId]'])('opens the list after entering from %s', name => {
  const state = { routes: [{ key: 'home', name }, { key: 'task', name: 'sessions/[sessionId]' }] };
  expect(sessionSwipeReturnsToSource(state, 'task')).toBe(false);
  expect(sessionSwipeReturnsToSource(state, 'home')).toBe(false);
});

it('keeps legacy history normalization separate from selecting a task from the list', () => {
  const replaceParams = vi.fn();
  switchDrawerSessionInPlace({ replaceParams }, { deviceId: 'pc', deviceName: 'Mac', sessionId: 'history' }, false);
  expect(sessionSwipeReturnsToSource({ routes: [
    { key: 'source', name: 'sessions/[sessionId]' },
    { key: 'history', name: 'sessions/[sessionId]', params: replaceParams.mock.calls[0][0] },
  ] }, 'history')).toBe(true);
});

// Unit regression: dual-pane archive/complete must advance to the next visible
// task in sidebar display order (mirroring desktop pickSessionIdAfterRemoval /
// advanceInbox) instead of returning to Home.
describe('dual-pane session removal navigation', () => {
  const makeItem = (
    id: string,
    overrides: Partial<RemoteSession> = {},
    extra: Partial<RemoteSessionListItem> = {},
  ): RemoteSessionListItem => ({
    session: {
      id,
      status: 'active',
      deviceLinkDeviceId: 'mac',
      canonicalDeviceId: 'mac',
      ...overrides,
    } as RemoteSession,
    title: id,
    lastActivityAt: '2026-12-01T00:00:00Z',
    pendingInteractionCount: 0,
    ...extra,
  } as RemoteSessionListItem);

  const sessionRow = (item: RemoteSessionListItem, source: 'chat' | 'pinned' | 'project' | 'search' = 'chat') => ({
    key: `${source}:${item.session.id}`,
    kind: 'session' as const,
    item,
    source,
  });

  it.each([
    { name: 'moves to next task after removed anchor', ids: ['a', 'b', 'c'], live: ['a', 'c'], anchor: 'b', expected: 'c' },
    { name: 'moves to second task when removing the first', ids: ['a', 'b', 'c'], live: ['b', 'c'], anchor: 'a', expected: 'b' },
    { name: 'falls back to preceding task when removing the last', ids: ['a', 'b', 'c'], live: ['a', 'b'], anchor: 'c', expected: 'b' },
    { name: 'skips siblings removed during confirmation', ids: ['a', 'b', 'c', 'd'], live: ['a', 'd'], anchor: 'b', expected: 'd' },
    { name: 'advances to a newly revealed task past the previous preview limit', ids: ['a', 'b'], live: ['a', 'revealed'], anchor: 'b', expected: 'revealed' },
    { name: 'selects a newly revealed task before the next section', ids: ['a', 'b', 'other'], live: ['a', 'revealed', 'other'], anchor: 'b', expected: 'revealed' },
    { name: 'works even before the removed anchor disappears from live store', ids: ['a', 'b', 'c'], live: ['a', 'b', 'c'], anchor: 'b', expected: 'c' },
    { name: 'falls back to first visible task when anchor was not visible', ids: ['a', 'b'], live: ['a', 'b'], anchor: 'hidden', expected: 'a' },
    { name: 'returns null when no other task remains', ids: ['a'], live: [], anchor: 'a', expected: null },
  ])('$name', ({ ids, live, anchor, expected }) => {
    const before = { inboxPendingItems: [], visibleItems: ids.map((id) => makeItem(id)) };
    const after = { inboxPendingItems: [], visibleItems: live.map((id) => makeItem(id)) };
    const next = pickNextSessionAfterRemoval(before, after, { sessionId: anchor });
    expect(next?.session.id ?? null).toBe(expected);
  });

  it('stays in Inbox Pending first (including pinned duplicates) and never jumps into inbox-archived', () => {
    const p1 = makeItem('p1', { pinnedAt: '2026-12-01T00:00:00Z' });
    const p2 = makeItem('p2', { pinnedAt: '2026-12-01T00:00:00Z' });
    const a = makeItem('a');
    const b = makeItem('b');
    const done = makeItem('done', { status: 'archived' });
    const sections: HomeSection[] = [
      { key: 'pinned', title: 'Pinned', data: [sessionRow(p1, 'pinned'), sessionRow(p2, 'pinned')] },
      { key: 'inbox-inbox', title: 'Pending', data: [sessionRow(a), sessionRow(p1), sessionRow(b)] },
      { key: 'inbox-archived', title: 'Done', data: [sessionRow(done)] },
    ];
    const before = collectVisibleHomeSessionItems({ sections, projectPreviewLimit: 5 });
    // Completing pinned p1 inside Inbox Pending must move to b (its Inbox neighbor), not p2.
    const nextFromInbox = pickNextSessionAfterRemoval(before, before, { sessionId: 'p1' }, { preferInboxPending: true });
    expect(nextFromInbox?.session.id).toBe('b');

    // When Inbox Pending becomes empty, fall back to visible non-archived tasks, never inbox-archived.
    const clearedSections: HomeSection[] = [
      { key: 'pinned', title: 'Pinned', data: [sessionRow(p1, 'pinned')] },
      { key: 'inbox-inbox', title: 'Pending', data: [] },
      { key: 'inbox-archived', title: 'Done', data: [sessionRow(done)] },
    ];
    const beforeLastPending = collectVisibleHomeSessionItems({
      sections: [
        { key: 'pinned', title: 'Pinned', data: [sessionRow(p1, 'pinned')] },
        { key: 'inbox-inbox', title: 'Pending', data: [sessionRow(a)] },
        { key: 'inbox-archived', title: 'Done', data: [sessionRow(done)] },
      ],
      projectPreviewLimit: 5,
    });
    const afterLastPending = collectVisibleHomeSessionItems({ sections: clearedSections, projectPreviewLimit: 5 });
    expect(pickNextSessionAfterRemoval(beforeLastPending, afterLastPending, { sessionId: 'a' }, { preferInboxPending: true })?.session.id).toBe('p1');

    // When only inbox-archived rows remain, return null so we do not open an archived task.
    const onlyArchived = collectVisibleHomeSessionItems({
      sections: [
        { key: 'inbox-inbox', title: 'Pending', data: [] },
        { key: 'inbox-archived', title: 'Done', data: [sessionRow(done)] },
      ],
      projectPreviewLimit: 5,
    });
    expect(pickNextSessionAfterRemoval(
      { inboxPendingItems: [a], visibleItems: [a] },
      onlyArchived,
      { sessionId: 'a' },
      { preferInboxPending: true },
    )).toBeNull();
  });

  it('respects collapsed projects, preview limits, expanded automation runs, and device-scoped plugin pages', () => {
    const oldActivity = { lastActivityAt: '2026-01-01T00:00:00Z' };
    const collapsedChild = makeItem('collapsed-1', {}, oldActivity);
    const p1 = makeItem('p-1', {}, oldActivity);
    const p2 = makeItem('p-2', {}, oldActivity);
    const p3 = makeItem('p-3', {}, oldActivity);
    const autoRun1 = makeItem('auto-1');
    const autoRun2 = makeItem('auto-2');
    const autoGroup = makeItem('auto-1', {}, {
      automationGroup: {
        key: 'sched:1',
        baseKey: 'sched:1',
        title: 'Daily',
        sessionCount: 2,
        primarySessionId: 'auto-1',
        items: [autoRun1, autoRun2],
        children: [autoRun1, autoRun2],
        sessionIds: ['auto-1', 'auto-2'],
      } as unknown as RemoteSessionListItem['automationGroup'],
    });
    const pageA = makeItem('page', { source: 'plugin-page', deviceLinkDeviceId: 'mac-a', canonicalDeviceId: 'mac-a' });
    const pageB = makeItem('page', { source: 'plugin-page', deviceLinkDeviceId: 'mac-b', canonicalDeviceId: 'mac-b' });
    const sections: HomeSection[] = [
      {
        key: 'main',
        title: null,
        data: [
          { key: 'proj:collapsed', kind: 'project', project: { key: 'proj:collapsed', title: 'Hidden', sessions: [collapsedChild], sessionCount: 1 } as never },
          { key: 'proj:open', kind: 'project', project: { key: 'proj:open', title: 'Open', sessions: [p1, p2, p3], sessionCount: 3 } as never },
          sessionRow(autoGroup),
          sessionRow(pageA),
          sessionRow(pageB),
        ],
      },
    ];
    const snapshot = collectVisibleHomeSessionItems({
      sections,
      collapsedProjectKeys: ['proj:collapsed'],
      expandedAutomationGroups: ['sched:1'],
      projectPreviewLimit: 2,
    });
    // p3 is hidden behind previewLimit=2, collapsed-1 is inside a collapsed folder,
    // autoGroup is expanded into [auto-1, auto-2], and pageA/pageB stay distinct by device.
    expect(snapshot.visibleItems.map((item) => `${item.session.deviceLinkDeviceId}:${item.session.id}`)).toEqual([
      'mac:p-1',
      'mac:p-2',
      'mac:auto-1',
      'mac:auto-2',
      'mac-a:page',
      'mac-b:page',
    ]);
    const nextPage = pickNextSessionAfterRemoval(snapshot, snapshot, {
      sessionId: 'page',
      deviceId: 'mac-a',
      source: 'plugin-page',
    });
    expect(nextPage?.session.deviceLinkDeviceId).toBe('mac-b');
  });
});
