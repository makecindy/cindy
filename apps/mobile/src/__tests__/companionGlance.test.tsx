// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ copies: [] as any[], offline: new Set<string>(), items: [] as unknown[], reads: [] as Array<Record<string, unknown>>,
  schedules: new Map<string, unknown>(), aliases: new Map<string, unknown>(), groups: [] as any[],
  pageGate: null as Promise<void> | null, dailyCheck: false, liveQuery: false, sessions: [] as any[], queried: [] as any[], delegations: [] as any[], prs: new Map(), activity: new Map(), closed: null as (() => void) | null, openURL: vi.fn(),
  storage: new Map<string, string>(), auth: { user: { id: 'u' } as { id: string } | null, accountGeneration: 1 },
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Linking: { openURL: h.openURL },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: ({ children, testID, accessibilityLabel }: any) => createElement('div', { 'data-testid': testID, 'aria-label': accessibilityLabel }, children),
  ScrollView: ({ children }: any) => createElement('div', null, children),
  Pressable: ({ children, testID, accessibilityLabel, accessibilityState, onPress, disabled }: any) => createElement('button',
    { 'data-testid': testID, 'aria-label': accessibilityLabel, 'aria-expanded': accessibilityState?.expanded, onClick: onPress, disabled }, children),
}));
vi.mock('react-native-reanimated', async () => (await import('./homeRowFixture')).rowReanimatedModule(({ testID }: any) => createElement('i', { 'data-testid': testID })));
vi.mock('@/platform/gestureHandler', async () => (await import('./homeRowFixture')).rowGestureModule);
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => createElement('span', null, children) }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/components/FileTypeIcon', () => ({ FileTypeIcon: () => null }));
vi.mock('lucide-react-native', () => Object.fromEntries(['Check','ChevronDown','ChevronRight','ChevronUp','Circle','CircleCheck','CircleDashed','Clock','LoaderCircle','Monitor','ScanSearch','MessageCircle','X','GitMerge','GitPullRequest','GitPullRequestClosed','GitPullRequestDraft'].map(name => [name, () => createElement('i', { 'data-icon': name })])));
vi.mock('@/session/SessionRightSpinner', () => ({ SessionRightSpinner: ({ testID }: any) => createElement('span', { 'data-testid': testID }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }), useThemedStyles: (fn: any) => fn(tokens.lightColors) };
});
vi.mock('@/platform/chrome/NativePullDownMenu', () => ({ NativePullDownMenu: ({ children }: any) => children }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ children, onClosed }: any) => { h.closed = onClosed; return children; } }));
vi.mock('@/chat/useCloudCompanion', () => ({ useCloudCompanionHome: () => ({ actors: [], cindyIds: [] }) }));
vi.mock('@/session/remoteSessionStore', () => ({ useRemoteHomeSessions: () => h.sessions,
  remoteSessionStore: { getHomeSessions: () => h.sessions, subscribeHomeStatus: () => () => undefined, getSessionLiveActivity: (id: string) => h.activity.get(id) } }));
vi.mock('@/session/HomeSessionInfoMeta', () => ({ useHomeSessionPr: (_device: string, id: string) => h.prs.get(id) ?? null }));
vi.mock('@/device-link/remoteResourceAvailability', async importOriginal => ({
  ...await importOriginal<typeof import('@/device-link/remoteResourceAvailability')>(), readRemoteCollectionCache: (_owner: string, collection: string) => collection === 'bot-groups' ? h.groups : h.copies,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s, i18n: { language: 'en' } }) }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => h.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => { h.storage.set(key, value); },
  },
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
const link = vi.hoisted(() => ({ status: 'online', connectionEpoch: 1, getPresenceAvailability: (id: string) => !h.offline.has(id), invoke: vi.fn(), openLink: async () => undefined, onRemoteResourceChanged: vi.fn((_callback: any) => () => undefined) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => link, subscribeRemoteBotChanges: () => () => undefined }));
vi.mock('@/device-link/remoteResources', () => ({
  invokeRemoteResourceAction: vi.fn(),
  getRemoteResource: vi.fn(),
}));
vi.mock('expo-router', async () => { const { useEffect } = await import('react'); return { useFocusEffect: (fn: () => void) => useEffect(fn, [fn]) }; });
vi.mock('@/session/useRemoteCompanionQuery', async importOriginal => {
  const actual = await importOriginal<typeof import('@/session/useRemoteCompanionQuery')>();
  return { useRemoteCompanionQuery: (...args: Parameters<typeof actual.useRemoteCompanionQuery>) => h.liveQuery
    ? actual.useRemoteCompanionQuery(...args)
    : { value: args[1] === 'local-db:sessions:list' ? h.queried : { ok: true, delegations: h.delegations } } };
});
vi.mock('@/session/remoteProjectAliases', () => ({ useRemoteProjectAliases: () => h.aliases }));
vi.mock('@/session/scheduleIndex', () => ({ loadDeviceSessionScheduleIndex: async () => h.schedules }));
vi.mock('@/session/readTeammateTasks', () => ({ readTeammateTasks: async ({ sessions }: any) => sessions }));

const { companionGlanceOutputs } = await import('@/session/companionProfileData');
const { __resetCompanionGlanceSectionPrefsForTests } = await import('@/session/companionGlanceSectionPrefs');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
beforeEach(() => {
  h.schedules = new Map(); h.aliases = new Map(); h.groups = []; h.copies = []; h.offline.clear();
  h.pageGate = null; h.dailyCheck = false; h.liveQuery = false; h.items = []; h.reads = [];
  h.sessions = []; h.queried = []; h.delegations = []; h.prs.clear(); h.activity.clear();
  h.storage.clear(); h.auth = { user: { id: 'u' }, accountGeneration: 1 };
  __resetCompanionGlanceSectionPrefsForTests();
  h.openURL.mockResolvedValue(undefined);
  root = createRoot(document.createElement('div'));
});
afterEach(() => { act(() => root.unmount()); __resetCompanionGlanceSectionPrefsForTests(); vi.useRealTimers(); });

async function expandSections(host: HTMLElement, ...sections: Array<'active' | 'channels' | 'snoozed' | 'archived' | 'outputs'>) {
  for (const section of sections) {
    const button = host.querySelector(`[data-testid="companion.glance.section.${section}.toggle"]`) as HTMLButtonElement | null;
    if (button?.getAttribute('aria-expanded') === 'false') {
      await act(async () => { button.click(); });
    }
  }
}

it('pauses retained query reads without discarding layout data, then refreshes on activation', async () => {
  vi.useFakeTimers(); h.liveQuery = true;
  const { useRemoteCompanionQuery } = await import('@/session/useRemoteCompanionQuery');
  let latest: ReturnType<typeof useRemoteCompanionQuery>;
  let finish: ((value: unknown) => void) | undefined;
  link.invoke.mockReset().mockResolvedValue({ id: 'bot', dmThreadsSupported: true });
  function Probe({ active, botId = 'bot' }: { active: boolean; botId?: string }) {
    latest = useRemoteCompanionQuery('pc', 'local-db:bots:get', [botId], { active, refreshIntervalMs: 1000 });
    return null;
  }
  await act(async () => root.render(<Probe active />));
  expect(latest!.value).toEqual({ id: 'bot', dmThreadsSupported: true });
  await act(async () => root.render(<Probe active={false} />));
  await act(async () => vi.advanceTimersByTime(3000));
  expect(link.invoke).toHaveBeenCalledTimes(1);
  expect(latest!.value).toEqual({ id: 'bot', dmThreadsSupported: true });
  link.invoke.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(<Probe active />));
  expect(link.invoke).toHaveBeenCalledTimes(2);
  expect(latest!.value).toEqual({ id: 'bot', dmThreadsSupported: true });
  await act(async () => finish!({ id: 'bot', dmThreadsSupported: false }));
  expect(latest!.value).toEqual({ id: 'bot', dmThreadsSupported: false });
  await act(async () => root.render(<Probe active={false} botId="other-bot" />));
  expect(latest!.value).toBeNull();
});

it('publishes only changed companion data while keeping refresh errors and removed fields visible', async () => {
  vi.useFakeTimers(); h.liveQuery = true;
  const { useRemoteCompanionQuery } = await import('@/session/useRemoteCompanionQuery');
  let latest: ReturnType<typeof useRemoteCompanionQuery<any>>;
  const changed = vi.fn();
  let payload: any = { id: 'bot', threads: [{ id: 'one', replies: 1 }], setting: true };
  link.invoke.mockReset().mockImplementation(async () => structuredClone(payload));
  function Probe() {
    latest = useRemoteCompanionQuery('pc', 'local-db:bots:get', ['bot'], { refreshIntervalMs: 1000 });
    useEffect(() => { if (latest.value) changed(latest.value); }, [latest.value]);
    return null;
  }
  await act(async () => root.render(<Probe />));
  const first = latest!.value;
  for (let i = 0; i < 10; i++) await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(link.invoke).toHaveBeenCalledTimes(11);
  expect(changed).toHaveBeenCalledTimes(1);
  payload = { ...payload, setting: false };
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(latest!.value.setting).toBe(false);
  expect(latest!.value.threads).toBe(first.threads);
  payload = { id: 'bot', threads: [{ id: 'one', replies: 2 }] };
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(latest!.value).toEqual(payload);
  payload = { ok: false };
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(latest!.error).toBe(true);
  expect(latest!.value.threads[0].replies).toBe(2);
  payload = { id: 'bot', threads: [{ id: 'one', replies: 2 }] };
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(latest!.error).toBe(false);
  expect(changed).toHaveBeenCalledTimes(3);
});

it("lists only this teammate's finished deliverables, newest first, each opening its source task", () => {
  const outputs = companionGlanceOutputs({
    ok: true,
    delegations: [
      { id: 'd1', requestingBotId: 'bot', status: 'completed', title: 'Weekly report', childSessionId: 'c1', completedAt: 2, updatedAt: 2,
        artifacts: [{ path: 'out/report.docx', status: 'added' }, { path: 'src/app.ts', status: 'modified' }, { path: 'old.pdf', status: 'deleted' }] },
      { id: 'd2', requestingBotId: 'bot', status: 'completed', title: 'Deck', childSessionId: 'c2', completedAt: 5, updatedAt: 5,
        artifacts: [{ path: 'deck.pptx', status: 'added' }, { path: 'previews/shot.png', status: 'added' }] },
      { id: 'd3', requestingBotId: 'bot', status: 'failed', title: 'x', childSessionId: 'c3', completedAt: 9, updatedAt: 9,
        artifacts: [{ path: 'fail.pdf', status: 'added' }] },
      { id: 'd4', requestingBotId: 'other', status: 'completed', title: 'y', childSessionId: 'c4', completedAt: 9, updatedAt: 9,
        artifacts: [{ path: 'theirs.pdf', status: 'added' }] },
    ],
  } as never, 'bot');
  expect(outputs.map(file => [file.name, file.childSessionId])).toEqual([['deck.pptx', 'c2'], ['report.docx', 'c1']]);
});

import { CompanionGlanceSheet } from '@/session/CompanionGlanceSheet';

it('hides active tasks in muted projects without treating them as archived', async () => {
  const host = document.createElement('div');
  await act(async () => root.unmount());
  root = createRoot(host);
  h.aliases.set('pc', { aliases: [], mutedProjects: ['local:/muted'], platform: 'darwin' });
  h.schedules.set('following', { hasActiveFollowUp: true });
  const handledAt = '2026-12-08T12:00:00Z';
  h.queried = [
    { id: 'muted', title: 'Quiet project task', workingDir: '/muted', status: 'active', taskTeammate: { id: 'cindy-default' } },
    { id: 'archived', title: 'Archived project task', workingDir: '/muted', status: 'archived', taskTeammate: { id: 'cindy-default' } },
    { id: 'following', title: 'Scheduled follow-up', workingDir: '/project', status: 'active', inboxHandledAt: handledAt, lastActivityAt: handledAt, taskTeammate: { id: 'cindy-default' } },
    { id: 'group', title: 'Default group task', workingDir: '/test/owners/u/bots/cindy-default/workspace', status: 'active' },
  ];
  h.groups = [{
    host: { deviceId: 'pc' },
    item: { ref: { kind: 'bot-group', id: 'g' }, links: [{ rel: 'assistant-session', target: { kind: 'session', sessionId: 'group' } }] },
  }];
  h.activity.set('muted', { phase: 'completed', attention: true });
  await act(async () => root.render(<CompanionGlanceSheet visible onClose={() => {}} name="Cindy" avatar={undefined} botId="cindy-default"
    deviceId="pc" deviceName="PC" sessionId="chat" online cloudHome={false} onOpenTask={() => {}}
    onOpenCindy={() => {}} onSwitchHome={() => {}} />));
  await expandSections(host, 'active', 'archived');
  expect(host.textContent).not.toContain('devices.list.menu.inbox.inbox');
  expect(host.textContent).not.toContain('Default group task');
  expect(host.textContent).not.toContain('Quiet project task');
  expect(host.querySelector('[data-testid="companion.glance.section.active"]')?.textContent).toContain('Scheduled follow-up');
  expect(host.querySelector('[data-testid="companion.glance.section.archived"]')?.textContent).toContain('Archived project task');
});

it('opens attributed tasks on their own host, with existing unread and true PR titles', async () => {
  const host = document.createElement('div');
  await act(async () => root.unmount()); root = createRoot(host);
  const onOpenTask = vi.fn();
  h.sessions = [
    { id: 'remote', title: 'Task B', deviceLinkDeviceId: 'other-pc', status: 'active', updatedAt: '2026-10-28T11:00:00Z', taskTeammate: { id: 'cindy-default' } },
    { id: 'unrelated', title: 'Unrelated task', deviceLinkDeviceId: 'pc', status: 'active', taskTeammate: { id: 'other-bot' } },
  ];
  h.queried = [{ id: 'local', title: 'Task A', status: 'active', updatedAt: '2026-10-28T12:00:00Z', taskTeammate: { id: 'cindy-default' } }];
  h.activity.set('local', { phase: 'completed', attention: true });
  h.activity.set('remote', { phase: 'error', attention: true });
  for (const id of ['local', 'remote']) h.prs.set(id, { ref: { owner: 'example', repo: 'app', prNumber: 7, sessionId: id, lastSeenAt: 1 },
    status: { ok: true, status: 'merged', title: 'Real PR title' } });
  await act(async () => root.render(<CompanionGlanceSheet visible onClose={() => {}} name="Cindy" avatar={undefined} botId="cindy-default"
    deviceId="pc" deviceName="PC" sessionId="chat" online cloudHome={false} onOpenTask={onOpenTask}
    onOpenCindy={() => {}} onSwitchHome={() => {}} />));
  await expandSections(host, 'active', 'outputs');
  expect(host.textContent).not.toContain('Unrelated task');
  expect(host.querySelectorAll('[aria-label="devices.glance.unread"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-testid="companion.glance.pr"]')).toHaveLength(1);
  expect(host.textContent).toContain('Real PR title');
  await act(async () => (host.querySelector('[data-testid="companion.glance.pr"]') as HTMLButtonElement).click());
  expect(h.openURL).toHaveBeenCalledWith('https://github.com/example/app/pull/7');
  const taskButtons = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="companion.glance.task"]')];
  expect(taskButtons.map(b => b.textContent)).toEqual(['Task B', 'Task A']);
  expect(host.querySelector('[data-testid="mobile.taskGlyph.error"]')).toBeTruthy();
  expect(host.querySelector('[data-testid="mobile.taskGlyph.pendingUnread"]')).toBeTruthy();
  await act(async () => taskButtons[0].click());
  expect(onOpenTask).not.toHaveBeenCalled();
  await act(async () => h.closed?.());
  expect(onOpenTask).toHaveBeenCalledWith('remote', 'other-pc');
});

it('announces partner task statuses and shows the view-does-not-complete hint only on active tasks', async () => {
  const host = document.createElement('div');
  await act(async () => root.unmount()); root = createRoot(host);
  h.queried = [
    { id: 'err', title: 'Failed task', status: 'active', updatedAt: '2026-10-28T12:00:00Z', taskTeammate: { id: 'cindy-default' } },
    { id: 'unread', title: 'Unread task', status: 'active', updatedAt: '2026-10-28T11:00:00Z', taskTeammate: { id: 'cindy-default' } },
    { id: 'idle', title: 'Idle task', status: 'active', updatedAt: '2026-10-28T10:00:00Z', taskTeammate: { id: 'cindy-default' } },
    { id: 'archived', title: 'Archived task', status: 'archived', updatedAt: '2026-10-27T10:00:00Z', taskTeammate: { id: 'cindy-default' } },
  ];
  h.activity.set('err', { phase: 'error', attention: true });
  h.activity.set('unread', { phase: 'completed', attention: true });
  await act(async () => root.render(<CompanionGlanceSheet visible onClose={() => {}} name="Cindy" avatar={undefined} botId="cindy-default"
    deviceId="pc" deviceName="PC" sessionId="chat" online cloudHome={false} onOpenTask={() => {}}
    onOpenCindy={() => {}} onSwitchHome={() => {}} />));
  await expandSections(host, 'active', 'archived');
  const activeSection = host.querySelector('[data-testid="companion.glance.section.active"]')!;
  const archivedSection = host.querySelector('[data-testid="companion.glance.section.archived"]')!;
  expect(activeSection.textContent).toContain('devices.glance.activeTasksHint');
  expect(archivedSection.textContent).not.toContain('devices.glance.activeTasksHint');
  const labels = [...activeSection.querySelectorAll<HTMLButtonElement>('[data-testid="companion.glance.task"]')]
    .map(button => button.getAttribute('aria-label'));
  expect(labels).toEqual([
    'Failed task, devices.companions.status.failed',
    'Unread task, devices.glance.unread',
    'Idle task, devices.glance.canContinue',
  ]);
});

it('mixes PRs and files by time and expands all outputs together', async () => {
  const host = document.createElement('div');
  await act(async () => root.unmount()); root = createRoot(host);
  h.queried = [{ id: 'task', title: 'Task', status: 'active', taskTeammate: { id: 'cindy-default' } }];
  const pr = (at: number) => ({ ref: { sessionId: 'task', owner: 'example', repo: 'app', prNumber: at, lastSeenAt: at }, status: { ok: true, status: 'merged', title: `PR title ${at}` } });
  h.prs.set('task', { ...pr(4), additional: [pr(2)] });
  h.delegations = [3, 1].map(at => ({ id: `d${at}`, requestingBotId: 'cindy-default', status: 'completed',
    title: 'Task', childSessionId: 'task', completedAt: at, updatedAt: at,
    artifacts: [{ path: `file-${at}.pdf`, status: 'added' }] }));
  await act(async () => root.render(<CompanionGlanceSheet visible onClose={() => {}} name="Cindy" avatar={undefined} botId="cindy-default"
    deviceId="pc" deviceName="PC" sessionId="chat" online cloudHome={false} onOpenTask={() => {}}
    onOpenCindy={() => {}} onSwitchHome={() => {}} />));
  await expandSections(host, 'outputs');
  const rows = () => [...host.querySelectorAll('[data-testid="companion.glance.pr"], [data-testid="companion.glance.output"]')]
    .map(row => row.querySelector('span')?.textContent);
  expect(rows()).toEqual(['PR title 4', 'file-3.pdf', 'PR title 2']);
  expect(host.querySelectorAll('[data-testid="companion.glance.output.more"]')).toHaveLength(1);
  expect(host.querySelector('[data-testid="companion.glance.pr.more"]')).toBeNull();
  const more = () => host.querySelector('[data-testid="companion.glance.output.more"]') as HTMLButtonElement;
  await act(async () => more().click());
  expect(rows()).toEqual(['PR title 4', 'file-3.pdf', 'PR title 2', 'file-1.pdf']);
  await act(async () => more().click());
  expect(rows()).toHaveLength(3);
});

it('shows idle Feishu channel sessions in a default-collapsed channels group even past 30 scheduler runs and keeps pinned ones in active', async () => {
  const host = document.createElement('div');
  await act(async () => root.unmount()); root = createRoot(host);
  const schedulerRuns = Array.from({ length: 35 }, (_, index) => ({
    id: `sched-${index}`,
    title: `Scheduled run ${index}`,
    source: 'scheduler',
    status: 'active',
    workingDir: '/Users/alice/Library/Application Support/Cindy/owners/o1/bots/cindy-default/workspace',
    updatedAt: new Date(Date.UTC(2026, 11, 27, 8, 50 - Math.floor(index / 2), 59 - (index % 60))).toISOString(),
  }));
  h.queried = [
    ...schedulerRuns,
    {
      id: 'feishu-idle',
      title: 'Feishu · Enterprise QA',
      source: 'bot',
      status: 'active',
      updatedAt: '2026-12-26T10:00:00Z',
      companion: { id: 'cindy-default', role: 'channel', channel: 'feishu' },
    },
    {
      id: 'feishu-pinned',
      title: 'Feishu · Pinned QA',
      source: 'bot',
      status: 'active',
      pinnedAt: '2026-12-26T09:00:00Z',
      updatedAt: '2026-12-26T09:30:00Z',
      companion: { id: 'cindy-default', role: 'channel', channel: 'feishu' },
    },
    {
      id: 'snoozed-task',
      title: 'Snoozed QA',
      status: 'active',
      snoozedUntil: '2099-12-27T00:00:00Z',
      updatedAt: '2026-12-26T09:20:00Z',
      taskTeammate: { id: 'cindy-default' },
    },
    {
      id: 'archived-task',
      title: 'Archived QA',
      status: 'archived',
      updatedAt: '2026-12-26T09:10:00Z',
      taskTeammate: { id: 'cindy-default' },
    },
  ];
  await act(async () => root.render(<CompanionGlanceSheet visible onClose={() => {}} name="Cindy" avatar={undefined} botId="cindy-default"
    deviceId="pc" deviceName="PC" sessionId="chat" online cloudHome={false} onOpenTask={() => {}}
    onOpenCindy={() => {}} onSwitchHome={() => {}} />));
  const sectionOrder = [...host.querySelectorAll('[data-testid^="companion.glance.section."]:not([data-testid$=".toggle"])')]
    .map(el => el.getAttribute('data-testid'));
  expect(sectionOrder).toEqual([
    'companion.glance.section.active',
    'companion.glance.section.snoozed',
    'companion.glance.section.archived',
    'companion.glance.section.channels',
  ]);
  const channelsSection = host.querySelector('[data-testid="companion.glance.section.channels"]')!;
  expect(channelsSection).toBeTruthy();
  expect(channelsSection.textContent).not.toContain('Feishu · Enterprise QA');
  await expandSections(host, 'active', 'channels');
  expect(host.querySelector('[data-testid="companion.glance.section.channels"]')?.textContent).toContain('Feishu · Enterprise QA');
  expect(host.querySelector('[data-testid="companion.glance.section.channels"]')?.textContent).not.toContain('Feishu · Pinned QA');
  expect(host.querySelector('[data-testid="companion.glance.section.active"]')?.textContent).toContain('Feishu · Pinned QA');
  expect(host.querySelector('[data-testid="companion.glance.section.active"]')?.textContent).not.toContain('Feishu · Enterprise QA');
});

it('refreshes tasks in an open sheet and stops querying after closing it', async () => {
  vi.useFakeTimers(); h.liveQuery = true;
  const host = document.createElement('div');
  await act(async () => root.unmount()); root = createRoot(host);
  const task = (id: string, title: string) => ({ id, title, status: 'active', taskTeammate: { id: 'cindy-default' } });
  h.queried = [task('old', 'Original task')];
  link.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:sessions:list' ? h.queried : { ok: true, delegations: [] });
  const render = (visible: boolean) => <CompanionGlanceSheet visible={visible} onClose={() => {}} name="Cindy" avatar={undefined} botId="cindy-default"
    deviceId="pc" deviceName="PC" sessionId="chat" online cloudHome={false} onOpenTask={() => {}}
    onOpenCindy={() => {}} onSwitchHome={() => {}} />;
  await act(async () => root.render(render(true)));
  await expandSections(host, 'active');
  expect(host.textContent).toContain('Original task');
  h.queried = [task('old', 'Renamed task'), task('new', 'New task')];
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(host.textContent).toContain('Renamed task');
  expect(host.textContent).toContain('New task');
  expect(host.textContent).not.toContain('Original task');
  h.queried = [];
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(host.querySelector('[data-testid="companion.glance.task"]')).toBeNull();
  await act(async () => root.render(render(false)));
  const reads = link.invoke.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(link.invoke.mock.calls).toHaveLength(reads);
});

it('keeps six computers compact, expands all copies and switches only after closing', async () => {
  const host = document.createElement('div');
  await act(async () => root.unmount()); root = createRoot(host);
  h.copies = Array.from({ length: 5 }, (_, i) => ({ key: `copy-${i}`,
    host: { deviceId: `pc-${i}`, deviceName: `Computer ${i}` },
    item: { ref: { kind: 'bot', id: 'cindy-default' }, links: [] },
  }));
  h.offline.add('pc-4');
  h.queried = [{ id: 'task', title: 'Recent task stays available', status: 'active', taskTeammate: { id: 'cindy-default' } }];
  const onClose = vi.fn(), onOpenCindy = vi.fn();
  const render = (visible: boolean) => act(async () => root.render(<CompanionGlanceSheet visible={visible} onClose={onClose}
    name="Cindy" avatar={undefined} botId="cindy-default" deviceId="pc" deviceName="Current computer" sessionId="chat"
    online cloudHome={false} onOpenTask={() => {}} onOpenCindy={onOpenCindy} onSwitchHome={() => {}} />));
  const more = () => host.querySelector('[data-testid="companion.glance.computer.more"]') as HTMLButtonElement;
  await render(true);
  await expandSections(host, 'active');
  expect(host.textContent).toContain('Current computer');
  expect(host.textContent).toContain('Recent task stays available');
  expect(host.textContent).not.toContain('Computer 0');
  expect(more().textContent).toContain('(5)');
  await act(async () => more().click());
  for (let i = 0; i < 5; i++) expect(host.textContent).toContain(`Computer ${i}`);
  expect(host.querySelector('[data-testid="companion.glance.computer.pc-4"]')).toBeNull();
  await act(async () => more().click());
  expect(host.textContent).not.toContain('Computer 0');
  await act(async () => more().click());
  await act(async () => (host.querySelector('[data-testid="companion.glance.computer.pc-2"]') as HTMLButtonElement).click());
  expect(onClose).toHaveBeenCalledOnce();
  expect(onOpenCindy).not.toHaveBeenCalled();
  await render(false);
  expect(host.textContent).toContain('Computer 0');
  await act(async () => h.closed?.());
  expect(onOpenCindy).toHaveBeenCalledWith(h.copies[2]);
  await render(true);
  expect(host.textContent).not.toContain('Computer 0');
  expect(host.textContent).toContain('Recent task stays available');
});

it('collapses all glance sections by default and persists manual toggles per account', async () => {
  const host = document.createElement('div');
  await act(async () => root.unmount()); root = createRoot(host);
  h.queried = [
    { id: 'active-task', title: 'Active task', status: 'active', taskTeammate: { id: 'cindy-default' } },
    { id: 'snoozed-task', title: 'Snoozed task', status: 'active', snoozedUntil: '2099-12-07T00:00:00Z', taskTeammate: { id: 'cindy-default' } },
    { id: 'archived-task', title: 'Archived task', status: 'archived', taskTeammate: { id: 'cindy-default' } },
  ];
  h.prs.set('active-task', {
    ref: { sessionId: 'active-task', owner: 'example', repo: 'app', prNumber: 9, lastSeenAt: 1 },
    status: { ok: true, status: 'open', title: 'Output PR' },
  });
  const renderSheet = (visible = true) => act(async () => root.render(
    <CompanionGlanceSheet visible={visible} onClose={() => {}} name="Cindy" avatar={undefined} botId="cindy-default"
      deviceId="pc" deviceName="PC" sessionId="chat" online cloudHome={false} onOpenTask={() => {}}
      onOpenCindy={() => {}} onSwitchHome={() => {}} />,
  ));
  const toggleOf = (section: 'active' | 'snoozed' | 'archived' | 'outputs') =>
    host.querySelector(`[data-testid="companion.glance.section.${section}.toggle"]`) as HTMLButtonElement;
  const allSections: Array<'active' | 'snoozed' | 'archived' | 'outputs'> = ['active', 'snoozed', 'archived', 'outputs'];

  await renderSheet(true);
  for (const section of allSections) {
    expect(toggleOf(section).getAttribute('aria-expanded')).toBe('false');
  }
  expect(host.querySelector('[data-testid="companion.glance.task"]')).toBeNull();
  expect(host.querySelector('[data-testid="companion.glance.pr"]')).toBeNull();

  await expandSections(host, 'active', 'archived', 'outputs');
  expect(toggleOf('active').getAttribute('aria-expanded')).toBe('true');
  expect(toggleOf('snoozed').getAttribute('aria-expanded')).toBe('false');
  expect(toggleOf('archived').getAttribute('aria-expanded')).toBe('true');
  expect(toggleOf('outputs').getAttribute('aria-expanded')).toBe('true');
  expect(host.querySelectorAll('[data-testid="companion.glance.task"]')).toHaveLength(2);
  expect(host.querySelectorAll('[data-testid="companion.glance.pr"]')).toHaveLength(1);

  await act(async () => { toggleOf('archived').click(); });
  expect(toggleOf('archived').getAttribute('aria-expanded')).toBe('false');

  await act(async () => root.unmount());
  __resetCompanionGlanceSectionPrefsForTests();
  root = createRoot(host);
  await renderSheet(true);
  expect(toggleOf('active').getAttribute('aria-expanded')).toBe('true');
  expect(toggleOf('snoozed').getAttribute('aria-expanded')).toBe('false');
  expect(toggleOf('archived').getAttribute('aria-expanded')).toBe('false');
  expect(toggleOf('outputs').getAttribute('aria-expanded')).toBe('true');

  h.auth = { user: { id: 'other-user' }, accountGeneration: 2 };
  await renderSheet(true);
  for (const section of allSections) {
    expect(toggleOf(section).getAttribute('aria-expanded')).toBe('false');
  }

  h.auth = { user: { id: 'u' }, accountGeneration: 3 };
  await renderSheet(true);
  expect(toggleOf('active').getAttribute('aria-expanded')).toBe('true');
  expect(toggleOf('snoozed').getAttribute('aria-expanded')).toBe('false');
  expect(toggleOf('archived').getAttribute('aria-expanded')).toBe('false');
  expect(toggleOf('outputs').getAttribute('aria-expanded')).toBe('true');
});
