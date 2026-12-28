// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import type { MobileHomePresentation } from '@cindy/maker-shared/mobile-home';
import type { RemoteSession } from '@/session/types';
import type { MobileHomeTeammateTasksGrouping, MobileTeammateTasksSummary } from '@/session/teammateWorkspaceTasks';

const paper = vi.hoisted(() => ({ selected: 'none' as 'none' | 'custom', visibility: 100 }));
vi.mock('@/theme/wallpaper', async importOriginal => ({
  ...await importOriginal<typeof import('@/theme/wallpaper')>(),
  useWallpaper: () => ({ selected: paper.selected, appearance: { visibility: paper.visibility, blur: 0 } }),
}));

vi.mock('react-native-reanimated', async () => (await import('./homeRowFixture')).rowReanimatedModule(({ testID }: any) => el('i', { 'data-testid': testID })));
vi.mock('@/platform/gestureHandler', async () => (await import('./homeRowFixture')).rowGestureModule);
vi.mock('react-native', () => ({
  View: ({ children, testID, style }: any) => el('div', {
    'data-testid': testID, 'data-fill': Object.assign({}, ...[style].flat(Infinity)).backgroundColor,
  }, children),
  Pressable: ({ children, testID, onPress, accessibilityLabel, style }: any) =>
    el('button', { 'data-testid': testID, 'aria-label': accessibilityLabel, onClick: onPress,
      'data-height': Object.assign({}, ...[typeof style === 'function' ? style({ pressed: false }) : style].flat(Infinity)).minHeight }, children),
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
  LayoutAnimation: { configureNext: vi.fn(), Presets: { easeInEaseOut: {} } },
}));
vi.mock('lucide-react-native', () => ({
  ChevronDown: () => null,
  Circle: () => null,
  ChevronRight: () => null,
  CircleCheck: () => null,
  CircleDashed: () => null,
  LoaderCircle: () => null,
}));
vi.mock('@/session/SessionRightSpinner', () => ({
  SessionRightSpinner: ({ testID }: any) => el('span', { 'data-testid': testID }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: any) => el('span', { 'data-testid': testID }, children),
}));
vi.mock('@/components/RemoteCompanionAvatar', () => ({
  RemoteCompanionAvatar: ({ name }: any) => el('i', { 'data-testid': `mini-avatar.${name}` }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors, mode: 'light' }),
    useThemedStyles: (fn: (c: typeof tokens.lightColors) => unknown) => fn(tokens.lightColors),
  };
});
vi.mock('@/session/CompanionListRow', () => ({ COMPANION_ROW_AVATAR_SIZE: 44 }));
vi.mock('@/session/listDisclosureTransition', () => ({
  DisclosureItem: ({ children }: any) => el('div', null, children),
}));
vi.mock('@/utils/useMinuteNow', () => ({ useMinuteNow: () => Date.now() }));
vi.mock('@/session/sessionList', () => ({
  formatRemoteSessionSidebarTime: () => '2m',
}));

const {
  classifyMobileTeammateTasks,
  groupAssistantSessionKeysOf,
  groupHomeTeammateTasks,
  omitClaimedTeammateTasks,
  sameTeammateTaskGroupingMaps,
  useStableTeammateTaskGrouping,
} = await import('@/session/teammateWorkspaceTasks');
const { mergeTeammateTaskStatus } = await import('@cindy/maker-shared/teammate-status');
const { HomeTeammateNestedTasks, HomeTeammatesStripActiveTasks } = await import(
  '@/session/HomeTeammateTasks'
);
const { createHomeTaskContentPredicate } = await import('@/session/homeContentFilters');

const BOT_WS = '/Users/chris/.config/Cindy/owners/owner-1/bots/cindy-default/workspace';

function makeSession(overrides: Partial<RemoteSession> & { id: string; title: string }): RemoteSession {
  return {
    status: 'active',
    agentKind: 'codex',
    deviceLinkDeviceId: 'mac-1',
    deviceLinkDeviceName: 'Mac Studio',
    workingDir: BOT_WS,
    projectDir: BOT_WS,
    updatedAt: '2026-12-06T09:30:00Z',
    createdAt: '2026-12-06T09:00:00Z',
    taskTeammate: { id: 'cindy-default', name: 'Cindy' },
    ...overrides,
  } as RemoteSession;
}

function makeTeammateRow(botId: string, deviceId = 'mac-1', mainSessionId = 'main-s1'): HostedRemoteCollectionItem {
  return {
    key: `${deviceId}:${botId}`,
    host: { deviceId, deviceName: 'Mac Studio' },
    item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: botId },
      revision: '1',
      links: [
        { rel: 'conversation', target: { kind: 'session', sessionId: mainSessionId } },
      ],
      display: { title: botId === 'cindy-default' ? 'Cindy' : botId },
    },
  } as HostedRemoteCollectionItem;
}

let root: Root;
let container: HTMLDivElement;
let originalLanguage: string;

beforeEach(() => {
  originalLanguage = i18n.language;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  paper.selected = 'none';
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await i18n.changeLanguage(originalLanguage);
});

describe('teammateWorkspaceTasks (mobile Inbox parity)', () => {
  it('keeps read partner tasks pending and deduplicates lower Home without touching pinned tasks', () => {
    const errTask = makeSession({ id: 't-err', title: 'Fix CI timeout', updatedAt: '2026-12-06T09:40:00Z' });
    const runTask = makeSession({ id: 't-run', title: 'Run OIDC tests', updatedAt: '2026-12-06T09:45:00Z' });
    const unreadDone = makeSession({ id: 't-unread', title: 'Fresh summary', workingDir: '/repo/app', projectDir: '/repo/app', updatedAt: '2026-12-06T09:35:00Z' });
    const readTask = makeSession({ id: 't-read', title: 'Continue editing the draft', source: 'desktop', createdAt: '2026-12-01T08:00:00Z', updatedAt: '2026-12-01T09:00:00Z', lastActivityAt: '2026-12-01T09:00:00Z' });
    const silentTask = makeSession({ id: 't-silent', title: 'Quiet sync', source: 'desktop' });
    const pinnedTask = makeSession({ id: 't-pinned', title: 'Pinned active task', pinnedAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T09:50:00Z' });
    const mainChat = makeSession({ id: 'main-s1', title: 'Cindy' });
    const userTask = makeSession({ id: 't-user', title: 'Owner standalone task', workingDir: '/repo/app', projectDir: '/repo/app', taskTeammate: null });

    const activities = new Map<string, any>([
      ['t-err', { phase: 'error', attention: true }],
      ['t-unread', { phase: 'completed', attention: true }],
      ['t-silent', { phase: 'completed', attention: false, turnInboxPolicy: 'silent' }],
    ]);

    const grouping = groupHomeTeammateTasks({
      sessions: [errTask, runTask, unreadDone, readTask, silentTask, pinnedTask, mainChat, userTask],
      teammates: [makeTeammateRow('cindy-default')],
      cloudIds: new Set(),
      cindyIds: new Set(['cindy-default']),
      signals: {
        runningSessionIds: new Set(['t-run', 't-pinned']),
        getLiveActivity: (id) => activities.get(id) ?? null,
      },
      nowMs: Date.parse('2026-12-06T10:00:00Z'),
    });

    const cindyKey = JSON.stringify(['teammate', 'cindy']);
    const summary = grouping.byTeammateKey.get(cindyKey)!;
    expect(summary).toBeDefined();
    expect(summary.sidebarTasks.map((t) => t.session.id)).toEqual([
      't-err',
      't-pinned',
      't-run',
      't-unread',
      't-read',
    ]);
    expect(summary.archived).toHaveLength(0);
    expect(mergeTeammateTaskStatus('idle', summary)).toBe('error');

    expect(grouping.claimedSessionKeys.has('mac-1:t-err')).toBe(true);
    expect(grouping.claimedSessionKeys.has('mac-1:t-run')).toBe(true);
    expect(grouping.claimedSessionKeys.has('mac-1:t-read')).toBe(true);
    expect(grouping.claimedSessionKeys.has('mac-1:t-silent')).toBe(true);
    expect(grouping.claimedSessionKeys.has('mac-1:t-pinned')).toBe(false);

    const home = {
      pinned: [{ session: pinnedTask, pendingInteractionCount: 0 }],
      chats: [{ session: errTask, pendingInteractionCount: 1 }, { session: userTask, pendingInteractionCount: 0 }, { session: silentTask, pendingInteractionCount: 0 }],
      projects: [{ key: 'p1', sessionCount: 2, pendingInteractionCount: 0, sessions: [{ session: runTask, pendingInteractionCount: 0 }, { session: userTask, pendingInteractionCount: 0 }] }],
      overview: { all: 6, chats: 3, devices: 1, pinned: 1, projects: 1, waiting: 1 },
      deviceFilters: [],
      selectedDeviceId: null,
      primaryDevice: null,
    } as unknown as MobileHomePresentation;

    const deduped = omitClaimedTeammateTasks(home, grouping.claimedSessionKeys);
    expect(deduped.chats.map((i) => i.session.id)).toEqual(['t-user']);
    expect(deduped.projects[0]?.sessions.map((i) => i.session.id)).toEqual(['t-user']);
    expect(deduped.projects[0]?.sessionCount).toBe(1);
    expect(deduped.overview.chats).toBe(1);
    expect(deduped.overview.all).toBe(3);
    expect(deduped.pinned.map((i) => i.session.id)).toEqual(['t-pinned']);
  });

  it('excludes archived and snoozed tasks from needsYou/attention, decays offline running tasks, and resolves cross-device delegations', () => {
    const now = Date.parse('2026-12-06T10:00:00Z');
    const archivedErr = makeSession({
      id: 't-arch',
      title: 'Archived error',
      status: 'archived',
      interruptedTurnStartedAt: now - 1000,
    });
    const snoozedWait = makeSession({
      id: 't-snooze',
      title: 'Snoozed wait',
      snoozedUntil: '2026-12-07T00:00:00Z',
      snoozedAt: '2026-12-06T09:00:00Z',
    });
    const offlineRun = makeSession({
      id: 't-offline',
      title: 'Stale running on offline mac',
      deviceLinkDeviceId: 'mac-offline',
      taskTeammate: { id: 'bot-a', name: 'Bot A' },
      createdBySession: { kind: 'session', sessionId: 'main-a', deviceId: 'mac-1', botId: 'bot-a' },
    });
    const orcaWait = makeSession({
      id: 't-orca',
      title: 'Orca lead asking question',
      orcaHasPendingQuestion: true,
      taskTeammate: { id: 'bot-a', name: 'Bot A' },
      deviceLinkDeviceId: 'mac-2',
      createdBySession: { kind: 'session', sessionId: 'main-a', deviceId: 'mac-1', botId: 'bot-a' },
    });

    const grouping = groupHomeTeammateTasks({
      sessions: [archivedErr, snoozedWait, offlineRun, orcaWait],
      teammates: [makeTeammateRow('cindy-default', 'mac-1'), makeTeammateRow('bot-a', 'mac-1', 'main-a')],
      cloudIds: new Set(),
      cindyIds: new Set(['cindy-default']),
      signals: {
        runningSessionIds: new Set(['t-offline']),
        getLiveActivity: (id) =>
          id === 't-snooze'
            ? ({ phase: 'needs-interaction', attention: true } as any)
            : id === 't-offline'
              ? ({ phase: 'running', attention: false } as any)
              : null,
        isDeviceOnline: (devId) => devId !== 'mac-offline',
      },
      nowMs: now,
    });

    const cindySummary = grouping.byTeammateKey.get(JSON.stringify(['teammate', 'cindy']))!;
    expect(cindySummary.inbox).toHaveLength(0);
    expect(cindySummary.snoozed.map((t) => t.session.id)).toEqual(['t-snooze']);
    expect(cindySummary.archived.map((t) => t.session.id)).toEqual(['t-arch']);
    expect(cindySummary.sidebarTasks).toHaveLength(0);
    expect(mergeTeammateTaskStatus('idle', cindySummary)).toBe('idle');

    const botASummary = grouping.byTeammateKey.get(JSON.stringify(['mac-1', 'bot-a']))!;
    expect(botASummary).toBeDefined();
    expect(botASummary.inbox.map((t) => [t.session.id, t.status])).toEqual([
      ['t-offline', 'pending'],
      ['t-orca', 'awaiting'],
    ]);
    expect(botASummary.working).toHaveLength(0);
    expect(mergeTeammateTaskStatus('idle', botASummary)).toBe('awaiting');
  });

  it('attributes modern V2 send_to_session tasks via teammates following links even without legacy taskTeammate', () => {
    const now = Date.parse('2026-12-06T10:00:00Z');
    const v2Task = makeSession({
      id: 'v2-project-task',
      title: 'Project task via send_to_session',
      workingDir: '/Users/alice/projects/app',
      projectDir: '/Users/alice/projects/app',
      taskTeammate: null,
      createdBySession: null,
    });
    const teammateWithFollowing = makeTeammateRow('bot-v2', 'mac-1', 'main-v2');
    teammateWithFollowing.item.links.push({
      rel: 'following',
      target: { kind: 'session', sessionId: 'v2-project-task' },
    });

    const grouping = groupHomeTeammateTasks({
      sessions: [v2Task],
      teammates: [teammateWithFollowing],
      cloudIds: new Set(),
      cindyIds: new Set(),
      signals: {
        runningSessionIds: new Set(['v2-project-task']),
        getLiveActivity: () => null,
      },
      nowMs: now,
    });

    const summary = grouping.byTeammateKey.get(JSON.stringify(['mac-1', 'bot-v2']))!;
    expect(summary).toBeDefined();
    expect(summary.working.map((t) => t.session.id)).toEqual(['v2-project-task']);
    expect(summary.sidebarTasks.map((t) => t.session.id)).toEqual(['v2-project-task']);
  });

  it('keeps finished group default Cindy tasks in bots/cindy-default/workspace under the group and out of cindy-default partner and inbox', () => {
    const now = Date.parse('2026-10-16T09:00:00.000Z');
    const cindyHost: HostedRemoteCollectionItem = {
      key: 'mac-1:companion:cindy-default',
      host: { deviceId: 'mac-1', deviceName: 'Mac' },
      item: {
        ref: { kind: 'companion', id: 'cindy-default' },
        title: 'Cindy',
        updatedAt: now,
        links: [{ rel: 'main-session', target: { kind: 'session', sessionId: 'cindy-main' } }],
        data: {
          templateId: 'cindy',
          name: 'Cindy',
          status: 'active',
        },
      } as any,
    };
    const groupRow: HostedRemoteCollectionItem = {
      key: 'mac-1:group:group-live',
      host: { deviceId: 'mac-1', deviceName: 'Mac' },
      item: {
        ref: { kind: 'bot-group', id: 'group-live' },
        title: 'QA Group',
        updatedAt: now,
        links: [{ rel: 'assistant-session', target: { kind: 'session', sessionId: 'group-cindy-idle' } }],
        data: { name: 'QA Group' },
      } as any,
    };
    const idleGroupCindy = makeSession({
      id: 'group-cindy-idle',
      title: '群聊·Cindy · 回复OK',
      workingDir: '/Users/dev/owners/u1/bots/cindy-default/workspace',
      deviceLinkDeviceId: 'mac-1',
      taskTeammate: undefined,
      source: 'desktop',
    });

    const grouping = groupHomeTeammateTasks({
      sessions: [idleGroupCindy],
      teammates: [cindyHost],
      groups: [groupRow],
      cloudIds: new Set(),
      cindyIds: new Set(['cindy-default']),
      signals: { runningSessionIds: new Set(), getLiveActivity: () => null },
      nowMs: now,
    });

    expect(grouping.byGroupId.get('group-live')?.sidebarTasks.map((t) => t.session.id)).toEqual(['group-cindy-idle']);
    expect(grouping.byTeammateKey.size).toBe(0);
    expect(grouping.claimedSessionKeys.has('mac-1:group-cindy-idle')).toBe(true);
  });
});

describe('HomeTeammateNestedTasks & HomeTeammatesStripActiveTasks', () => {
  it.each(['list', 'icons'] as const)('expands all 22 tasks and returns to three in %s mode', async mode => {
    const sessions = Array.from({ length: 22 }, (_, index) =>
      makeSession({ id: `task-${index}`, title: `Task ${index}` }),
    );
    const summary = classifyMobileTeammateTasks(sessions, {
      runningSessionIds: new Set<string>(), getLiveActivity: () => null,
    }, Date.now());
    const onOpenTask = vi.fn();
    await act(async () => root.render(mode === 'list'
      ? el(HomeTeammateNestedTasks, {
          teammateKey: 'cindy', summary, expanded: true, lastPartner: true, onOpenTask,
        })
      : el(HomeTeammatesStripActiveTasks, {
          entries: summary.sidebarTasks.map(item => ({
            teammateKey: 'cindy', teammateName: 'Cindy', deviceId: 'mac-1',
            avatar: undefined, online: true, item,
          })),
          expanded: true, onToggleExpand: vi.fn(), onOpenTask,
        })));
    const rowPrefix = mode === 'list' ? 'home.teammateTask.' : 'home.teammatesStripTask.';
    const moreId = mode === 'list' ? 'home.teammateTasksMore.cindy' : 'home.teammatesStripTasksMore';
    const rows = () => Array.from(container.querySelectorAll<HTMLButtonElement>(`[data-testid^="${rowPrefix}"]`));
    const more = container.querySelector<HTMLButtonElement>(`[data-testid="${moreId}"]`)!;
    expect(rows()).toHaveLength(3);
    const previewLabel = more.textContent;
    await act(async () => more.click());
    expect(rows().map(row => row.dataset.testid)).toEqual(
      summary.sidebarTasks.map(item => `${rowPrefix}${item.session.id}`),
    );
    expect(previewLabel).toBe(`${i18n.t('devices.glance.showMore')} (19)`);
    expect(more.textContent).toBe(i18n.t('devices.glance.showLess'));
    await act(async () => rows()[21]!.click());
    expect(onOpenTask).toHaveBeenCalledWith(summary.sidebarTasks[21]!.session);
    await act(async () => more.click());
    expect(rows()).toHaveLength(3);
    expect(more.textContent).toBe(`${i18n.t('devices.glance.showMore')} (19)`);
  });

  it.each(['list', 'icons'] as const)('labels group-dispatched partner tasks with their source group in %s mode', async mode => {
    const north = makeSession({
      id: 'north-task',
      title: 'Review launch plan',
      updatedAt: '2026-12-06T09:50:00Z',
      createdBySession: { kind: 'session', sessionId: 'north-group', botId: 'cindy-default', groupName: '  North Team  ' },
    });
    const south = makeSession({
      id: 'south-task',
      title: 'Review launch plan',
      updatedAt: '2026-12-06T09:40:00Z',
      createdBySession: { kind: 'session', sessionId: 'south-group', botId: 'cindy-default', groupName: 'South Team' },
    });
    const plain = makeSession({
      id: 'plain-task',
      title: 'Review launch plan',
      updatedAt: '2026-12-06T09:30:00Z',
    });
    const summary = classifyMobileTeammateTasks(
      [north, south, plain],
      { runningSessionIds: new Set<string>(), getLiveActivity: () => null },
      Date.parse('2026-12-06T10:00:00Z'),
    );
    const onOpenTask = vi.fn();
    await act(async () => root.render(mode === 'list'
      ? el(HomeTeammateNestedTasks, {
          teammateKey: 'cindy', summary, expanded: true, lastPartner: true, onOpenTask,
        })
      : el(HomeTeammatesStripActiveTasks, {
          entries: summary.sidebarTasks.map(item => ({
            teammateKey: 'cindy', teammateName: 'Cindy', deviceId: 'mac-1',
            avatar: undefined, online: true, item,
          })),
          expanded: true, onToggleExpand: vi.fn(), onOpenTask,
        })));
    const rowPrefix = mode === 'list' ? 'home.teammateTask.' : 'home.teammatesStripTask.';
    const row = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${rowPrefix}${id}"]`)!;
    expect(row('north-task').textContent).toContain('North Team');
    expect(row('south-task').textContent).toContain('South Team');
    expect(row('plain-task').textContent).not.toContain('North Team');
    expect(row('plain-task').textContent).not.toContain('South Team');
    expect(row('north-task').getAttribute('aria-label')).toContain('North Team');
    expect(row('south-task').getAttribute('aria-label')).toContain('South Team');
  });

  it('hides the avatar strip summary count when tasks are only running or reported', async () => {
    await i18n.changeLanguage('en');
    const sessions = [
      makeSession({ id: 'task-running', title: 'Running task' }),
      makeSession({ id: 'task-reported', title: 'Reported task' }),
    ];
    const summary = classifyMobileTeammateTasks(sessions, {
      runningSessionIds: new Set(['task-running']),
      getLiveActivity: sessionId => sessionId === 'task-reported'
        ? ({ phase: 'completed', attention: true } as any)
        : null,
    }, Date.parse('2026-12-06T10:00:00Z'));
    expect(summary.awaitingCount).toBe(0);
    expect(summary.sidebarTasks).toHaveLength(2);
    const entries = summary.sidebarTasks.map(item => ({
      teammateKey: 'cindy', teammateName: 'Cindy', deviceId: 'mac-1', avatar: undefined, online: true, item,
    }));
    await act(async () => root.render(el(HomeTeammatesStripActiveTasks, {
      entries, expanded: false, onToggleExpand: vi.fn(), onOpenTask: vi.fn(),
    })));
    const toggle = container.querySelector('[data-testid="home.teammatesStripTasksToggle"]')!;
    expect(toggle.textContent).toBe('');
    expect(toggle.getAttribute('aria-label')).toBe([i18n.t('devices.companions.expandNested'), i18n.t('devices.list.a11y.running'), i18n.t('devices.glance.unread')].join(', '));

    await act(async () => root.render(el(HomeTeammatesStripActiveTasks, {
      entries, expanded: true, onToggleExpand: vi.fn(), onOpenTask: vi.fn(),
    })));
    const expandedToggle = container.querySelector('[data-testid="home.teammatesStripTasksToggle"]')!;
    expect(expandedToggle.textContent).toBe('');
    expect(expandedToggle.getAttribute('aria-label')).toBe([i18n.t('devices.companions.collapseNested'), i18n.t('devices.list.a11y.running'), i18n.t('devices.glance.unread')].join(', '));
    expect(container.querySelectorAll('[data-testid^="home.teammatesStripTask."]')).toHaveLength(2);
  });

  it.each([
    ['zh-CN', 1, '1 项需回应'],
    ['zh-CN', 2, '2 项需回应'],
    ['en', 1, '1 session needs your response'],
    ['en', 2, '2 sessions need your response'],
  ] as const)('counts only awaiting tasks in the avatar strip summary (%s, %i awaiting)', async (locale, waiting, label) => {
    await i18n.changeLanguage(locale);
    const sessions = [
      ...Array.from({ length: waiting }, (_, index) => makeSession({ id: `waiting-${index}`, title: `Waiting ${index}` })),
      makeSession({ id: 'running', title: 'Running' }),
      makeSession({ id: 'reported', title: 'Reported' }),
    ];
    const summary = classifyMobileTeammateTasks(sessions, {
      runningSessionIds: new Set(['running']),
      getLiveActivity: sessionId => sessionId.startsWith('waiting-')
        ? ({ phase: 'needs-interaction', attention: true } as any)
        : sessionId === 'reported'
          ? ({ phase: 'completed', attention: true } as any)
          : null,
    }, Date.parse('2026-12-06T10:00:00Z'));
    expect(summary.awaitingCount).toBe(waiting);
    expect(summary.sidebarTasks).toHaveLength(waiting + 2);
    const entries = summary.sidebarTasks.map(item => ({
      teammateKey: 'cindy', teammateName: 'Cindy', deviceId: 'mac-1', avatar: undefined, online: true, item,
    }));
    await act(async () => root.render(el(HomeTeammatesStripActiveTasks, {
      entries, expanded: false, onToggleExpand: vi.fn(), onOpenTask: vi.fn(),
    })));
    const toggle = container.querySelector('[data-testid="home.teammatesStripTasksToggle"]')!;
    expect(toggle.textContent).toBe(label);
    expect(toggle.getAttribute('aria-label')).toBe([label, i18n.t('devices.list.a11y.running'), i18n.t('devices.glance.unread')].join(', '));
  });

  it('hides the avatar strip summary when there are no active tasks', async () => {
    await act(async () => root.render(el(HomeTeammatesStripActiveTasks, {
      entries: [], expanded: false, onToggleExpand: vi.fn(), onOpenTask: vi.fn(),
    })));
    expect(container.childElementCount).toBe(0);
  });

  it('renders List Mode nested active tasks without a home-chat row and opens the task directly on tap', async () => {
    const tRun = makeSession({ id: 't-run', title: 'Run unit tests' });
    const tSettled = makeSession({ id: 't-settled', title: 'Old done task', status: 'archived' });
    const tRead = makeSession({ id: 't-read', title: 'Continue reviewing the draft', source: 'desktop', lastTurnEndedAt: 1765012000000 });
    const summary = classifyMobileTeammateTasks(
      [tRun, tSettled, tRead],
      { runningSessionIds: new Set(['t-run']), getLiveActivity: () => null },
      Date.now(),
    );
    const onOpenTask = vi.fn();

    await act(async () => {
      root.render(
        el(HomeTeammateNestedTasks, {
          teammateKey: 'cindy',
          summary,
          expanded: true,
          lastPartner: false,
          onOpenTask,
        }),
      );
    });

    expect(container.textContent).toContain('Run unit tests');
    expect(container.textContent).not.toContain('Old done task');
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="home.teammateTask.t-read"]');
    expect(btn!.dataset.height).toBe('34');
    expect(container.querySelector('[data-testid="home.teammateTasks.cindy"]')!.hasAttribute('data-fill')).toBe(false);
    await act(async () => btn!.click());
    expect(onOpenTask).toHaveBeenCalledWith(tRead);

    await act(async () => {
      root.render(
        el(HomeTeammateNestedTasks, {
          teammateKey: 'cindy',
          summary,
          expanded: false,
          lastPartner: false,
          onOpenTask,
        }),
      );
    });
    expect(container.querySelector('[data-testid="home.teammateTasks.cindy"]')).toBeNull();
  });

  it('renders Avatar Mode collapsible active tasks strip and opens the tapped task directly', async () => {
    paper.selected = 'custom';
    const tErr = makeSession({ id: 't-err', title: 'Fix login bug' });
    const summary = classifyMobileTeammateTasks(
      [tErr],
      {
        runningSessionIds: new Set(),
        getLiveActivity: () => ({ phase: 'error', attention: true } as any),
      },
      Date.now(),
    );
    const onToggle = vi.fn();
    const onOpenTask = vi.fn();

    await act(async () => {
      root.render(
        el(HomeTeammatesStripActiveTasks, {
          entries: [
            {
              teammateKey: 'cindy',
              teammateName: 'Cindy',
              deviceId: 'mac-1',
              avatar: undefined,
              online: true,
              item: summary.sidebarTasks[0]!,
            },
          ],
          expanded: true,
          onToggleExpand: onToggle,
          onOpenTask,
        }),
      );
    });

    const { wallpaperReadingFill } = await import('@/theme/wallpaper');
    const { lightColors } = await import('@/theme/tokens');
    expect(container.querySelector('[data-testid="home.teammatesStripTasks"]')!.getAttribute('data-fill'))
      .toBe(wallpaperReadingFill(lightColors.surface, 'light', { visibility: 100, blur: 0 }));
    expect(container.querySelector('[data-testid="home.teammatesStripTasksSectionToggle.inbox"]')).toBeNull();
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="home.teammatesStripTasksToggle"]');
    expect(toggle!.dataset.height).toBe('32');
    expect(toggle!.textContent).toBe('');
    expect(toggle!.getAttribute('aria-label')).toBe([i18n.t('devices.companions.collapseNested'), i18n.t('devices.companions.status.failed')].join(', '));
    await act(async () => toggle!.click());
    expect(onToggle).toHaveBeenCalledTimes(1);

    const taskBtn = container.querySelector<HTMLButtonElement>('[data-testid="home.teammatesStripTask.t-err"]');
    expect(taskBtn!.dataset.height).toBe('34');
    await act(async () => taskBtn!.click());
    expect(onOpenTask).toHaveBeenCalledWith(tErr);
  });

  it('groups default group Cindy tasks under the group and keeps group-partner tasks under their own teammate while claiming snoozed partner tasks', () => {
    const now = Date.parse('2026-12-06T10:00:00Z');
    const teammateRow: HostedRemoteCollectionItem = {
      key: 'mac-1:bot-1',
      host: { deviceId: 'mac-1', deviceName: 'Mac' },
      item: {
        ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
        display: { title: 'Mimi' },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'main-bot-1' } }],
        revision: '1',
      },
    };
    const groupRow: HostedRemoteCollectionItem = {
      key: 'mac-1:group-1',
      host: { deviceId: 'mac-1', deviceName: 'Mac' },
      item: {
        ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'group-1' },
        display: { title: 'Dev Group' },
        links: [{ rel: 'assistant-session', target: { kind: 'session', sessionId: 'group-cindy-main' } }],
        revision: '1',
      },
    };

    const groupMain = makeSession({
      id: 'group-cindy-main',
      title: 'Group Cindy Main',
      workingDir: '/Users/dev/app',
      projectDir: '/Users/dev/app',
      taskTeammate: undefined,
      userSendAt: '2026-12-06T09:50:00Z',
    });
    const groupChild = makeSession({
      id: 'group-cindy-child',
      title: 'Group Cindy Child',
      workingDir: '/Users/dev/app',
      projectDir: '/Users/dev/app',
      taskTeammate: undefined,
      userSendAt: '2026-12-06T09:51:00Z',
      createdBySession: { kind: 'session', sessionId: 'group-cindy-main' },
    });
    const groupSnoozed = makeSession({
      ...groupChild,
      id: 'group-cindy-snoozed',
      title: 'Snoozed group task',
      snoozedUntil: '2026-12-06T18:00:00Z',
      snoozedAt: '2026-12-06T09:55:00Z',
    });
    const groupHandled = makeSession({ ...groupChild, id: 'group-cindy-handled', status: 'archived' });
    const partnerGroupTask = makeSession({
      id: 'partner-group-child',
      title: 'Partner Group Child',
      workingDir: '/Users/dev/app',
      projectDir: '/Users/dev/app',
      taskTeammate: undefined,
      userSendAt: '2026-12-06T09:52:00Z',
      createdBySession: { kind: 'session', sessionId: 'lane-1', botId: 'bot-1', botName: 'Mimi' },
    });
    const partnerSnoozed = makeSession({
      id: 'partner-snoozed',
      title: 'Snoozed Partner Task',
      workingDir: '/Users/dev/app',
      projectDir: '/Users/dev/app',
      taskTeammate: undefined,
      snoozedUntil: '2026-12-06T18:00:00Z',
      createdBySession: { kind: 'session', sessionId: 'main-bot-1', botId: 'bot-1' },
    });
    const partnerPinned = makeSession({
      id: 'partner-pinned',
      title: 'Pinned Partner Task',
      workingDir: '/Users/dev/app',
      projectDir: '/Users/dev/app',
      taskTeammate: undefined,
      userSendAt: '2026-12-06T09:53:00Z',
      pinnedAt: '2026-12-06T09:00:00Z',
      createdBySession: { kind: 'session', sessionId: 'main-bot-1', botId: 'bot-1' },
    });

    const allSessions = [groupMain, groupChild, groupSnoozed, groupHandled, partnerGroupTask, partnerSnoozed, partnerPinned];
    const classifyAt = (nowMs: number) => groupHomeTeammateTasks({
      sessions: allSessions,
      teammates: [teammateRow],
      groups: [groupRow],
      cloudIds: new Set(),
      cindyIds: new Set(),
      signals: {
        runningSessionIds: new Set(),
        getLiveActivity: () => null,
      },
      nowMs,
    });

    const grouped = classifyAt(now);
    const groupSummary = grouped.byGroupId.get('group-1');
    expect(groupSummary?.sidebarTasks.map((t) => t.session.id).sort()).toEqual([
      'group-cindy-child',
      'group-cindy-main',
    ]);

    const botKey = JSON.stringify(['mac-1', 'bot-1']);
    const botSummary = grouped.byTeammateKey.get(botKey);
    expect(botSummary?.sidebarTasks.map((t) => t.session.id)).toEqual(['partner-group-child']);
    expect(botSummary?.snoozed.map((t) => t.session.id)).toEqual(['partner-snoozed']);

    expect(grouped.claimedSessionKeys.has('mac-1:group-cindy-main')).toBe(true);
    expect(grouped.claimedSessionKeys.has('mac-1:group-cindy-child')).toBe(true);
    expect(grouped.claimedSessionKeys.has('mac-1:partner-group-child')).toBe(true);
    expect(grouped.claimedSessionKeys.has('mac-1:partner-snoozed')).toBe(true);
    expect(grouped.claimedSessionKeys.has('mac-1:partner-pinned')).toBe(false);
    expect(groupSummary?.snoozed.map(({ session }) => session.id)).toEqual(['group-cindy-snoozed']);
    expect(grouped.claimedSessionKeys.has('mac-1:group-cindy-snoozed')).toBe(true);
    expect(grouped.claimedSessionKeys.has('mac-1:group-cindy-handled')).toBe(false);
    const expired = classifyAt(Date.parse('2026-12-06T18:00:00Z'));
    expect(expired.byGroupId.get('group-1')?.sidebarTasks.map(({ session }) => session.id)).toContain('group-cindy-snoozed');
    expect(expired.claimedSessionKeys.has('mac-1:group-cindy-snoozed')).toBe(true);

    const groupSilent = makeSession({
      id: 'group-cindy-silent',
      title: 'Silent Group Task',
      workingDir: '/Users/dev/muted-app',
      projectDir: '/Users/dev/muted-app',
      taskTeammate: undefined,
      userSendAt: '2026-12-06T09:56:00Z',
      createdBySession: { kind: 'session', sessionId: 'group-cindy-main', groupId: 'group-1' },
    });
    const groupPinned = makeSession({
      id: 'group-cindy-pinned',
      title: 'Pinned Group Task',
      workingDir: '/Users/dev/app',
      projectDir: '/Users/dev/app',
      taskTeammate: undefined,
      pinnedAt: '2026-12-06T09:00:00Z',
      createdBySession: { kind: 'session', sessionId: 'group-cindy-main', groupId: 'group-1' },
    });
    const mutedGrouped = groupHomeTeammateTasks({
      sessions: [groupMain, groupSilent, groupPinned],
      teammates: [teammateRow],
      groups: [groupRow],
      cloudIds: new Set(),
      cindyIds: new Set(),
      signals: {
        runningSessionIds: new Set(),
        getLiveActivity: (sessionId) =>
          sessionId === 'group-cindy-silent'
            ? { sessionId, phase: 'completed', compactDetail: '', attention: false, turnInboxPolicy: 'silent' }
            : null,
      },
      nowMs: now,
    });
    expect(mutedGrouped.byGroupId.get('group-1')?.sidebarTasks.map((t) => t.session.id)).toEqual(['group-cindy-main']);
    expect(mutedGrouped.claimedSessionKeys.has('mac-1:group-cindy-silent')).toBe(true);
    expect(mutedGrouped.claimedSessionKeys.has('mac-1:group-cindy-pinned')).toBe(false);
    expect(groupAssistantSessionKeysOf({
      sessions: allSessions, teammates: [teammateRow], groups: [groupRow], cloudIds: new Set(), cindyIds: new Set(),
    })).toEqual(grouped.groupAssistantSessionKeys);
    expect(grouped.groupAssistantSessionKeys.has('mac-1:group-cindy-main')).toBe(true);
    expect(grouped.groupAssistantSessionKeys.has('mac-1:group-cindy-child')).toBe(true);
    expect(grouped.groupAssistantSessionKeys.has('mac-1:group-cindy-snoozed')).toBe(true);
    expect(grouped.groupAssistantSessionKeys.has('mac-1:partner-group-child')).toBe(false);

    const hidePartners = createHomeTaskContentPredicate({
      projects: 'all',
      vendor: 'all',
      lastActivity: 'all',
      teammates: 'none',
    }, now);
    expect(hidePartners(
      { session: groupMain, lastActivityAt: groupMain.lastActivityAt ?? '' },
      () => undefined,
      () => grouped.groupAssistantSessionKeys.has('mac-1:group-cindy-main'),
    )).toBe(false);
    expect(hidePartners(
      { session: groupChild, lastActivityAt: groupChild.lastActivityAt ?? '' },
      () => undefined,
      () => grouped.groupAssistantSessionKeys.has('mac-1:group-cindy-child'),
    )).toBe(false);
    expect(hidePartners(
      {
        session: makeSession({
          id: 'group-direct-child',
          title: 'Direct group child',
          createdBySession: { kind: 'session', sessionId: 'group-cindy-main', groupId: 'group-1' },
        }),
        lastActivityAt: new Date(now).toISOString(),
      },
      () => undefined,
      () => false,
    )).toBe(false);
    expect(hidePartners(
      { session: makeSession({ id: 'own-1', title: 'Own' }), lastActivityAt: new Date(now).toISOString() },
      () => undefined,
      () => false,
    )).toBe(true);
  });

  it('splits mobile nested partner tasks into inbox and working sections with independent 4-row folds', async () => {
    const oldInbox = Array.from({ length: 5 }, (_, index) =>
      makeSession({
        id: `m-inbox-${index + 1}`,
        title: `Mobile inbox ${index + 1}`,
        lastActivityAt: `2026-12-0${index + 1}T09:00:00Z`,
      }),
    );
    const liveWorking = makeSession({
      id: 'm-working-1',
      title: 'Mobile running task',
      lastActivityAt: '2026-12-06T11:55:00Z',
    });
    const summary = classifyMobileTeammateTasks(
      [...oldInbox, liveWorking],
      {
        runningSessionIds: new Set([liveWorking.id]),
        getLiveActivity: () => null,
      },
      Date.parse('2026-12-06T12:00:00Z'),
    );

    await act(async () => {
      root.render(
        el(HomeTeammateNestedTasks, {
          teammateKey: 'mac-1:bot-1',
          summary,
          expanded: true,
          lastPartner: true,
          onOpenTask: vi.fn(),
        }),
      );
    });
    expect(container.querySelector('[data-testid="home.teammateTasksSection.mac-1:bot-1.inbox"]')).toBeNull();
    expect(container.querySelector('[data-testid="home.teammateTasksSection.mac-1:bot-1.working"]')).toBeNull();
    const rows = [...container.querySelectorAll('[data-testid^="home.teammateTask."]')];
    expect(rows).toHaveLength(3);
    expect(rows[0]?.getAttribute('data-testid')).toBe('home.teammateTask.m-working-1');
  });

  it('announces each partner task status on mobile nested rows and icon-strip rows', async () => {
    const tErr = makeSession({ id: 't-err', title: 'Fix CI timeout', updatedAt: '2026-12-06T09:50:00Z' });
    const tWait = makeSession({ id: 't-wait', title: 'Confirm deploy', updatedAt: '2026-12-06T09:45:00Z' });
    const tRun = makeSession({ id: 't-run', title: 'Run tests', updatedAt: '2026-12-06T09:40:00Z' });
    const tUnread = makeSession({ id: 't-unread', title: 'Fresh summary', updatedAt: '2026-12-06T09:35:00Z' });
    const tIdle = makeSession({ id: 't-idle', title: 'Read follow-up', updatedAt: '2026-12-06T09:30:00Z' });
    const activities = new Map<string, any>([
      ['t-err', { phase: 'error', attention: true }],
      ['t-wait', { phase: 'needs-interaction', attention: true }],
      ['t-unread', { phase: 'completed', attention: true }],
    ]);
    const summary = classifyMobileTeammateTasks(
      [tErr, tWait, tRun, tUnread, tIdle],
      {
        runningSessionIds: new Set(['t-run']),
        getLiveActivity: (id) => activities.get(id) ?? null,
      },
      Date.parse('2026-12-06T10:00:00Z'),
    );
    const expectedLabels = new Map([
      ['t-err', i18n.t('devices.companions.status.failed')],
      ['t-wait', i18n.t('devices.companions.avatarStatus.awaiting')],
      ['t-run', i18n.t('devices.list.a11y.running')],
      ['t-unread', i18n.t('devices.glance.unread')],
      ['t-idle', i18n.t('devices.glance.canContinue')],
    ]);

    await act(async () => {
      root.render(el(HomeTeammateNestedTasks, {
        teammateKey: 'cindy', summary, expanded: true, lastPartner: true, onOpenTask: vi.fn(),
      }));
    });
    const more = container.querySelector<HTMLButtonElement>('[data-testid="home.teammateTasksMore.cindy"]')!;
    await act(async () => more.click());
    for (const item of summary.sidebarTasks) {
      const row = container.querySelector<HTMLButtonElement>(`[data-testid="home.teammateTask.${item.session.id}"]`)!;
      expect(row.getAttribute('aria-label')).toBe(`${item.session.title}, ${expectedLabels.get(item.session.id)}`);
    }

    const entries = summary.sidebarTasks.map(item => ({
      teammateKey: 'cindy', teammateName: 'Cindy', deviceId: 'mac-1',
      avatar: undefined, online: true, item,
    }));
    await act(async () => {
      root.render(el(HomeTeammatesStripActiveTasks, {
        entries, expanded: true, onToggleExpand: vi.fn(), onOpenTask: vi.fn(),
      }));
    });
    const stripMore = container.querySelector<HTMLButtonElement>('[data-testid="home.teammatesStripTasksMore"]')!;
    await act(async () => stripMore.click());
    for (const item of summary.sidebarTasks) {
      const row = container.querySelector<HTMLButtonElement>(`[data-testid="home.teammatesStripTask.${item.session.id}"]`)!;
      expect(row.getAttribute('aria-label')).toBe(`Cindy, ${item.session.title}, ${expectedLabels.get(item.session.id)}`);
    }
  });

  it('announces collapsed icon-strip status indicators that the summary text does not mention', async () => {
    const tErr = makeSession({ id: 't-err', title: 'Fix CI timeout', updatedAt: '2026-12-06T09:50:00Z' });
    const tWait = makeSession({ id: 't-wait', title: 'Confirm deploy', updatedAt: '2026-12-06T09:45:00Z' });
    const tRun = makeSession({ id: 't-run', title: 'Run tests', updatedAt: '2026-12-06T09:40:00Z' });
    const tUnread = makeSession({ id: 't-unread', title: 'Fresh summary', updatedAt: '2026-12-06T09:35:00Z' });
    const activities = new Map<string, any>([
      ['t-err', { phase: 'error', attention: true }],
      ['t-wait', { phase: 'needs-interaction', attention: true }],
      ['t-unread', { phase: 'completed', attention: true }],
    ]);
    const summary = classifyMobileTeammateTasks(
      [tErr, tWait, tRun, tUnread],
      { runningSessionIds: new Set(['t-run']), getLiveActivity: (id) => activities.get(id) ?? null },
      Date.parse('2026-12-06T10:00:00Z'),
    );
    await act(async () => {
      root.render(el(HomeTeammatesStripActiveTasks, {
        entries: summary.sidebarTasks.map(item => ({
          teammateKey: 'cindy', teammateName: 'Cindy', deviceId: 'mac-1',
          avatar: undefined, online: true, item,
        })),
        expanded: false, onToggleExpand: vi.fn(), onOpenTask: vi.fn(),
      }));
    });
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="home.teammatesStripTasksToggle"]')!;
    const label = toggle.getAttribute('aria-label') ?? '';
    expect(label).toContain(i18n.t('devices.companions.status.failed'));
    expect(label).toContain(i18n.t('devices.companions.needsResponse', { count: 1 }));
    expect(label).toContain(i18n.t('devices.list.a11y.running'));
    expect(label).toContain(i18n.t('devices.glance.unread'));
  });

  it('announces both the source group and status for group-dispatched partner tasks', async () => {
    const grouped = makeSession({
      id: 'grouped-task',
      title: 'Fix CI timeout',
      updatedAt: '2026-12-06T09:50:00Z',
      createdBySession: { kind: 'session', sessionId: 'north-group', botId: 'cindy-default', groupName: 'North Team' },
    });
    const summary = classifyMobileTeammateTasks(
      [grouped],
      { runningSessionIds: new Set<string>(), getLiveActivity: () => null },
      Date.parse('2026-12-06T10:00:00Z'),
    );
    const status = i18n.t('devices.glance.canContinue');
    await act(async () => {
      root.render(el(HomeTeammateNestedTasks, {
        teammateKey: 'cindy', summary, expanded: true, lastPartner: true, onOpenTask: vi.fn(),
      }));
    });
    const row = container.querySelector<HTMLButtonElement>('[data-testid="home.teammateTask.grouped-task"]')!;
    expect(row.getAttribute('aria-label')).toBe(`Fix CI timeout, North Team, ${status}`);

    await act(async () => {
      root.render(el(HomeTeammatesStripActiveTasks, {
        entries: summary.sidebarTasks.map(item => ({
          teammateKey: 'cindy', teammateName: 'Cindy', deviceId: 'mac-1',
          avatar: undefined, online: true, item,
        })),
        expanded: true, onToggleExpand: vi.fn(), onOpenTask: vi.fn(),
      }));
    });
    const stripRow = container.querySelector<HTMLButtonElement>('[data-testid="home.teammatesStripTask.grouped-task"]')!;
    expect(stripRow.getAttribute('aria-label')).toBe(`Cindy, Fix CI timeout, North Team, ${status}`);
  });
});

describe('sameTeammateTaskGroupingMaps & useStableTeammateTaskGrouping', () => {
  const now = Date.parse('2026-12-20T10:00:00Z');
  const groupRow: HostedRemoteCollectionItem = {
    key: 'mac-1:group-1',
    host: { deviceId: 'mac-1', deviceName: 'Mac' },
    item: {
      ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'group-1' },
      display: { title: 'Dev Group' },
      links: [],
      revision: '1',
    },
  };
  const owner = { id: 'bot-1', name: 'Mimi' };
  const running = makeSession({ id: 't-run', title: 'Run tests', taskTeammate: owner, workingDir: '/repo/bot-1', projectDir: '/repo/bot-1' });
  const unread = makeSession({ id: 't-unread', title: 'Fresh summary', taskTeammate: owner, workingDir: '/repo/bot-1', projectDir: '/repo/bot-1',
    lastTurnEndedAt: 1765012000000 });
  const groupTask = makeSession({ id: 'group-cindy-main', title: 'Group Cindy Main', workingDir: '/work/dev/app', projectDir: '/work/dev/app',
    taskTeammate: undefined, userSendAt: '2026-12-06T09:50:00Z',
    createdBySession: { kind: 'session', sessionId: 'main', groupId: 'group-1' } });
  const group = (options: { sessions?: RemoteSession[]; running?: string[] } = {}) => groupHomeTeammateTasks({
    sessions: options.sessions ?? [running, unread, groupTask],
    teammates: [makeTeammateRow('bot-1')],
    groups: [groupRow],
    cloudIds: new Set(),
    cindyIds: new Set(),
    signals: {
      runningSessionIds: new Set(options.running ?? ['t-run']),
      getLiveActivity: sessionId => sessionId === 't-unread' ? ({ sessionId, phase: 'completed', attention: true } as any) : null,
    },
    nowMs: now,
  });
  const botKey = JSON.stringify(['mac-1', 'bot-1']);

  it('treats a regrouping of identical input as equal for every map while real changes stay unequal', () => {
    const base = group();
    const regrouped = group();
    expect(regrouped.byTeammateKey).not.toBe(base.byTeammateKey);
    expect(regrouped.byGroupId).not.toBe(base.byGroupId);
    expect(sameTeammateTaskGroupingMaps(base.byTeammateKey, regrouped.byTeammateKey)).toBe(true);
    expect(sameTeammateTaskGroupingMaps(base.byGroupId, regrouped.byGroupId)).toBe(true);
    expect(base.byTeammateKey.get(botKey)?.unreadDoneCount).toBe(1);
    expect(base.byTeammateKey.get(botKey)?.working).toHaveLength(1);

    const archived = group({ sessions: [{ ...running, status: 'archived' }, unread, groupTask] });
    expect(sameTeammateTaskGroupingMaps(base.byTeammateKey, archived.byTeammateKey)).toBe(false);
    const moved = group({ running: [] });
    expect(sameTeammateTaskGroupingMaps(base.byTeammateKey, moved.byTeammateKey)).toBe(false);
    const reidentified = group({ sessions: [{ ...running }, unread, groupTask] });
    expect(sameTeammateTaskGroupingMaps(base.byTeammateKey, reidentified.byTeammateKey)).toBe(false);
    const pinnedGroupTask = group({ sessions: [running, unread, { ...groupTask, pinnedAt: '2026-12-06T09:00:00Z' }] });
    expect(sameTeammateTaskGroupingMaps(base.byTeammateKey, pinnedGroupTask.byTeammateKey)).toBe(true);
    expect(sameTeammateTaskGroupingMaps(base.byGroupId, pinnedGroupTask.byGroupId)).toBe(false);
  });

  it('reports any changed summary or task field, and never calls an unknown shape equal', () => {
    const base = group();
    const summary = base.byTeammateKey.get(botKey)!;
    const withSummary = (next: unknown) => new Map(base.byTeammateKey).set(botKey, next as MobileTeammateTasksSummary);
    const unequal = (next: unknown) => expect(sameTeammateTaskGroupingMaps(base.byTeammateKey, withSummary(next))).toBe(false);
    const copy = (value: MobileTeammateTasksSummary): MobileTeammateTasksSummary => ({
      ...value,
      ...Object.fromEntries((['allTasks', 'sidebarTasks', 'inbox', 'working', 'snoozed', 'archived'] as const)
        .map(key => [key, value[key].map(item => ({ ...item }))])),
      unreadDoneKeys: [...value.unreadDoneKeys],
    });
    expect(sameTeammateTaskGroupingMaps(base.byTeammateKey, withSummary(copy(summary)))).toBe(true);

    for (const key of ['inboxCount', 'workingCount', 'snoozedCount', 'archivedCount', 'awaitingCount', 'errorCount', 'unreadDoneCount'] as const) {
      unequal({ ...summary, [key]: summary[key] + 1 });
    }
    unequal({ ...summary, unreadDoneKeys: [] });
    unequal({ ...summary, unreadDoneKeys: ['other'] });
    for (const key of ['allTasks', 'sidebarTasks', 'inbox', 'working', 'snoozed', 'archived'] as const) {
      unequal({ ...summary, [key]: summary[key].length ? [] : [summary.allTasks[0]] });
    }
    unequal({ ...summary, allTasks: [...summary.allTasks].reverse() });

    const item = summary.allTasks[0];
    const itemChanges = {
      session: makeSession({ id: item.session.id, title: item.session.title ?? '' }),
      status: 'snoozed', bucket: 'snoozed', inboxSection: 'snoozed',
      unreadDone: !item.unreadDone, isRunning: !item.isRunning, isSidebarTask: !item.isSidebarTask, activityAtMs: item.activityAtMs + 1,
    };
    for (const [field, value] of Object.entries(itemChanges)) {
      unequal({ ...summary, allTasks: [{ ...item, [field]: value }, summary.allTasks[1]] });
    }

    unequal({ ...summary, extra: 1 });
    const { archivedCount, ...withoutField } = summary;
    unequal(withoutField);
    expect(archivedCount).toBe(0);
    unequal(null);
    unequal(7);
    const corrupt = { ...summary, allTasks: [null, 7] };
    expect(sameTeammateTaskGroupingMaps(withSummary(corrupt), withSummary({ ...corrupt, allTasks: [null, 7] }))).toBe(false);
    expect(sameTeammateTaskGroupingMaps(withSummary(null), withSummary(null))).toBe(false);
    expect(sameTeammateTaskGroupingMaps(base.byTeammateKey, new Map([...base.byTeammateKey, ['other', summary]]))).toBe(false);
    expect(sameTeammateTaskGroupingMaps(base.byTeammateKey, new Map())).toBe(false);
    const primitiveMap = () => new Map([['k', 1]]) as unknown as Map<string, MobileTeammateTasksSummary>;
    expect(sameTeammateTaskGroupingMaps(primitiveMap(), primitiveMap())).toBe(false);
    expect(sameTeammateTaskGroupingMaps(undefined, new Map())).toBe(false);
    expect(sameTeammateTaskGroupingMaps(new Map(), undefined)).toBe(false);
    expect(sameTeammateTaskGroupingMaps(undefined, undefined)).toBe(true);
  });

  it('keeps the previous maps while the content is unchanged, swaps only the changed map, and always passes the latest sets through', async () => {
    const results: MobileHomeTeammateTasksGrouping[] = [];
    const Probe = ({ grouping }: { grouping: MobileHomeTeammateTasksGrouping }) => {
      results.push(useStableTeammateTaskGrouping(grouping));
      return null;
    };
    const show = (grouping: MobileHomeTeammateTasksGrouping) => act(async () => root.render(el(Probe, { grouping })));
    await show(group());
    await show(group());
    expect(results).toHaveLength(2);
    expect(results[1].byTeammateKey).toBe(results[0].byTeammateKey);
    expect(results[1].byGroupId).toBe(results[0].byGroupId);
    await show(group({ running: [] }));
    expect(results[2].byTeammateKey).not.toBe(results[1].byTeammateKey);
    expect(results[2].byGroupId).toBe(results[1].byGroupId);
    await show({ ...group({ running: [] }), groupAssistantSessionKeys: new Set(['mac-1:group-cindy-main', 'mac-1:late-joiner']) });
    expect(results[3].byTeammateKey).toBe(results[2].byTeammateKey);
    expect(results[3].groupAssistantSessionKeys.has('mac-1:late-joiner')).toBe(true);
  });
});
