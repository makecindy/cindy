import { isSharedTaskPeer, sharedTaskHostPeer } from '@cindy/device-link';
import ts from 'typescript';
import * as mobileHome from '@/session/mobileHome';
const { buildMobileHomeFilterIndex, buildMobileHomePresentation, canBrowseMobileHomeDevice } = mobileHome;
import {
  isHostProjectOrderReachable,
  isHostRepresentableProject,
  projectOrderWriteLedger,
  resolveDeviceSectionProjectOrder,
  resolveDeviceSectionWriteScope,
  resolveMobileProjectOrderScope,
  UNAVAILABLE_PROJECT_ORDER_SNAPSHOT,
} from '@cindy/maker-shared/project-order-sync';
import { isHomeHostRouteReachable } from '@/session/homeAvatarConnection';
import { controllerKeysFromHost } from '@/session/remoteProjectOrder';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeContentFilterCount,
  activeHideCount,
  activeNarrowFilterCount,
  buildHomeSessionInfoPieces,
  normalizeVendorFilter,
  serializeVendorFilter,
  toggleProjectFilter,
  toggleTaskInfoField,
  toggleVendorFilter,
  type HomeContentFilters,
} from '@/session/homeDisplaySettings';
import { applyHomeContentFilters, filterSharedHomeRows } from '@/session/homeContentFilters';
import { buildGroupedHomeRows, buildInboxHomeSections, buildMixedHomeRows } from '@/session/homeSections';
import { EMPTY_HOME_PRIORITY_CONTEXT } from '@/session/homeListPriority';
import type { MobileHomePresentation, MobileHomeProjectGroup } from '@/session/mobileHome';
import type { RemoteSessionListItem } from '@/session/sessionList';
import { groupAutomationListItems } from '@cindy/maker-shared/session-list';
import { reorderVisibleProjectByDropIndex, snapshotManualProjectOrder } from '@/session/homeProjectOrder';
import { createLowPriorityReadGate } from '@/device-link/lowPriorityReadGate';
import { createHomeSessionPrScheduler } from '@/session/homeSessionPrScheduler';
import {
  __testing as prStoreTesting,
  clearHomeSessionPrCache,
  expireHomeSessionPr,
  homeSessionPrCacheKey,
  hydrateHomeSessionPr,
  latestPrRef,
  loadHomeSessionPr,
  readHomeSessionPr,
  refreshHomeSessionPr,
  subscribeHomeSessionPr,
  type HomeSessionPrInfo,
} from '@/session/homeSessionPrStore';

const storage = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { storage.delete(key); }),
    getAllKeys: vi.fn(async () => [...storage.keys()]),
    multiRemove: vi.fn(async (keys: readonly string[]) => { for (const key of keys) storage.delete(key); }),
  },
}));

const NOW = Date.parse('2026-10-02T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

function item(
  id: string,
  options: {
    daysAgo?: number;
    agentKind?: string;
    providerId?: string;
    source?: string;
    companion?: { id: string; role: string };
    createdDaysAgo?: number;
    createdBySession?: {
      kind?: 'session';
      sessionId: string;
      title?: string;
      botId?: string;
      botName?: string;
      groupId?: string;
      groupName?: string;
    };
  } = {},
): RemoteSessionListItem {
  const activity = new Date(NOW - (options.daysAgo ?? 0) * DAY).toISOString();
  return {
    lastActivityAt: activity,
    pendingInteractionCount: 0,
    session: {
      agentKind: options.agentKind ?? 'cc',
      ...(options.providerId ? { providerId: options.providerId } : {}),
      ...(options.source ? { source: options.source } : {}),
      ...(options.companion ? { companion: options.companion } : {}),
      ...(options.createdBySession ? { createdBySession: options.createdBySession } : {}),
      createdAt: new Date(NOW - (options.createdDaysAgo ?? options.daysAgo ?? 0) * DAY).toISOString(),
      id,
    },
  } as unknown as RemoteSessionListItem;
}

function project(key: string, sessions: RemoteSessionListItem[]): MobileHomeProjectGroup {
  return {
    key,
    latestActivityAt: sessions.map((entry) => entry.lastActivityAt).sort().at(-1) ?? '',
    sessionCount: sessions.length,
    sessions,
  } as unknown as MobileHomeProjectGroup;
}

function home(over: Partial<MobileHomePresentation>): MobileHomePresentation {
  return { chats: [], pinned: [], projects: [], ...over } as unknown as MobileHomePresentation;
}

function run(id: string, agentKind: string, daysAgo: number): RemoteSessionListItem {
  const base = item(id, { agentKind, daysAgo });
  return {
    ...base,
    scheduleInfo: { scheduleId: 'nightly', scheduleName: 'Nightly', unreadRunIds: [], unreadCount: 0 },
    session: { ...base.session, source: 'scheduler', title: 'Nightly' },
    title: 'Nightly',
  } as unknown as RemoteSessionListItem;
}

const NO_FILTERS: HomeContentFilters = { lastActivity: 'all', projects: 'all', vendor: 'all' };

describe('home content filters (desktop 筛选 parity)', () => {
  it('hides scheduler-created tasks while retaining manual follow-ups and pinned runs', () => {
    const scheduled = run('nightly', 'codex', 1);
    const manual = { ...item('follow-up'), title: '[Schedule] Nightly', scheduleInfo: scheduled.scheduleInfo };
    const teammate = item('teammate-task');
    const input = home({ pinned: [scheduled], projects: [project('p', [scheduled, manual, teammate])] });
    const filters = { ...NO_FILTERS, hideAutomations: true };
    const visible = applyHomeContentFilters(input, filters, NOW);
    expect(visible.pinned).toEqual([scheduled]);
    expect(visible.projects[0]).toMatchObject({ sessions: [manual, teammate], sessionCount: 2 });
    const personal = applyHomeContentFilters(input, {
      ...filters, teammates: 'none', teammateKey: row => row === teammate ? 'cindy' : undefined,
    }, NOW);
    expect(personal.projects[0]).toMatchObject({ sessions: [manual], sessionCount: 1 });
  });

  const fixture = home({
    chats: [item('chat-cc'), item('chat-codex', { agentKind: 'codex' })],
    pinned: [item('pin-old', { daysAgo: 40 }), item('pin-codex', { agentKind: 'codex' })],
    projects: [
      project('p1', [item('p1-new'), item('p1-old', { daysAgo: 10 })]),
      project('p2', [item('p2-pi', { agentKind: 'pi' })]),
    ],
  });

  it('filters by multiple teammate identities, preserves pinned rows and excludes unknown shared owners', () => {
    const filters: HomeContentFilters = { ...NO_FILTERS, teammates: ['cindy', 'filo'],
      teammateKey: row => row.session.id === 'chat-cc' ? 'cindy' : row.session.id === 'p2-pi' ? 'filo' : undefined };
    const result = applyHomeContentFilters(fixture, filters, NOW);
    expect(result.chats.map(row => row.session.id)).toEqual(['chat-cc']);
    expect(result.projects.map(row => row.key)).toEqual(['p2']);
    expect(result.pinned).toBe(fixture.pinned);
    expect(activeContentFilterCount(filters)).toBe(1);
    const hidden = applyHomeContentFilters(fixture, { ...filters, teammates: 'none' }, NOW);
    expect(hidden.chats.map(row => row.session.id)).toEqual(fixture.chats.filter(row => row.session.id !== 'chat-cc').map(row => row.session.id));
    expect(hidden.projects.map(row => row.key)).toEqual(['p1']);
    expect(hidden.pinned).toBe(fixture.pinned);
    expect(filterSharedHomeRows([{ id: 'unknown' }, { id: 'known', item: item('chat-cc') }], { ...filters, teammates: 'none' }, NOW).map(row => row.id)).toEqual(['unknown']);
    expect(filterSharedHomeRows([{ id: 'unknown' }, { id: 'known', item: item('chat-cc') }], filters, NOW).map(row => row.id)).toEqual(['known']);
  });

  it('returns the same presentation when nothing is filtered', () => {
    expect(applyHomeContentFilters(fixture, NO_FILTERS, NOW)).toBe(fixture);
    expect(activeContentFilterCount(NO_FILTERS)).toBe(0);
  });

  it('keeps joined partner tasks in Shared when the lower task list hides partner tasks', () => {
    const ordinaryPartnerTask = item('owned-routine', { agentKind: 'codex' });
    const joinedItem = item('joined-routine', { agentKind: 'pi' });
    const joined = {
      ...joinedItem,
      session: {
        ...joinedItem.session,
        deviceLinkDeviceId: sharedTaskHostPeer('shared-routine', 'other-computer'),
      },
    };
    const rows = [{ item: ordinaryPartnerTask }, { item: joined }];
    const filters: HomeContentFilters = {
      ...NO_FILTERS,
      teammates: 'none',
      teammateKey: () => 'partner-key',
    };
    expect(filterSharedHomeRows(rows, filters, NOW)).toEqual([rows[1]]);
    expect(filterSharedHomeRows(rows, { ...filters, vendor: ['codex'] }, NOW)).toEqual([]);
    expect(filterSharedHomeRows(rows, { ...filters, teammates: ['different-partner'] }, NOW)).toEqual([]);
  });

  it('narrows by multi-select harness and specific plugin providerId outside pinned rows', () => {
    const result = applyHomeContentFilters(fixture, { ...NO_FILTERS, vendor: ['codex'] }, NOW);
    expect(result.chats.map((entry) => entry.session.id)).toEqual(['chat-codex']);
    expect(result.pinned).toBe(fixture.pinned);
    expect(result.projects).toEqual([]);

    const multi = applyHomeContentFilters(fixture, { ...NO_FILTERS, vendor: ['codex', 'pi'] }, NOW);
    expect(multi.chats.map((entry) => entry.session.id)).toEqual(['chat-codex']);
    expect(multi.projects.map((entry) => entry.key)).toEqual(['p2']);

    const withPlugins = home({
      chats: [
        item('chat-cc'),
        item('chat-ag', { agentKind: 'acp', providerId: 'acp-plugin:antigravity:default' }),
        item('chat-demo', { agentKind: 'acp', providerId: 'acp-plugin:demo:runner' }),
      ],
    });
    expect(applyHomeContentFilters(withPlugins, { ...NO_FILTERS, vendor: ['cc'] }, NOW).chats.map((e) => e.session.id))
      .toEqual(['chat-cc']);
    expect(applyHomeContentFilters(withPlugins, { ...NO_FILTERS, vendor: ['acp-plugin:antigravity:default'] }, NOW).chats.map((e) => e.session.id))
      .toEqual(['chat-ag']);
    expect(applyHomeContentFilters(withPlugins, { ...NO_FILTERS, vendor: ['cc', 'acp-plugin:demo:runner'] }, NOW).chats.map((e) => e.session.id))
      .toEqual(['chat-cc', 'chat-demo']);
    expect(applyHomeContentFilters(withPlugins, { ...NO_FILTERS, vendor: ['acp'] }, NOW).chats.map((e) => e.session.id))
      .toEqual(['chat-ag', 'chat-demo']);
  });

  it('hides tasks created by other tasks without hiding pinned rows and splits narrow/hide counts', () => {
    const regular = item('regular');
    const child = item('child', { createdBySession: { sessionId: 'regular', title: 'Parent' } });
    const input = home({ pinned: [child], projects: [project('p', [regular, child])] });
    const filters: HomeContentFilters = { ...NO_FILTERS, hideTaskCreated: true };
    const filtered = applyHomeContentFilters(input, filters, NOW);
    expect(filtered.pinned).toEqual([child]);
    expect(filtered.projects[0]).toMatchObject({ sessions: [regular], sessionCount: 1 });
    expect(activeNarrowFilterCount(filters)).toBe(0);
    expect(activeHideCount(filters)).toBe(1);
    expect(activeContentFilterCount(filters)).toBe(1);

    const combined: HomeContentFilters = {
      ...NO_FILTERS,
      projects: ['p'],
      teammates: 'none',
      hideAutomations: true,
      hideTaskCreated: true,
    };
    expect(activeNarrowFilterCount(combined)).toBe(1);
    expect(activeHideCount(combined)).toBe(3);
    expect(activeContentFilterCount(combined)).toBe(4);

    const hiddenTeammates: HomeContentFilters = {
      ...NO_FILTERS,
      teammates: 'none',
      teammateKey: (row) => (row.session.id === 'bot-task' ? 'cindy' : undefined),
    };
    expect(activeHideCount(hiddenTeammates)).toBe(1);
    expect(activeContentFilterCount(hiddenTeammates)).toBe(1);
    const botTask = item('bot-task');
    const filteredHidden = applyHomeContentFilters(home({ projects: [project('p', [regular, botTask])] }), hiddenTeammates, NOW);
    expect(filteredHidden.projects[0]).toMatchObject({ sessions: [regular], sessionCount: 1 });
  });

  it('keeps awaiting and errored task-created rows visible under hideTaskCreated in tasks and inbox modes', () => {
    const childOrigin = { sessionId: 'regular', title: 'Parent' };
    const regular = item('regular');
    const childPending = {
      ...item('child-pending', { createdBySession: childOrigin }),
      pendingInteractionCount: 1,
    } as RemoteSessionListItem;
    const childAwaiting = {
      ...item('child-awaiting', { createdBySession: childOrigin }),
      liveActivity: { sessionId: 'child-awaiting', phase: 'needs-interaction', compactDetail: 'Approve', attention: true },
    } as RemoteSessionListItem;
    const childError = {
      ...item('child-error', { createdBySession: childOrigin }),
      liveActivity: { sessionId: 'child-error', phase: 'error', compactDetail: 'Failed', attention: true },
    } as RemoteSessionListItem;
    const childInterrupted = {
      ...item('child-interrupted', { createdBySession: childOrigin }),
      session: {
        ...item('child-interrupted', { createdBySession: childOrigin }).session,
        status: 'active',
        activeTurnStartedAt: 5_000,
        interruptedTurnStartedAt: 5_000,
        lastTurnEndedAt: 4_000,
      },
    } as unknown as RemoteSessionListItem;
    const childFailedSchedule = {
      ...item('child-failed-schedule', { createdBySession: childOrigin }),
      scheduleInfo: { scheduleId: 's1', scheduleName: 'S1', unreadRunIds: ['r1'], unreadCount: 1, hasUnreadFailedRun: true },
    } as RemoteSessionListItem;
    const childRunning = {
      ...item('child-running', { createdBySession: childOrigin }),
      liveActivity: { sessionId: 'child-running', phase: 'running', compactDetail: 'Working', attention: false },
    } as RemoteSessionListItem;
    const childDone = {
      ...item('child-done', { createdBySession: childOrigin }),
      liveActivity: { sessionId: 'child-done', phase: 'completed', compactDetail: 'Done', attention: true },
    } as RemoteSessionListItem;
    const childStaleError = {
      ...item('child-stale-error', { createdBySession: childOrigin }),
      liveActivity: { sessionId: 'child-stale-error', phase: 'error', compactDetail: 'Old', attention: false },
    } as RemoteSessionListItem;
    const childIdle = item('child-idle', { createdBySession: childOrigin });

    const allChildren = [
      childPending,
      childAwaiting,
      childError,
      childInterrupted,
      childFailedSchedule,
      childRunning,
      childDone,
      childStaleError,
      childIdle,
    ];
    const input = home({
      chats: [childAwaiting, childDone],
      projects: [project('p', [regular, ...allChildren])],
    });
    const filters: HomeContentFilters = { ...NO_FILTERS, hideTaskCreated: true };
    const filtered = applyHomeContentFilters(input, filters, NOW);

    expect(filtered.chats.map((row) => row.session.id)).toEqual(['child-awaiting']);
    expect(filtered.projects[0]?.sessions.map((row) => row.session.id)).toEqual([
      'regular',
      'child-pending',
      'child-awaiting',
      'child-error',
      'child-interrupted',
      'child-failed-schedule',
    ]);
    expect(
      filterSharedHomeRows(allChildren.map((row) => ({ item: row })), filters, NOW).map((row) => row.item?.session.id),
    ).toEqual([
      'child-pending',
      'child-awaiting',
      'child-error',
      'child-interrupted',
      'child-failed-schedule',
    ]);

    const inboxSections = buildInboxHomeSections(
      filtered,
      new Set(),
      {
        ...EMPTY_HOME_PRIORITY_CONTEXT,
        waitingSessionIds: new Set(['child-pending', 'child-awaiting', 'child-error', 'child-interrupted', 'child-failed-schedule']),
        runningSessionIds: new Set(['child-running']),
        unreadSessionIds: new Set(['child-done']),
      },
      NOW,
    );
    const inboxIds = inboxSections.flatMap((section) =>
      section.data.flatMap((row) => (row.kind === 'session' ? [row.item.session.id] : [])),
    );
    const pendingInboxIds = inboxSections
      .find((section) => section.key === 'inbox-inbox')
      ?.data.flatMap((row) => (row.kind === 'session' ? [row.item.session.id] : [])) ?? [];
    expect(pendingInboxIds).toContain('child-pending');
    expect(pendingInboxIds).toContain('child-awaiting');
    expect(pendingInboxIds).toContain('child-error');
    expect(pendingInboxIds).toContain('child-interrupted');
    expect(pendingInboxIds).toContain('child-failed-schedule');
    expect(inboxIds).not.toContain('child-running');
    expect(inboxIds).not.toContain('child-done');
    expect(inboxIds).not.toContain('child-stale-error');
    expect(inboxIds).not.toContain('child-idle');
  });

  it.each([
    { vendor: ['codex'] },
    { lastActivity: '7d' },
  ] satisfies Partial<HomeContentFilters>[])('filters each task by its own fields with %j', (selection) => {
    const source = item('source', { agentKind: 'cc', daysAgo: 14 });
    const child = item('child', { agentKind: 'codex', createdBySession: { sessionId: 'source' } });
    const dialogueChild = item('dialogue-child', { agentKind: 'codex', createdBySession: { sessionId: 'source' } });
    const unloadedSourceChild = item('unloaded-source-child', {
      agentKind: 'codex', createdBySession: { sessionId: 'unloaded-source' },
    });
    const unknownOrigin = item('unknown-origin', { agentKind: 'codex' });
    const input = home({
      chats: [dialogueChild, unloadedSourceChild, unknownOrigin],
      projects: [project('p', [source, child])],
    });
    const sharedRows = [source, child, unknownOrigin].map(item => ({ item }));
    const filters = { ...NO_FILTERS, ...selection };

    const visible = applyHomeContentFilters(input, filters, NOW);
    expect(visible.projects[0]?.sessions).toEqual([child]);
    expect(visible.chats).toEqual([dialogueChild, unloadedSourceChild, unknownOrigin]);
    expect(filterSharedHomeRows(sharedRows, filters, NOW).map(row => row.item)).toEqual([child, unknownOrigin]);

    const hide = { ...filters, hideTaskCreated: true };
    const hidden = applyHomeContentFilters(input, hide, NOW);
    expect(hidden.projects).toEqual([]);
    expect(hidden.chats).toEqual([unknownOrigin]);
    expect(filterSharedHomeRows(sharedRows, hide, NOW).map(row => row.item)).toEqual([unknownOrigin]);
  });

  it('hides group bot and group Cindy tasks with hideGroupChat while preserving private buddy and shared tasks', () => {
    const groupBotLane = item('group-bot-lane', {
      source: 'bot',
      companion: { id: 'b1', role: 'group' },
    });
    const groupBotChild = item('group-bot-child', {
      createdBySession: { kind: 'session', sessionId: 'group-bot-lane', botId: 'b1', groupName: 'Product' },
    });
    const unownedGrandchild = item('group-bot-grandchild', {
      createdBySession: { kind: 'session', sessionId: 'group-bot-child' },
    });
    const groupCindyMain = item('group-cindy-main');
    const groupCindyChild = item('group-cindy-child', {
      createdBySession: { kind: 'session', sessionId: 'group-cindy-main', groupId: 'group-1', groupName: 'Product' },
    });
    const groupCindyGrandchild = item('group-cindy-grandchild', {
      createdBySession: { kind: 'session', sessionId: 'group-cindy-child', groupId: 'group-1' },
    });
    const privateBuddyChild = item('private-buddy-child', {
      createdBySession: { kind: 'session', sessionId: 'dm-1', botId: 'b1', botName: 'Mimi' },
    });
    const regular = item('regular');
    const input = home({
      chats: [groupCindyMain, regular],
      projects: [project('p', [groupBotLane, groupBotChild, unownedGrandchild, groupCindyChild, groupCindyGrandchild, privateBuddyChild])],
    });
    const filters: HomeContentFilters = {
      ...NO_FILTERS,
      hideGroupChat: true,
      isGroupAssistantSession: (row) => row.session.id === 'group-cindy-main',
    };
    const filtered = applyHomeContentFilters(input, filters, NOW);
    expect(filtered.chats.map((row) => row.session.id)).toEqual(['regular']);
    expect(filtered.projects[0]?.sessions.map((row) => row.session.id)).toEqual(['group-bot-grandchild', 'private-buddy-child']);
    expect(activeHideCount({ hideGroupChat: true })).toBe(1);
    expect(activeNarrowFilterCount(filters)).toBe(0);
  });

  it('normalizes, serializes and toggles multi-select harness filters compatibly', () => {
    expect(normalizeVendorFilter('all')).toBe('all');
    expect(normalizeVendorFilter('codex')).toEqual(['codex']);
    expect(normalizeVendorFilter('acp')).toEqual(['acp']);
    expect(normalizeVendorFilter(['cc', 'acp-plugin:demo:e1', 'bogus'])).toEqual(['cc', 'acp-plugin:demo:e1']);
    expect(normalizeVendorFilter('gemini')).toBe('all');
    expect(normalizeVendorFilter([])).toBe('all');
    expect(serializeVendorFilter('all')).toBeUndefined();
    expect(serializeVendorFilter(['codex'])).toBe('codex');
    expect(serializeVendorFilter(['cc', 'codex'])).toEqual(['cc', 'codex']);
    expect(serializeVendorFilter(['acp-plugin:demo:e1'])).toEqual(['acp-plugin:demo:e1']);
    expect(toggleVendorFilter('all', 'cc')).toEqual(['cc']);
    expect(toggleVendorFilter(['cc'], 'codex')).toEqual(['cc', 'codex']);
    expect(toggleVendorFilter(['cc', 'codex'], 'cc')).toEqual(['codex']);
    expect(toggleVendorFilter(['codex'], 'codex')).toBe('all');
  });

  it('keeps plugin-engine (acp) tasks separate from Claude Code in harness filtering', () => {
    const withAcp = home({
      chats: [item('chat-cc'), item('chat-acp', { agentKind: 'acp' })],
      projects: [project('p-acp', [item('p-acp-1', { agentKind: 'acp' })])],
    });
    const onlyAcp = applyHomeContentFilters(withAcp, { ...NO_FILTERS, vendor: ['acp'] }, NOW);
    expect(onlyAcp.chats.map((entry) => entry.session.id)).toEqual(['chat-acp']);
    expect(onlyAcp.projects.map((entry) => entry.key)).toEqual(['p-acp']);
    const onlyCc = applyHomeContentFilters(withAcp, { ...NO_FILTERS, vendor: ['cc'] }, NOW);
    expect(onlyCc.chats.map((entry) => entry.session.id)).toEqual(['chat-cc']);
    expect(onlyCc.projects).toEqual([]);
  });

  it('narrows by last activity and keeps project counts consistent', () => {
    const result = applyHomeContentFilters(fixture, { ...NO_FILTERS, lastActivity: '7d' }, NOW);
    expect(result.pinned.map((entry) => entry.session.id)).toEqual(['pin-old', 'pin-codex']);
    expect(result.projects.map((entry) => [entry.key, entry.sessionCount])).toEqual([['p1', 1], ['p2', 1]]);
    expect(result.projects[0].sessions.map((entry) => entry.session.id)).toEqual(['p1-new']);
  });

  it('project filter hides other projects and chats but never hides pinned tasks', () => {
    const result = applyHomeContentFilters(fixture, { ...NO_FILTERS, projects: ['p2'] }, NOW);
    expect(result.projects.map((entry) => entry.key)).toEqual(['p2']);
    expect(result.chats).toEqual([]);
    expect(result.pinned).toHaveLength(2);
    const chatsOnly = applyHomeContentFilters(fixture, { ...NO_FILTERS, projects: ['dialogue'] }, NOW);
    expect(chatsOnly.projects).toEqual([]);
    expect(chatsOnly.chats).toHaveLength(2);
    expect(activeContentFilterCount({ lastActivity: '1d', projects: ['p2'], vendor: ['pi'] })).toBe(3);
  });

  it('keeps both pins accessible while the inbox counts only pins matching its project filter', () => {
    const sessions = ['A', 'B'].map(name => ({
      ...item(name).session, title: name, workingDir: '/' + name, workspaceKind: 'project',
      status: 'active', deviceLinkDeviceId: 'd', pinnedAt: new Date(NOW).toISOString(),
    }));
    const inbox = buildMobileHomePresentation({ sessions, now: NOW, statusFilter: 'all', inboxMode: true });
    const filtered = applyHomeContentFilters(inbox, { ...NO_FILTERS, projects: ['device:d:/A'] }, NOW);
    expect(filtered.pinned.map(item => item.session.id).sort()).toEqual(['A', 'B']);
    const signals = { ...EMPTY_HOME_PRIORITY_CONTEXT, runningSessionIds: new Set(['A']) };
    const sections = buildInboxHomeSections(filtered, new Set(), signals, NOW);
    expect(sections.find(section => section.key === 'inbox-working')).toMatchObject({
      count: 1, data: [{ item: { session: { id: 'A' } } }],
    });
    expect(sections.find(section => section.key === 'inbox-inbox')?.count).toBe(0);
  });

  it('unions selected plugin sources and composes them with activity and Agent filters', () => {
    const createPage = (id: string, daysAgo = 0): RemoteSessionListItem => {
      const row = item(id, { daysAgo });
      return { ...row, session: { ...row.session, agentKind: '', source: 'plugin-page',
        pluginSession: { instanceId: id, name: id } } };
    };
    const a = createPage('a'), b = createPage('b', 8), c = createPage('c');
    const input = home({ chats: [a, b, c, item('ordinary')], pinned: [c] });
    const plugins = [a.session.pluginSession!, b.session.pluginSession!];
    const ids = (filters: typeof NO_FILTERS & { plugins?: typeof plugins | 'ordinary' | 'plugins' }) =>
      applyHomeContentFilters(input, filters, NOW).chats.map(row => row.session.id);
    expect(ids({ ...NO_FILTERS, plugins })).toEqual(['a', 'b']);
    expect(ids({ ...NO_FILTERS, plugins, lastActivity: '7d' })).toEqual(['a']);
    expect(ids({ ...NO_FILTERS, plugins, vendor: ['cc'] })).toEqual([]);
    expect(ids({ ...NO_FILTERS, plugins: 'ordinary' })).toEqual(['ordinary']);
    expect(applyHomeContentFilters(input, { ...NO_FILTERS, plugins }, NOW).pinned).toBe(input.pinned);
  });

  it('filters automation runs individually instead of trusting the group representative', () => {
    const [group] = groupAutomationListItems(
      [run('old-cc', 'cc', 9), run('new-codex-1', 'codex', 0), run('new-codex-2', 'codex', 1)],
      NOW,
    );
    expect(group.automationGroup?.items).toHaveLength(3);
    const fixture = home({ chats: [group] });

    const codex = applyHomeContentFilters(fixture, { ...NO_FILTERS, vendor: ['codex'] }, NOW).chats;
    expect(codex).toHaveLength(1);
    expect(codex[0].automationGroup?.items.map((entry) => entry.session.id)).toEqual(['new-codex-1', 'new-codex-2']);
    expect(codex[0].automationGroup?.sessionCount).toBe(2);
    expect(codex[0].automationGroup?.key).toBe(group.automationGroup?.key);

    const cc = applyHomeContentFilters(fixture, { ...NO_FILTERS, vendor: ['cc'] }, NOW).chats;
    expect(cc.map((entry) => [entry.session.id, !!entry.automationGroup])).toEqual([['old-cc', false]]);
    expect(applyHomeContentFilters(fixture, { ...NO_FILTERS, vendor: ['pi'] }, NOW).chats).toEqual([]);
  });

  it('counts the runs of a filtered automation group in the project total', () => {
    const [group] = groupAutomationListItems(
      [run('old-cc', 'cc', 9), run('new-codex-1', 'codex', 0), run('new-codex-2', 'codex', 1)],
      NOW,
    );
    const fixture = home({ projects: [project('p', [group, item('plain-cc'), item('plain-codex', { agentKind: 'codex' })])] });
    const [filtered] = applyHomeContentFilters(fixture, { ...NO_FILTERS, vendor: ['codex'] }, NOW).projects;
    expect(filtered.sessions).toHaveLength(2);
    expect(filtered.sessionCount).toBe(3);
  });

  it('applies harness and activity filters to shared rows but keeps discovery-only rows', () => {
    const rows = [
      { key: 'a', item: item('shared-codex', { agentKind: 'codex' }) },
      { key: 'b', item: item('shared-cc') },
      { key: 'c' },
    ];
    expect(filterSharedHomeRows(rows, NO_FILTERS, NOW)).toBe(rows);
    expect(filterSharedHomeRows(rows, { ...NO_FILTERS, projects: ['p1'] }, NOW)).toBe(rows);
    expect(filterSharedHomeRows(rows, { ...NO_FILTERS, vendor: ['codex'] }, NOW).map((row) => row.key)).toEqual(['a', 'c']);
  });

  it('toggles projects like the desktop: first pick narrows, last un-pick restores all', () => {
    expect(toggleProjectFilter('all', 'p1')).toEqual(['p1']);
    expect(toggleProjectFilter(['p1'], 'p2')).toEqual(['p1', 'p2']);
    expect(toggleProjectFilter(['p1', 'p2'], 'p1')).toEqual(['p2']);
    expect(toggleProjectFilter(['p2'], 'p2')).toBe('all');
  });
});

describe('task info pieces (desktop 任务信息 parity)', () => {
  it('keeps the checked order and skips fields without data', () => {
    const session = {
      totalCostUsd: 0,
      totalMoney: { amount: 3.2, approximate: false, currency: 'USD', kind: 'actual-cost' },
      totalTokenUsage: 1_400_000,
    };
    expect(buildHomeSessionInfoPieces(session, ['cost', 'pr', 'time', 'tokens'])).toEqual([
      { key: 'cost', text: '$3.20' },
      { key: 'pr' },
      { key: 'time' },
      { key: 'tokens', text: '1.4M' },
    ]);
    expect(buildHomeSessionInfoPieces({}, ['tokens', 'cost'])).toEqual([]);
    expect(buildHomeSessionInfoPieces({ totalCostUsd: 12.4 }, ['cost'])).toEqual([{ key: 'cost', text: '$12' }]);
    expect(buildHomeSessionInfoPieces(session, [])).toEqual([]);
  });

  it('appends newly checked fields and removes unchecked ones in place', () => {
    expect(toggleTaskInfoField(['time'], 'cost')).toEqual(['time', 'cost']);
    expect(toggleTaskInfoField(['time', 'cost', 'pr'], 'cost')).toEqual(['time', 'pr']);
  });
});

const surface = ts.createSourceFile('home.tsx', readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function evaluate(node: ts.Node, file: ts.SourceFile, scope: Record<string, unknown>): any {
  const compiled = ts.transpileModule('function evaluate() { return (' + node.getText(file) + '); }', {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  return new Function(...Object.keys(scope), compiled + '; return evaluate();')(...Object.values(scope));
}
function surfaceValue(name: string, scope: Record<string, unknown>): any {
  let initializer: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (!initializer && ts.isVariableDeclaration(node) && node.name.getText(surface) === name) initializer = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(surface);
  if (!initializer) throw new Error('Missing production Home initializer: ' + name);
  return evaluate(initializer, surface, scope);
}
const useMemo = (build: () => unknown) => build();

describe('task info and retained Home behavior', () => {
  it('keeps worktree off the mobile task info (desktop-only per sidebar plan 3.4)', async () => {
    const { normalizeTaskInfoFields } = await import('@/session/homeDisplaySettings');
    expect(normalizeTaskInfoFields(['worktree', 'pr'])).toEqual(['pr']);
  });

  it('counts each dialogue automation run in the actual display-menu input', () => {
    const sessions = Array.from({ length: 5 }, (_, i) => ({
      ...item(String(i)).session, workspaceKind: 'dialogue' as const, workingDir: '',
      ...(i ? { scheduleId: 'daily', source: 'automation' as const } : {}),
    }));
    const projectFilterUniverse = buildMobileHomeFilterIndex({ sessions });
    const options = surfaceValue('homeDisplayPullDownActions', { useMemo, projectFilterUniverse,
      selectedDeviceId: null, teammateOptions: [], pluginSourceOptions: [], pluginHarnessOptions: [], displayMenuState: {}, t: (key: string) => key,
      buildHomeDisplayPullDownActions: (value: unknown) => value });
    expect(options.dialogueCount).toBe(5);
  });

  it('names each computer once however many projects it has', async () => {
    const { i18n } = await import('@/i18n');
    const lookups = (projects: number) => {
      const sessions = Array.from({ length: projects }, (_, i) => ({ ...item(String(i)).session, workingDir: `/p${i}`,
        workspaceKind: 'project' as const, deviceLinkDeviceId: `d${i % 2}`, deviceLinkDeviceName: `Computer ${i % 2}` }));
      const readLabel = vi.spyOn(i18n, 'getResource');
      const names = buildMobileHomeFilterIndex({ sessions }).projects.map(project => project.deviceName);
      const count = readLabel.mock.calls.length;
      readLabel.mockRestore();
      expect(names).toHaveLength(projects);
      expect(new Set(names)).toEqual(new Set(['Computer 0', 'Computer 1']));
      return count;
    };
    expect(lookups(2)).toBeGreaterThan(0);
    expect(lookups(60)).toBe(lookups(2));
  });

  it('keeps hidden project slots when applying the actual host-visible subset', () => {
    const visible = surfaceValue('visibleKeys', { visibleProjectKeys: ['A', 'C', 'read-only'], hostWritable: new Set(['A', 'B', 'C']) });
    expect(reorderVisibleProjectByDropIndex(['A', 'B', 'C'], visible, 'C', 0)).toEqual(['C', 'B', 'A']);
  });

  it('counts cached offline computers separately from live fetch targets when resolving all-devices scope', () => {
    const sharedPeer = sharedTaskHostPeer('share-1', 'host-dev-1');
    const browsable = surfaceValue('browsableProjectOrderDeviceIds', {
      useMemo,
      projectOrderDeviceIds: ['online-mac', sharedPeer],
      canBrowseMobileHomeDevice,
      isSharedTaskPeer,
      home: {
        deviceFilters: [
          { deviceId: null, available: true, sessionCount: 2, state: 'ready' },
          { deviceId: 'online-mac', available: true, sessionCount: 1, state: 'ready' },
          { deviceId: 'offline-win', available: false, sessionCount: 1, state: 'offline' },
          { deviceId: sharedPeer, available: true, sessionCount: 1, state: 'ready' },
        ],
        projects: [
          { key: 'device:online-mac:/a', deviceId: 'online-mac' },
          { key: 'device:offline-win:/b', deviceId: 'offline-win' },
          { key: `device:${sharedPeer}:/c`, deviceId: sharedPeer },
        ],
      },
    });
    expect(browsable).toEqual(['offline-win', 'online-mac']);
    expect(resolveMobileProjectOrderScope(null, browsable, ['online-mac'])).toEqual({ kind: 'viewer' });
    const offlineOnlyScope = surfaceValue('projectOrderScope', {
      useMemo,
      resolveMobileProjectOrderScope,
      selectedDeviceId: null,
      browsableProjectOrderDeviceIds: ['offline-win'],
      reachableProjectOrderDeviceIds: [],
    });
    expect(offlineOnlyScope).toEqual({ kind: 'viewer' });
    const onlineOnlyScope = surfaceValue('projectOrderScope', {
      useMemo,
      resolveMobileProjectOrderScope,
      selectedDeviceId: null,
      browsableProjectOrderDeviceIds: ['online-mac'],
      reachableProjectOrderDeviceIds: ['online-mac'],
    });
    expect(onlineOnlyScope).toEqual({ kind: 'host', deviceId: 'online-mac' });
  });

  it('requires live route reachability before using cached host authority for inferred scope, grouped display, or drag writeback', () => {
    const hostProjectOrders = new Map([
      [
        'online-mac',
        {
          authoritative: true,
          available: true,
          projectOrder: 'custom' as const,
          manualProjectOrder: ['local:/b', 'local:/a'],
        },
      ],
      [
        'offline-win',
        {
          authoritative: true,
          available: true,
          projectOrder: 'custom' as const,
          manualProjectOrder: ['local:/y', 'local:/x'],
        },
      ],
    ]);
    const evalReachable = (overrides: {
      network?: 'available' | 'unavailable';
      status?: 'online' | 'connecting' | 'stopped';
      getPresenceAvailability?: (deviceId: string) => boolean | null;
      revokedDevices?: ReadonlySet<string>;
      unrepresentableProjectOrderDeviceIds?: ReadonlySet<string>;
      getConnectionState?: (deviceId: string) => { status: 'online' | 'connecting' | 'stopped'; usingRetainedDirect?: boolean };
    } = {}) => surfaceValue('reachableProjectOrderDeviceIds', {
      useMemo,
      projectOrderDeviceIds: ['online-mac', sharedTaskHostPeer('share-1', 'host-dev-1')],
      unrepresentableProjectOrderDeviceIds: overrides.unrepresentableProjectOrderDeviceIds ?? new Set<string>(),
      isSharedTaskPeer,
      isHomeHostRouteReachable,
      network: overrides.network ?? 'available',
      status: overrides.status ?? 'online',
      getPresenceAvailability: overrides.getPresenceAvailability ?? (() => true),
      revokedDevices: overrides.revokedDevices ?? new Set<string>(),
      getConnectionState: overrides.getConnectionState ?? (() => ({ status: overrides.status ?? 'online' })),
      availabilityPresenceVersion: 0,
      connectionEpoch: 0,
    }) as string[];

    const onlineReachable = evalReachable();
    expect(onlineReachable).toEqual(['online-mac']);
    const sshUnrepresentable = surfaceValue('unrepresentableProjectOrderDeviceIds', {
      useMemo,
      isHostRepresentableProject,
      home: {
        projects: [
          {
            kind: 'project',
            key: 'device:online-mac:/srv',
            deviceId: 'online-mac',
            sessions: [{ session: { remoteHostId: 'ssh-box' } }],
          },
        ],
      },
    }) as Set<string>;
    expect(sshUnrepresentable.has('online-mac')).toBe(true);
    expect(evalReachable({ unrepresentableProjectOrderDeviceIds: sshUnrepresentable })).toEqual([]);
    const relayDroppedReachable = evalReachable({
      status: 'connecting',
      getConnectionState: () => ({ status: 'connecting' }),
    });
    expect(relayDroppedReachable).toEqual([]);
    const retainedDirectReachable = evalReachable({
      status: 'connecting',
      getPresenceAvailability: () => null,
      getConnectionState: () => ({ status: 'online', usingRetainedDirect: true }),
    });
    expect(retainedDirectReachable).toEqual(['online-mac']);
    const networkUnavailableReachable = evalReachable({
      network: 'unavailable',
      status: 'online',
      getConnectionState: () => ({ status: 'online', usingRetainedDirect: true }),
    });
    expect(networkUnavailableReachable).toEqual([]);

    expect(surfaceValue('projectOrderScope', {
      useMemo,
      resolveMobileProjectOrderScope,
      selectedDeviceId: null,
      browsableProjectOrderDeviceIds: ['online-mac'],
      reachableProjectOrderDeviceIds: relayDroppedReachable,
    })).toEqual({ kind: 'viewer' });

    const onlineReachableSet = new Set(onlineReachable);
    const deviceOrders = surfaceValue('deviceProjectOrders', {
      useMemo,
      browsableProjectOrderDeviceIds: ['offline-win', 'online-mac'],
      hostProjectOrders,
      manualProjectOrder: ['device:offline-win:/x', 'device:offline-win:/y'],
      projectOrder: 'custom',
      projectOrderScope: { kind: 'viewer' },
      reachableProjectOrderDeviceIdSet: onlineReachableSet,
      resolveDeviceSectionProjectOrder,
      controllerKeysFromHost,
    });
    expect(deviceOrders.get('online-mac')).toEqual({
      projectOrder: 'custom',
      manualProjectOrder: ['device:online-mac:/b', 'device:online-mac:/a'],
    });
    expect(deviceOrders.get('offline-win')).toEqual({
      projectOrder: 'custom',
      manualProjectOrder: ['device:offline-win:/x', 'device:offline-win:/y'],
    });

    const relayDroppedOrders = surfaceValue('deviceProjectOrders', {
      useMemo,
      browsableProjectOrderDeviceIds: ['offline-win', 'online-mac'],
      hostProjectOrders,
      manualProjectOrder: ['device:online-mac:/a', 'device:online-mac:/b'],
      projectOrder: 'custom',
      projectOrderScope: { kind: 'viewer' },
      reachableProjectOrderDeviceIdSet: new Set(relayDroppedReachable),
      resolveDeviceSectionProjectOrder,
      controllerKeysFromHost,
    });
    expect(relayDroppedOrders.get('online-mac')).toEqual({
      projectOrder: 'custom',
      manualProjectOrder: ['device:online-mac:/a', 'device:online-mac:/b'],
    });

    const onlineDragScope = surfaceValue('projectDragWriteScope', {
      resolveDeviceSectionWriteScope,
      baseScope: { kind: 'viewer' },
      targetDeviceId: 'online-mac',
      targetSnapshot: hostProjectOrders.get('online-mac'),
      reachableProjectOrderDeviceIdSet: onlineReachableSet,
    });
    const offlineDragScope = surfaceValue('projectDragWriteScope', {
      resolveDeviceSectionWriteScope,
      baseScope: { kind: 'viewer' },
      targetDeviceId: 'offline-win',
      targetSnapshot: hostProjectOrders.get('offline-win'),
      reachableProjectOrderDeviceIdSet: onlineReachableSet,
    });
    const relayDroppedDragScope = surfaceValue('projectDragWriteScope', {
      resolveDeviceSectionWriteScope,
      baseScope: { kind: 'viewer' },
      targetDeviceId: 'online-mac',
      targetSnapshot: hostProjectOrders.get('online-mac'),
      reachableProjectOrderDeviceIdSet: new Set(relayDroppedReachable),
    });
    expect(onlineDragScope).toEqual({ kind: 'host', deviceId: 'online-mac' });
    expect(offlineDragScope).toEqual({ kind: 'viewer' });
    expect(relayDroppedDragScope).toEqual({ kind: 'viewer' });
  });

  it('seeds viewer manual order from displayed sequence when an inferred host is unavailable', async () => {
    const useStableCallback = (fn: unknown) => fn;
    const baseProjects = [
      { kind: 'project', key: 'device:older-mac:/recency-first', deviceId: 'older-mac' },
      { kind: 'project', key: 'device:older-mac:/created-first', deviceId: 'older-mac' },
    ];
    const runApply = (options: {
      snapshot: typeof UNAVAILABLE_PROJECT_ORDER_SNAPSHOT | undefined;
      applyResult?: { kind: 'unavailable' };
    }) => {
      const setProjectOrder = vi.fn();
      const setManualProjectOrder = vi.fn();
      const saveHomeViewPreferences = vi.fn();
      const applyHostProjectOrder = vi.fn(async () => options.applyResult ?? { kind: 'unavailable' as const });
      const hostProjectOrders = new Map(options.snapshot ? [['older-mac', options.snapshot]] : []);
      const applyDisplayView = surfaceValue('applyDisplayView', {
        useStableCallback,
        accountGeneration: 1,
        homeAccountGenerationRef: { current: 1 },
        viewPrefsTouchedRef: { current: false },
        resetDisplayOrder: vi.fn(),
        projectOrder: 'activity',
        manualProjectOrder: [],
        snapshotManualProjectOrder,
        visualProjectKeysRef: { current: ['device:older-mac:/created-first', 'device:older-mac:/recency-first'] },
        taskModeProjects: () => baseProjects,
        projectOrderWriteLedger,
        projectOrderScope: { kind: 'host', deviceId: 'older-mac' },
        selectedHostOrder: options.snapshot,
        setGroupDevice: vi.fn(),
        setGroupByProject: vi.fn(),
        setGroupDialogue: vi.fn(),
        setGroupAutomation: vi.fn(),
        setGroupIm: vi.fn(),
        setSortBy: vi.fn(),
        setStatusFilter: vi.fn(),
        taskListMode: 'tasks',
        setInboxFilters: vi.fn(),
        setTaskFilters: vi.fn(),
        animateListChange: (fn: () => void) => fn(),
        setTaskListMode: vi.fn(),
        homeListRef: { current: null },
        singleHostDeviceId: 'older-mac',
        hostProjectOrders,
        isHostProjectOrderReachable,
        setProjectOrder,
        setManualProjectOrder,
        saveHomeViewPreferences,
        applyHostProjectOrder,
        invoke: vi.fn(),
        projectOrderFetchFenceRef: { current: { noteLiveUpdate: vi.fn() } },
        setHostProjectOrders: vi.fn(),
        UNAVAILABLE_PROJECT_ORDER_SNAPSHOT,
      }) as (patch: { projectOrder: 'custom' }) => void;
      applyDisplayView({ projectOrder: 'custom' });
      return { setProjectOrder, setManualProjectOrder, saveHomeViewPreferences };
    };

    const syncFallback = runApply({ snapshot: UNAVAILABLE_PROJECT_ORDER_SNAPSHOT });
    expect(syncFallback.setProjectOrder).toHaveBeenCalledWith('custom');
    expect(syncFallback.setManualProjectOrder).toHaveBeenCalledWith([
      'device:older-mac:/created-first',
      'device:older-mac:/recency-first',
    ]);
    expect(syncFallback.saveHomeViewPreferences).toHaveBeenCalledWith(
      {
        projectOrder: 'custom',
        manualProjectOrder: ['device:older-mac:/created-first', 'device:older-mac:/recency-first'],
      },
      'tasks',
    );

    const asyncFallback = runApply({ snapshot: undefined, applyResult: { kind: 'unavailable' } });
    await Promise.resolve();
    expect(asyncFallback.setProjectOrder).toHaveBeenCalledWith('custom');
    expect(asyncFallback.setManualProjectOrder).toHaveBeenCalledWith([
      'device:older-mac:/created-first',
      'device:older-mac:/recency-first',
    ]);
    expect(asyncFallback.saveHomeViewPreferences).toHaveBeenCalledWith(
      {
        projectOrder: 'custom',
        manualProjectOrder: ['device:older-mac:/created-first', 'device:older-mac:/recency-first'],
      },
      'tasks',
    );
  });

  it('keeps real project candidates available despite nonmatching search and status', () => {
    const sessions = ['A', 'B'].map((name) => ({ ...item(name).session, title: name, workingDir: '/' + name,
      workspaceKind: 'project', status: 'active', deviceLinkDeviceId: 'd', deviceLinkDeviceName: 'Computer',
      pinnedAt: name === 'A' ? new Date(NOW).toISOString() : null }));
    const result = surfaceValue('projectFilterUniverse', { useMemo, buildMobileHomeFilterIndex,
      listDeviceModels: [], scheduleIndex: new Map(), selectedDeviceId: null, homeSessions: sessions,
      projectAliases: new Map([['device:d:/A', 'Customer Portal']]),
      t: (key: string) => key, searchQuery: 'no match', statusFilter: 'running', taskListMode: 'inbox' });
    expect(result.projects.map((project: { workingDir: string }) => project.workingDir).sort()).toEqual(['/A', '/B']);
    expect(result.projects.find((project: { workingDir: string }) => project.workingDir === '/A')?.title)
      .toBe('Customer Portal');
  });

  it('expires active-time rows using the actual clock input while Home stays open', () => {
    for (const [filter, focused, enabled] of [['all', true, false], ['1d', false, false], ['1d', true, true]] as const) {
      expect(surfaceValue('filterTick', { lastActivityFilter: filter, screenFocused: focused,
        useHomeFilterClock: (active: boolean) => active })).toBe(enabled);
    }
    const input = home({ chats: [item('recent', { daysAgo: 0.5 })] });
    const scope = { listVisible: true, useVisibleMemo: (_visible: boolean, create: () => unknown) => create(),
      sharedGroup: { home: input }, applyHomeContentFilters,
      contentFilters: { ...NO_FILTERS, lastActivity: '1d' } };
    expect(surfaceValue('filteredHome', { ...scope, filterTick: NOW }).chats).toHaveLength(1);
    expect(surfaceValue('filteredHome', { ...scope, filterTick: NOW + DAY }).chats).toHaveLength(0);
  });

  it('keeps new-task primary device current when devices change while Home is hidden', () => {
    const held = new Map<string, { value: unknown; deps: readonly unknown[] }>();
    const useVisibleMemo = (visible: boolean, create: () => unknown, deps: readonly unknown[]) => {
      const prev = held.get('listDeviceModels');
      const same = prev && prev.deps.length === deps.length && prev.deps.every((v, i) => Object.is(v, deps[i]));
      if (!prev || (visible && !same)) {
        const next = { value: create(), deps };
        held.set('listDeviceModels', next);
        return next.value;
      }
      return prev.value;
    };
    const render = (
      listVisible: boolean,
      deviceModels: Array<{ deviceId: string; name: string; canOpen: boolean; state: string }>,
      selectedDeviceId: string | null = null,
    ) => {
      const listDeviceModels = surfaceValue('listDeviceModels', { listVisible, useVisibleMemo, deviceModels });
      const home = buildMobileHomePresentation({ devices: listDeviceModels, sessions: [], selectedDeviceId });
      const newSessionDeviceOptions = surfaceValue('newSessionDeviceOptions', { useMemo, deviceModels });
      const ref = surfaceValue('newSessionTargetRef', {
        useRef: (current: unknown) => ({ current }),
        home,
        listVisible,
        deviceModels,
        homeSessions: [],
        newSessionDeviceOptions,
        selectedDeviceId,
        resolveMobileHomePrimaryDevice: mobileHome.resolveMobileHomePrimaryDevice,
      });
      return ref.current as { primaryDevice: { deviceId: string | null } | null; newSessionDeviceOptions: Array<{ deviceId: string }> };
    };
    const initial = render(true, [
      { deviceId: 'mac-a', name: 'Mac A', canOpen: true, state: 'online' },
      { deviceId: 'mac-b', name: 'Mac B', canOpen: false, state: 'offline' },
    ]);
    expect(initial.primaryDevice?.deviceId).toBe('mac-a');
    const hiddenUpdated = render(false, [
      { deviceId: 'mac-a', name: 'Mac A', canOpen: false, state: 'offline' },
      { deviceId: 'mac-b', name: 'Mac B', canOpen: true, state: 'online' },
    ]);
    expect(hiddenUpdated.newSessionDeviceOptions.map((d) => d.deviceId)).toEqual(['mac-b']);
    expect(hiddenUpdated.primaryDevice?.deviceId).toBe('mac-b');
    expect(render(false, [
      { deviceId: 'mac-a', name: 'Mac A', canOpen: false, state: 'offline' },
      { deviceId: 'mac-b', name: 'Mac B', canOpen: true, state: 'online' },
    ], 'mac-a').primaryDevice).toBeNull();
    held.clear();
    expect(render(true, [{ deviceId: 'mac-b', name: 'Mac B', canOpen: false, state: 'offline' }]).primaryDevice).toBeNull();
    expect(render(false, [{ deviceId: 'mac-b', name: 'Mac B', canOpen: true, state: 'online' }]).primaryDevice?.deviceId).toBe('mac-b');
  });

  it('pauses PR polling under another page and refreshes on resume, with cleanup', () => {
    const file = ts.createSourceFile('meta.tsx', readFileSync(resolve(process.cwd(), 'src/session/HomeSessionInfoMeta.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const hook = file.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'useHomeSessionPr');
    let callback: ts.Expression | undefined;
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(file) === 'useEffect' && node.arguments[0]?.getText(file).includes('subscribeHomeSessionPrSchedule')) callback = node.arguments[0];
      ts.forEachChild(node, visit);
    }
    if (!hook) throw new Error('Missing PR hook');
    visit(hook);
    if (!callback) throw new Error('Missing PR lifecycle effect');
    let visible = true;
    let poll!: () => void;
    let resume!: () => void;
    let invalidate!: () => void;
    let foreground!: (state: string) => void;
    const remove = vi.fn(), stopResume = vi.fn(), stopInvalidation = vi.fn(), expireHomeSessionPr = vi.fn(), clearInterval = vi.fn();
    const loadHomeSessionPr = vi.fn();
    const refreshHomeSessionPr = vi.fn((_key: string, load: () => unknown, _options: unknown) => { load(); return 0; });
    const AppState = { currentState: 'active', addEventListener: (_event: string, callback: typeof foreground) => { foreground = callback; return { remove }; } };
    const subscribeHomeSessionPrSchedule = createHomeSessionPrScheduler({
      addAppStateListener: (listener) => AppState.addEventListener('change', listener),
      startInterval: (fn) => { poll = fn; return 1 as unknown as ReturnType<typeof setInterval>; },
      stopInterval: clearInterval,
      intervalMs: 90_000,
    });
    const effect = evaluate(callback, file, { key: 'cache', deviceId: 'd', sessionId: 's', online: true, foreground: false, includeRelated: false,
      isActive: () => visible, AppState, refreshHomeSessionPr, loadHomeSessionPr, link: {}, guardPrReads: (invoke: unknown) => invoke, linkGeneration: () => '', refreshKey: 'updated', refreshKeyRef: { current: 'updated' }, refreshActionRef: { current: null }, scope: '0', userId: 'u1',
      subscribeHomeSessionPrSchedule, Date, clearTimeout: vi.fn(), setTimeout: vi.fn(),
      subscribeHomeSessionPrInvalidation: (_key: string, fn: () => void) => { invalidate = fn; return stopInvalidation; },
      expireHomeSessionPr,
      onResume: (fn: () => void) => { resume = fn; return stopResume; } });
    const cleanup = effect();
    expect(refreshHomeSessionPr).toHaveBeenCalledTimes(1);
    visible = false; poll(); resume(); invalidate();
    expect(refreshHomeSessionPr).toHaveBeenCalledTimes(1);
    expect(expireHomeSessionPr).toHaveBeenCalledWith('cache');
    visible = true; resume();
    expect(refreshHomeSessionPr).toHaveBeenCalledTimes(2);
    expect(refreshHomeSessionPr.mock.calls[1]?.[2]).toMatchObject({ eventful: true, reuseRecentStatuses: true });
    AppState.currentState = 'background'; poll();
    expect(refreshHomeSessionPr).toHaveBeenCalledTimes(2);
    AppState.currentState = 'active'; foreground('active');
    expect(refreshHomeSessionPr).toHaveBeenCalledTimes(3);
    expect(refreshHomeSessionPr.mock.calls[2]?.[2]).toMatchObject({ eventful: true, reuseRecentStatuses: true });
    poll();
    expect(loadHomeSessionPr.mock.calls.map(args => args[6])).toEqual([false, false, false, true]);
    expect(loadHomeSessionPr.mock.calls.every(args => typeof args[7]?.batchGenerationKey === 'string')).toBe(true);
    cleanup(); expect(clearInterval).toHaveBeenCalledWith(1);
    expect(remove).toHaveBeenCalledOnce(); expect(stopResume).toHaveBeenCalledOnce(); expect(stopInvalidation).toHaveBeenCalledOnce();
  });

  it('preserves eventful=false on delayed refreshKey retries so 60s PR status cache is not bypassed', () => {
    const file = ts.createSourceFile('meta.tsx', readFileSync(resolve(process.cwd(), 'src/session/HomeSessionInfoMeta.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const hook = file.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'useHomeSessionPr');
    let callback: ts.Expression | undefined;
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(file) === 'useEffect' && node.arguments[0]?.getText(file).includes('subscribeHomeSessionPrSchedule')) callback = node.arguments[0];
      ts.forEachChild(node, visit);
    }
    if (!hook) throw new Error('Missing PR hook');
    visit(hook);
    if (!callback) throw new Error('Missing PR lifecycle effect');
    let scheduledRetry: (() => void) | undefined;
    const refreshHomeSessionPr = vi.fn((_key: string, _load: () => unknown, _options: unknown) => 5_000);
    const AppState = { currentState: 'active', addEventListener: (_event: string, _listener: (state: string) => void) => ({ remove: vi.fn() }) };
    const subscribeHomeSessionPrSchedule = createHomeSessionPrScheduler({
      addAppStateListener: (listener) => AppState.addEventListener('change', listener),
      startInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
      stopInterval: vi.fn(),
      intervalMs: 90_000,
    });
    const effect = evaluate(callback, file, { key: 'cache', deviceId: 'd', sessionId: 's', online: true, foreground: false, includeRelated: false,
      isActive: () => true, AppState, refreshHomeSessionPr, loadHomeSessionPr: vi.fn(), link: {}, guardPrReads: (invoke: unknown) => invoke, linkGeneration: () => '', refreshKey: 'updated', refreshKeyRef: { current: 'updated' }, refreshActionRef: { current: null }, scope: '0', userId: 'u1',
      subscribeHomeSessionPrSchedule, Date, clearTimeout: vi.fn(),
      setTimeout: (fn: () => void) => { scheduledRetry = fn; return 2; },
      subscribeHomeSessionPrInvalidation: () => vi.fn(), expireHomeSessionPr: vi.fn(),
      onResume: () => vi.fn() });
    const cleanup = effect();
    expect(refreshHomeSessionPr).toHaveBeenCalledTimes(1);
    expect(refreshHomeSessionPr.mock.calls[0]?.[2]).toMatchObject({ eventful: false });
    refreshHomeSessionPr.mockReturnValueOnce(0);
    scheduledRetry?.();
    expect(refreshHomeSessionPr).toHaveBeenCalledTimes(2);
    expect(refreshHomeSessionPr.mock.calls[1]?.[2]).toMatchObject({ eventful: false });
    cleanup();
  });
});

describe('creation-time task sort', () => {
  it('orders sessions and folders by creation time, ignoring later activity', () => {
    const presentation = home({
      chats: [
        item('old-but-active', { createdDaysAgo: 9, daysAgo: 0 }),
        item('new-but-idle', { createdDaysAgo: 1, daysAgo: 5 }),
      ],
      projects: [project('p', [item('p-mid', { createdDaysAgo: 3, daysAgo: 3 })])],
    });
    expect(buildMixedHomeRows(presentation, { sortBy: 'created' }).map((row) => row.key)).toEqual([
      'chat:new-but-idle',
      'project:p:p-mid',
      'chat:old-but-active',
    ]);
    expect(buildGroupedHomeRows(presentation, { sortBy: 'created' }).map((row) => row.key)).toEqual([
      'chat:new-but-idle',
      'p',
      'chat:old-but-active',
    ]);
  });

  it('sorts an automation group by its newest run, not by an older representative', () => {
    const [group] = groupAutomationListItems([run('run-old', 'cc', 9), run('run-new', 'cc', 0)], NOW);
    const olderPrimary = {
      ...group,
      session: { ...group.session, createdAt: new Date(NOW - 9 * DAY).toISOString() },
    } as RemoteSessionListItem;
    const presentation = home({ chats: [item('mid', { createdDaysAgo: 3, daysAgo: 3 }), olderPrimary] });
    expect(buildMixedHomeRows(presentation, { sortBy: 'created' }).map((row) => row.key)).toEqual([
      `chat:${olderPrimary.automationGroup?.key}`,
      'chat:mid',
    ]);
  });
});

describe('home PR cache', () => {
  beforeEach(() => prStoreTesting.reset());

  it('picks the most recently seen valid PR reference', () => {
    expect(latestPrRef([
      { owner: 'a', repo: 'r', prNumber: 1, lastSeenAt: 10 },
      { owner: 'a', repo: 'r', prNumber: 2, lastSeenAt: 30 },
      { owner: 'a', repo: 'r', prNumber: 0, lastSeenAt: 99 },
      null,
    ])?.prNumber).toBe(2);
    expect(latestPrRef(null)).toBeNull();
  });

  it('dedupes loads, keeps the last value on failure and refreshes only when stale', async () => {
    const ref = { id: '1', sessionId: 's', owner: 'a', repo: 'r', prNumber: 7, url: '', firstSeenAt: 1, lastSeenAt: 1 };
    const listener = vi.fn();
    subscribeHomeSessionPr('k', listener);
    const load = vi.fn(async () => ({ ref, status: null }));
    expect(refreshHomeSessionPr('k', load, { now: 0, refreshKey: 'a' })).toBe(0);
    expect(refreshHomeSessionPr('k', load, { now: 0, refreshKey: 'a' })).toBe(0);
    expect(refreshHomeSessionPr('k', load, { now: 500, refreshKey: 'b' })).toBe(9_500);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    expect(load).toHaveBeenCalledTimes(1);
    expect(readHomeSessionPr('k')?.ref.prNumber).toBe(7);

    expect(refreshHomeSessionPr('k', load, { now: 5_000, refreshKey: 'a' })).toBe(0);
    expect(refreshHomeSessionPr('k', load, { now: 5_000, refreshKey: 'b' })).toBe(5_000);
    expect(refreshHomeSessionPr('k', load, { now: 5_000, refreshKey: 'a', eventful: true })).toBe(5_000);
    expect(load).toHaveBeenCalledTimes(1);

    const failing = vi.fn(async () => { throw new Error('offline'); });
    refreshHomeSessionPr('k', failing, { now: 20_000, refreshKey: 'b' });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
    expect(failing).toHaveBeenCalledTimes(1);
    expect(readHomeSessionPr('k')?.ref.prNumber).toBe(7);

    expect(refreshHomeSessionPr('k', load, { now: 35_000, refreshKey: 'b' })).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
    expect(refreshHomeSessionPr('k', load, { now: 35_000, refreshKey: 'b', eventful: true })).toBe(0);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(3));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('reloads edited menu associations immediately and rejects pre-edit reads', async () => {
    vi.useFakeTimers();
    try {
      const key = homeSessionPrCacheKey('0', 'd', 's', true);
      const ref = { id: '1', sessionId: 's', owner: 'a', repo: 'r', prNumber: 7, url: '', firstSeenAt: 1, lastSeenAt: 1 };
      let refs: HomeSessionPrInfo['ref'][] = [ref];
      const invoke = vi.fn(async (_device: string, channel: string) => channel.endsWith(':list') ? refs : []);
      const load = vi.fn((previous: HomeSessionPrInfo | null) => loadHomeSessionPr(invoke as never, 'd', 's', previous, true));
      refreshHomeSessionPr(key, load, { now: 1_000 });
      await vi.runAllTimersAsync();
      expect(readHomeSessionPr(key)?.ref.prNumber).toBe(7);

      refs = [{ ...ref, id: '2', prNumber: 8, pinned: true }];
      refreshHomeSessionPr(key, load, { now: 1_001 });
      expect(load).toHaveBeenCalledTimes(1);
      expireHomeSessionPr(key);
      expect(readHomeSessionPr(key)?.ref.prNumber).toBe(7);
      refreshHomeSessionPr(key, load, { now: 1_001 });
      await vi.runAllTimersAsync();
      expect(readHomeSessionPr(key)?.ref.prNumber).toBe(8);

      const stale = readHomeSessionPr(key);
      let finishOld!: (value: HomeSessionPrInfo | null) => void;
      refreshHomeSessionPr(key, () => new Promise(resolve => { finishOld = resolve; }), { now: 92_000 });
      refs = [];
      expireHomeSessionPr(key);
      refreshHomeSessionPr(key, load, { now: 92_001 });
      await vi.runAllTimersAsync();
      expect(readHomeSessionPr(key)).toBeNull();
      finishOld(stale);
      await vi.runAllTimersAsync();
      expect(readHomeSessionPr(key)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops superseded menu loads before they consume status RPC slots', async () => {
    vi.useFakeTimers();
    try {
      const key = homeSessionPrCacheKey('0', 'd', 's', true);
      const ref = { id: '1', sessionId: 's', owner: 'a', repo: 'r', prNumber: 7, url: '', firstSeenAt: 1, lastSeenAt: 1 };
      const gate = createLowPriorityReadGate();
      const replies: ((refs: typeof ref[]) => void)[] = [];
      const sent: string[] = [];
      const invoke = vi.fn((_device: string, channel: string, args: unknown[]) => gate.run(JSON.stringify([channel, args]), async () => {
        sent.push(channel);
        if (channel.endsWith(':list')) return new Promise<typeof ref[]>(resolve => replies.push(resolve));
        return [];
      }));
      for (let open = 0; open < 3; open++) {
        if (open) expireHomeSessionPr(key);
        refreshHomeSessionPr(key, previous => loadHomeSessionPr(invoke as never, 'd', 's', previous, true), { now: open });
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(replies).toHaveLength(3);
      replies[0]([ref]);
      replies[1]([ref]);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual(Array(3).fill('git-context:pr-refs:list'));
      replies[2]([{ ...ref, id: '2', prNumber: 8 }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.filter(channel => channel === 'git-context:pr-status')).toHaveLength(1);
      expect(readHomeSessionPr(key)?.ref.prNumber).toBe(8);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not continue a cancelled PR status read into the GitLab status RPC', async () => {
    const ref = { id: '1', sessionId: 's', owner: 'a', repo: 'r', prNumber: 7, url: '', firstSeenAt: 1, lastSeenAt: 1 };
    let finishGithub!: () => void;
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel.endsWith(':list')) return [ref, { ...ref, id: 'mr', provider: 'gitlab', host: 'git.example.com' }];
      if (channel === 'git-context:pr-status') return new Promise<never[]>(resolve => { finishGithub = () => resolve([]); });
      return [];
    });
    const load = loadHomeSessionPr(invoke as never, 'd', 's', null, true);
    await Promise.resolve();
    expect(finishGithub).toBeTypeOf('function');
    load.cancel();
    finishGithub();
    await load;
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual(['git-context:pr-refs:list', 'git-context:pr-status']);
  });

  it('re-reads references on task updates but skips status reads inside the computer cache window', async () => {
    const ref = { id: '1', sessionId: 's', owner: 'a', repo: 'r', prNumber: 7, url: '', firstSeenAt: 1, lastSeenAt: 1 };
    let refs = [ref];
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'git-context:pr-refs:list') return refs;
      const { queries } = args[0] as { queries: Array<{ prNumber: number }> };
      return queries.map(q => ({ owner: 'a', repo: 'r', prNumber: q.prNumber, ok: true, status: 'open' }));
    });
    const key = homeSessionPrCacheKey('reuse', 'd', 's');
    const listener = vi.fn();
    subscribeHomeSessionPr(key, listener);
    const channels = () => invoke.mock.calls.map(([, channel]) => channel);
    const refresh = async (now: number, refreshKey: string, eventful?: boolean) => {
      const settled = listener.mock.calls.length;
      refreshHomeSessionPr(key, (previous, load) => loadHomeSessionPr(invoke as never, 'd', 's', previous, false, load?.reuseStatuses), { now, refreshKey, eventful });
      await vi.waitFor(() => expect(listener.mock.calls.length).toBe(settled + 1));
    };
    await refresh(0, 'a');
    expect(channels()).toEqual(['git-context:pr-refs:list', 'git-context:pr-status']);
    invoke.mockClear();
    await refresh(15_000, 'b');
    expect(channels()).toEqual(['git-context:pr-refs:list']);
    expect(readHomeSessionPr(key)?.status).toMatchObject({ ok: true, status: 'open' });
    invoke.mockClear();
    refs = [ref, { ...ref, id: '2', prNumber: 8, lastSeenAt: 2 }];
    await refresh(30_000, 'c');
    expect(channels()).toEqual(['git-context:pr-refs:list', 'git-context:pr-status']);
    expect(readHomeSessionPr(key)?.ref.prNumber).toBe(8);
    invoke.mockClear();
    await refresh(45_000, 'c', true);
    expect(channels()).toEqual(['git-context:pr-refs:list', 'git-context:pr-status']);
    invoke.mockClear();
    await refresh(106_000, 'd');
    expect(channels()).toEqual(['git-context:pr-refs:list', 'git-context:pr-status']);
  });

  it('skips PR RPCs for unchanged rows on in-app Home resume inside the 60 s status cache window', async () => {
    const ref = { id: '1', sessionId: 's', owner: 'a', repo: 'r', prNumber: 7, url: '', firstSeenAt: 1, lastSeenAt: 1 };
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'git-context:pr-refs:list') return [ref];
      const { queries } = args[0] as { queries: Array<{ prNumber: number }> };
      return queries.map(q => ({ owner: 'a', repo: 'r', prNumber: q.prNumber, ok: true, status: 'open' }));
    });
    const key = homeSessionPrCacheKey('home-resume', 'd', 's');
    const listener = vi.fn();
    subscribeHomeSessionPr(key, listener);
    const runRefresh = (now: number, refreshKey: string, extra: { eventful?: boolean; reuseRecentStatuses?: boolean } = {}) =>
      refreshHomeSessionPr(
        key,
        (previous, load) => loadHomeSessionPr(invoke as never, 'd', 's', previous, false, load?.reuseStatuses),
        { now, refreshKey, ...extra },
      );

    expect(runRefresh(0, 'v1')).toBe(0);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    invoke.mockClear();

    expect(runRefresh(15_000, 'v1', { eventful: true, reuseRecentStatuses: true })).toBe(0);
    expect(invoke).not.toHaveBeenCalled();

    expect(runRefresh(25_000, 'v1', { eventful: true })).toBe(0);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual(['git-context:pr-refs:list', 'git-context:pr-status']);
    invoke.mockClear();

    expect(runRefresh(86_000, 'v1', { eventful: true, reuseRecentStatuses: true })).toBe(0);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(3));
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual(['git-context:pr-refs:list', 'git-context:pr-status']);
    invoke.mockClear();

    expect(runRefresh(136_000, 'v2')).toBe(0);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(4));
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual(['git-context:pr-refs:list']);
    invoke.mockClear();

    expect(runRefresh(151_000, 'v2', { eventful: true, reuseRecentStatuses: true })).toBe(0);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(5));
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual(['git-context:pr-refs:list', 'git-context:pr-status']);
  });

  it('keeps merged rows while polling closed, open, draft, failed and new references', async () => {
    const states = ['merged', 'merged', 'closed', 'open', 'draft', 'failure'];
    const refs = states.map((_, i) => ({
      id: String(i), sessionId: 's', owner: 'a', repo: 'r', prNumber: i + 1,
      url: '', firstSeenAt: 1, lastSeenAt: i, provider: i === 1 ? 'gitlab' : 'github',
    }));
    let selected = refs.slice(0, 3);
    const requested: number[] = [];
    const invoke = vi.fn(async (_: string, channel: string, args: unknown[]) => {
      if (channel === 'git-context:pr-refs:list') return selected;
      const { queries } = args[0] as { queries: typeof refs };
      return queries.map(q => {
        requested.push(q.prNumber);
        return { ...q, ok: states[q.prNumber - 1] !== 'failure', status: states[q.prNumber - 1] };
      });
    });
    let previous: HomeSessionPrInfo | null = null;
    const read = async (periodic: boolean) => {
      requested.length = 0;
      previous = await loadHomeSessionPr(invoke as never, 'd', 's', previous, true, false, periodic);
      return [...requested].sort();
    };
    expect(await read(false)).toEqual([1, 2, 3]);
    expect(await read(true)).toEqual([3]);
    selected = refs.slice(0, 2);
    expect(await read(true)).toEqual([]);
    states[0] = 'failure';
    expect(await read(false)).toEqual([1, 2]);
    expect(await read(true)).toEqual([1]);
    selected = refs.slice(3);
    expect(await read(true)).toEqual([4, 5, 6]);
    expect(await read(true)).toEqual([4, 5, 6]);
  });

  it('keeps the last known status of the same PR when the status lookup fails', async () => {
    const ref = { id: '1', sessionId: 's', owner: 'a', repo: 'r', prNumber: 7, url: '', firstSeenAt: 1, lastSeenAt: 1 };
    const merged = { owner: 'a', repo: 'r', prNumber: 7, ok: true, status: 'merged' };
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'git-context:pr-refs:list') return [ref];
      throw new Error('offline');
    }) as never;
    const previous = { ref, status: merged } as never;
    await expect(loadHomeSessionPr(invoke, 'd', 's', previous)).resolves.toEqual({ ref, status: merged });
    const other = { ref: { ...ref, prNumber: 8 }, status: { ...merged, prNumber: 8 } } as never;
    await expect(loadHomeSessionPr(invoke, 'd', 's', other)).resolves.toEqual({ ref, status: null });
  });

  describe('after the app is reopened', () => {
    afterEach(() => {
      vi.useRealTimers();
      storage.clear();
    });

    it('shows the last saved PR before refreshing it, per account, and forgets it on sign-out', async () => {
      vi.useFakeTimers();
      const ref = { id: '1', sessionId: 's', owner: 'a', repo: 'r', prNumber: 7, url: '', firstSeenAt: 1, lastSeenAt: 1 };
      const merged = { owner: 'a', repo: 'r', prNumber: 7, ok: true, status: 'merged' } as never;
      const persist = { deviceId: 'd', related: false, scope: '0', sessionId: 's', userId: 'u1' };
      refreshHomeSessionPr(homeSessionPrCacheKey('0', 'd', 's'), async () => ({ ref, status: merged }), { now: 1_000, persist });
      await vi.advanceTimersByTimeAsync(1_200);
      await vi.waitFor(() => expect(storage.size).toBe(1));

      prStoreTesting.reset();
      const key = homeSessionPrCacheKey('1', 'd', 's');
      const listener = vi.fn();
      subscribeHomeSessionPr(key, listener);
      await hydrateHomeSessionPr('1', 'u1');
      expect(listener).toHaveBeenCalledTimes(1);
      expect(readHomeSessionPr(key)).toEqual({ ref, status: merged });
      const load = vi.fn(async () => ({ ref, status: merged }));
      expect(refreshHomeSessionPr(key, load, { now: 2_000, persist: { ...persist, scope: '1' } })).toBe(0);
      expect(load).toHaveBeenCalledWith({ ref, status: merged }, { reuseStatuses: false });

      prStoreTesting.reset();
      const raced = homeSessionPrCacheKey('4', 'd', 's');
      const hydrating = hydrateHomeSessionPr('4', 'u1');
      refreshHomeSessionPr(raced, async () => { await hydrating; return { ref, status: null }; }, { now: 3_000, persist: { ...persist, scope: '4' } });
      await vi.waitFor(() => expect(readHomeSessionPr(raced)).toEqual({ ref, status: merged }));
      await vi.advanceTimersByTimeAsync(0);

      prStoreTesting.reset();
      const failed = homeSessionPrCacheKey('5', 'd', 's');
      refreshHomeSessionPr(failed, async () => { throw new Error('offline'); }, { now: 4_000, persist: { ...persist, scope: '5' } });
      await vi.advanceTimersByTimeAsync(0);
      await hydrateHomeSessionPr('5', 'u1');
      expect(readHomeSessionPr(failed)).toEqual({ ref, status: merged });

      prStoreTesting.reset();
      await hydrateHomeSessionPr('2', 'u2');
      expect(readHomeSessionPr(homeSessionPrCacheKey('2', 'd', 's'))).toBeNull();

      await clearHomeSessionPrCache();
      await hydrateHomeSessionPr('3', 'u1');
      expect(readHomeSessionPr(homeSessionPrCacheKey('3', 'd', 's'))).toBeNull();
      expect(storage.size).toBe(0);
    });
  });
});


it('loads the bounded PR list for glance and retains each known title through lookup failure', async () => {
  const refs = [1, 2, 3, 4].map(n => ({ id: String(n), sessionId: 's', owner: 'example', repo: 'app', prNumber: n, lastSeenAt: n }));
  const invoke = vi.fn(async (_device: string, channel: string) => channel.endsWith('list') ? refs :
    refs.map(ref => ({ ...ref, ok: true, status: 'merged', title: `Actual PR ${ref.prNumber}` }))) as any;
  const result = await loadHomeSessionPr(invoke, 'd', 's', null, true);
  expect([result, ...result!.additional!].map(row => row!.ref.prNumber)).toEqual([4, 3, 2]);
  expect(result!.status).toMatchObject({ title: 'Actual PR 4' });
  Object.assign(refs[0], { pinned: true });
  const pinned = await loadHomeSessionPr(invoke, 'd', 's', null, true);
  expect([pinned, ...pinned!.additional!].map(row => row!.ref.prNumber)).toEqual([1, 4, 3]);
  expect((await loadHomeSessionPr(invoke, 'd', 's'))!.ref.prNumber).toBe(4);
  invoke.mockImplementation(async (_device: string, channel: string) => { if (channel.endsWith('list')) return refs; throw new Error('offline'); });
  expect(await loadHomeSessionPr(invoke, 'd', 's', pinned, true)).toEqual(pinned);
});
