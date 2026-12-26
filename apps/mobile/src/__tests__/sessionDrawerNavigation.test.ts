import { describe, expect, it, vi } from 'vitest';
import { StackRouter } from 'expo-router/build/react-navigation/routers/StackRouter';
import { reduceStack, stackState } from './navigationFixture';
import {
  createdSessionNavigationState,
  createdSessionRouteParams,
  pushSessionDrillDown,
  releaseCreatedSessionEditorState,
  replaceCreatedSessionRoute,
  sessionReturnsToTaskList,
  sessionSwipeReturnsToSource,
  stackBackMatchesTaskListReturn,
  switchDrawerSessionInPlace,
  switchSideChatInPlace,
} from '@/session/sessionDrawerNavigation';
import {
  collectVisibleHomeSessionItems,
  pickNextSessionAfterRemoval,
} from '@/session/sessionRemovalNavigation';
import { drawerConversationTarget, existingDrawerConversationState } from '@/session/taskListNavigationPolicy';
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

  it('preserves the offline watch when accepting and switching to a cached companion', () => {
    const params = { deviceId: 'mac', deviceName: 'Mac', sessionId: 'cached',
      taskListEntry: 'sidebar' as const, resourceId: 'bot', resourceKind: 'bot', offlineWatchGeneration: '7' };
    const href = { pathname: '/sessions/[sessionId]' as const, params };
    const target = drawerConversationTarget(href);
    expect(target).toEqual(params);

    const replaceParams = vi.fn();
    switchDrawerSessionInPlace({ replaceParams }, target!);
    expect(replaceParams).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...params, sessionEntry: 'taskList' }));

    const router = StackRouter({ initialRouteName: 'sessions/[sessionId]' });
    const options = { routeNames: ['sessions/[sessionId]'], routeParamList: {}, routeGetIdList: {}, routeKeyChanges: [] };
    const state = reduceStack(router, stackState(options), { type: 'SET_PARAMS', payload: { params: { sessionId: 'cached', deviceId: 'mac' } } }, options);
    expect(existingDrawerConversationState(state, href)?.routes[0]?.params).toEqual(params);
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

it('treats sidebar task entries pushed over a group chat as task-list peers instead of group drill-downs', () => {
  const state = { routes: [
    { key: 'home', name: 'index' },
    { key: 'group', name: 'companions/groups/[groupId]', params: { groupId: 'g1' } },
    { key: 'task', name: 'sessions/[sessionId]', params: { sessionId: 's1', deviceId: 'mac', taskListEntry: 'sidebar' } },
  ] };
  expect(sessionSwipeReturnsToSource(state, 'task')).toBe(false);
  expect(sessionReturnsToTaskList(state.routes[2].params, false, false)).toBe(true);
  expect(sessionReturnsToTaskList({ sessionEntry: 'taskList' }, false, false)).toBe(true);
  expect(sessionReturnsToTaskList({}, true, false)).toBe(true);
  expect(sessionReturnsToTaskList({}, true, true)).toBe(false);
  expect(sessionReturnsToTaskList({ sessionEntry: 'drillDown', taskListEntry: 'sidebar' }, true, false)).toBe(false);
  expect(sessionReturnsToTaskList({}, false, false)).toBe(false);
  expect(stackBackMatchesTaskListReturn({ routes: [{ key: 'home', name: 'index' }, { key: 'group', name: 'companions/groups/[groupId]' }] }, 'group')).toBe(true);
  expect(stackBackMatchesTaskListReturn(state, 'task')).toBe(false);
  expect(stackBackMatchesTaskListReturn({ routes: [{ key: 'cold', name: 'companions/groups/[groupId]' }] }, 'cold')).toBe(false);
});

it('collapses stacked group and cloud peer routes when creating a new session from a group chat', () => {
  const dispatch = vi.fn();
  const replace = vi.fn();
  const state = {
    type: 'stack',
    key: 'stack-group-new',
    index: 3,
    routes: [
      { key: 'home', name: 'index' },
      { key: 'task-1', name: 'sessions/[sessionId]', params: { sessionId: 's1' } },
      { key: 'group-1', name: 'companions/groups/[groupId]', params: { groupId: 'g1' } },
      { key: 'new-1', name: 'sessions/new', params: { deviceId: 'mac' } },
    ],
  };
  replaceCreatedSessionRoute(
    { getState: () => state, dispatch },
    { replace },
    { sessionId: 's-new', deviceId: 'mac', deviceName: 'Mac' },
  );
  expect(replace).not.toHaveBeenCalled();
  expect(dispatch).toHaveBeenCalledOnce();
  const payload = dispatch.mock.calls[0][0].payload as { index: number; routes: Array<{ key: string; name: string; params?: object }> };
  expect(payload.index).toBe(1);
  expect(payload.routes.map(route => route.name)).toEqual(['index', 'sessions/[sessionId]']);
  expect(payload.routes[1].params).toEqual({
    sessionId: 's-new',
    deviceId: 'mac',
    deviceName: 'Mac',
    sessionEntry: 'taskList',
  });
  expect(sessionSwipeReturnsToSource(payload, payload.routes[1].key)).toBe(false);
});

it('does not collapse a group thread route underneath a newly created session', () => {
  const dispatch = vi.fn();
  const replace = vi.fn();
  const state = {
    type: 'stack',
    index: 2,
    routes: [
      { key: 'home', name: 'index' },
      { key: 'thread-1', name: 'companions/groups/[groupId]', params: { groupId: 'g1', threadRootId: 'm1' } },
      { key: 'new-1', name: 'sessions/new', params: { deviceId: 'mac' } },
    ],
  };
  replaceCreatedSessionRoute(
    { getState: () => state, dispatch },
    { replace },
    { sessionId: 's-new', deviceId: 'mac', deviceName: 'Mac' },
  );
  expect(dispatch).not.toHaveBeenCalled();
  expect(replace).toHaveBeenCalledWith({
    pathname: '/sessions/[sessionId]',
    params: { sessionId: 's-new', deviceId: 'mac', deviceName: 'Mac' },
  });
});

it('keeps legacy history normalization separate from selecting a task from the list', () => {
  const replaceParams = vi.fn();
  switchDrawerSessionInPlace({ replaceParams }, { deviceId: 'pc', deviceName: 'Mac', sessionId: 'history' }, false);
  expect(sessionSwipeReturnsToSource({ routes: [
    { key: 'source', name: 'sessions/[sessionId]' },
    { key: 'history', name: 'sessions/[sessionId]', params: replaceParams.mock.calls[0][0] },
  ] }, 'history')).toBe(true);
});

it.each([
  [{ sessionEntry: 'drillDown' }, false],
  [{ sessionEntry: 'taskList' }, true],
  [{ taskListEntry: 'sidebar' }, true],
  [{}, false],
])('switches between side chats without adding a level or changing where back leads: %j', (current, returnsToList) => {
  const replaceParams = vi.fn();
  switchSideChatInPlace({ replaceParams }, { ...current, focusClientId: 'old-message' } as typeof current, {
    deviceId: 'pc', deviceName: 'Mac', sessionId: 'second', focusComposerRequestKey: 'second',
  });
  const next = replaceParams.mock.calls[0][0];
  expect(next).toEqual({ ...current, deviceId: 'pc', deviceName: 'Mac', sessionId: 'second', focusComposerRequestKey: 'second' });
  expect(sessionReturnsToTaskList(next, false, false)).toBe(returnsToList);
  expect(sessionSwipeReturnsToSource({ routes: [
    { key: 'main', name: 'sessions/[sessionId]' }, { key: 'side', name: 'sessions/[sessionId]', params: next },
  ] }, 'side')).toBe(!returnsToList);
});

describe('new session handoff stack collapsing', () => {
  it('collapses stacked task routes when a new task is created from a task or drawer and keeps list swipe enabled', () => {
    const dispatch = vi.fn();
    const replace = vi.fn();
    const state = {
      type: 'stack',
      key: 'stack-1',
      index: 3,
      routes: [
        { key: 'home', name: 'index' },
        { key: 'task-1', name: 'sessions/[sessionId]', params: { sessionId: 's1' } },
        { key: 'task-2', name: 'sessions/[sessionId]', params: { sessionId: 's2' } },
        { key: 'new-1', name: 'sessions/new', params: { deviceId: 'mac' } },
      ],
    };
    replaceCreatedSessionRoute(
      { getState: () => state, dispatch },
      { replace },
      { sessionId: 's3', deviceId: 'mac', deviceName: 'Mac' },
    );
    expect(replace).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledOnce();
    const payload = dispatch.mock.calls[0][0].payload as { index: number; routes: Array<{ key: string; name: string; params?: object }> };
    expect(payload.index).toBe(1);
    expect(payload.routes.map((route) => route.name)).toEqual(['index', 'sessions/[sessionId]']);
    expect(payload.routes[1].params).toEqual({
      sessionId: 's3',
      deviceId: 'mac',
      deviceName: 'Mac',
      sessionEntry: 'taskList',
    });
    expect(sessionSwipeReturnsToSource(payload, payload.routes[1].key)).toBe(false);
  });

  it('replaces directly with taskList entry when opened from Home without stacked task routes', () => {
    const dispatch = vi.fn();
    const replace = vi.fn();
    const state = {
      type: 'stack',
      index: 1,
      routes: [
        { key: 'home', name: 'index' },
        { key: 'new-1', name: 'sessions/new', params: { deviceId: 'mac' } },
      ],
    };
    replaceCreatedSessionRoute(
      { getState: () => state, dispatch },
      { replace },
      { sessionId: 's3', deviceId: 'mac', deviceName: 'Mac' },
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledWith({
      pathname: '/sessions/[sessionId]',
      params: { sessionId: 's3', deviceId: 'mac', deviceName: 'Mac', sessionEntry: 'taskList' },
    });
  });

  it('returns a newly created project task to the project in both creation handoffs', () => {
    const state = {
      type: 'stack',
      index: 2,
      routes: [
        { key: 'home', name: 'index' },
        { key: 'project', name: 'devices/[deviceId]', params: { deviceId: 'mac', workingDir: '/project' } },
        { key: 'editor', name: 'sessions/new', params: { deviceId: 'mac', workingDir: '/project' } },
      ],
    };
    const destination = { sessionId: 'created', deviceId: 'mac', deviceName: 'Mac' };
    const replace = vi.fn();
    const dispatch = vi.fn();
    replaceCreatedSessionRoute({ getState: () => state, dispatch }, { replace }, destination);
    expect(dispatch).not.toHaveBeenCalled();
    const params = { ...destination, sessionEntry: 'drillDown' };
    expect(replace).toHaveBeenCalledExactlyOnceWith({ pathname: '/sessions/[sessionId]', params });
    expect(sessionReturnsToTaskList(params, false, false)).toBe(false);

    const attachmentParams = createdSessionRouteParams(state, destination);
    expect(attachmentParams).toEqual(params);
    const released = releaseCreatedSessionEditorState({
      ...state,
      index: 3,
      routes: [...state.routes, { key: 'created', name: 'sessions/[sessionId]', params: attachmentParams }],
    }, 'editor');
    expect(released?.routes.map(route => route.key)).toEqual(['home', 'project', 'created']);
  });

  it('keeps the diagnostic source through handoff, failure and retry', () => {
    const dispatch = vi.fn();
    const replace = vi.fn();
    const state = {
      type: 'stack',
      index: 2,
      routes: [
        { key: 'home', name: 'index' },
        { key: 'task-1', name: 'sessions/[sessionId]', params: { sessionId: 's1' } },
        { key: 'new-1', name: 'sessions/new', params: { deviceId: 'mac', sessionEntry: 'drillDown' } },
      ],
    };
    const destination = { sessionId: 'diag', deviceId: 'mac', deviceName: 'Mac' };
    expect(createdSessionNavigationState(state, destination)).toBeNull();
    expect(createdSessionRouteParams(state, destination)).toEqual({ ...destination, sessionEntry: 'drillDown' });
    replaceCreatedSessionRoute(
      { getState: () => state, dispatch },
      { replace },
      destination,
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledWith({
      pathname: '/sessions/[sessionId]',
      params: { ...destination, sessionEntry: 'drillDown' },
    });
    const { sessionEntry } = replace.mock.calls[0][0].params;
    const retryState = {
      ...state,
      routes: [
        ...state.routes.slice(0, -1),
        { key: 'retry', name: 'sessions/new', params: { recoverySessionId: 'diag', sessionEntry } },
      ],
    };
    replaceCreatedSessionRoute({ getState: () => retryState, dispatch }, { replace }, destination);
    expect(dispatch).not.toHaveBeenCalled();
    expect(replace).toHaveBeenLastCalledWith({
      pathname: '/sessions/[sessionId]', params: { ...destination, sessionEntry: 'drillDown' },
    });
  });

  it('preserves swipe-back to non-home sources like PluginsScreen without stamping taskList entry', () => {
    const dispatch = vi.fn();
    const replace = vi.fn();
    const state = {
      type: 'stack',
      index: 2,
      routes: [
        { key: 'home', name: 'index' },
        { key: 'plugins', name: 'plugins/index' },
        { key: 'new-1', name: 'sessions/new', params: { deviceId: 'mac' } },
      ],
    };
    replaceCreatedSessionRoute(
      { getState: () => state, dispatch },
      { replace },
      { sessionId: 'plugin-task', deviceId: 'mac', deviceName: 'Mac' },
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledWith({
      pathname: '/sessions/[sessionId]',
      params: { sessionId: 'plugin-task', deviceId: 'mac', deviceName: 'Mac' },
    });
    expect(sessionSwipeReturnsToSource({
      routes: [
        { key: 'home', name: 'index' },
        { key: 'plugins', name: 'plugins/index' },
        { key: 'created', name: 'sessions/[sessionId]', params: { sessionId: 'plugin-task' } },
      ],
    }, 'created')).toBe(true);
  });

  it('collapses stacked task routes from Plugins without redirecting swipe-back to the task list', () => {
    const dispatch = vi.fn();
    const replace = vi.fn();
    const state = {
      type: 'stack',
      index: 4,
      routes: [
        { key: 'home', name: 'index' },
        { key: 'plugins', name: 'plugins/index' },
        { key: 'task-1', name: 'sessions/[sessionId]' },
        { key: 'task-2', name: 'sessions/[sessionId]' },
        { key: 'editor', name: 'sessions/new' },
      ],
    };
    const destination = { sessionId: 'plugin-task', deviceId: 'mac', deviceName: 'Mac' };
    replaceCreatedSessionRoute({ getState: () => state, dispatch }, { replace }, destination);
    expect(replace).not.toHaveBeenCalled();
    const payload = dispatch.mock.calls[0][0].payload as NonNullable<ReturnType<typeof createdSessionNavigationState>>;
    expect(payload.routes.map(route => route.name)).toEqual(['index', 'plugins/index', 'sessions/[sessionId]']);
    expect(payload.routes[2]?.params).toEqual(destination);
    expect(sessionSwipeReturnsToSource(payload, payload.routes[2]!.key)).toBe(true);

    const attachmentParams = createdSessionRouteParams(state, destination);
    expect(attachmentParams).toEqual(destination);
    const released = releaseCreatedSessionEditorState({
      ...state,
      index: 5,
      routes: [...state.routes, { key: 'created', name: 'sessions/[sessionId]', params: attachmentParams }],
    }, 'editor');
    expect(released?.routes.map(route => route.key)).toEqual(['home', 'plugins', 'created']);
    expect(sessionSwipeReturnsToSource(released!, 'created')).toBe(true);
  });

  it('collapses stacked task routes on attachment-in-flight editor release and satisfies StackRouter RESET', () => {
    const stack = StackRouter({});
    const options = {
      routeNames: ['index', 'sessions/[sessionId]', 'sessions/new'],
      routeParamList: {},
      routeGetIdList: {},
    };
    const initial = {
      stale: false as const,
      type: 'stack' as const,
      key: 'stack-root',
      routeKeySeq: 4,
      routeNames: options.routeNames,
      index: 3,
      routes: [
        { key: 'home', name: 'index' },
        { key: 'task-1', name: 'sessions/[sessionId]', params: { sessionId: 's1' } },
        { key: 'new-1', name: 'sessions/new', params: { deviceId: 'mac' } },
        { key: 'task-2', name: 'sessions/[sessionId]', params: { sessionId: 's2', sessionEntry: 'taskList' } },
      ],
    };
    const released = releaseCreatedSessionEditorState(initial, 'new-1');
    expect(released).not.toBeNull();
    const reduced = reduceStack(stack, initial, { type: 'RESET', payload: released! }, options);
    expect(reduced.routes.map((route) => route.name)).toEqual(['index', 'sessions/[sessionId]']);
    expect(reduced.routes[1]?.key).toBe('task-2');
    expect(reduced.index).toBe(1);

    const createdInitial = {
      ...initial,
      index: 2,
      routes: initial.routes.slice(0, 3),
    };
    const createdReset = createdSessionNavigationState(createdInitial, {
      sessionId: 's3',
      deviceId: 'mac',
      deviceName: 'Mac',
    });
    expect(createdReset).not.toBeNull();
    const createdReduced = reduceStack(stack, createdInitial, { type: 'RESET', payload: createdReset! }, options);
    expect(createdReduced.routes.map((route) => route.name)).toEqual(['index', 'sessions/[sessionId]']);
    expect(createdReduced.index).toBe(1);

    const drillDownInitial = {
      ...initial,
      routes: [
        initial.routes[0]!,
        initial.routes[1]!,
        { key: 'new-1', name: 'sessions/new', params: { deviceId: 'mac', sessionEntry: 'drillDown' } },
        initial.routes[3]!,
      ],
    };
    const drillDownReleased = releaseCreatedSessionEditorState(drillDownInitial, 'new-1');
    expect(drillDownReleased?.routes.map((route) => route.key)).toEqual(['home', 'task-1', 'task-2']);
    expect(drillDownReleased?.index).toBe(2);
  });
});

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
    const nextFromInbox = pickNextSessionAfterRemoval(before, before, { sessionId: 'p1' }, { preferInboxPending: true });
    expect(nextFromInbox?.session.id).toBe('b');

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
