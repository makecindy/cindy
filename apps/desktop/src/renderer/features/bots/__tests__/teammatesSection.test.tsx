// @vitest-environment jsdom
import { useBotUnreadSync } from '../useBotUnreadSync';
import { PartnerTaskDoneVisit } from '../PartnerTaskDoneVisit';

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    subscribeAll: () => () => {},
    subscribePendingInteractions: () => () => {},
    peekPendingInteractions: () => null,
    getRunningSnapshot: () => mocks.running,
    ensureInitialMessages: (...args: [string]) => mocks.ensureInitialMessages(...args),
  },
}));

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
beforeAll(() => { HTMLElement.prototype.scrollIntoView = vi.fn(); });
afterAll(() => { HTMLElement.prototype.scrollIntoView = originalScrollIntoView; });

vi.mock('@/hooks/useProviderOnboarding', () => ({
  useProviderOnboarding: () => ({ visible: false }),
}));
vi.mock('@/components/onboarding/ConnectProviderCard', () => ({
  ConnectProviderCard: () => null,
}));

const translate = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key;
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: mocks.dataOwnerId }), useOptionalAuthDeviceId: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { resolvedLanguage: 'en' } }),
}));

const mocks = vi.hoisted(() => ({
  dataOwnerId: 'fixture-owner' as string | null,
  realStore: false,
  profilesLoaded: true,
  navigate: vi.fn(),
  ensureInitialMessages: vi.fn(),
  observeSession: vi.fn(),
  profiles: [] as unknown[],
  running: new Map<string, { isRunning: boolean }>(),
  remoteBots: [] as import('../remoteBotRoster').RemoteBot[],
  cindyIds: new Set<string>(),
  devices: [] as Array<{ deviceId: string; name: string; isSelf: boolean }>,
  health: new Map<string, string>(),
  unread: {} as Record<string, number>,
  groupMessages: new Map<string, unknown[]>(),
  params: {} as { botId?: string; deviceId?: string },
  pathname: null as string | null,
  search: '',
  locationKey: 'initial',
  refreshBotProfiles: vi.fn(),
  setBotHidden: vi.fn(async () => undefined),
  setBotPinned: vi.fn(async () => undefined),
  setRemoteBotPinned: vi.fn(async () => undefined),
  duplicateBotProfile: vi.fn(async () => ({ id: 'copy' })),
  toastError: vi.fn(),
  logToMain: vi.fn(),
  islandActivity: new Map<string, { sessionId: string; phase: string; compactDetail?: string }>(),
  cloud: { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] } as import('../../../../shared/companionCloud').CompanionCloudSnapshot,
}));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => mocks.cloud }));
vi.mock('@/lib/toast', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return { ...actual, toast: { ...actual.toast, error: mocks.toastError } };
});

vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => mocks.remoteBots, useRemoteCindyIds: () => mocks.cindyIds, setRemoteBotPinned: mocks.setRemoteBotPinned }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.devices,
}));

vi.mock('@/state/agentIslandActivity', () => ({
  useAgentIslandActivityMap: () => mocks.islandActivity,
  useAgentIslandActivitiesFor: () => mocks.islandActivity,
  useLocalTurnInboxPolicies: () => new Map(),
}));
vi.mock('@/hooks/useSessionRunningStatus', () => ({
  useSessionRunningStatus: (sessionId: string | undefined) => {
    mocks.observeSession(sessionId);
    return ({
    runningSessionIds: new Set<string>(),
    notifications: new Set<string>(),
    clearNotification: vi.fn(),
    });
  },
}));

vi.mock('react-router-dom', async importOriginal => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useNavigate: () => mocks.navigate,
  useLocation: () => ({ pathname: mocks.pathname ?? (mocks.params.deviceId
    ? `/bots/remote/${mocks.params.deviceId}/${mocks.params.botId}`
    : mocks.params.botId ? `/bots/${mocks.params.botId}` : '/bots'), search: mocks.search, hash: '', key: mocks.locationKey }),
}));
vi.mock('../botStore', async importOriginal => {
  const actual = await importOriginal<typeof import('../botStore')>();
  return ({
  ...actual,
  getBotProfiles: () => mocks.realStore ? actual.getBotProfiles() : mocks.profiles,
  useBotProfiles: () => mocks.realStore ? actual.useBotProfiles() : mocks.profiles,
  useBotProfilesLoadState: () => mocks.realStore ? actual.useBotProfilesLoadState() : mocks.profilesLoaded ? 'ready' : 'pending',
  hasLoadedBotProfiles: () => mocks.realStore ? actual.hasLoadedBotProfiles() : mocks.profilesLoaded,
  useBotUnreadCounts: () => mocks.unread,
  refreshBotProfiles: () => mocks.realStore ? actual.refreshBotProfiles() : mocks.refreshBotProfiles(),
  setBotHidden: mocks.setBotHidden,
  setBotPinned: mocks.setBotPinned,
  duplicateBotProfile: mocks.duplicateBotProfile,
  canonicalBotSessionId: (bot: {
    sessions?: Array<{ id: string; role?: string; kind?: string }>;
  }) =>
    bot.sessions?.find((session) => session.role === 'canonical' || session.kind === 'chat')?.id,
});
});
vi.mock('../BotDeleteDialog', () => ({
  BotDeleteDialog: ({ bot }: { bot: { name: string } | null }) =>
    bot ? <div data-testid="bot-delete-dialog">{bot.name}</div> : null,
}));

import type { Session } from '@/lib/ccAgent.types';
import { LIVE_BLACK_CAT_AVATAR } from '../botAvatarIdentity';
import * as sidebarVisibility from '../companionSidebarVisibility';
import * as workspaceData from '../useBotWorkspaceData';
import { TeammatesSection, localCompanionAvatarProps } from '../TeammatesSection';
import { BotIconStripActiveTasks, BotSidebarNestedTasks } from '../BotSidebarNestedTasks';
import { botListSubtitleText } from '../botListDisplay';
import { BotModelSelectionRequiredError } from '../botStore';
import { BotConnectionStatus } from '../BotConnectionStatus';
import { markBotRead, resetBotReadStateForTests } from '../botReadState';
import { resetPartnerTaskDoneAckForTests } from '../partnerTaskDoneAckStore';
import * as botGroupStore from '../botGroupStore';
import type { BotGroupSummary } from '../../../../shared/botGroupChat';
import {
  readCollapsedTeammateAvatars,
  readCollapsedTeammateAvatarsPreference,
  readHiddenRemoteBotKeys,
  writeCollapsedTeammateAvatars,
  writeHiddenRemoteBotKeys,
  writePinnedBotGroups,
  readTeammatesViewMode,
  readTeammatesSectionCollapsed,
  writeTeammatesSectionCollapsed,
  writeTeammatesViewMode,
} from '../teammatesSectionPrefs';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { sessionsStore } from '@/lib/sessionsStore';
import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { commitRemoteBotDmThreadSession } from '../remoteBotDmThreads';
import { railPanelStore } from '@/features/cc-agent/sidebar/railPanelStore';

interface BotFixture {
  id: string;
  name: string;
  templateId?: string;
  description?: string;
  lastMessagePreview?: string | null;
  lastMessageAt?: number | null;
  hiddenAt?: number | null;
  pinnedAt?: number | null;
  needsAttention?: boolean;
}

function bot(fixture: BotFixture) {
  return {
    channel: 'local',
    avatar: '🧭',
    avatarColor: 'violet',
    enabled: true,
    status: 'active',
    skills: [],
    capabilities: {},
    createdAt: 0,
    sessions: [{ id: `${fixture.id}-chat`, kind: 'chat' }],
    canonicalSessionId: `${fixture.id}-chat`,
    description: '',
    ...fixture,
  };
}

const topic = (id: string, unreadCount: number, lastMessageAt: number, lastMessagePreview = `${id} reply`, extra = {}) =>
  ({ id, role: 'thread', kind: 'thread', status: 'active', updatedAt: 1,
    threadRoot: { rootSessionId: 'root', rootClientId: id }, unreadCount, lastMessageAt, lastMessagePreview, ...extra });

const withTopics = <T extends { sessions: unknown[] }>(profile: T, ...topics: unknown[]) =>
  ({ ...profile, sessions: [...profile.sessions, ...topics] });

const rowCount = (name: string) => screen.getByTitle(name).closest('button')
  ?.querySelector('[data-teammate-unread-count]')?.textContent?.trim();

let messageListeners: Array<(payload: unknown) => void> = [];
let deletedListeners: Array<(payload: unknown) => void> = [];
let patchedListeners: Array<(payload: unknown) => void> = [];

async function renderSidebar(props?: Parameters<typeof TeammatesSection>[0]) {
  const view = render(<TeammatesSection {...props} />);
  await waitFor(() => expect(view.container.querySelector('button')).not.toBeNull());
  return view;
}

beforeEach(() => {
  mocks.realStore = false;
  mocks.profilesLoaded = true;
  mocks.search = '';
  mocks.locationKey = 'initial';
  mocks.cindyIds = new Set<string>();
  messageListeners = [];
  deletedListeners = [];
  patchedListeners = [];
  window.localStorage.clear();
  resetBotReadStateForTests();
  resetPartnerTaskDoneAckForTests();
  mocks.dataOwnerId = 'fixture-owner';
  setDataOwnerGeneration('fixture-owner', 1);
  mocks.navigate.mockReset();
  mocks.ensureInitialMessages.mockReset();
  mocks.observeSession.mockReset();
  mocks.refreshBotProfiles.mockReset();
  mocks.setBotHidden.mockReset();
  mocks.setBotPinned.mockReset();
  mocks.setRemoteBotPinned.mockReset().mockResolvedValue(undefined);
  mocks.duplicateBotProfile.mockReset();
  mocks.setBotHidden.mockResolvedValue(undefined);
  mocks.setBotPinned.mockResolvedValue(undefined);
  mocks.duplicateBotProfile.mockResolvedValue({ id: 'copy' });
  mocks.toastError.mockReset();
  mocks.logToMain.mockReset();
  mocks.health = new Map();
  mocks.unread = {};
  mocks.groupMessages = new Map();
  mocks.params = {};
  mocks.profiles = [];
  mocks.running = new Map();
  mocks.remoteBots = [];
  mocks.devices = [];
  mocks.islandActivity = new Map();
  mocks.cloud = { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] };
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: {
      localDb: {
        messages: {
          list: vi.fn(async (sessionId: string) => mocks.groupMessages.get(sessionId) ?? []),
          onCreated: (cb: (payload: unknown) => void) => {
            messageListeners.push(cb);
            return () => {
              messageListeners = messageListeners.filter((entry) => entry !== cb);
            };
          },
          onDeleted: (cb: (payload: unknown) => void) => {
            deletedListeners.push(cb);
            return () => { deletedListeners = deletedListeners.filter((entry) => entry !== cb); };
          },
        },
        sessionsPush: {
          onPatched: (cb: (payload: unknown) => void) => {
            patchedListeners.push(cb);
            return () => { patchedListeners = patchedListeners.filter((entry) => entry !== cb); };
          },
        },
      },
      logToMain: mocks.logToMain,
    },
  });
});

it('starts a task-style window drag from the companion name', async () => {
  mocks.profiles = [bot({ id: 'mate', name: 'Mate' })];
  const { getByText } = await renderSidebar();
  const data = new Map<string, string>();
  const name = getByText('Mate');
  const row = name.closest('button')!;
  expect(row.draggable).toBe(true);
  fireEvent.dragStart(name, { dataTransfer: { setData: (key: string, value: string) => data.set(key, value) } });
  expect([...data.values()]).toEqual(['/bots/mate']);
  fireEvent.dragEnd(row);
});

afterEach(() => {
  cleanup();
  sessionsStore.reset();
  railPanelStore.closeAll();
  vi.useRealTimers();
});

describe('collapsed rail buddies panel', () => {
  const openPanel = () => act(() =>
    railPanelStore.openSection('teammates', { right: 56, top: 190 }, document.createElement('button')));
  const panel = () => document.querySelector<HTMLElement>('[data-rail-panel-level="1"]');

  it.each(['list', 'icons'] as const)('lists every buddy in %s view and switches on click', async (mode) => {
    writeTeammatesViewMode('fixture-owner', mode);
    writeTeammatesSectionCollapsed('fixture-owner', true);
    mocks.profiles = Array.from({ length: 8 }, (_, index) => bot({
      id: `mate-${index}`, name: `Mate ${index}`, lastMessageAt: 100 - index,
      hiddenAt: index === 7 ? 1 : null,
    }));
    mocks.params = { botId: 'mate-1' };
    const view = await renderSidebar();
    expect(panel()).toBeNull();

    openPanel();
    const rows = [...panel()!.querySelectorAll('button[draggable="true"]')];
    expect(rows.map((row) => row.querySelector('[title^="Mate"]')?.getAttribute('title')))
      .toEqual(Array.from({ length: 7 }, (_, index) => `Mate ${index}`));
    expect(rows.map((row) => row.getAttribute('aria-current'))).toEqual(
      [null, 'page', null, null, null, null, null]);

    fireEvent.click(rows[6]!);
    expect(mocks.navigate.mock.calls[0]?.[0]).toBe('/bots/mate-6');
    mocks.locationKey = 'after-switch';
    view.rerender(<TeammatesSection />);
    expect(panel()).toBeNull();
  });

  it('offers to add a buddy when the roster is empty', async () => {
    await renderSidebar();
    openPanel();
    expect(panel()!.textContent).toContain('bots.add');
  });

  it('stays closed while another rail panel is open', async () => {
    mocks.profiles = [bot({ id: 'mate', name: 'Mate' })];
    await renderSidebar();
    act(() => railPanelStore.openSection('projects', { right: 56, top: 600 }, document.createElement('button')));
    expect(panel()).toBeNull();
  });
});

it.each(['icons', 'partner', 'group'] as const)('expands all 22 tasks and returns to three for %s', mode => {
  const tasks = Array.from({ length: 22 }, (_, index) => ({
    id: `task-${index}`, title: `Task ${index}`, status: 'active',
    createdAt: '2026-12-15T00:00:00.000Z',
  } as Session));
  const summary = workspaceData.classifyBotWorkspaceTasks(tasks, new Set(), new Map(), new Map());
  render(mode === 'icons'
    ? <BotIconStripActiveTasks
        entries={summary.sidebarTasks.map(item => ({
          partnerKey: 'partner', partnerRoute: null, partnerSelected: false, cloudHome: false, item,
        }))}
        expanded activeTaskId={null} onToggleExpand={vi.fn()}
      />
    : <BotSidebarNestedTasks
        bot={mode === 'partner' ? { id: 'partner', name: 'Partner' } : null}
        partnerRoute={null} partnerSelected={false} cloudHome={false}
        summary={summary} expanded activeTaskId={null}
      />);
  const rowId = mode === 'icons' ? 'bot-icons-task-row' : 'bot-nested-task-row';
  const more = screen.getByTestId(mode === 'icons' ? 'bot-icons-view-all' : 'bot-nested-view-all');
  expect(screen.getAllByTestId(rowId)).toHaveLength(3);
  const previewLabel = more.textContent;
  fireEvent.click(more);
  expect(screen.getAllByTestId(rowId).map(row => row.querySelector('[title]')?.getAttribute('title')))
    .toEqual(summary.sidebarTasks.map(item => item.session.title));
  expect(previewLabel).toBe(mode === 'partner'
    ? translate('bots.workspace.viewAllTasks', { count: 22 })
    : translate('bots.workspace.showMoreCount', { count: 19 }));
  expect(more.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(more);
  expect(screen.getAllByTestId(rowId)).toHaveLength(3);
  expect(more.getAttribute('aria-expanded')).toBe('false');
});

describe('local companion avatar props', () => {
  it('keeps only the fields the avatar state machine reads', () => {
    const profile = bot({ id: 'writer', name: 'Writer' }) as unknown as import('../botStore').BotProfile;
    const activities = new Map([
      ['writer-chat', {
        sessionId: 'writer-chat',
        phase: 'completed',
        workingPhase: 'thinking',
        lastActivityAtMs: 5000,
        turnGeneration: 7,
        gracefulStopState: 'none',
        currentActionSummary: '整理回复',
        compactDetail: '整理回复',
        attention: true,
        workflow: null,
        startedAtMs: 1000,
        source: 'local',
      }],
    ]) as unknown as ReadonlyMap<string, import('../../../../shared/agentIsland').AgentIslandSessionActivity>;
    const activity = localCompanionAvatarProps(profile, activities);
    expect(activity).toEqual({
      phase: 'completed',
      workingPhase: 'thinking',
      lastActivityAtMs: 5000,
      gracefulStopState: 'none',
      turnGeneration: 7,
      sessionId: 'writer-chat',
    });
    expect(activities.size).toBe(1);
  });

  it('returns null when the companion has no session activity', () => {
    const profile = bot({ id: 'writer', name: 'Writer' }) as unknown as import('../botStore').BotProfile;
    expect(localCompanionAvatarProps(profile, new Map())).toBeNull();
  });
});

describe('one Cindy entry across devices', () => {
  it('keeps cloud recovery separate from the legacy Cindy picker', async () => {
    mocks.profiles = [{ ...bot({ id: 'legacy-local', name: 'Legacy local' }), templateId: 'cindy' },
      bot({ id: 'cindy-default', name: 'Recovered Cindy' })];
    mocks.remoteBots = [{ ...remote('legacy-desk', 'Legacy desk'), id: 'legacy-remote', templateId: 'cindy' }];
    mocks.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: ['cindy-default'], actors: [
      { id: 'actor-cindy', externalId: 'cindy-default', name: 'Recovered Cindy', avatar: null, homeDeviceId: 'desk' }] };
    await renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: /Recovered Cindy/ }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/desk/cindy-default');
  });
  const remote = (deviceId: string, deviceName: string, extra = {}) => ({
    id: 'cindy-default', deviceId, deviceName, name: 'Cindy', avatar: '🤖', avatarColor: 'violet',
    description: '', preview: `${deviceName} preview`, activityAt: 1, sessionId: `${deviceId}-chat`, online: true, ...extra,
  });

  it.each(['local', 'remote', 'multi-device'] as const)('holds the %s sidebar cat on an unanswered canonical choice', async owner => {
    const id = owner === 'multi-device' ? 'cindy-default' : 'mate';
    const project = (hasPendingChoice: boolean) => {
      if (owner !== 'remote') mocks.profiles = [{ ...bot({ id, name: 'Mate' }), avatar: LIVE_BLACK_CAT_AVATAR, lastMessageRole: 'assistant', hasPendingChoice }];
      if (owner !== 'local') mocks.remoteBots = [remote('desk', 'Desk', { id, avatar: LIVE_BLACK_CAT_AVATAR, teammateActivity: { phase: 'completed' }, hasPendingChoice })];
    };
    const visible = vi.spyOn(sidebarVisibility, 'useReportSidebarCompanionVisibility').mockReturnValue(true);
    try {
      project(true);
      const view = await renderSidebar();
      expect(view.container.querySelector('[data-companion-live-cat="awaiting"]')).not.toBeNull();
      project(false);
      view.rerender(<TeammatesSection />);
      expect(view.container.querySelector('[data-companion-live-cat="awaiting"]')).toBeNull();
    } finally { visible.mockRestore(); }
  });

  it.each(['local', 'remote', 'multi-device'] as const)('reflects a nested pending decision in the %s badge and avatar', async owner => {
    const id = owner === 'multi-device' ? 'cindy-default' : 'mate';
    const rowKey = owner === 'multi-device' ? 'cindy-devices' : owner === 'local' ? 'local:mate' : 'desk:mate';
    if (owner !== 'remote') mocks.profiles = [{ ...bot({ id, name: 'Mate' }), avatar: LIVE_BLACK_CAT_AVATAR }];
    if (owner !== 'local') mocks.remoteBots = [remote('desk', 'Desk', { id, avatar: LIVE_BLACK_CAT_AVATAR })];
    const child = { id: 'child', title: 'Child', status: 'active', createdAt: new Date().toISOString() } as Session;
    const summary = workspaceData.classifyBotWorkspaceTasks([child], new Set(), new Map([[child.id, 'awaiting']]), new Map());
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([[rowKey, summary]]));
    const visible = vi.spyOn(sidebarVisibility, 'useReportSidebarCompanionVisibility').mockReturnValue(true);
    try {
      const { container } = await renderSidebar();
      expect(container.querySelector('[data-teammate-status="awaiting"]')).not.toBeNull();
      expect(container.querySelector('[data-companion-live-cat="awaiting"]')).not.toBeNull();
      const toggle = screen.getByTestId('bot-nested-toggle');
      const childButton = { name: /Child/ };
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByTestId('bot-nested-task-row')).toBeNull();

      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByRole('button', childButton)).toBeTruthy();
      const row = screen.getByTestId('bot-nested-task-row');
      const setData = vi.fn();
      fireEvent.dragStart(row, { dataTransfer: { setData } });
      expect(setData).toHaveBeenCalledWith(expect.any(String), child.id);
      fireEvent.dragEnd(row);

      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByRole('button', childButton)).toBeNull();
    } finally {
      tasks.mockRestore();
      visible.mockRestore();
    }
  });

  it.each(['local', 'remote', 'multi-device'] as const)('keeps an idle %s cat out of thinking while only a task it created is running', async owner => {
    const id = owner === 'multi-device' ? 'cindy-default' : 'mate';
    const rowKey = owner === 'multi-device' ? 'cindy-devices' : owner === 'local' ? 'local:mate' : 'desk:mate';
    if (owner !== 'remote') mocks.profiles = [{ ...bot({ id, name: 'Mate' }), avatar: LIVE_BLACK_CAT_AVATAR }];
    if (owner !== 'local') mocks.remoteBots = [remote('desk', 'Desk', { id, avatar: LIVE_BLACK_CAT_AVATAR })];
    const child = { id: 'child', title: 'Child', status: 'active', createdAt: new Date().toISOString() } as Session;
    const summary = workspaceData.classifyBotWorkspaceTasks([child], new Set([child.id]), new Map(), new Map());
    expect(summary.workingCount).toBe(1);
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([[rowKey, summary]]));
    const visible = vi.spyOn(sidebarVisibility, 'useReportSidebarCompanionVisibility').mockReturnValue(true);
    try {
      const { container } = await renderSidebar();
      expect(screen.getByTestId('bot-nested-toggle')).toBeTruthy();
      const cats = [...container.querySelectorAll('[data-companion-live-cat]')].map(node => node.getAttribute('data-companion-live-cat'));
      expect(cats.length).toBeGreaterThan(0);
      expect(cats).not.toContain('thinking');
      expect(cats.every(state => state === 'idle')).toBe(true);
    } finally {
      tasks.mockRestore();
      visible.mockRestore();
    }
  });

  it('keeps the original local row and only offers switching while another Cindy exists', async () => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy', lastMessagePreview: 'Local preview' })];
    const view = await renderSidebar();
    expect(screen.queryByRole('combobox', { name: /bots.devicePicker.switchDevice/ })).toBeNull();
    expect(screen.queryByTestId('cindy-device-row')).toBeNull();
    expect(screen.queryByText('bots.devicePicker.local')).toBeNull();
    expect(screen.queryByText('bots.remote.online')).toBeNull();
    fireEvent.click(screen.getByText('Local preview').closest('button')!);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/cindy-default');

    mocks.remoteBots = [remote('cloud', 'Cloud', { online: false })];
    view.rerender(<TeammatesSection />);
    expect(screen.getAllByRole('combobox', { name: /bots.devicePicker.switchDevice/ })).toHaveLength(1);
    expect(screen.getAllByTestId('cindy-device-row')).toHaveLength(1);
    expect(screen.getByText('Local preview')).toBeTruthy();

    mocks.remoteBots = [];
    view.rerender(<TeammatesSection />);
    expect(screen.queryByRole('combobox', { name: /bots.devicePicker.switchDevice/ })).toBeNull();
    expect(screen.queryByTestId('cindy-device-row')).toBeNull();
    expect(screen.queryByText('bots.devicePicker.local')).toBeNull();
    expect(screen.queryByText('bots.remote.online')).toBeNull();
    expect(screen.getByText('Local preview')).toBeTruthy();
  });

  it('keeps the original remote row when it is the only Cindy', async () => {
    mocks.remoteBots = [remote('cloud', 'Cloud', { online: false })];
    await renderSidebar();
    expect(screen.queryByRole('combobox', { name: /bots.devicePicker.switchDevice/ })).toBeNull();
    expect(screen.queryByTestId('cindy-device-row')).toBeNull();
    expect(screen.getByText('bots.remote.offline · Cloud')).toBeTruthy();
    fireEvent.click(screen.getByText('Cloud preview').closest('button')!);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/cloud/cindy-default');
  });

  it('uses compact avatars for remote and multi-device rows without losing the device picker', async () => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy', lastMessagePreview: 'Local preview' })];
    mocks.remoteBots = [remote('cloud', 'Cloud'), { ...remote('other', 'Office'), id: 'custom', preview: 'Custom preview' }];
    writeTeammatesViewMode('fixture-owner', 'compact');
    await renderSidebar();
    expect(screen.getByText('Custom preview').closest('button')!.querySelector('.w-9.h-9')).toBeTruthy();
    expect(screen.getByTestId('cindy-device-row').querySelector('.w-9.h-9')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: /bots.devicePicker.switchDevice/ })).toBeTruthy();
    expect(screen.getByText('Local preview')).toBeTruthy();
  });

  it('defaults to local Cindy while leaving custom same-name teammates separate', async () => {
    mocks.profiles = [{ ...bot({ id: 'cindy-default', name: 'Cindy', lastMessagePreview: 'Local preview' }), templateId: 'cindy' }];
    mocks.remoteBots = [remote('cloud', 'Cloud'), remote('mac', 'Mac'), { ...remote('other', 'Office'), id: 'custom', preview: 'Custom preview' }];
    await renderSidebar();
    expect(screen.getAllByTestId('cindy-device-row')).toHaveLength(1);
    expect(screen.getByText('Local preview')).toBeTruthy();
    expect(screen.getByText('Custom preview')).toBeTruthy();
    expect(screen.queryByText('Cloud preview')).toBeNull();
    expect(screen.queryByText('Mac preview')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cindy · bots.devicePicker.local' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/cindy-default');
  });

  it('follows the selected remote chat and returns to local when visiting another teammate', async () => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Renamed Cindy', lastMessagePreview: 'Local preview' }), bot({ id: 'writer', name: 'Writer' })];
    mocks.remoteBots = [remote('cloud', 'Cloud'), remote('mac', 'Mac')];
    const view = await renderSidebar();
    const trigger = screen.getByRole('combobox', { name: /bots.devicePicker.switchDevice/ });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const cloud = await screen.findByRole('option', { name: /Cloud/ });
    fireEvent.click(cloud);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/cloud/cindy-default');
    mocks.params = { deviceId: 'cloud', botId: 'cindy-default' };
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('Cloud preview')).toBeTruthy();
    expect(screen.queryByText('Local preview')).toBeNull();
    expect(screen.getByRole('button', { name: 'Cindy · Cloud' }).getAttribute('aria-current')).toBe('page');
    mocks.params = { botId: 'writer' };
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('Local preview')).toBeTruthy();
    expect(screen.queryByText('Cloud preview')).toBeNull();
    const localEntry = screen.getByRole('button', { name: 'Renamed Cindy · bots.devicePicker.local' });
    expect(localEntry.hasAttribute('aria-current')).toBe(false);
    fireEvent.click(localEntry);
    expect(mocks.navigate).toHaveBeenLastCalledWith('/bots/cindy-default');
  });

  it.each([
    { generation: { phase: 'processing' as const, startedAt: 1 } },
    { teammateActivity: { phase: 'running' as const } },
  ])('shows another computer working without a duplicate running dot: %j', async (running) => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy', lastMessagePreview: 'Local preview' })];
    mocks.remoteBots = [remote('cloud', 'Cloud', running)];
    const view = await renderSidebar();
    const row = screen.getByTestId('cindy-device-row');
    expect(row.textContent).toContain('Cloud · ');
    expect(screen.getByText('ccAgent.agentStatus.processing')).toBeTruthy();
    expect(screen.queryByText('Local preview')).toBeNull();
    expect(row.querySelector('[data-teammate-status="running"]')).toBeNull();
    expect(row.querySelector('[data-teammate-running-preview] .session-status-breathing')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cindy · bots.devicePicker.local' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/cindy-default');

    mocks.remoteBots = [remote('cloud', 'Cloud')];
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('Local preview')).toBeTruthy();
    expect(screen.queryByText('ccAgent.agentStatus.processing')).toBeNull();
    expect(row.querySelector('[data-teammate-running-preview]')).toBeNull();
  });

  it('keeps selected remote work visible with only a running snapshot', async () => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy' })];
    mocks.remoteBots = [remote('cloud', 'Cloud', { teammateActivity: { phase: 'running' } })];
    mocks.params = { botId: 'cindy-default', deviceId: 'cloud' };
    const view = await renderSidebar();
    expect(screen.getByText('ccAgent.agentStatus.processing')).toBeTruthy();
    expect(screen.queryByText('Cloud preview')).toBeNull();
    expect(screen.getByTestId('cindy-device-row').querySelector('[data-teammate-status="running"]')).toBeNull();
    mocks.remoteBots = [remote('cloud', 'Cloud')];
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('Cloud preview')).toBeTruthy();
  });

  it('shows local work while the selected remote computer is idle', async () => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy' })];
    mocks.remoteBots = [remote('cloud', 'Cloud')];
    mocks.params = { botId: 'cindy-default', deviceId: 'cloud' };
    mocks.islandActivity.set('cindy-default-chat', { sessionId: 'cindy-default-chat', phase: 'running' });
    await renderSidebar();
    expect(screen.getByTestId('cindy-device-row').textContent).toContain('bots.devicePicker.local · ');
    expect(screen.getByText('ccAgent.agentStatus.processing')).toBeTruthy();
    expect(screen.queryByText('Cloud preview')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cindy · Cloud' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/cloud/cindy-default');
  });

  it('keeps the current computer summary when both computers are working', async () => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy' })];
    mocks.remoteBots = [remote('cloud', 'Cloud', { generation: { phase: 'thinking', startedAt: 1 } })];
    mocks.islandActivity.set('cindy-default-chat', { sessionId: 'cindy-default-chat', phase: 'running' });
    await renderSidebar();
    expect(screen.getByText('ccAgent.agentStatus.processing')).toBeTruthy();
    expect(screen.getByTestId('cindy-device-row').textContent).not.toContain('Cloud · ');
    expect(screen.queryByText('ccAgent.agentStatus.thinking')).toBeNull();
  });

  it('keeps remote unread discoverable without opening the chat or switching away from local', async () => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy' })];
    mocks.remoteBots = [remote('cloud', 'Cloud', { lastReplyAt: 20, readAt: 10, online: false })];
    await renderSidebar();
    expect(screen.getByLabelText('bots.devicePicker.otherUnread')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('combobox', { name: /bots.devicePicker.switchDevice/ }), { key: 'ArrowDown' });
    const cloud = await screen.findByRole('option', { name: /Cloud/ });
    expect(cloud.textContent).toContain('bots.remote.offline');
    expect(cloud.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByLabelText('bots.devicePicker.unread')).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('prefers local Cindy when local profiles arrive after the remote roster', async () => {
    mocks.remoteBots = [remote('cloud', 'Cloud'), remote('mac', 'Mac')];
    const view = await renderSidebar();
    expect(screen.getByText('Cloud preview')).toBeTruthy();

    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy', lastMessagePreview: 'Local preview' })];
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('Local preview')).toBeTruthy();
    expect(screen.queryByText('Cloud preview')).toBeNull();
    expect(screen.getByRole('button', { name: 'Cindy · bots.devicePicker.local' })).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('follows a remote deep link and falls back to local if that device is removed', async () => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy', lastMessagePreview: 'Local preview' })];
    mocks.remoteBots = [remote('cloud', 'Cloud')];
    mocks.params = { botId: 'cindy-default', deviceId: 'cloud' };
    const view = await renderSidebar();
    expect(screen.getByText('Cloud preview')).toBeTruthy();
    mocks.remoteBots = [];
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('Local preview')).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('offers a remote-only group without recreating a deleted local Cindy', async () => {
    mocks.remoteBots = [remote('cloud', 'Cloud'), remote('mac', 'Mac')];
    await renderSidebar();
    expect(screen.getAllByTestId('cindy-device-row')).toHaveLength(1);
    expect(screen.queryByText('bots.devicePicker.local')).toBeNull();
    expect(screen.getByText('Cloud preview')).toBeTruthy();
  });
});

describe('teammate host labels', () => {
  it('keeps standalone remote work visible when only the running snapshot remains', async () => {
    mocks.remoteBots = [{ id: 'remote-bot', deviceId: 'studio', deviceName: 'Studio',
      name: 'Writer', avatar: '🤖', avatarColor: 'violet', description: '', preview: 'Previous reply',
      activityAt: 1, sessionId: 'remote-session', online: true,
      teammateActivity: { phase: 'running' } }];
    const view = await renderSidebar();
    const working = screen.getByText('ccAgent.agentStatus.processing');
    const row = working.closest('button')!;
    expect(screen.queryByText('Previous reply')).toBeNull();
    expect(row.querySelector('[data-teammate-status="running"]')).toBeNull();
    expect(row.querySelector('[data-teammate-running-preview] .session-status-breathing')).not.toBeNull();
    fireEvent.click(row);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/studio/remote-bot');
    mocks.remoteBots = mocks.remoteBots.map(bot => ({ ...bot, teammateActivity: { phase: 'idle' } }));
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('Previous reply')).toBeTruthy();
    expect(screen.queryByText('ccAgent.agentStatus.processing')).toBeNull();
  });

  it('shows only the remote device for same-name teammates and preserves remote routing', async () => {
    mocks.profiles = [bot({ id: 'local-bot', name: 'Cindy', lastMessagePreview: 'Local preview' })];
    mocks.devices = [{ deviceId: 'local-device', name: 'MBP-M5', isSelf: true }];
    mocks.remoteBots = [{ id: 'remote-bot', deviceId: 'remote-device', deviceName: 'Mac-Studio',
      name: 'Cindy', avatar: '🤖', avatarColor: 'violet', description: '', preview: 'Remote preview',
      activityAt: 1, sessionId: 'remote-session', online: true }];
    const view = await renderSidebar();
    expect(screen.queryByText('bots.remote.online')).toBeNull();
    expect(view.container.innerHTML).not.toContain('MBP-M5');
    expect(screen.queryByRole('img', { name: /bots.remote.online/ })).toBeNull();
    expect(screen.getByText('Mac-Studio')).toBeTruthy();
    expect(screen.getByText('Local preview')).toBeTruthy();
    const remoteRow = screen.getByText('Remote preview').closest('button')!;
    fireEvent.click(remoteRow);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/remote-device/remote-bot');

    mocks.remoteBots = mocks.remoteBots.map((bot) => ({ ...bot, online: false, deviceName: ' ' }));
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('bots.remote.offline · another computer')).toBeTruthy();
    expect(screen.queryByText('bots.remote.offline · bots.remote.thisDevice')).toBeNull();
  });

  it('keeps local status free of device labels before and after directory updates', async () => {
    mocks.profiles = [bot({ id: 'local-bot', name: 'Cindy' })];
    const view = await renderSidebar();
    expect(screen.queryByText('bots.remote.online')).toBeNull();
    expect(view.container.innerHTML).not.toContain('bots.remote.thisDevice');
    expect(view.container.textContent).not.toContain(' · ');
    mocks.devices = [{ deviceId: 'local-device', name: 'Renamed Mac', isSelf: true }];
    view.rerender(<TeammatesSection />);
    expect(screen.queryByText('bots.remote.online')).toBeNull();
    expect(view.container.innerHTML).not.toContain('Renamed Mac');
    expect(view.container.textContent).not.toContain(' · ');
  });

  it('disambiguates remote devices and updates their names without exposing the local host', async () => {
    mocks.profiles = [bot({ id: 'local-bot', name: 'Cindy' })];
    mocks.devices = [{ deviceId: 'local-device', name: 'Shared Mac', isSelf: true }];
    mocks.remoteBots = ['host-a', 'host-b'].map((deviceId) => ({
      id: 'remote-bot', deviceId, deviceName: 'Shared Mac', name: 'Cindy',
      avatar: '🤖', avatarColor: 'violet', description: '', preview: '',
      activityAt: 1, sessionId: 'remote-session', online: true,
    }));
    const view = await renderSidebar();
    expect(screen.getByText('Shared Mac (1)')).toBeTruthy();
    expect(screen.getByText('Shared Mac (2)')).toBeTruthy();
    expect(view.container.innerHTML).not.toContain('local-device');
    mocks.remoteBots = mocks.remoteBots.map((entry) => ({ ...entry, deviceName: entry.deviceId === 'host-a' ? 'Studio' : 'Mini' }));
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('Studio')).toBeTruthy();
    expect(screen.getByText('Mini')).toBeTruthy();
  });

  it.each(['Thinking', 'Generating'])('preserves %s while hiding the local host and idle status', async (compactDetail) => {
    mocks.profiles = [bot({ id: 'local-bot', name: 'Cindy', lastMessagePreview: 'Previous reply' })];
    mocks.devices = [{ deviceId: 'local-device', name: 'MBP-M5', isSelf: true }];
    mocks.islandActivity.set('local-bot-chat', { sessionId: 'local-bot-chat', phase: 'running', compactDetail });
    const view = await renderSidebar();
    expect(screen.queryByText(compactDetail)).toBeNull();
    expect(screen.getByText('ccAgent.agentStatus.processing')).toBeTruthy();
    expect(screen.queryByText('bots.remote.online')).toBeNull();
    expect(view.container.innerHTML).not.toContain('MBP-M5');
    expect(view.container.innerHTML).not.toContain('bots.remote.thisDevice');
    expect(view.container.textContent).not.toContain(' · ');
    expect(screen.queryByText('Previous reply')).toBeNull();
    mocks.islandActivity.clear();
    view.rerender(<TeammatesSection />);
    expect(screen.queryByText(compactDetail)).toBeNull();
    expect(screen.queryByText('bots.remote.online')).toBeNull();
    expect(screen.getByText('Previous reply')).toBeTruthy();
  });

  it('retains delegated work and the existing typing fallback when detail is absent', async () => {
    mocks.profiles = [{ ...bot({ id: 'local-bot', name: 'Cindy' }), sessions: [
      { id: 'local-bot-chat', kind: 'chat' }, { id: 'delegated', kind: 'task' },
    ] }];
    mocks.islandActivity.set('delegated', { sessionId: 'delegated', phase: 'running', compactDetail: ' ' });
    await renderSidebar();
    expect(screen.getByText('ccAgent.agentStatus.processing')).toBeTruthy();
    expect(screen.queryByText('bots.remote.online')).toBeNull();
  });

  it('keeps offline status without a device name or a dangling separator', () => {
    render(<BotConnectionStatus inline online={false} deviceName=" " />);
    expect(screen.getByText('bots.remote.offline').getAttribute('title')).toBe('bots.remote.offline');
  });

});

describe('TeammatesSection header', () => {
  const header = () => screen.getByRole('button', { name: 'bots.title' });

  it('switches to compact rows with previews and restores them after a collapsed remount', async () => {
    mocks.profiles = [bot({ id: 'writer', name: 'Writer', lastMessagePreview: 'Draft ready', lastMessageAt: Date.now() })];
    mocks.unread = { writer: 1 };
    await renderSidebar();
    const openViewMenu = () => fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    const row = () => screen.getByText('Writer').closest('button')!;
    expect(row().querySelector('.w-11')).toBeTruthy();
    openViewMenu();
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'bots.list.viewCompact' }));
    expect(row().querySelector('.w-9')).toBeTruthy();
    expect(row().textContent).toContain('Draft ready');
    expect(row().querySelector('[data-teammate-timestamp]')?.textContent).toBeTruthy();
    expect(rowCount('Writer')).toBe('1');
    openViewMenu();
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'bots.list.showCollapsedTeammateAvatars' }));
    fireEvent.click(header());
    cleanup();
    await renderSidebar();
    expect(screen.queryByText('Draft ready')).toBeNull();
    expect(screen.getByRole('button', { name: /^Writer/ })).toBeTruthy();
    fireEvent.click(header());
    expect(row().querySelector('.w-9')).toBeTruthy();
    expect(row().textContent).toContain('Draft ready');
    openViewMenu();
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'ccAgent.sidebar.viewStyleListWide' }));
    expect(row().querySelector('.w-11')).toBeTruthy();
  });

  it('announces which display style is selected', async () => {
    mocks.profiles = [bot({ id: 'writer', name: 'Writer' })];
    await renderSidebar();
    const styles = { icons: 'bots.list.viewIcons', list: 'ccAgent.sidebar.viewStyleListWide', compact: 'bots.list.viewCompact' };
    const openViewMenu = () => fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    for (const [mode, label] of [...Object.entries(styles), ['list', styles.list]]) {
      openViewMenu();
      fireEvent.click(screen.getByRole('menuitemradio', { name: label }));
      openViewMenu();
      expect(screen.getAllByRole('menuitemradio').map((item) => [item.textContent, item.getAttribute('aria-checked')]))
        .toEqual(Object.entries(styles).map(([value, name]) => [name, String(value === mode)]));
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    }
  });

  it('toggles collapsed avatars in list mode, remembers the choice, and hides/ignores it in icons mode', async () => {
    mocks.profiles = [bot({ id: 'idle', name: 'Idle' }), bot({ id: 'unread', name: 'Unread' })];
    mocks.unread = { unread: 1 };
    writeTeammatesViewMode('fixture-owner', 'list');
    writeTeammatesSectionCollapsed('fixture-owner', true);
    await renderSidebar();
    expect(screen.queryByRole('button', { name: 'Idle' })).toBeNull();
    expect(screen.queryByText('Idle')).toBeNull();
    const openViewMenu = () => {
      fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    };
    const toggleAvatars = (checked: boolean) => {
      openViewMenu();
      const option = screen.getByRole('menuitemcheckbox', { name: 'bots.list.showCollapsedTeammateAvatars' });
      expect(option.getAttribute('aria-checked')).toBe(String(checked));
      fireEvent.click(option);
    };
    toggleAvatars(false);
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: 'Idle' })).toBeTruthy();
    expect(readCollapsedTeammateAvatars('fixture-owner')).toBe(true);
    expect(readTeammatesViewMode('fixture-owner')).toBe('list');
    cleanup();
    await renderSidebar();
    expect(screen.getByRole('button', { name: 'Idle' })).toBeTruthy();
    fireEvent.click(header());
    expect(header().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Idle')).toBeTruthy();
    fireEvent.click(header());

    openViewMenu();
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'bots.list.viewIcons' }));
    expect(readTeammatesViewMode('fixture-owner')).toBe('icons');
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Idle' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Unread ·/ })).toBeTruthy();
    openViewMenu();
    expect(screen.queryByRole('menuitemcheckbox', { name: 'bots.list.showCollapsedTeammateAvatars' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'ccAgent.sidebar.viewStyleListWide' }));
    expect(screen.getByRole('button', { name: 'Idle' })).toBeTruthy();

    toggleAvatars(true);
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Idle' })).toBeNull();
    expect(screen.queryByText('Idle')).toBeNull();
    expect(screen.getByText('Unread')).toBeTruthy();
    expect(readCollapsedTeammateAvatars('fixture-owner')).toBe(false);
  });

  it('collapses fully while retaining unread and pending feedback across remounts', async () => {
    mocks.profiles = [bot({ id: 'idle', name: 'Idle' }), bot({ id: 'unread', name: 'Unread' }), bot({ id: 'waiting', name: 'Waiting' })];
    mocks.unread = { unread: 1 };
    mocks.islandActivity = new Map([['waiting-chat', { sessionId: 'waiting-chat', phase: 'needs-interaction' }]]);
    const view = await renderSidebar();
    fireEvent.click(header());
    expect(screen.queryByText('Idle')).toBeNull();
    expect(screen.getByText('Unread')).toBeTruthy();
    expect(screen.getByText('Waiting')).toBeTruthy();
    expect(readTeammatesSectionCollapsed('fixture-owner')).toBe(true);
    mocks.unread = {};
    mocks.islandActivity = new Map();
    view.rerender(<TeammatesSection />);
    await waitFor(() => expect(screen.queryByText('Waiting')).toBeNull());
    cleanup();
    await renderSidebar();
    expect(screen.queryByText('Idle')).toBeNull();
    fireEvent.click(header());
    expect(screen.getByText('Idle')).toBeTruthy();
  });

  it.each(['list', 'icons'] as const)('keeps the read chat until navigation leaves it in %s mode', async (mode) => {
    mocks.profiles = [bot({ id: 'reader', name: 'Reader' }), bot({ id: 'other', name: 'Other' })];
    mocks.unread = { reader: 1 };
    mocks.params = { botId: 'reader' };
    writeTeammatesViewMode('fixture-owner', mode);
    const view = await renderSidebar();
    fireEvent.click(header());
    const reader = () => mode === 'icons'
      ? screen.queryByRole('button', { name: /^Reader(?: ·|$)/ })
      : screen.queryByText('Reader');
    expect(reader()).not.toBeNull();
    mocks.unread = {};
    view.rerender(<TeammatesSection />);
    expect(reader()).not.toBeNull();
    fireEvent.click(header());
    fireEvent.click(header());
    await waitFor(() => expect(reader()).toBeNull());
    mocks.unread = { reader: 1 };
    view.rerender(<TeammatesSection />);
    expect(reader()).not.toBeNull();
    mocks.unread = {};
    view.rerender(<TeammatesSection />);
    expect(reader()).not.toBeNull();
    mocks.params = { botId: 'other' };
    view.rerender(<TeammatesSection />);
    expect(reader()).toBeNull();
    mocks.params = { botId: 'reader' };
    mocks.islandActivity = new Map([['reader-chat', { sessionId: 'reader-chat', phase: 'needs-interaction' }]]);
    view.rerender(<TeammatesSection />);
    mocks.params = { botId: 'other' };
    view.rerender(<TeammatesSection />);
    expect(reader()).not.toBeNull();
  });

  it.each([
    ['list', false], ['list', true], ['compact', false], ['compact', true],
  ] as const)('folds avatar overflow into +N and restores the %s list (collapsed avatars: %s)', async (mode, collapsedAvatars) => {
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { this.callback([{ contentRect: { width: 216 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    try {
      mocks.profiles = Array.from({ length: 6 }, (_, index) => bot({ id: `bot-${index}`, name: `Mate ${index}` }));
      mocks.unread = { 'bot-5': 1 };
      mocks.params = { botId: 'bot-4' };
      writeTeammatesViewMode('fixture-owner', mode);
      if (collapsedAvatars) {
        writeCollapsedTeammateAvatars('fixture-owner', true);
        writeTeammatesSectionCollapsed('fixture-owner', true);
      } else {
        writeTeammatesViewMode('fixture-owner', 'icons');
      }
      await renderSidebar();
      const avatars = screen.getAllByRole('button', { name: /^Mate \d$/ });
      expect(avatars).toHaveLength(4);
      expect(screen.getByRole('button', { name: 'Mate 4' }).getAttribute('aria-current')).toBe('page');
      const more = screen.getByRole('button', { name: 'bots.list.sectionExpand · +2' });
      fireEvent.click(more);
      expect(header().getAttribute('aria-expanded')).toBe('true');
      expect(readTeammatesViewMode('fixture-owner')).toBe(mode);
      expect(screen.getByText('Mate 5')).toBeTruthy();
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('measures icon rows after empty states and list-mode remounts', async () => {
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { this.callback([{ contentRect: { width: 216 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    try {
      mocks.profiles = Array.from({ length: 6 }, (_, index) => bot({ id: `bot-${index}`, name: `Mate ${index}` }));
      writeTeammatesViewMode('fixture-owner', 'icons');
      writeTeammatesSectionCollapsed('fixture-owner', true);
      const view = await renderSidebar();
      expect(screen.queryByRole('button', { name: 'Mate 0' })).toBeNull();
      fireEvent.click(header());
      expect(screen.getByRole('button', { name: 'bots.list.sectionExpand · +2' })).not.toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'bots.list.sectionExpand · +2' }));
      fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'bots.list.viewIcons' }));
      expect(screen.getByRole('button', { name: 'bots.list.sectionExpand · +2' })).not.toBeNull();
      mocks.profiles = [];
      view.rerender(<TeammatesSection />);
      mocks.profiles = Array.from({ length: 6 }, (_, index) => bot({ id: `bot-${index}`, name: `Mate ${index}` }));
      view.rerender(<TeammatesSection />);
      expect(screen.getByRole('button', { name: 'bots.list.sectionExpand · +2' })).not.toBeNull();
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('marks the open chat in icon mode', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' }), bot({ id: 'bot-2', name: 'Writer' })];
    mocks.unread = { 'bot-1': 2 };
    mocks.params = { botId: 'bot-1' };
    writeTeammatesViewMode('fixture-owner', 'icons');
    await renderSidebar();
    expect(screen.getByRole('button', { name: 'PR steward · bots.avatarStatus.unread' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Writer' }).hasAttribute('aria-current')).toBe(false);
  });

  it('keeps the completed unread count after the live snapshot is removed, then clears on read', async () => {
    mocks.profiles = [{ ...bot({ id: 'bot-1', name: 'Writer' }), lastMessageRole: 'assistant' }];
    mocks.unread = { 'bot-1': 1 };
    mocks.islandActivity = new Map([['bot-1-chat', { sessionId: 'bot-1-chat', phase: 'completed' }]]);
    const view = await renderSidebar();
    expect(rowCount('Writer')).toBe('1');
    mocks.islandActivity = new Map();
    view.rerender(<TeammatesSection />);
    expect(rowCount('Writer')).toBe('1');
    mocks.unread = {};
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelector('[data-teammate-row-status]')).toBeNull();
  });

  it('keeps a pending decision ahead of an error like the shared resolver, even after read acknowledgement', async () => {
    mocks.profiles = [{ ...bot({ id: 'bot-1', name: 'Writer' }), needsAttention: true }];
    mocks.unread = { 'bot-1': 1 };
    mocks.islandActivity = new Map([['bot-1-chat', { sessionId: 'bot-1-chat', phase: 'needs-interaction' }]]);
    const view = await renderSidebar();
    expect(view.container.querySelector('[data-teammate-status="awaiting"]')).not.toBeNull();
    mocks.unread = {};
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelector('[data-teammate-status="awaiting"]')).not.toBeNull();
    expect(view.container.querySelector('[data-teammate-status="error"]')).toBeNull();
  });

  it('keeps pending attention ahead of errors in the icon overflow', async () => {
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { this.callback([{ contentRect: { width: 48 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    try {
      mocks.profiles = [bot({ id: 'waiting', name: 'Waiting' }), bot({ id: 'failed', name: 'Failed', needsAttention: true })];
      mocks.islandActivity = new Map([['waiting-chat', { sessionId: 'waiting-chat', phase: 'needs-interaction' }]]);
      writeTeammatesViewMode('fixture-owner', 'icons');
      await renderSidebar();
      const overflow = screen.getByRole('button', { name: 'bots.list.sectionExpand · +2' });
      expect(overflow.querySelector('[data-teammate-status="awaiting"]')).not.toBeNull();
      expect(overflow.querySelector('[data-teammate-status="error"]')).toBeNull();
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('leaves session notifications to the task sidebar', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    mocks.params = { botId: 'bot-1' };
    await renderSidebar();
    expect(mocks.observeSession).not.toHaveBeenCalled();
  });
});

describe('TeammatesSection 「正在输入…」', () => {
  it('回合进行中时第二行让位给「正在输入…」', async () => {
    mocks.profiles = [
      bot({
        id: 'bot-1',
        name: 'PR steward',
        lastMessagePreview: 'Two checks are still red on #2829',
        lastMessageAt: Date.now(),
      }),
    ];
    mocks.islandActivity = new Map([['bot-1-chat', { sessionId: 'bot-1-chat', phase: 'running' }]]);
    const view = await renderSidebar();

    expect(view.container.textContent).toContain('ccAgent.agentStatus.processing');
    expect(view.container.textContent).not.toContain('Two checks are still red');
  });

  it('回合结束后落回最新消息预览,不留痕', async () => {
    mocks.profiles = [
      bot({
        id: 'bot-1',
        name: 'PR steward',
        lastMessagePreview: 'Two checks are still red on #2829',
        lastMessageAt: Date.now(),
      }),
    ];
    mocks.islandActivity = new Map([
      ['bot-1-chat', { sessionId: 'bot-1-chat', phase: 'completed' }],
    ]);
    const view = await renderSidebar();

    expect(view.container.textContent).not.toContain('ccAgent.agentStatus.processing');
    expect(view.container.textContent).toContain('Two checks are still red on #2829');
  });

  it('只认这个伙伴自己的主任务 —— 别人的会话在跑不该点亮这一行', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward', description: 'Delivery steward' })];
    mocks.islandActivity = new Map([
      ['someone-else', { sessionId: 'someone-else', phase: 'running' }],
    ]);
    const view = await renderSidebar();

    expect(view.container.textContent).not.toContain('ccAgent.agentStatus.processing');
    expect(view.container.textContent).toContain('Delivery steward');
  });

  it('uses the same orange breathing indicator as groups while running', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    mocks.unread = { 'bot-1': 4 };
    mocks.islandActivity = new Map([['bot-1-chat', { sessionId: 'bot-1-chat', phase: 'running' }]]);
    await renderSidebar();

    const line = screen.getByText('ccAgent.agentStatus.processing').closest('[data-teammate-running-preview]') as HTMLElement;
    expect(line).toBeTruthy();
    expect(line.className).toContain('text-[var(--status-bar-accent)]');
    expect(line.querySelector('.session-status-breathing svg')).not.toBeNull();
    expect(line.closest('.italic')).toBeNull();
  });
});

function UnreadSync() { useBotUnreadSync(); return null; }

describe('TeammatesSection rows', () => {
  it('shows durable Hermes attention without reviving the permissions badge', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'Needs help', needsAttention: true })];

    await renderSidebar();

    expect(screen.getByLabelText('bots.avatarStatus.error')).toBeTruthy();
  });
  it('does not duplicate recent Bots in a separate Active now area', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'Active steward', lastMessageAt: Date.now() })];

    await renderSidebar();

    expect(screen.queryByLabelText('bots.list.activeNow')).toBeNull();
    expect(screen.getAllByText('Active steward')).toHaveLength(1);
  });

  it('keeps hidden Bots out of the list without a section search box', async () => {
    mocks.profiles = [
      bot({ id: 'visible', name: 'Visible' }),
      { ...bot({ id: 'hidden', name: 'Hidden release steward' }), hiddenAt: 2 },
      { ...bot({ id: 'other', name: 'Other hidden' }), hiddenAt: 3 },
      bot({ id: 'v2', name: 'V2' }),
      bot({ id: 'v3', name: 'V3' }),
      bot({ id: 'v4', name: 'V4' }),
      bot({ id: 'v5', name: 'V5' }),
      bot({ id: 'v6', name: 'V6' }),
    ];

    await renderSidebar();
    expect(screen.queryByText('Hidden release steward')).toBeNull();
    expect(screen.queryByLabelText('bots.list.search')).toBeNull();
  });

  it('shows the latest message and its time instead of a channel label', async () => {
    const at = new Date(Date.now() - 5 * 60_000);
    mocks.profiles = [
      bot({
        id: 'bot-1',
        name: 'PR steward',
        description: 'Delivery steward',
        lastMessagePreview: 'Two checks are still red on #2829',
        lastMessageAt: at.getTime(),
      }),
    ];

    const view = await renderSidebar();

    expect(screen.getByText('Two checks are still red on #2829')).toBeTruthy();
    expect(screen.getByText(translate('ccAgent.time.relative.minute', { count: 5 }))).toBeTruthy();
    expect(view.container.textContent).not.toContain('Local');
    expect(screen.queryByText('Delivery steward')).toBeNull();
  });

  it('falls back to the description and then to the start-chat prompt', async () => {
    mocks.profiles = [
      bot({ id: 'bot-1', name: 'With description', description: 'Delivery steward' }),
      bot({ id: 'bot-2', name: 'Brand new' }),
    ];

    await renderSidebar();

    expect(screen.getByText('Delivery steward')).toBeTruthy();
    expect(screen.getByText('bots.list.startChat')).toBeTruthy();
  });

  const remoteRow = (extra: Record<string, unknown> = {}) => ({
    id: 'remote-bot', deviceId: 'studio', deviceName: 'Studio', name: 'Remote steward',
    avatar: '🤖', avatarColor: 'violet', description: '', preview: 'Remote reply',
    activityAt: 1, sessionId: 'remote-session', online: true, ...extra,
  });

  it.each([
    ['local-bot', 'local-bot-chat', undefined, 'Local reply'],
    ['remote-bot', 'remote-session', 'studio', 'Remote reply'],
    ['cindy-default', 'cindy-default-chat', undefined, 'Cindy reply'],
  ] as const)('keeps the conversation preview with an inbox task for %s', async (botId, sessionId, deviceId, preview) => {
    mocks.profiles = [
      bot({ id: 'local-bot', name: 'Local steward', lastMessagePreview: 'Local reply' }),
      bot({ id: 'cindy-default', name: 'Cindy', lastMessagePreview: 'Cindy reply' }),
    ];
    mocks.remoteBots = [remoteRow(), remoteRow({ id: 'cindy-default', name: 'Cindy', sessionId: 'remote-cindy-chat' })];
    const task = {
      id: 'waiting-task', title: 'Review the report', status: 'active',
      agentKind: 'codex', workingDir: '/project',
      createdAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T10:00:00Z',
      createdBySession: { kind: 'session', botId, sessionId, deviceId },
    };
    (window.electronAPI.localDb as Record<string, unknown>).sessions = {
      list: vi.fn(async () => [task]),
    };
    mocks.islandActivity.set(task.id, { sessionId: task.id, phase: 'needs-interaction' });

    await renderSidebar();

    const toggle = await screen.findByTestId('bot-nested-toggle');
    expect(screen.queryByText('ccAgent.sidebar.inbox.inbox 1')).toBeNull();
    expect(screen.getByText(preview)).toBeTruthy();
    const taskButton = { name: (name: string) => name.includes(task.title) };
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', taskButton)).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', taskButton)).toBeTruthy();
    expect(screen.getByText(preview)).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', taskButton)).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('uses the start-chat prompt when a remote preview is only whitespace', async () => {
    mocks.remoteBots = [remoteRow({ preview: '   ' })];

    await renderSidebar();

    const row = screen.getByText('Remote steward').closest('button')!;
    expect(row.textContent).toContain('bots.list.startChat');
  });

  it('uses the start-chat prompt when a remote description is only whitespace', async () => {
    mocks.remoteBots = [remoteRow({ preview: '', description: ' \n\t ' })];

    await renderSidebar();

    const row = screen.getByText('Remote steward').closest('button')!;
    expect(row.textContent).toContain('bots.list.startChat');
  });

  it('uses the start-chat prompt when the selected remote Cindy row has no preview field', async () => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy', lastMessagePreview: 'Local preview' })];
    const remoteCindy: Record<string, unknown> = {
      id: 'cindy-default', deviceId: 'cloud', deviceName: 'Cloud', name: 'Cindy',
      avatar: '🤖', avatarColor: 'violet', description: '',
      activityAt: 1, sessionId: 'cloud-chat', online: true,
    };
    mocks.remoteBots = [remoteCindy as unknown as import('../remoteBotRoster').RemoteBot];
    mocks.params = { deviceId: 'cloud', botId: 'cindy-default' };

    await renderSidebar();

    const row = screen.getByTestId('cindy-device-row');
    expect(row.textContent).toContain('bots.list.startChat');
  });

  it('keeps a real remote preview instead of the fallback', async () => {
    mocks.remoteBots = [remoteRow({ preview: '  Remote reply  ', description: 'Remote steward' })];

    await renderSidebar();

    expect(screen.getByText('Remote reply')).toBeTruthy();
    expect(screen.queryByText('bots.list.startChat')).toBeNull();
  });

  it('logs the preview shape for a blank row without leaking its text', async () => {
    mocks.profiles = [
      bot({ id: 'log-bot', name: 'Quiet steward', lastMessagePreview: '   ', description: 'Delivery steward' }),
    ];

    await renderSidebar();

    const rows = mocks.logToMain.mock.calls
      .filter(([, scope]) => scope === 'teammateRowPreview')
      .map(([, , message]) => String(message));
    expect(rows).toContain(`row preview ${JSON.stringify({
      botId: 'log-bot', previewLen: 3, previewFirstChar: ' ', source: 'local',
    })}`);
    expect(JSON.stringify(rows)).not.toContain('Delivery steward');
  });

  it('logs each distinct preview shape once when the row and the island alternate', () => {
    const logged = () => mocks.logToMain.mock.calls.filter(([, scope, message]) =>
      scope === 'teammateRowPreview' && String(message).includes('dedupe-bot'));
    for (let round = 0; round < 3; round += 1) {
      botListSubtitleText({ id: 'dedupe-bot', lastMessagePreview: 'a reply' }, 'Start chat');
      botListSubtitleText({ id: 'dedupe-bot', lastMessagePreview: null }, 'Start chat');
    }
    expect(logged()).toHaveLength(2);
  });

  it('logs two computers listing the same bot id separately', () => {
    const logged = () => mocks.logToMain.mock.calls.filter(([, scope, message]) =>
      scope === 'teammateRowPreview' && String(message).includes('shared-bot'));
    for (let round = 0; round < 2; round += 1) {
      botListSubtitleText({ id: 'shared-bot', deviceId: 'desk', preview: 'alpha' }, 'Start chat');
      botListSubtitleText({ id: 'shared-bot', deviceId: 'laptop', preview: 'bravo' }, 'Start chat');
    }
    const messages = logged().map(([, , message]) => String(message));
    expect(messages).toHaveLength(2);
    expect(messages).toEqual([
      expect.stringContaining('"botId":"shared-bot","previewLen":5,"previewFirstChar":"a","source":"remote"'),
      expect.stringContaining('"botId":"shared-bot","previewLen":5,"previewFirstChar":"b","source":"remote"'),
    ]);
  });

  it('never marks a row with the hands-on ⚠ badge', async () => {
    mocks.profiles = [
      bot({ id: 'bot-asks', name: 'Asks first' }),
      { ...bot({ id: 'bot-trusted', name: 'Hands on' }), capabilities: { permissions: 'trusted' } },
    ];

    await renderSidebar();

    expect(document.querySelector('.lucide-triangle-alert')).toBeNull();
  });

  it('carries no health icon column at all — a chat row answers "any new messages", nothing else', async () => {
    mocks.profiles = [
      bot({ id: 'bot-healthy', name: 'Healthy' }),
      bot({ id: 'bot-attention', name: 'Attention' }),
    ];
    mocks.health.set('bot-attention', 'attention');

    await renderSidebar();

    await waitFor(() => expect(screen.getByText('Attention')).toBeTruthy());
    for (const status of ['attention', 'recovering', 'paused', 'healthy']) {
      expect(screen.queryByLabelText(`bots.lifecycle.healthStatus.${status}`)).toBeNull();
    }
  });

  it('replaces the unread point with a neutral count', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'Busy' })];
    mocks.unread = { 'bot-1': 2 };
    const view = await renderSidebar();
    const badge = screen.getByLabelText('sidebar.teammateUnreadMessageCount:{"count":2}');
    expect(badge.className).toContain('--surface-chip');
    expect(badge.closest('[data-teammate-row-status]')).not.toBeNull();
    expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
  });

  it('keeps settings and import out of each row while the row itself opens chat', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];

    await renderSidebar();

    expect(screen.queryByRole('button', { name: 'bots.settings' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.portability.import' })).toBeNull();

    fireEvent.click(screen.getByText('PR steward'));
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot-1');
  });

  it('opens a healthy main chat straight from the row', async () => {
    mocks.profiles = [{ ...bot({ id: 'bot-1', name: 'PR steward' }), sessions: [
      { id: 'main', kind: 'chat', role: 'canonical', status: 'active', title: '', updatedAt: 1 },
    ] }];
    await renderSidebar();
    fireEvent.click(screen.getByText('PR steward'));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot-1/session/main', { state: { botDirectEntry: true } });
  });

  it('keeps legacy stopped Bots reachable for deletion without presenting archive or restore', async () => {
    mocks.profiles = [
      { ...bot({ id: 'legacy-stopped', name: 'Legacy stopped' }), status: 'archived' },
    ];

    await renderSidebar();

    expect(screen.getByText('bots.lifecycle.stoppedBots')).toBeTruthy();
    expect(screen.queryByText('bots.lifecycle.archivedBots')).toBeNull();
    fireEvent.click(screen.getByText('Legacy stopped'));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/legacy-stopped?settings=1');
  });

  it('keeps the row management menu open after a right click', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];

    await renderSidebar();
    expect(screen.queryByRole('button', { name: 'bots.lifecycle.deleteTitle' })).toBeNull();
    fireEvent.mouseOver(screen.getByText('PR steward'));
    expect(screen.queryByRole('button', { name: 'bots.lifecycle.deleteTitle' })).toBeNull();
    expect(screen.queryByTestId('bot-delete-dialog')).toBeNull();

    fireEvent.contextMenu(screen.getAllByText('PR steward')[0]);

    await waitFor(() => {
      expect(screen.getByRole('menuitem', { name: 'bots.list.pin' })).toBeTruthy();
      expect(screen.getByRole('menuitem', { name: 'bots.list.hide' })).toBeTruthy();
      expect(screen.getByRole('menuitem', { name: 'bots.list.duplicate' })).toBeTruthy();
      expect(screen.getByRole('menuitem', { name: 'bots.lifecycle.delete' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('menuitem', { name: 'bots.lifecycle.delete' }));
    expect(screen.getByTestId('bot-delete-dialog').textContent).toBe('PR steward');
  });

  it('shows capped unread counts and keeps the preview weight unchanged', async () => {
    mocks.profiles = [
      bot({ id: 'bot-read', name: 'Read', lastMessagePreview: 'Nothing new' }),
      bot({ id: 'bot-unread', name: 'Unread', lastMessagePreview: 'Fresh reply' }),
      bot({ id: 'bot-flooded', name: 'Flooded', lastMessagePreview: 'Many replies' }),
    ];
    mocks.unread = { 'bot-unread': 3, 'bot-flooded': 100 };

    await renderSidebar();

    expect(rowCount('Unread')).toBe('3');
    expect(rowCount('Flooded')).toBe('99+');
    expect(rowCount('Read')).toBeUndefined();
    expect(screen.getByText('Nothing new').className).not.toContain('font-medium');
    expect(screen.getByText('Fresh reply').className).not.toContain('font-medium');
    expect(screen.getByText('Read').className).not.toContain('font-medium');
    expect(screen.getByText('Unread').className).toContain('font-medium');
  });

  it.each([
    { button: 2, ctrlKey: false },
    { button: 0, ctrlKey: true },
    { button: 0, ctrlKey: false },
  ])('does not select Pin on the opening release ($button / ctrl=$ctrlKey)', async (pointer) => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    await renderSidebar();
    fireEvent.contextMenu(screen.getByText('PR steward'), { clientX: 120, clientY: 180 });
    const pin = await screen.findByRole('menuitem', { name: 'bots.list.pin' });

    fireEvent(pin, new MouseEvent('pointerup', { bubbles: true, cancelable: true, ...pointer }));
    if (pointer.button !== 0 || pointer.ctrlKey) fireEvent.click(pin, pointer);
    expect(mocks.setBotPinned).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(screen.getByRole('menuitem', { name: 'bots.list.pin' })).toBeTruthy();

    fireEvent(pin, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    fireEvent(pin, new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    fireEvent.click(pin);
    expect(mocks.setBotPinned).toHaveBeenCalledExactlyOnceWith('bot-1', true);
  });

  it.each(['local', 'remote'])('highlights the hit item at the fractional Open/Hide edge for a %s teammate', async location => {
    const id = 'bot-1';
    const name = 'PR steward';
    if (location === 'local') mocks.profiles = [bot({ id, name })];
    else mocks.remoteBots = [{
      id, name, deviceId: 'peer', deviceName: 'Peer', avatar: '🤖', avatarColor: 'blue',
      description: '', preview: '', activityAt: 1, sessionId: 'peer-chat', online: true, pinned: false,
    }];
    const openWindow = vi.fn(async () => undefined);
    Object.assign(window.electronAPI, { platform: 'linux', maker: { openSessionInNewWindow: openWindow } });
    await renderSidebar();
    fireEvent.contextMenu(screen.getByText(name));
    const open = await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' });
    const hide = screen.getByRole('menuitem', { name: 'bots.list.hide' });
    const panel = screen.getByRole('menu');
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(220, 216, 220, 200));
    vi.spyOn(open, 'getBoundingClientRect').mockReturnValue(new DOMRect(221, 253.015625, 208, 32.015625));
    vi.spyOn(hide, 'getBoundingClientRect').mockReturnValue(new DOMRect(221, 285.03125, 208, 32.015625));

    const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: (_x: number, y: number) => y >= 285 ? hide : open,
    });
    try {
      fireEvent.pointerMove(hide, { clientX: 276, clientY: 285 });
      await waitFor(() => expect(hide.hasAttribute('data-menu-active')).toBe(true));
      expect(open.hasAttribute('data-menu-active')).toBe(false);

      fireEvent.pointerMove(open, { clientX: 276, clientY: 284 });
      await waitFor(() => expect(open.hasAttribute('data-menu-active')).toBe(true));
      fireEvent.click(open, { clientX: 276, clientY: 284 });
      const route = location === 'local' ? '/bots/bot-1' : '/bots/remote/peer/bot-1';
      expect(openWindow).toHaveBeenCalledExactlyOnceWith(route, undefined, undefined);
      expect(mocks.setBotHidden).not.toHaveBeenCalled();
      expect(readHiddenRemoteBotKeys('fixture-owner')).toEqual([]);
    } finally {
      if (original) Object.defineProperty(document, 'elementFromPoint', original);
      else Reflect.deleteProperty(document, 'elementFromPoint');
    }
  });

  it('does not hide a teammate when a press on Open in New Window ends on Hide', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    await renderSidebar();
    fireEvent.contextMenu(screen.getByText('PR steward'));
    const open = await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' });
    const hide = screen.getByRole('menuitem', { name: 'bots.list.hide' });
    const primary = { bubbles: true, cancelable: true, button: 0 };

    fireEvent(open, new MouseEvent('pointerdown', primary));
    fireEvent(hide, new MouseEvent('pointerup', primary));
    expect(mocks.setBotHidden).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeTruthy();

    fireEvent(hide, new MouseEvent('pointerdown', primary));
    fireEvent(hide, new MouseEvent('pointerup', primary));
    fireEvent.click(hide);
    expect(mocks.setBotHidden).toHaveBeenCalledExactlyOnceWith('bot-1', true);
  });

  it('logs fixed menu pointer decision codes without teammate details', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    await renderSidebar();
    const pointerLogs = () => mocks.logToMain.mock.calls
      .filter(([, scope]) => scope === 'teammateMenuPointer')
      .map(([, , message]) => String(message));
    fireEvent.contextMenu(screen.getByText('PR steward'));
    const open = await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' });
    const hide = screen.getByRole('menuitem', { name: 'bots.list.hide' });
    const primary = { bubbles: true, cancelable: true, button: 0 };

    fireEvent(open, new MouseEvent('pointerdown', primary));
    fireEvent(hide, new MouseEvent('pointerup', primary));
    expect(mocks.setBotHidden).not.toHaveBeenCalled();
    expect(pointerLogs()).toEqual([
      'Teammate menu pointer outcome {"phase":"menu-pointer","code":"cross-item-release"}',
    ]);
    expect(pointerLogs().join(' ')).not.toContain('bot-1');
    expect(pointerLogs().join(' ')).not.toContain('PR steward');

    fireEvent(hide, new MouseEvent('pointerdown', primary));
    fireEvent(hide, new MouseEvent('pointerup', primary));
    fireEvent.click(hide);
    expect(pointerLogs()).toEqual([
      'Teammate menu pointer outcome {"phase":"menu-pointer","code":"cross-item-release"}',
      'Teammate menu pointer outcome {"phase":"menu-pointer","code":"same-item-release"}',
    ]);
  });

  it('logs an unmatched opening release without selecting the item under it', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    await renderSidebar();
    fireEvent.contextMenu(screen.getByText('PR steward'));
    const hide = await screen.findByRole('menuitem', { name: 'bots.list.hide' });

    fireEvent(hide, new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 2 }));
    expect(mocks.setBotHidden).not.toHaveBeenCalled();
    expect(mocks.logToMain.mock.calls
      .filter(([, scope]) => scope === 'teammateMenuPointer')
      .map(([, , message]) => String(message))).toEqual([
      'Teammate menu pointer outcome {"phase":"menu-pointer","code":"no-item-press"}',
    ]);
  });

  it('selects Open in New Window by keyboard without a pointer decision log', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    const openWindow = vi.fn(async () => undefined);
    Object.assign(window.electronAPI, { maker: { openSessionInNewWindow: openWindow } });
    await renderSidebar();
    fireEvent.contextMenu(screen.getByText('PR steward'));
    const open = await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' });
    open.focus();
    fireEvent.keyDown(open, { key: 'Enter' });
    expect(openWindow).toHaveBeenCalledWith('/bots/bot-1', undefined, undefined);
    expect(mocks.setBotHidden).not.toHaveBeenCalled();
    expect(mocks.logToMain.mock.calls
      .filter(([, scope]) => scope === 'teammateMenuPointer')).toEqual([]);
  });

  it('supports keyboard selection and restores row focus when dismissed', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    await renderSidebar();
    const row = screen.getByText('PR steward').closest('button')!;
    row.focus();
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true });
    const pin = await screen.findByRole('menuitem', { name: 'bots.list.pin' });
    expect(mocks.setBotPinned).not.toHaveBeenCalled();
    fireEvent.keyDown(pin, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.keyDown(row, { key: 'ContextMenu' });
    fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'bots.list.pin' }), { key: 'Enter' });
    expect(mocks.setBotPinned).toHaveBeenCalledExactlyOnceWith('bot-1', true);
  });

  it.each([
    { item: 'bots.list.pin', write: () => mocks.setBotPinned, message: 'bots.list.pinFailed' },
    { item: 'bots.list.hide', write: () => mocks.setBotHidden, message: 'bots.list.hideFailed' },
  ])('reports a failed $item instead of silently doing nothing', async ({ item, write, message }) => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    mocks.params = { botId: 'bot-1' };
    write().mockRejectedValueOnce(new Error('ipc down'));
    await renderSidebar();
    fireEvent.contextMenu(screen.getByText('PR steward'));
    fireEvent.click(await screen.findByRole('menuitem', { name: item }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(message));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it.each([
    { error: new BotModelSelectionRequiredError(), message: 'bots.list.duplicateModelRequired' },
    { error: new Error('create failed'), message: 'bots.list.duplicateFailed' },
  ])('shows duplicate progress in the row, then explains $message', async ({ error, message }) => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    let reject!: (reason: unknown) => void;
    mocks.duplicateBotProfile.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    await renderSidebar();
    fireEvent.contextMenu(screen.getByText('PR steward'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.duplicate' }));
    expect(await screen.findByRole('status', { name: 'bots.list.duplicating' })).toBeTruthy();

    fireEvent.contextMenu(screen.getByText('PR steward'));
    const again = await screen.findByRole('menuitem', { name: 'bots.list.duplicate' });
    expect(again.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(again);
    expect(mocks.duplicateBotProfile).toHaveBeenCalledTimes(1);

    await act(async () => { reject(error); });
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(message);
    expect(screen.queryByRole('status', { name: 'bots.list.duplicating' })).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('re-reads the list when a Bot conversation is marked read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];

    render(<><UnreadSync /><TeammatesSection /></>);
    await vi.waitFor(() => expect(messageListeners.length).toBe(1));
    mocks.refreshBotProfiles.mockClear();

    act(() => {
      markBotRead('bot-1', 1_000);
      markBotRead('bot-1', 2_000);
      vi.advanceTimersByTime(2000);
    });
    expect(mocks.refreshBotProfiles).toHaveBeenCalledTimes(1);
  });

  it('keeps a pending message refresh when an older list response replaces profiles', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const old = bot({ id: 'bot-1', name: 'PR steward', lastMessagePreview: 'Old reply' });
    mocks.profiles = [old];
    const view = render(<><UnreadSync /><TeammatesSection /></>);
    mocks.refreshBotProfiles.mockImplementation(() => {
      mocks.profiles = [{ ...old, lastMessagePreview: 'New reply' }];
    });

    act(() => { for (const listener of messageListeners) listener({ sessionId: 'bot-1-chat' }); });
    mocks.profiles = [{ ...old }];
    view.rerender(<><UnreadSync /><TeammatesSection /></>);
    expect(screen.getByText('Old reply')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(120); });
    view.rerender(<><UnreadSync /><TeammatesSection /></>);
    expect(screen.getByText('New reply')).toBeTruthy();
    expect(screen.queryByText('Old reply')).toBeNull();
  });

  it('coalesces read and message updates and ignores tool activity', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    mocks.running = new Map([['bot-1-chat', { isRunning: true }]]);
    render(<UnreadSync />);
    mocks.refreshBotProfiles.mockClear();
    act(() => {
      for (const role of ['tool_use', 'tool_result', 'thinking']) {
        for (const listener of messageListeners) listener({ sessionId: 'bot-1-chat', message: { role } });
      }
      vi.advanceTimersByTime(120);
    });
    expect(mocks.refreshBotProfiles).not.toHaveBeenCalled();
    act(() => {
      for (const listener of messageListeners) listener({ sessionId: 'bot-1-chat', message: { role: 'assistant' } });
      markBotRead('bot-1', 2_000);
      vi.advanceTimersByTime(120);
    });
    expect(mocks.refreshBotProfiles).toHaveBeenCalledTimes(1);
  });

  it('coalesces a turn stop with its final message and still accepts late tool rows', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const old = bot({ id: 'bot-1', name: 'PR steward', lastMessagePreview: 'Old reply' });
    mocks.profiles = [old];
    mocks.running = new Map([['bot-1-chat', { isRunning: true }]]);
    const view = render(<><UnreadSync /><TeammatesSection /></>);
    mocks.refreshBotProfiles.mockImplementation(() => {
      mocks.profiles = [{ ...old, lastMessagePreview: 'Sealed reply' }];
    });
    mocks.refreshBotProfiles.mockClear();
    mocks.running = new Map();
    view.rerender(<><UnreadSync /><TeammatesSection /></>);
    act(() => {
      for (const listener of messageListeners) listener({ sessionId: 'bot-1-chat', message: { role: 'assistant' } });
      vi.advanceTimersByTime(120);
    });
    expect(mocks.refreshBotProfiles).toHaveBeenCalledTimes(1);
    view.rerender(<><UnreadSync /><TeammatesSection /></>);
    expect(screen.getByText('Sealed reply')).toBeTruthy();

    mocks.refreshBotProfiles.mockClear();
    act(() => {
      for (const listener of messageListeners) listener({ sessionId: 'bot-1-chat', message: { role: 'tool_result' } });
      vi.advanceTimersByTime(120);
    });
    expect(mocks.refreshBotProfiles).toHaveBeenCalledTimes(1);
  });

  it('uses current session membership and drops pending refreshes after an owner change or unmount', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    const view = render(<UnreadSync />);
    mocks.profiles = [bot({ id: 'bot-2', name: "New buddy" })];
    view.rerender(<UnreadSync />);
    mocks.refreshBotProfiles.mockClear();
    act(() => {
      for (const listener of messageListeners) listener({ sessionId: 'bot-1-chat' });
      vi.advanceTimersByTime(120);
    });
    expect(mocks.refreshBotProfiles).not.toHaveBeenCalled();
    act(() => {
      for (const listener of messageListeners) listener({ sessionId: 'bot-2-chat' });
      setDataOwnerGeneration('next-owner', 2);
      vi.advanceTimersByTime(120);
    });
    expect(mocks.refreshBotProfiles).not.toHaveBeenCalled();
    view.rerender(<UnreadSync />);
    mocks.refreshBotProfiles.mockClear();
    act(() => { for (const listener of messageListeners) listener({ sessionId: 'bot-2-chat' }); });
    view.unmount();
    act(() => { vi.advanceTimersByTime(120); });
    expect(mocks.refreshBotProfiles).not.toHaveBeenCalled();
    expect(messageListeners).toHaveLength(0);
  });

  it('refreshes the list when a message lands in a Bot task, and ignores other tasks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];

    render(<><UnreadSync /><TeammatesSection /></>);
    await vi.waitFor(() => expect(messageListeners.length).toBe(1));

    mocks.refreshBotProfiles.mockClear();
    act(() => {
      for (const listener of messageListeners) listener({ sessionId: 'some-other-session' });
      vi.advanceTimersByTime(2000);
    });
    expect(mocks.refreshBotProfiles).not.toHaveBeenCalled();

    act(() => {
      for (const listener of messageListeners) listener({ sessionId: 'bot-1-chat' });
      for (const listener of messageListeners) listener({ sessionId: 'bot-1-chat' });
      vi.advanceTimersByTime(2000);
    });
    expect(mocks.refreshBotProfiles).toHaveBeenCalledTimes(1);
  });
});

describe('topic replies in the teammate list', () => {
  const names = (container: HTMLElement) => [...container.querySelectorAll('button [title]')]
    .map(element => element.getAttribute('title')).filter(title => title && /^Mate|^Writer|^Editor/.test(title));

  it('adds topic replies to the main chat count and shows whichever message is newer', async () => {
    mocks.profiles = [
      withTopics(bot({ id: 'writer', name: 'Writer', lastMessagePreview: 'main words', lastMessageAt: 100 }),
        topic('t1', 2, 300, 'topic words'), topic('t2', 1, 200)),
      withTopics(bot({ id: 'editor', name: 'Editor', lastMessagePreview: 'newer main words', lastMessageAt: 400 }),
        topic('t3', 0, 50)),
    ];
    mocks.unread = { writer: 3 };
    const view = await renderSidebar();
    expect(rowCount('Writer')).toBe('6');
    expect(screen.getByText('topic words')).toBeTruthy();
    expect(screen.queryByText('main words')).toBeNull();
    expect(rowCount('Editor')).toBeUndefined();
    expect(screen.getByText('newer main words')).toBeTruthy();
    expect(screen.getByTitle('Writer').className).toContain('font-medium');
    expect(names(view.container)).toEqual(['Editor', 'Writer']);
  });

  it('sorts by the newer topic reply while pinned teammates stay first', async () => {
    mocks.profiles = [
      { ...bot({ id: 'editor', name: 'Editor', lastMessageAt: 10 }), pinnedAt: 1 },
      bot({ id: 'm1', name: 'Mate 1', lastMessageAt: 200 }),
      withTopics(bot({ id: 'writer', name: 'Writer', lastMessageAt: 100 }), topic('t1', 1, 300)),
    ];
    expect(names((await renderSidebar()).container)).toEqual(['Editor', 'Writer', 'Mate 1']);
  });

  it('lights the usual dot while a topic waits for an answer, without adding anything under the row', async () => {
    mocks.profiles = [withTopics(bot({ id: 'writer', name: 'Writer' }), topic('t1', 0, 300))];
    const before = (await renderSidebar()).container.querySelectorAll('button').length;
    cleanup();
    mocks.islandActivity = new Map([['t1', { sessionId: 't1', phase: 'needs-interaction' }]]);
    const { container } = await renderSidebar();
    expect(container.querySelectorAll('[data-teammate-status="awaiting"]')).toHaveLength(1);
    expect(container.querySelectorAll('button')).toHaveLength(before);
  });

  it('keeps the waiting dot next to the count and a running row still counts', async () => {
    mocks.profiles = [withTopics(bot({ id: 'writer', name: 'Writer' }), topic('t1', 100, 300))];
    mocks.islandActivity = new Map([['writer-chat', { sessionId: 'writer-chat', phase: 'needs-interaction' }]]);
    const view = await renderSidebar();
    expect(view.container.querySelector('[data-teammate-status="awaiting"]')).not.toBeNull();
    expect(rowCount('Writer')).toBe('99+');
    mocks.islandActivity = new Map([['writer-chat', { sessionId: 'writer-chat', phase: 'running' }]]);
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
    expect(rowCount('Writer')).toBe('99+');
  });

  it('always reveals teammates with unread topics when the list only shows the first five', async () => {
    mocks.profiles = [
      ...Array.from({ length: 7 }, (_, index) => ({ ...bot({ id: `m${index}`, name: `Mate ${index}`, lastMessageAt: 1000 - index }), pinnedAt: 100 - index })),
      withTopics(bot({ id: 'writer', name: 'Writer', lastMessageAt: 1 }), topic('t1', 1, 2)),
      bot({ id: 'editor', name: 'Editor', lastMessageAt: 1 }),
    ];
    mocks.params = { botId: 'editor' };
    const view = await renderSidebar();
    expect(names(view.container)).toEqual(['Mate 0', 'Mate 1', 'Mate 2', 'Mate 3', 'Writer', 'Editor']);
    expect(screen.getByText('ccAgent.sidebar.showAllSessions:{"count":9}')).toBeTruthy();
    fireEvent.click(screen.getByText('bots.title'));
    expect(names(view.container)).toEqual(['Writer']);
  });

  it('lights the icon strip for topic-only replies', async () => {
    mocks.profiles = [withTopics(bot({ id: 'writer', name: 'Writer' }), topic('t1', 1, 2))];
    writeTeammatesViewMode('fixture-owner', 'icons');
    await renderSidebar();
    expect(screen.getByRole('button', { name: 'Writer · bots.avatarStatus.unread' })).toBeTruthy();
  });

  it('ignores archived or unavailable topics and every topic when topics cannot be opened', async () => {
    mocks.profiles = [withTopics(bot({ id: 'writer', name: 'Writer', lastMessagePreview: 'main words', lastMessageAt: 1 }),
      { ...topic('archived', 0, 900), unreadCount: undefined }, topic('t1', 2, 800, 'topic words'))];
    const view = await renderSidebar();
    expect(rowCount('Writer')).toBe('2');
    expect(screen.getByText('topic words')).toBeTruthy();
    Object.assign(window.electronAPI, { hostClientMode: true });
    mocks.profiles = [...mocks.profiles];
    view.rerender(<TeammatesSection />);
    expect(rowCount('Writer')).toBeUndefined();
    expect(screen.getByText('main words')).toBeTruthy();
  });

  it('counts topics of the current computer on the merged Cindy row only', async () => {
    mocks.profiles = [{ ...withTopics(bot({ id: 'cindy-default', name: 'Cindy', lastMessageAt: 1 }), topic('t1', 4, 900, 'topic words')), templateId: 'cindy' }];
    mocks.remoteBots = [{ id: 'cindy-default', name: 'Cindy', templateId: 'cindy', deviceId: 'dev-b', deviceName: 'Mini', online: true,
      avatar: '', avatarColor: '', description: '', preview: 'remote words', activityAt: 5, sessionId: 'remote-chat' }];
    await renderSidebar();
    const row = screen.getByTestId('cindy-device-row');
    expect(row.querySelector('[data-teammate-unread-count]')?.textContent).toBe('4');
    expect(row.textContent).toContain('topic words');
  });

  describe('of companions on another computer', () => {
    const remote = (id: string, name: string, extra: Partial<import('../remoteBotRoster').RemoteBot> = {}) => ({
      id, name, deviceId: 'dev-b', deviceName: 'Mini', online: true, avatar: '', avatarColor: '', description: '',
      preview: `${name} main words`, activityAt: 100, sessionId: `${id}-chat`, lastReplyAt: 100, readAt: 100, hostReadAt: 100, ...extra });

    const remoteNames = (container: HTMLElement) => names(container).filter(name => /^(Writer|Editor|Mate \d)$/.test(name ?? ''));

    it('adds topic replies to the main chat count and shows the topic words with their time', async () => {
      mocks.remoteBots = [
        remote('editor', 'Editor', { activityAt: 200, unreadCount: 0, topicUnreadCount: 0 }),
        remote('writer', 'Writer', { lastReplyAt: 150, unreadCount: 2, topicUnreadCount: 4, topicPreview: 'topic words', topicTimestamp: 300 }),
      ];
      const view = await renderSidebar();
      expect(remoteNames(view.container)).toEqual(['Writer', 'Editor']);
      expect(rowCount('Writer')).toBe('6');
      expect(rowCount('Editor')).toBeUndefined();
      expect(screen.getByText('topic words')).toBeTruthy();
      expect(screen.queryByText('Writer main words')).toBeNull();
      expect(screen.getByTitle('Writer').className).toContain('font-medium');
      expect(screen.getByTitle('Editor').className).not.toContain('font-medium');
      mocks.remoteBots = [mocks.remoteBots[0]!, remote('writer', 'Writer', { unreadCount: 0, topicUnreadCount: 0 })];
      view.rerender(<TeammatesSection />);
      expect(rowCount('Writer')).toBeUndefined();
      expect(view.container.querySelector('[data-teammate-status="unread"]')).toBeNull();
      expect(remoteNames(view.container)).toEqual(['Editor', 'Writer']);
    });

    it('keeps the plain dot when the computer gives no counts', async () => {
      mocks.remoteBots = [remote('writer', 'Writer', { lastReplyAt: 150 })];
      const view = await renderSidebar();
      expect(rowCount('Writer')).toBeUndefined();
      expect(view.container.querySelector('[data-teammate-status="unread"]')).not.toBeNull();
    });

    it('always reveals a companion with unread topics, also when the section is collapsed', async () => {
      mocks.remoteBots = [
        ...Array.from({ length: 7 }, (_, index) => remote(`m${index}`, `Mate ${index}`, { activityAt: 1000 - index })),
        remote('writer', 'Writer', { activityAt: 1, unreadCount: 0, topicUnreadCount: 100 }),
      ];
      const view = await renderSidebar();
      expect(remoteNames(view.container)).toEqual(['Mate 0', 'Mate 1', 'Mate 2', 'Mate 3', 'Mate 4', 'Writer']);
      expect(rowCount('Writer')).toBe('99+');
      fireEvent.click(screen.getByText('bots.title'));
      expect(remoteNames(view.container)).toEqual(['Writer']);
    });

    it('lights the icon strip for topic-only replies', async () => {
      mocks.remoteBots = [remote('writer', 'Writer', { unreadCount: 0, topicUnreadCount: 1 })];
      writeTeammatesViewMode('fixture-owner', 'icons');
      await renderSidebar();
      expect(screen.getByRole('button', { name: 'Writer · bots.avatarStatus.unread' })).toBeTruthy();
    });

    it('does not count an opened topic as a task of the companion, only the tasks it started', async () => {
      const session = (id: string, extra: Partial<Session>) => ({ id, title: id, status: 'active', agentKind: 'cc',
        createdAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T10:00:00Z', workingDir: '/Users/alice/.config/Cindy/owners/owner-1/bots/writer/workspace', ...extra }) as Session;
      const finish = (sessionId: string) => act(() => applyRemoteSessionActivity('dev-b',
        { sessionId, phase: 'completed', completionToken: `${sessionId}-turn`, attention: true }));
      const status = () => screen.getByTitle('Writer').closest('button')!.querySelector('[data-teammate-status]')?.getAttribute('data-teammate-status');
      mocks.remoteBots = [remote('writer', 'Writer', { unreadCount: 0, topicUnreadCount: 0 })];
      try {
        const view = await renderSidebar();
        const idle = status();
        act(() => commitRemoteBotDmThreadSession('dev-b', 'Mini', session('opened-topic', { source: 'bot', companion: { id: 'writer', role: 'thread' } })));
        finish('opened-topic');
        expect(remoteProjectsStore.getDeviceSessions('dev-b').map(row => row.id)).toEqual(['opened-topic']);
        expect(status()).toBe(idle);
        expect(screen.queryByTestId('bot-nested-toggle')).toBeNull();
        act(() => remoteProjectsStore.addSessionDetail('dev-b', session('real-task', { source: 'desktop' })));
        finish('real-task');
        expect(status()).toBe('done');
        fireEvent.click(screen.getByTestId('bot-nested-toggle'));
        expect(screen.getAllByTestId('bot-nested-task-row').map(row => row.textContent)).toEqual([expect.stringContaining('real-task')]);
        view.unmount();
      } finally {
        act(() => { clearRemoteSessionActivity(); remoteProjectsStore.removeDevice('dev-b'); });
      }
    });

    it('shows topic replies on the merged Cindy row of the opened computer', async () => {
      mocks.profiles = [{ ...bot({ id: 'cindy-default', name: 'Cindy', lastMessageAt: 1 }), templateId: 'cindy' },
        ...Array.from({ length: 6 }, (_, index) => bot({ id: `m${index}`, name: `Mate ${index}`, lastMessageAt: 200 - index }))];
      mocks.remoteBots = [{ ...remote('cindy-default', 'Cindy', { unreadCount: 0, topicUnreadCount: 3, topicPreview: 'topic words', topicTimestamp: 900 }), templateId: 'cindy' }];
      mocks.params = { botId: 'cindy-default', deviceId: 'dev-b' };
      const view = await renderSidebar();
      const row = screen.getByTestId('cindy-device-row');
      expect(row.querySelector('[data-teammate-unread-count]')?.textContent).toBe('3');
      expect(row.textContent).toContain('topic words');
      expect(row.compareDocumentPosition(screen.getByTitle('Mate 0')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(view.container.querySelectorAll('[data-testid="cindy-device-row"]')).toHaveLength(1);
    });
  });

  it('refreshes once when a topic is archived, cleared or has a message withdrawn', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.profiles = [withTopics(bot({ id: 'writer', name: 'Writer' }), topic('t1', 1, 2))];
    const view = render(<UnreadSync />);
    mocks.refreshBotProfiles.mockClear();
    act(() => {
      for (const listener of deletedListeners) listener({ sessionId: 'writer-chat', clientId: 'root' });
      for (const listener of patchedListeners) listener({ sessionId: 't1', patch: { status: 'archived' } });
      for (const listener of patchedListeners) listener({ sessionId: 't1', patch: { clearedAt: 'now' } });
      vi.advanceTimersByTime(120);
    });
    expect(mocks.refreshBotProfiles).toHaveBeenCalledTimes(1);
    act(() => {
      for (const listener of deletedListeners) listener({ sessionId: 'someone-else', clientId: 'x' });
      for (const listener of patchedListeners) listener({ sessionId: 't1', patch: { title: 'New title' } });
      vi.advanceTimersByTime(120);
    });
    expect(mocks.refreshBotProfiles).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(deletedListeners).toHaveLength(0);
    expect(patchedListeners).toHaveLength(0);
  });
});

describe('cloud companions in the roster', () => {
  it('hides demoted local copies and lists companions homed on a computer never seen here', async () => {
    mocks.profiles = [bot({ id: 'mia', name: 'Mia' }), bot({ id: 'ada', name: 'Ada' })];
    mocks.cloud = {
      enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: ['mia'],
      actors: [
        { id: 'a-mia', externalId: 'mia', name: 'Mia', avatar: null, homeDeviceId: 'laptop',
          homeDevice: { deviceId: 'laptop', name: 'Laptop', online: false, isSelf: false } },
        { id: 'a-ada', externalId: 'ada', name: 'Ada', avatar: null, homeDeviceId: 'desk' },
      ],
    };
    await renderSidebar();
    expect(screen.getByText('Ada')).toBeTruthy();
    const rows = screen.getAllByText('Mia');
    expect(rows).toHaveLength(1);
    const row = rows[0]!.closest('button')!;
    expect(row.textContent).not.toContain('bots.remote.offline');
    fireEvent.click(row);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/laptop/mia');
  });

  it('does not offer a demoted local Cindy as the local option', async () => {
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy', lastMessagePreview: 'Local preview' })];
    mocks.remoteBots = [{ id: 'cindy-default', deviceId: 'laptop', deviceName: 'Laptop', name: 'Cindy', avatar: '🤖',
      avatarColor: 'violet', description: '', preview: 'Laptop preview', activityAt: 1, sessionId: 'laptop-chat', online: true }];
    mocks.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: ['cindy-default'],
      actors: [{ id: 'a-cindy', externalId: 'cindy-default', name: 'Cindy', avatar: null, homeDeviceId: 'laptop' }] };
    await renderSidebar();
    expect(screen.queryByText('Local preview')).toBeNull();
    expect(screen.queryByTestId('cindy-device-row')).toBeNull();
    expect(screen.getByText('Laptop preview')).toBeTruthy();
  });
});

describe('startup roster read failures', () => {
  it.each(['list', 'icons', 'collapsed'] as const)('keeps failed startup distinct from empty and recovers through the visible retry (%s)', async mode => {
    mocks.realStore = true;
    writeTeammatesViewMode('fixture-owner', mode === 'icons' ? 'icons' : 'list');
    writeTeammatesSectionCollapsed('fixture-owner', mode === 'collapsed');
    const store = await vi.importActual<typeof import('../botStore')>('../botStore');
    setDataOwnerGeneration(`startup-failed-${mode}`);
    const list = vi.fn().mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DbClient not ready'))
      .mockResolvedValue([bot({ id: 'existing', name: 'Existing buddy' })]);
    window.electronAPI.localDb!.bots = { list } as never;
    await store.ensureBotProfilesLoaded();
    const view = await renderSidebar();
    expect(screen.queryByRole('button', { name: 'bots.add' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'bots.rosterReload' }));
    await waitFor(() => expect(store.getBotProfiles().map(row => row.id)).toEqual(['existing']));
    expect(screen.queryByRole('alert')).toBeNull();
    if (mode === 'collapsed') fireEvent.click(screen.getByRole('button', { name: 'bots.title' }));
    if (mode === 'icons') expect(screen.getByRole('button', { name: 'Existing buddy' })).toBeTruthy();
    else expect(view.container.textContent).toContain('Existing buddy');
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('waits for a successful empty snapshot before offering empty-roster creation', async () => {
    mocks.realStore = true;
    const store = await vi.importActual<typeof import('../botStore')>('../botStore');
    setDataOwnerGeneration('startup-empty');
    let finish!: (rows: unknown[]) => void;
    const list = vi.fn(() => new Promise<unknown[]>(resolve => { finish = resolve; }));
    window.electronAPI.localDb!.bots = { list } as never;
    const pending = store.ensureBotProfilesLoaded();
    await renderSidebar();
    try {
      expect(screen.queryByRole('button', { name: 'bots.add' })).toBeNull();
      expect(screen.getByRole('status').textContent).toContain('ccAgent.common.loading');
    } finally {
      await act(async () => { finish([]); await pending; });
    }
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('button', { name: 'bots.add' })).toBeTruthy();
    expect(list).toHaveBeenCalledOnce();
  });
});

it.each(['list', 'icons', 'collapsed'] as const)('shows the pending roster until its current-owner read succeeds (%s)', async mode => {
  mocks.realStore = true;
  writeTeammatesViewMode('fixture-owner', mode === 'icons' ? 'icons' : 'list');
  writeTeammatesSectionCollapsed('fixture-owner', mode === 'collapsed');
  const store = await vi.importActual<typeof import('../botStore')>('../botStore');
  setDataOwnerGeneration(`startup-pending-${mode}`);
  let finish!: (rows: unknown[]) => void;
  const list = vi.fn(() => new Promise<unknown[]>(resolve => { finish = resolve; }));
  window.electronAPI.localDb!.bots = { list } as never;
  const pending = store.ensureBotProfilesLoaded();
  await renderSidebar();
  try {
    expect(screen.getByRole('status').textContent).toContain('ccAgent.common.loading');
    expect(screen.queryByRole('button', { name: 'bots.add' })).toBeNull();
  } finally {
    await act(async () => { finish([bot({ id: 'existing', name: 'Existing buddy' })]); await pending; });
  }
  expect(screen.queryByRole('status')).toBeNull();
  expect(store.getBotProfiles().map(row => row.id)).toEqual(['existing']);
  expect(list).toHaveBeenCalledOnce();
});

it('opens local, remote and icon-strip teammates in a new window on primary-mod click, middle click, and context menu', async () => {
  const openSessionInNewWindow = vi.fn(async () => undefined);
  const prevApi = window.electronAPI;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    ...(prevApi as unknown as Record<string, unknown>),
    platform: 'darwin',
    maker: {
      ...((prevApi as { maker?: Record<string, unknown> } | undefined)?.maker ?? {}),
      openSessionInNewWindow,
    },
  };
  try {
    mocks.profiles = [bot({ id: 'bot-1', name: 'PR steward' })];
    mocks.remoteBots = [
      {
        id: 'cloud-1',
        deviceId: 'mac-mini',
        deviceName: 'Mac mini',
        name: 'Cloud helper',
        avatar: '🤖',
        avatarColor: 'blue',
        description: '',
        preview: '',
        sessionId: null,
        online: true,
        connectionKnown: true,
        activityAt: 2,
      },
    ];
    await renderSidebar();

    const localRow = screen.getByText('PR steward').closest('button')!;
    const remoteRow = screen.getByText('Cloud helper').closest('button')!;

    fireEvent.click(localRow, { metaKey: true });
    fireEvent(remoteRow, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    fireEvent.click(localRow, { ctrlKey: true });

    expect(openSessionInNewWindow).toHaveBeenNthCalledWith(1, '/bots/bot-1', undefined, undefined);
    expect(openSessionInNewWindow).toHaveBeenNthCalledWith(2, '/bots/remote/mac-mini/cloud-1', undefined, undefined);
    expect(openSessionInNewWindow).toHaveBeenCalledTimes(2);
    expect(mocks.navigate).toHaveBeenCalledTimes(1);

    fireEvent.contextMenu(localRow);
    const menuItem = await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' });
    fireEvent.click(menuItem);
    expect(openSessionInNewWindow).toHaveBeenNthCalledWith(3, '/bots/bot-1', undefined, undefined);
  } finally {
    (window as unknown as { electronAPI: unknown }).electronAPI = prevApi;
  }
});

it.each([
  ['local', 'list', 'primary'], ['remote', 'list', 'primary'],
  ['local', 'list', 'modifier'], ['local', 'list', 'middle'], ['local', 'list', 'menu'],
  ['remote', 'list', 'modifier'], ['remote', 'icons', 'middle'], ['remote', 'list', 'menu'],
] as const)('acknowledges %s %s results across the %s source and target activation', async (location, mode, activation) => {
  const opening = Promise.withResolvers<void>();
  const previousApi = window.electronAPI;
  window.electronAPI = { ...previousApi, platform: 'darwin', maker: { ...previousApi.maker,
    openSessionInNewWindow: vi.fn(() => opening.promise) } };
  const id = 'window-partner';
  mocks.profiles = location === 'local' ? [bot({ id, name: 'Window Partner' })] : [];
  mocks.remoteBots = location === 'remote' ? [{ id, deviceId: 'peer', deviceName: 'Peer', name: 'Window Partner',
    avatar: '🤖', avatarColor: 'blue', description: '', preview: '', activityAt: 1, sessionId: 'peer-chat', online: true }] : [];
  const summary: workspaceData.BotWorkspaceTasksSummary = {
    allTasks: [], sidebarTasks: [{ session: { id: 'window-task', status: 'active' } }] as workspaceData.BotWorkspaceTaskItem[],
    inbox: [], working: [], snoozed: [], archived: [], channelTasks: [], inboxCount: 1, workingCount: 0,
    snoozedCount: 0, archivedCount: 0, awaitingCount: 0, errorCount: 0,
    unreadDoneCount: 1, unreadDoneKeys: ['before-open'], initialSnapshotReady: true,
  };
  const key = location === 'local' ? `local:${id}` : `peer:${id}`;
  const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([[key, summary]]));
  try {
    writeTeammatesViewMode('fixture-owner', mode === 'icons' ? 'icons' : 'list');
    writeTeammatesSectionCollapsed('fixture-owner', false);
    const view = await renderSidebar();
    const row = screen.getByRole('button', { name: /Window Partner/ });
    const done = () => screen.getByRole('button', { name: /Window Partner/ }).querySelector('[data-teammate-status="done"]');
    expect(done()).not.toBeNull();
    if (activation === 'menu') {
      fireEvent.contextMenu(row);
      fireEvent.click(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' }));
    } else if (activation === 'middle') fireEvent(row, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    else fireEvent.click(row, activation === 'primary' ? {} : { metaKey: true });
    if (activation === 'primary') {
      expect(window.electronAPI.maker.openSessionInNewWindow).not.toHaveBeenCalled();
      expect(mocks.navigate).toHaveBeenCalledOnce();
      expect(done()).toBeNull();
    } else {
      expect(window.electronAPI.maker.openSessionInNewWindow).toHaveBeenCalledOnce();
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(done()).not.toBeNull();
    }
    tasks.mockReturnValue(new Map([[key, { ...summary, unreadDoneKeys: ['before-open', 'while-opening'], unreadDoneCount: 2 }]]));
    view.rerender(<TeammatesSection />);
    await act(async () => { opening.resolve(); await opening.promise; });
    expect(done()).not.toBeNull();
    const targetRoute = activation === 'primary' ? String(mocks.navigate.mock.calls[0]![0])
      : vi.mocked(window.electronAPI.maker.openSessionInNewWindow).mock.calls[0]![0];
    const targetUrl = new URL(targetRoute, 'https://fixture.invalid');
    expect(targetUrl.searchParams.get('partnerTaskDoneVisit')).toBe(JSON.stringify('fixture-owner'));
    mocks.search = targetUrl.search;
    mocks.params = { botId: id, ...(location === 'remote' ? { deviceId: 'peer' } : {}) };
    tasks.mockReturnValue(new Map([
      [key, { ...summary, unreadDoneKeys: ['before-open', 'while-opening'], unreadDoneCount: 2 }],
      ['visit', { ...summary, unreadDoneKeys: ['before-open', 'while-opening'], unreadDoneCount: 2 }],
    ]));
    view.rerender(<><PartnerTaskDoneVisit bot={{ id, name: 'Window Partner', sessionId: location === 'remote' ? 'peer-chat' : `${id}-chat`,
      deviceId: location === 'remote' ? 'peer' : undefined, canonicalChat: true }} /><TeammatesSection /></>);
    expect(done()).not.toBeNull();
    expect(mocks.navigate).toHaveBeenLastCalledWith(targetUrl.pathname, { replace: true });
    mocks.search = '';
    tasks.mockReturnValue(new Map([[key, summary]]));
    view.rerender(<TeammatesSection />);
    await waitFor(() => expect(done()).toBeNull());
    expect(summary.unreadDoneKeys).toEqual(['before-open']);
  } finally { tasks.mockRestore(); window.electronAPI = previousApi; }
});

it.each(['rejected', 'owner-changed'] as const)('keeps task completions unacknowledged when new-window activation is %s', async outcome => {
  const opening = Promise.withResolvers<void>();
  const previousApi = window.electronAPI;
  window.electronAPI = { ...previousApi, platform: 'darwin', maker: { ...previousApi.maker,
    openSessionInNewWindow: vi.fn(() => opening.promise) } };
  const summary: workspaceData.BotWorkspaceTasksSummary = {
    allTasks: [], sidebarTasks: [{ session: { id: 'window-task', status: 'active' } }] as workspaceData.BotWorkspaceTaskItem[],
    inbox: [], working: [], snoozed: [], archived: [], channelTasks: [], inboxCount: 1, workingCount: 0,
    snoozedCount: 0, archivedCount: 0, awaitingCount: 0, errorCount: 0,
    unreadDoneCount: 1, unreadDoneKeys: ['before-open'], initialSnapshotReady: true,
  };
  const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['local:window-partner', summary]]));
  try {
    mocks.profiles = [bot({ id: 'window-partner', name: 'Window Partner' })];
    writeTeammatesViewMode('fixture-owner', 'list');
    await renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: /Window Partner/ }), { metaKey: true });
    if (outcome === 'owner-changed') setDataOwnerGeneration('next-owner', 2);
    await act(async () => {
      if (outcome === 'rejected') opening.reject(new Error('QA window unavailable'));
      else opening.resolve();
      await opening.promise.catch(() => {});
    });
    expect(screen.getByRole('button', { name: /Window Partner/ }).querySelector('[data-teammate-status="done"]')).not.toBeNull();
  } finally { tasks.mockRestore(); window.electronAPI = previousApi; }
});

it('hides remote companions locally, merges them into the hidden section, opens and restores them', async () => {
  localStorage.clear();
  mocks.profiles = [
    bot({ id: 'local-visible', name: 'Local Writer' }),
  ];
  mocks.remoteBots = [
    {
      id: 'remote-1',
      deviceId: 'studio-a',
      deviceName: 'Mac Studio',
      name: 'Studio Ops',
      avatar: '🤖',
      avatarColor: 'blue',
      description: 'Remote helper',
      preview: 'Ready on Studio',
      sessionId: 'remote-s1',
      online: true,
      connectionKnown: true,
      activityAt: 20,
    },
  ];
  mocks.params = { deviceId: 'studio-a', botId: 'remote-1' };

  const view = await renderSidebar();
  const remoteRow = screen.getByText('Studio Ops').closest('button')!;

  remoteRow.focus();
  fireEvent.keyDown(remoteRow, { key: 'F10', shiftKey: true });
  const openItem = await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' });
  expect(screen.getByRole('menuitem', { name: 'bots.list.hide' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: 'bots.list.pin' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'bots.list.duplicate' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'bots.lifecycle.delete' })).toBeNull();
  fireEvent.keyDown(openItem, { key: 'Escape' });
  await waitFor(() => expect(document.activeElement).toBe(remoteRow));

  fireEvent.contextMenu(remoteRow);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.hide' }));

  expect(mocks.setBotHidden).not.toHaveBeenCalled();
  expect(readHiddenRemoteBotKeys('fixture-owner')).toEqual(['studio-a:remote-1']);
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/local-visible');
  expect(screen.queryByText('Ready on Studio')).toBeNull();

  expect(screen.getByRole('button', { name: 'bots.list.showHidden' })).toBeTruthy();
  const hiddenToggle = screen.getByRole('button', { name: 'bots.list.hidden:{"count":1}' });
  expect(hiddenToggle.getAttribute('aria-expanded')).toBe('false');

  fireEvent.click(hiddenToggle);
  expect(hiddenToggle.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Studio Ops')).toBeTruthy();
  expect(screen.getByText('Mac Studio')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'bots.lifecycle.deleteTitle' })).toBeNull();

  mocks.navigate.mockClear();
  fireEvent.click(screen.getByText('Studio Ops').closest('button')!);
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/studio-a/remote-1');

  mocks.profiles = [
    bot({ id: 'local-visible', name: 'Local Writer' }),
    bot({ id: 'local-hidden', name: 'Hidden Local', hiddenAt: 5 }),
  ];
  view.rerender(<TeammatesSection />);
  expect(screen.getByRole('button', { name: 'bots.list.hidden:{"count":2}' })).toBeTruthy();
  expect(screen.getByText('Hidden Local')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'bots.lifecycle.deleteTitle' })).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: 'bots.list.unhideNamed:{"name":"Studio Ops"}' }));
  expect(readHiddenRemoteBotKeys('fixture-owner')).toEqual([]);
  expect(screen.getByText('Ready on Studio')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'bots.list.hidden:{"count":1}' })).toBeTruthy();
});

it('respects hidden remote bots in icon mode, isolates accounts, and converges migrated entries', async () => {
  localStorage.clear();
  writeTeammatesViewMode('fixture-owner', 'icons');
  mocks.profiles = [bot({ id: 'local-1', name: 'Local One' })];
  const hiddenRemote = {
    id: 'remote-hide',
    deviceId: 'studio-a',
    deviceName: 'Mac Studio',
    name: 'Studio Hide',
    avatar: '🤖',
    avatarColor: 'violet',
    description: '',
    preview: '',
    sessionId: null,
    online: true,
    connectionKnown: true,
    activityAt: 10,
  };
  mocks.remoteBots = [
    {
      id: 'remote-keep',
      deviceId: 'studio-a',
      deviceName: 'Mac Studio',
      name: 'Studio Keep',
      avatar: '🤖',
      avatarColor: 'blue',
      description: '',
      preview: '',
      sessionId: null,
      online: true,
      connectionKnown: true,
      activityAt: 20,
    },
    hiddenRemote,
  ];

  const firstMount = await renderSidebar();
  const hideAvatar = screen.getByRole('button', { name: 'Studio Hide' });
  fireEvent.contextMenu(hideAvatar);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.hide' }));

  expect(screen.queryByRole('button', { name: 'Studio Hide' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.list.showHidden' }));
  expect(screen.getByText('Studio Hide')).toBeTruthy();

  firstMount.unmount();
  const secondMount = await renderSidebar();
  expect(screen.queryByRole('button', { name: 'Studio Hide' })).toBeNull();

  mocks.dataOwnerId = 'other-owner';
  setDataOwnerGeneration('other-owner', 2);
  secondMount.rerender(<TeammatesSection />);
  expect(screen.getByText('Studio Hide')).toBeTruthy();
  expect(readHiddenRemoteBotKeys('other-owner')).toEqual([]);
  expect(readHiddenRemoteBotKeys('fixture-owner')).toEqual(['studio-a:remote-hide']);

  mocks.dataOwnerId = 'fixture-owner';
  setDataOwnerGeneration('fixture-owner', 3);
  mocks.remoteBots = [mocks.remoteBots[0]];
  secondMount.rerender(<TeammatesSection />);
  expect(screen.queryByRole('button', { name: 'bots.list.showHidden' })).toBeNull();
  expect(readHiddenRemoteBotKeys('fixture-owner')).toEqual(['studio-a:remote-hide']);

  mocks.remoteBots = [mocks.remoteBots[0], hiddenRemote];
  secondMount.rerender(<TeammatesSection />);
  expect(screen.queryByRole('button', { name: 'Studio Hide' })).toBeNull();
  expect(screen.getByRole('button', { name: 'bots.list.showHidden' })).toBeTruthy();

  mocks.remoteBots = [mocks.remoteBots[0]];
  mocks.profiles = [bot({ id: 'local-1', name: 'Local One' }), bot({ id: 'remote-hide', name: 'Studio Hide' })];
  mocks.cloud = {
    enabled: true,
    selfDeviceId: 'self-mac',
    humanActorId: 'human',
    demotedBotIds: [],
    actors: [{ id: 'actor-1', externalId: 'remote-hide', name: 'Studio Hide', avatar: null, homeDeviceId: 'self-mac' }],
  };
  secondMount.rerender(<TeammatesSection />);
  await waitFor(() => expect(readHiddenRemoteBotKeys('fixture-owner')).toEqual([]));
  expect(screen.getByRole('button', { name: 'Studio Hide' })).toBeTruthy();
});

it('opens canonical chat directly from avatar strip and prefetches on primary pointerDown only', async () => {
  writeTeammatesViewMode('fixture-owner', 'icons');
  mocks.profiles = [
    {
      ...bot({ id: 'active-bot', name: 'Active Mate' }),
      sessions: [{ id: 'active-bot-chat', kind: 'chat', role: 'canonical', status: 'active' }],
    },
    {
      ...bot({ id: 'other-bot', name: 'Other Mate' }),
      sessions: [{ id: 'other-bot-chat', kind: 'chat', role: 'canonical', status: 'active' }],
    },
  ];
  mocks.params = { botId: 'active-bot' };

  await renderSidebar();

  const activeButton = screen.getByRole('button', { name: 'Active Mate' });
  const otherButton = screen.getByRole('button', { name: 'Other Mate' });

  fireEvent.pointerDown(activeButton, { button: 0 });
  fireEvent.pointerDown(otherButton, { button: 2 });
  fireEvent.pointerDown(otherButton, { button: 0, metaKey: true });
  fireEvent.pointerDown(otherButton, { button: 0, shiftKey: true });
  expect(mocks.ensureInitialMessages).not.toHaveBeenCalled();

  fireEvent.pointerDown(otherButton, { button: 0 });
  expect(mocks.ensureInitialMessages).toHaveBeenCalledTimes(1);
  expect(mocks.ensureInitialMessages).toHaveBeenCalledWith('other-bot-chat');

  fireEvent.click(otherButton);
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/other-bot/session/other-bot-chat', {
    state: { botDirectEntry: true },
  });
});

it('opens local Cindy directly to canonical chat from the merged device row', async () => {
  mocks.devices = [
    { deviceId: 'self-mac', name: 'This Mac', isSelf: true },
    { deviceId: 'studio-a', name: 'Mac Studio', isSelf: false },
  ];
  mocks.profiles = [
    {
      ...bot({ id: 'cindy-default', name: 'Cindy' }),
      templateId: 'cindy',
      sessions: [{ id: 'cindy-default-chat', kind: 'chat', role: 'canonical', status: 'active' }],
    },
  ];
  mocks.remoteBots = [
    {
      id: 'cindy-default',
      deviceId: 'studio-a',
      deviceName: 'Mac Studio',
      name: 'Cindy',
      avatar: '🧭',
      avatarColor: 'violet',
      description: '',
      preview: '',
      sessionId: 'remote-cindy-chat',
      online: true,
      connectionKnown: true,
      activityAt: 10,
    },
  ];
  mocks.params = {};

  await renderSidebar();

  const cindyButton = screen.getByRole('button', { name: 'Cindy · bots.devicePicker.local' });
  fireEvent.pointerDown(cindyButton, { button: 0 });
  expect(mocks.ensureInitialMessages).toHaveBeenCalledWith('cindy-default-chat');

  fireEvent.click(cindyButton);
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/cindy-default/session/cindy-default-chat', {
    state: { botDirectEntry: true },
  });
});

it.each(['icons', 'list'] as const)('opens a remote partner task from the %s sidebar', async mode => {
  const remoteBot = {
    id: 'remote/partner', deviceId: 'desk east', deviceName: 'Desk', name: 'Remote partner',
    avatar: '🧭', avatarColor: 'violet', description: '', preview: '', activityAt: 1,
    sessionId: 'remote-partner-chat', online: true,
  };
  mocks.remoteBots = [remoteBot];
  const task = {
    id: 'remote-partner-child', title: 'Remote partner task', status: 'active',
    createdAt: '2026-12-15T00:00:00.000Z',
  } as Session;
  const summary = workspaceData.classifyBotWorkspaceTasks(
    [task], new Set([task.id]), new Map(), new Map(),
  );
  const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap')
    .mockReturnValue(new Map([['desk east:remote/partner', summary]]));
  const glanceModule = await import('@/features/right-sidebar/lib/openBotGlanceTab');
  const openGlance = vi.spyOn(glanceModule, 'openBotGlanceTab').mockResolvedValue('glance-tab');
  writeTeammatesViewMode('fixture-owner', mode);
  try {
    await renderSidebar();
    fireEvent.click(screen.getByTestId(mode === 'icons' ? 'bot-icons-active-toggle' : 'bot-nested-toggle'));
    fireEvent.click(screen.getByRole('button', { name: task.title! }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/desk%20east/remote%2Fpartner');
    expect(openGlance).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: remoteBot.sessionId,
      bot: expect.objectContaining({ id: remoteBot.id, deviceId: remoteBot.deviceId }),
      selectedTaskId: task.id,
      userInitiated: true,
    }));
  } finally {
    tasks.mockRestore();
    openGlance.mockRestore();
  }
});

it('hides partner tasks when collapsing the teammates section across icons and list modes', async () => {
  const unreadTask = {
    id: 'partner-unread-task',
    title: 'Unread partner task',
    status: 'active',
    workingDir: '/tmp/app',
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:30:00.000Z',
    lastActivityAt: '2026-12-08T00:30:00.000Z',
    createdBySession: {
      kind: 'session',
      sessionId: 'unread-bot-chat',
      botId: 'unread-bot',
      botName: 'Unread Bot',
    },
  };
  const runningTask = {
    id: 'partner-active-1',
    title: 'Build partner release',
    status: 'active',
    workingDir: '/tmp/app',
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T01:00:00.000Z',
    lastActivityAt: '2026-12-08T01:00:00.000Z',
    createdBySession: {
      kind: 'session',
      sessionId: 'quiet-bot-chat',
      botId: 'quiet-bot',
      botName: 'Quiet Bot',
    },
  };
  const listSessions = vi.fn(async () => [unreadTask, runningTask]);
  (window.electronAPI.localDb as Record<string, unknown>).sessions = {
    list: listSessions,
  };
  mocks.running = new Map([
    ['partner-unread-task', { isRunning: true }],
    ['partner-active-1', { isRunning: true }],
  ]);
  mocks.profiles = [
    bot({ id: 'unread-bot', name: 'Unread Bot', lastMessageAt: 20 }),
    bot({ id: 'quiet-bot', name: 'Quiet Bot', lastMessageAt: 10 }),
  ];
  mocks.unread = { 'unread-bot': 2 };
  writeTeammatesViewMode('fixture-owner', 'icons');
  writeTeammatesSectionCollapsed('fixture-owner', false);

  await renderSidebar();

  const toggle = await screen.findByTestId('bot-icons-active-toggle');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Build partner release')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'bots.title' }));
  expect(screen.queryByTestId('bot-icons-active-toggle')).toBeNull();
  expect(screen.queryByText('Build partner release')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'bots.title' }));
  const reopenedToggle = await screen.findByTestId('bot-icons-active-toggle');
  expect(reopenedToggle.getAttribute('aria-expanded')).toBe('false');

  writeTeammatesViewMode('fixture-owner', 'list');
  writeCollapsedTeammateAvatars('fixture-owner', false);
  writeTeammatesSectionCollapsed('fixture-owner', false);
  cleanup();
  await renderSidebar();

  const nestedToggles = await screen.findAllByTestId('bot-nested-toggle');
  expect(nestedToggles).toHaveLength(2);
  fireEvent.click(nestedToggles[0]!);
  fireEvent.click(nestedToggles[1]!);
  expect(nestedToggles[0]!.getAttribute('aria-expanded')).toBe('true');
  expect(nestedToggles[1]!.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('button', { name: /Unread partner task/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /Build partner release/ })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'bots.title' }));
  expect(screen.queryByTestId('bot-icons-active-toggle')).toBeNull();
  expect(screen.queryByRole('button', { name: /Unread partner task/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /Build partner release/ })).toBeNull();
  expect(screen.getByTestId('bot-nested-toggle').getAttribute('aria-expanded')).toBe('false');

  fireEvent.click(screen.getByRole('button', { name: 'bots.title' }));
  const reopenedNestedToggles = await screen.findAllByTestId('bot-nested-toggle');
  expect(reopenedNestedToggles).toHaveLength(2);
  expect(reopenedNestedToggles.every((button) => button.getAttribute('aria-expanded') === 'false')).toBe(true);

  writeCollapsedTeammateAvatars('fixture-owner', true);
  writeTeammatesSectionCollapsed('fixture-owner', true);
  cleanup();
  await renderSidebar();

  expect(await screen.findByRole('button', { name: 'Quiet Bot · bots.avatarStatus.running' })).toBeTruthy();
  expect(screen.queryByTestId('bot-icons-active-toggle')).toBeNull();
  expect(screen.queryByText('Build partner release')).toBeNull();
});

it('counts only awaiting tasks on partner toggles and hides the count after approval while keeping reported tasks reachable', async () => {
  const reportedA = {
    id: 'reported-a', title: 'Reported A', status: 'active',
    createdAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T10:00:00Z', workingDir: '/tmp/app',
    lastTurnEndedAt: Date.parse('2026-12-06T09:30:00Z'),
  } as Session;
  const reportedB = {
    ...reportedA, id: 'reported-b', title: 'Reported B',
    lastTurnEndedAt: Date.parse('2026-12-06T09:40:00Z'),
  };
  const approval = {
    ...reportedA, id: 'approval', title: 'Approve deploy', lastTurnEndedAt: undefined,
  };
  const running = {
    ...reportedA, id: 'running', title: 'Running analysis', lastTurnEndedAt: undefined,
  };
  const summaryFor = (
    attention: ReadonlyMap<string, 'awaiting'>,
    runningIds: ReadonlySet<string>,
  ) => workspaceData.classifyBotWorkspaceTasks(
    [reportedA, reportedB, approval, running], runningIds, attention, new Map(), () => null,
  );
  let summary = summaryFor(new Map([['approval', 'awaiting']]), new Set(['running']));
  expect(summary.awaitingCount).toBe(1);
  expect(summary.workingCount).toBe(1);
  expect(summary.sidebarTasks).toHaveLength(4);
  const spy = vi.spyOn(workspaceData, 'useBotNestedTasksMap')
    .mockImplementation(() => new Map([['local:mate', summary]]));
  localStorage.setItem('bots.sidebar.pendingTaskOpenTarget', 'main');
  try {
    mocks.profiles = [bot({ id: 'mate', name: 'Mate' })];
    writeTeammatesViewMode('fixture-owner', 'list');
    writeTeammatesSectionCollapsed('fixture-owner', false);
    const view = await renderSidebar();
    const toggle = screen.getByTestId('bot-nested-toggle');
    expect(toggle.getAttribute('aria-label')).toBe(translate('bots.workspace.needsResponse', { count: 1 }));

    summary = summaryFor(new Map(), new Set(['running', 'approval']));
    expect(summary.awaitingCount).toBe(0);
    view.rerender(<TeammatesSection />);
    const approvedToggle = screen.getByTestId('bot-nested-toggle');
    expect(approvedToggle.getAttribute('aria-label')).toBe(translate('bots.workspace.expandNested'));
    expect(approvedToggle.getAttribute('aria-label')).not.toContain('count');
    fireEvent.click(approvedToggle);
    const viewAll = screen.getByTestId('bot-nested-view-all');
    fireEvent.click(viewAll);
    expect(screen.getByRole('button', { name: 'Reported A' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reported B' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reported A' }));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/reported-a'));
  } finally {
    spy.mockRestore();
    localStorage.removeItem('bots.sidebar.pendingTaskOpenTarget');
  }
});

it('shows only the awaiting count on avatar labels and icon strip summaries until approval clears it', async () => {
  const reportedA = {
    id: 'reported-a', title: 'Reported A', status: 'active',
    createdAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T10:00:00Z', workingDir: '/tmp/app',
    lastTurnEndedAt: Date.parse('2026-12-06T09:30:00Z'),
  } as Session;
  const reportedB = {
    ...reportedA, id: 'reported-b', title: 'Reported B',
    lastTurnEndedAt: Date.parse('2026-12-06T09:40:00Z'),
  };
  const approval = { ...reportedA, id: 'approval', title: 'Approve deploy', lastTurnEndedAt: undefined };
  const running = { ...reportedA, id: 'running', title: 'Running analysis', lastTurnEndedAt: undefined };
  const summaryFor = (
    attention: ReadonlyMap<string, 'awaiting'>,
    runningIds: ReadonlySet<string>,
  ) => workspaceData.classifyBotWorkspaceTasks(
    [reportedA, reportedB, approval, running], runningIds, attention, new Map(), () => null,
  );
  let summary = summaryFor(new Map([['approval', 'awaiting']]), new Set(['running']));
  const spy = vi.spyOn(workspaceData, 'useBotNestedTasksMap')
    .mockImplementation(() => new Map([['local:mate', summary]]));
  try {
    mocks.profiles = [bot({ id: 'mate', name: 'Mate' })];
    writeTeammatesViewMode('fixture-owner', 'icons');
    writeTeammatesSectionCollapsed('fixture-owner', false);
    const view = await renderSidebar();
    expect(screen.getByRole('button', {
      name: `Mate · ${translate('bots.workspace.needsResponse', { count: 1 })}`,
    })).toBeTruthy();
    const stripToggle = screen.getByTestId('bot-icons-active-toggle');
    expect(stripToggle.textContent).toBe(translate('bots.workspace.needsResponse', { count: 1 }));
    expect(stripToggle.getAttribute('aria-label')).toBe(translate('bots.workspace.needsResponse', { count: 1 }));

    summary = summaryFor(new Map(), new Set(['running', 'approval']));
    view.rerender(<TeammatesSection />);
    expect(screen.getByRole('button', { name: 'Mate · bots.avatarStatus.running' })).toBeTruthy();
    const approvedStrip = screen.getByTestId('bot-icons-active-toggle');
    expect(approvedStrip.textContent).toBe('');
    expect(approvedStrip.getAttribute('aria-label')).toBe(translate('bots.workspace.expandNested'));
    fireEvent.click(approvedStrip);
    expect(approvedStrip.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByTestId('bot-icons-view-all')).toBeTruthy();
  } finally {
    spy.mockRestore();
  }
});

it('resets a target partner glance tab back to overview on click even when switching from another partner', async () => {
  const glanceModule = await import('@/features/right-sidebar/lib/openBotGlanceTab');
  const resetSpy = vi.spyOn(glanceModule, 'resetBotGlanceToOverview').mockResolvedValue(undefined);
  try {
    mocks.profiles = [
      bot({ id: 'partner-a', name: 'Partner A' }),
      bot({ id: 'partner-b', name: 'Partner B' }),
      { ...bot({ id: 'partner-hidden', name: 'Partner Hidden' }), hiddenAt: 2 },
    ];
    mocks.remoteBots = [
      {
        id: 'remote-hidden',
        deviceId: 'studio',
        deviceName: 'Studio',
        name: 'Remote Hidden',
        avatar: '🤖',
        avatarColor: 'violet',
        description: '',
        preview: 'Hi',
        activityAt: 1,
        sessionId: 'remote-hidden-chat',
        online: true,
      },
    ];
    writeHiddenRemoteBotKeys('fixture-owner', ['studio:remote-hidden']);
    writeTeammatesViewMode('fixture-owner', 'list');
    writeTeammatesSectionCollapsed('fixture-owner', false);

    mocks.params = { botId: 'partner-a' };
    await renderSidebar();
    fireEvent.click(await screen.findByText('Partner B'));
    expect(resetSpy).toHaveBeenCalledExactlyOnceWith('partner-b-chat');

    resetSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'bots.list.hidden:{"count":2}' }));
    fireEvent.click(await screen.findByText('Partner Hidden'));
    expect(resetSpy).toHaveBeenCalledExactlyOnceWith('partner-hidden-chat');

    resetSpy.mockClear();
    fireEvent.click(await screen.findByText('Remote Hidden'));
    expect(resetSpy).toHaveBeenCalledExactlyOnceWith('remote-hidden-chat');
  } finally {
    resetSpy.mockRestore();
  }
});

it('does not expand a collapsed teammates section or steal scroll when opening a partner task from the lower list', async () => {
  const runningTask = {
    id: 'partner-active-open',
    title: 'Partner project fix',
    status: 'active',
    workingDir: '/tmp/app',
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T01:00:00.000Z',
    lastActivityAt: '2026-12-08T01:00:00.000Z',
    createdBySession: {
      kind: 'session',
      sessionId: 'quiet-bot-chat',
      botId: 'quiet-bot',
      botName: 'Quiet Bot',
    },
  };
  const listSessions = vi.fn(async () => [runningTask]);
  (window.electronAPI.localDb as Record<string, unknown>).sessions = {
    list: listSessions,
  };
  mocks.running = new Map([['partner-active-open', { isRunning: true }]]);
  mocks.profiles = [bot({ id: 'quiet-bot', name: 'Quiet Bot' })];
  writeTeammatesViewMode('fixture-owner', 'icons');
  writeTeammatesSectionCollapsed('fixture-owner', true);

  const scrollSpy = vi.mocked(HTMLElement.prototype.scrollIntoView);
  scrollSpy.mockClear();

  const onNestedTaskKeys = vi.fn();
  mocks.pathname = '/cc-agent/partner-active-open';
  try {
    await renderSidebar({ onNestedTaskKeys });

    await waitFor(() => expect(onNestedTaskKeys).toHaveBeenLastCalledWith(new Set([':partner-active-open'])));
    expect(screen.queryByTestId('bot-icons-active-toggle')).toBeNull();
    expect(screen.queryByText('Partner project fix')).toBeNull();
    expect(screen.getByRole('button', { name: 'bots.list.sectionExpand' }).getAttribute('aria-expanded')).toBe('false');
    expect(scrollSpy).not.toHaveBeenCalled();
  } finally {
    mocks.pathname = null;
  }
});

it('does not acknowledge new results when only the selected sidebar remounts', async () => {
  let summary = {
    allTasks: [], sidebarTasks: [{ session: { id: 'task', status: 'active' } }], inbox: [], working: [], snoozed: [], archived: [],
    inboxCount: 1, workingCount: 0, snoozedCount: 0, archivedCount: 0,
    awaitingCount: 0, errorCount: 0, unreadDoneCount: 1, unreadDoneKeys: ['first'], initialSnapshotReady: true,
  } as unknown as workspaceData.BotWorkspaceTasksSummary;
  const spy = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockImplementation(() => new Map([['local:xiaoman', summary]]));
  try {
    mocks.profiles = [bot({ id: 'xiaoman', name: 'Xiaoman' })];
    mocks.params = { botId: 'xiaoman' };
    writeTeammatesViewMode('fixture-owner', 'list');
    writeTeammatesSectionCollapsed('fixture-owner', false);
    const view = await renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: /Xiaoman/ }));
    view.unmount();
    summary = { ...summary, unreadDoneKeys: ['second'] };
    await renderSidebar();
    expect(screen.getByRole('button', { name: /Xiaoman/ }).querySelector('[data-teammate-status="done"]')).not.toBeNull();
  } finally { spy.mockRestore(); }
});

it('acknowledges the initial selected partner snapshot after hydration, but keeps later results visible', async () => {
  const summary = {
    allTasks: [], sidebarTasks: [{ session: { id: 'hydrated-task', status: 'active' } }], inbox: [], working: [], snoozed: [], archived: [],
    inboxCount: 1, workingCount: 0, snoozedCount: 0, archivedCount: 0,
    awaitingCount: 0, errorCount: 0, unreadDoneCount: 1, unreadDoneKeys: ['initial-completion'], initialSnapshotReady: true,
  } as unknown as workspaceData.BotWorkspaceTasksSummary;
  let nestedMap = new Map<string, workspaceData.BotWorkspaceTasksSummary>();
  const spy = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockImplementation(() => nestedMap);
  try {
    mocks.profiles = [bot({ id: 'xiaoman', name: 'Xiaoman', lastMessageAt: 20 })];
    mocks.unread = {};
    mocks.params = { botId: 'xiaoman' };
    writeTeammatesViewMode('fixture-owner', 'list');
    writeTeammatesSectionCollapsed('fixture-owner', false);
    function Scene() { return <><PartnerTaskDoneVisit bot={{ id: 'xiaoman', name: 'Visit', sessionId: 'xiaoman-chat', canonicalChat: true }} /><TeammatesSection /></>; }
    const view = render(<Scene />);
    nestedMap = new Map([['local:xiaoman', summary], ['visit', summary]]);
    view.rerender(<Scene />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Xiaoman/ })
      .querySelector('[data-teammate-status="done"]')).toBeNull());
    nestedMap = new Map([['local:xiaoman', { ...summary, unreadDoneKeys: ['later-slow-device-completion'] }]]);
    view.rerender(<Scene />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Xiaoman/ })
      .querySelector('[data-teammate-status="done"]')).not.toBeNull());
  } finally { spy.mockRestore(); }
});

it('consumes a loaded empty initial snapshot so later completions are not automatically acknowledged', async () => {
  const empty = {
    allTasks: [], sidebarTasks: [], inbox: [], working: [], snoozed: [], archived: [], channelTasks: [],
    inboxCount: 0, workingCount: 0, snoozedCount: 0, archivedCount: 0,
    awaitingCount: 0, errorCount: 0, unreadDoneCount: 0, unreadDoneKeys: [], initialSnapshotReady: true,
  } as workspaceData.BotWorkspaceTasksSummary;
  let summary = empty;
  const spy = vi.spyOn(workspaceData, 'useBotNestedTasksMap')
    .mockImplementation(() => new Map([['local:xiaoman', summary], ['visit', summary]]));
  try {
    mocks.profiles = [bot({ id: 'xiaoman', name: 'Xiaoman', lastMessageAt: 20 })];
    mocks.unread = {};
    mocks.params = { botId: 'xiaoman' };
    writeTeammatesViewMode('fixture-owner', 'list');
    writeTeammatesSectionCollapsed('fixture-owner', false);
    function Scene() { return <><PartnerTaskDoneVisit bot={{ id: 'xiaoman', name: 'Visit', sessionId: 'xiaoman-chat', canonicalChat: true }} /><TeammatesSection /></>; }
    const view = render(<Scene />);
    summary = { ...empty, unreadDoneCount: 1, unreadDoneKeys: ['later-completion'],
      sidebarTasks: [{ session: { id: 'later-task', status: 'active' } }] as workspaceData.BotWorkspaceTaskItem[] };
    view.rerender(<Scene />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Xiaoman/ })
      .querySelector('[data-teammate-status="done"]')).not.toBeNull());
  } finally { spy.mockRestore(); }
});

it('clears the partner row green dot on click while preserving nested task unread dots and re-lighting on newer completions', async () => {
  const initialDoneAt = 1_000;
  const makeSummary = (overrides: Partial<workspaceData.BotWorkspaceTasksSummary> = {}): workspaceData.BotWorkspaceTasksSummary => {
    const item = {
      session: {
        id: 'nested-done-1',
        title: 'Finish weekly summary',
        status: 'active' as const,
        workingDir: '/tmp/app',
        createdAt: new Date(initialDoneAt).toISOString(),
        updatedAt: new Date(initialDoneAt).toISOString(),
      } as unknown as import('@/lib/ccAgent.types').Session,
      bucket: 'inbox' as const,
      status: 'pending' as const,
      inboxSection: 'inbox' as const,
      attention: 'done' as const,
      unreadDone: true,
      isRunning: false,
      automatic: false,
      activityAt: initialDoneAt,
      workingPhase: null,
      compactDetail: null,
      startedAtMs: null,
    };
    return {
      allTasks: [item],
      sidebarTasks: [item],
      inbox: [item],
      working: [],
      snoozed: [],
      archived: [],
      channelTasks: [],
      inboxCount: 1,
      workingCount: 0,
      snoozedCount: 0,
      archivedCount: 0,
      awaitingCount: 0,
      errorCount: 0,
      unreadDoneCount: 1,
      unreadDoneKeys: ['nested-done-1:1000'],
      ...overrides,
    };
  };

  let currentSummary = makeSummary();
  const nestedSpy = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockImplementation(
    () => new Map([['local:xiaoman', currentSummary]]),
  );

  try {
    mocks.profiles = [
      bot({ id: 'cindy', name: 'Cindy', lastMessageAt: 30 }),
      bot({ id: 'xiaoman', name: 'Xiaoman', lastMessageAt: 20 }),
    ];
    mocks.unread = {};
    mocks.params = { botId: 'cindy' };
    writeTeammatesViewMode('fixture-owner', 'list');
    writeTeammatesSectionCollapsed('fixture-owner', false);

    const view = await renderSidebar();
    const partnerButton = screen.getByRole('button', { name: /Xiaoman/ });
    expect(partnerButton.querySelector('[data-teammate-status="done"]')).not.toBeNull();

    fireEvent.click(partnerButton);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Xiaoman/ }).querySelector('[data-teammate-status="done"]')).toBeNull();
    });

    fireEvent.click(screen.getByTestId('bot-nested-toggle'));
    const nestedRow = screen.getByTestId('bot-nested-task-row');
    const nestedStatus = nestedRow.querySelector('[data-task-status="pending"]');
    expect(nestedStatus?.querySelector('span[class*="--card-status-done"]')).not.toBeNull();

    currentSummary = makeSummary({ unreadDoneKeys: ['nested-done-1:1500'] });
    view.rerender(<TeammatesSection />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Xiaoman/ }).querySelector('[data-teammate-status="done"]')).not.toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: /Xiaoman/ }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Xiaoman/ }).querySelector('[data-teammate-status="done"]')).toBeNull();
    });

    currentSummary = makeSummary({ awaitingCount: 1 });
    view.rerender(<TeammatesSection />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Xiaoman/ }).querySelector('[data-teammate-status="awaiting"]')).not.toBeNull();
    });
  } finally {
    nestedSpy.mockRestore();
  }
});

it('keeps a new Cindy result visible when the same selected conversation is regrouped across device rows', async () => {
  const makeSummary = (completion: string): workspaceData.BotWorkspaceTasksSummary => ({
    allTasks: [], sidebarTasks: [{ session: { id: 'cindy-task', status: 'active' } }] as workspaceData.BotWorkspaceTaskItem[],
    inbox: [], working: [], snoozed: [], archived: [], channelTasks: [], inboxCount: 1, workingCount: 0,
    snoozedCount: 0, archivedCount: 0, awaitingCount: 0, errorCount: 0,
    unreadDoneCount: 1, unreadDoneKeys: [completion], initialSnapshotReady: true,
  });
  let summary = makeSummary('initial');
  const spy = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockImplementation(() => new Map([
    ['local:cindy-default', summary], ['cindy-devices', summary], ['visit', summary],
  ]));
  try {
    mocks.profiles = [{ ...bot({ id: 'cindy-default', name: 'Cindy', lastMessageAt: 30 }), templateId: 'cindy' }];
    mocks.remoteBots = [];
    mocks.unread = {};
    mocks.params = { botId: 'cindy-default' };
    writeTeammatesViewMode('fixture-owner', 'list');
    writeTeammatesSectionCollapsed('fixture-owner', false);
    function Scene() { return <><PartnerTaskDoneVisit bot={{ id: 'cindy-default', name: 'Visit', sessionId: 'cindy-default-chat', canonicalChat: true }} /><TeammatesSection /></>; }
    const view = render(<Scene />);
    const isDone = () => {
      const button = screen.getByRole('button', { name: /Cindy/ });
      return (button.closest('[data-testid="cindy-device-row"]') ?? button).querySelector('[data-teammate-status="done"]');
    };
    await waitFor(() => expect(isDone()).toBeNull());
    summary = makeSummary('later');
    view.rerender(<Scene />);
    await waitFor(() => expect(isDone()).not.toBeNull());
    mocks.remoteBots = [{ id: 'remote-cindy', templateId: 'cindy', deviceId: 'other-device', deviceName: 'Other computer',
      name: 'Cindy', avatar: '🧭', avatarColor: 'violet', description: '', preview: '', activityAt: 25,
      sessionId: 'remote-chat', online: true }];
    view.rerender(<Scene />);
    await waitFor(() => expect(isDone()).not.toBeNull());
    mocks.remoteBots = [];
    view.rerender(<Scene />);
    await waitFor(() => expect(isDone()).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: /Cindy/ }));
    await waitFor(() => expect(isDone()).toBeNull());
  } finally { spy.mockRestore(); }
});

it('keeps multi-device Cindy and single-device Cindy task-done ack consistent across device switches and ahead timestamps', async () => {
  const aheadDoneAt = Date.now() + 120_000;
  const makeSummary = (latestUnreadDoneAtMs: number): workspaceData.BotWorkspaceTasksSummary => {
    const item = {
      session: {
        id: 'cindy-nested-done',
        title: 'Cindy background report',
        status: 'active' as const,
        workingDir: '/tmp/app',
        createdAt: new Date(latestUnreadDoneAtMs).toISOString(),
        updatedAt: new Date(latestUnreadDoneAtMs).toISOString(),
      } as unknown as import('@/lib/ccAgent.types').Session,
      bucket: 'inbox' as const,
      status: 'pending' as const,
      inboxSection: 'inbox' as const,
      attention: 'done' as const,
      unreadDone: true,
      isRunning: false,
      automatic: false,
      activityAt: latestUnreadDoneAtMs,
      workingPhase: null,
      compactDetail: null,
      startedAtMs: null,
    };
    return {
      allTasks: [item],
      sidebarTasks: [item],
      inbox: [item],
      working: [],
      snoozed: [],
      archived: [],
      channelTasks: [],
      inboxCount: 1,
      workingCount: 0,
      snoozedCount: 0,
      archivedCount: 0,
      awaitingCount: 0,
      errorCount: 0,
      unreadDoneCount: 1,
      unreadDoneKeys: [JSON.stringify(['device', 'cindy-nested-done', latestUnreadDoneAtMs])],
    };
  };

  let nestedMap = new Map<string, workspaceData.BotWorkspaceTasksSummary>([
    ['local:cindy-default', makeSummary(aheadDoneAt)],
  ]);
  const nestedSpy = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockImplementation(() => nestedMap);

  try {
    mocks.profiles = [
      { ...bot({ id: 'cindy-default', name: 'Cindy', lastMessageAt: 30 }), templateId: 'cindy' },
      bot({ id: 'xiaoman', name: 'Xiaoman', lastMessageAt: 20 }),
    ];
    mocks.remoteBots = [];
    mocks.unread = {};
    mocks.params = { botId: 'xiaoman' };
    writeTeammatesViewMode('fixture-owner', 'list');
    writeTeammatesSectionCollapsed('fixture-owner', false);

    const view = await renderSidebar();
    const singleCindyButton = screen.getByRole('button', { name: /Cindy/ });
    expect(singleCindyButton.querySelector('[data-teammate-status="done"]')).not.toBeNull();
    fireEvent.click(singleCindyButton);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Cindy/ }).querySelector('[data-teammate-status="done"]')).toBeNull();
    });

    act(() => {
      resetPartnerTaskDoneAckForTests();
    });
    nestedMap = new Map([['cindy-devices', makeSummary(aheadDoneAt + 1_000)]]);
    mocks.remoteBots = [
      {
        id: 'cindy-default',
        templateId: 'cindy',
        deviceId: 'mac-office',
        deviceName: 'Office Mac',
        name: 'Cindy',
        avatar: '🧭',
        avatarColor: 'violet',
        description: '',
        preview: '',
        activityAt: 25,
        sessionId: 'remote-cindy-chat',
        online: true,
      },
    ];
    mocks.params = { botId: 'cindy-default', deviceId: 'mac-office' };
    view.rerender(<TeammatesSection />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Cindy/ }).querySelector('[data-teammate-status="done"]')).toBeNull();
    });

    mocks.params = { botId: 'xiaoman' };
    view.rerender(<TeammatesSection />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Cindy/ }).querySelector('[data-teammate-status="done"]')).toBeNull();
    });

    mocks.cindyIds = new Set(['cloud-cindy-copy']);
    nestedMap = new Map([
      ['cindy-devices', makeSummary(aheadDoneAt + 1_000)],
      ['remote:mac-office:cloud-cindy-copy', makeSummary(aheadDoneAt + 1_000)],
    ]);
    mocks.remoteBots = [
      {
        id: 'cloud-cindy-copy',
        deviceId: 'mac-office',
        deviceName: 'Office Mac',
        name: 'Cloud Cindy',
        avatar: '🧭',
        avatarColor: 'violet',
        description: '',
        preview: '',
        activityAt: 24,
        sessionId: 'cloud-cindy-chat',
        online: false,
      },
    ];
    view.rerender(<TeammatesSection />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Cloud Cindy/ }).querySelector('[data-teammate-status="done"]')).toBeNull();
    });
  } finally {
    nestedSpy.mockRestore();
  }
});

it('puts a pinned remote buddy above a more active local buddy and lets the user unpin it', async () => {
  mocks.profiles = [bot({ id: 'local-writer', name: 'Local writer', lastMessageAt: 900 })];
  mocks.remoteBots = [{
    id: 'writer', deviceId: 'mini', deviceName: 'Mini', name: 'Remote writer',
    avatar: '🧭', avatarColor: 'violet', description: '', preview: '', sessionId: null,
    online: true, activityAt: 10, pinned: true, pinnedAt: 200,
  }];
  const sidebar = await renderSidebar();
  const remoteRow = screen.getByText('Remote writer').closest('button')!;
  const localRow = screen.getByText('Local writer').closest('button')!;
  expect(remoteRow.compareDocumentPosition(localRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByLabelText('bots.list.pinned')).toBeTruthy();
  fireEvent.contextMenu(remoteRow);
  expect(mocks.setRemoteBotPinned).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.unpin' }));
  expect(mocks.setRemoteBotPinned).toHaveBeenCalledExactlyOnceWith('mini', 'writer', false);
  mocks.remoteBots = [{ ...mocks.remoteBots[0]!, pinned: false, pinnedAt: undefined }];
  sidebar.rerender(<TeammatesSection />);
  expect(localRow.compareDocumentPosition(remoteRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.keyDown(remoteRow, { key: 'ContextMenu' });
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'bots.list.pin' }), { key: 'Enter' });
  expect(mocks.setRemoteBotPinned).toHaveBeenLastCalledWith('mini', 'writer', true);
});

describe('pinned collapsed avatar strip linkage, style A indicators, and local strip context menu', () => {
  const sampleGroup = (id = 'group-trip', name = '周末出游'): BotGroupSummary => ({
    id,
    name,
    replyMode: 'all',
    speakingMode: 'auto',
    members: [
      { botId: 'm1', name: 'Cindy', avatar: '🧭', avatarColor: 'violet', status: 'active' },
      { botId: 'm2', name: 'Writer', avatar: '🧭', avatarColor: 'blue', status: 'active' },
    ],
    speakingBotIds: [],
    organizerBotId: 'm1',
    projectDir: null,
    lastMessage: null,
    planningBotId: null,
    openPlan: null,
    createdAt: 1,
    updatedAt: 50,
  });

  const withMeasuredWidth = async (width: number, run: () => Promise<void>) => {
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { this.callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    try {
      await run();
    } finally {
      globalThis.ResizeObserver = original;
    }
  };

  it.each(['local', 'remote', 'group', 'merged-cindy'] as const)(
    'auto-enables collapsed avatars on load for existing pinned %s when preference is unset',
    async (kind) => {
      const groupSpy = vi.spyOn(botGroupStore, 'useBotGroupList').mockReturnValue({
        groups: kind === 'group' ? [sampleGroup()] : [],
        loaded: true,
      });
      try {
        if (kind === 'local') {
          mocks.profiles = [bot({ id: 'pinned-local', name: '日程助手', pinnedAt: 100 })];
        } else if (kind === 'remote') {
          mocks.remoteBots = [{
            id: 'pinned-remote', deviceId: 'mini', deviceName: 'Mini', name: 'Remote Mate',
            avatar: '🧭', avatarColor: 'violet', description: '', preview: '', sessionId: null,
            online: true, activityAt: 10, pinned: true, pinnedAt: 200,
          }];
        } else if (kind === 'group') {
          writePinnedBotGroups('fixture-owner', { 'group-trip': 300 });
        } else {
          mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy', templateId: 'cindy', pinnedAt: 100 })];
          mocks.remoteBots = [{
            id: 'cindy-default', deviceId: 'mini', deviceName: 'Mini', name: 'Cindy', templateId: 'cindy',
            avatar: '🧭', avatarColor: 'violet', description: '', preview: '', sessionId: null,
            online: true, activityAt: 10, pinned: false,
          }];
        }
        writeTeammatesSectionCollapsed('fixture-owner', true);
        expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBeNull();
        const { container } = await renderSidebar();
        await waitFor(() => expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBe(true));
        expect(container.querySelector('[data-teammate-pinned]')).not.toBeNull();
      } finally {
        groupSpy.mockRestore();
      }
    },
  );

  it.each(['local', 'remote', 'group'] as const)(
    'auto-enables collapsed avatars when pinning a %s for the first time and leaves unset on failure',
    async (kind) => {
      const groupSpy = vi.spyOn(botGroupStore, 'useBotGroupList').mockReturnValue({
        groups: kind === 'group' ? [sampleGroup()] : [],
        loaded: true,
      });
      try {
        if (kind === 'local') {
          mocks.profiles = [bot({ id: 'mate-1', name: '日程助手' })];
        } else if (kind === 'remote') {
          mocks.remoteBots = [{
            id: 'remote-1', deviceId: 'mini', deviceName: 'Mini', name: 'Remote Mate',
            avatar: '🧭', avatarColor: 'violet', description: '', preview: '', sessionId: null,
            online: true, activityAt: 10, pinned: false,
          }];
        }
        await renderSidebar();
        expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBeNull();

        if (kind === 'local') {
          mocks.setBotPinned.mockRejectedValueOnce(new Error('fail'));
          fireEvent.contextMenu(screen.getByText('日程助手'));
          fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));
          await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('bots.list.pinFailed'));
          expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBeNull();

          fireEvent.contextMenu(screen.getByText('日程助手'));
          fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));
          await waitFor(() => expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBe(true));
        } else if (kind === 'remote') {
          fireEvent.contextMenu(screen.getByText('Remote Mate'));
          fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));
          await waitFor(() => expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBe(true));
        } else {
          fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
          fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));
          await waitFor(() => expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBe(true));
        }
      } finally {
        groupSpy.mockRestore();
      }
    },
  );

  it('never re-enables collapsed avatars after the user explicitly disabled it', async () => {
    mocks.profiles = [
      bot({ id: 'pinned-bot', name: '日程助手', pinnedAt: 100 }),
      bot({ id: 'other-bot', name: '写作伙伴' }),
    ];
    writeCollapsedTeammateAvatars('fixture-owner', false);
    const view = await renderSidebar();
    expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBe(false);

    fireEvent.contextMenu(screen.getByText('写作伙伴'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));
    await waitFor(() => expect(mocks.setBotPinned).toHaveBeenCalledWith('other-bot', true));
    expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBe(false);

    cleanup();
    window.localStorage.clear();
    const secondView = await renderSidebar();
    await waitFor(() => expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBe(true));
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'bots.list.showCollapsedTeammateAvatars' }));
    expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBe(false);

    secondView.rerender(<TeammatesSection />);
    expect(readCollapsedTeammateAvatarsPreference('fixture-owner')).toBe(false);
    void view;
  });

  it('does not leak auto-enable across account switches when previous owner pins or pending loads are present', async () => {
    mocks.dataOwnerId = 'owner-a';
    setDataOwnerGeneration('owner-a', 1);
    mocks.profiles = [bot({ id: 'pinned-a', name: 'Owner A Pin', pinnedAt: 100 })];
    const view = await renderSidebar();
    await waitFor(() => expect(readCollapsedTeammateAvatarsPreference('owner-a')).toBe(true));

    mocks.dataOwnerId = 'owner-b';
    view.rerender(<TeammatesSection />);
    expect(readCollapsedTeammateAvatarsPreference('owner-b')).toBeNull();

    mocks.profilesLoaded = false;
    act(() => {
      setDataOwnerGeneration('owner-b', 2);
    });
    view.rerender(<TeammatesSection />);
    expect(readCollapsedTeammateAvatarsPreference('owner-b')).toBeNull();

    mocks.profiles = [bot({ id: 'unpinned-b', name: 'Owner B Bot' })];
    mocks.profilesLoaded = true;
    view.rerender(<TeammatesSection />);
    expect(readCollapsedTeammateAvatarsPreference('owner-b')).toBeNull();
  });

  it('renders clean avatars without pin stickers, exposes pinned state/label, and shows divider only for mixed pins in a single-row strip', async () => {
    mocks.profiles = [
      bot({ id: 'p1', name: '日程助手', pinnedAt: 200, lastMessageAt: 10 }),
      bot({ id: 'u1', name: '写作伙伴', lastMessageAt: 50 }),
    ];
    writeTeammatesSectionCollapsed('fixture-owner', true);
    const view = await renderSidebar();
    await waitFor(() => expect(readCollapsedTeammateAvatars('fixture-owner')).toBe(true));

    const pinnedButton = screen.getByRole('button', { name: '日程助手 · bots.list.pinned' });
    const unpinnedButton = screen.getByRole('button', { name: '写作伙伴' });
    expect(pinnedButton.getAttribute('data-teammate-pinned')).toBe('true');
    expect(pinnedButton.querySelector('svg.lucide-pin')).toBeNull();
    expect(unpinnedButton.hasAttribute('data-teammate-pinned')).toBe(false);
    expect(view.container.querySelectorAll('[data-teammate-pin-divider]')).toHaveLength(1);

    mocks.profiles = [
      bot({ id: 'p1', name: '日程助手', pinnedAt: 200 }),
      bot({ id: 'p2', name: '写作伙伴', pinnedAt: 100 }),
    ];
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelectorAll('button[data-teammate-pinned]')).toHaveLength(2);
    expect(view.container.querySelectorAll('[data-teammate-pin-divider]')).toHaveLength(0);

    mocks.profiles = [
      bot({ id: 'u1', name: '日程助手' }),
      bot({ id: 'u2', name: '写作伙伴' }),
    ];
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelectorAll('button[data-teammate-pinned]')).toHaveLength(0);
    expect(view.container.querySelectorAll('[data-teammate-pin-divider]')).toHaveLength(0);

    mocks.profiles = [
      bot({ id: 'p1', name: '日程助手', pinnedAt: 200 }),
      bot({ id: 'u1', name: '写作伙伴' }),
    ];
    mocks.unread = { p1: 1, u1: 1 };
    writeTeammatesViewMode('fixture-owner', 'icons');
    cleanup();
    const iconsCollapsed = await renderSidebar();
    expect(iconsCollapsed.container.querySelectorAll('button[data-teammate-pinned]')).toHaveLength(1);
    expect(iconsCollapsed.container.querySelectorAll('[data-teammate-pin-divider]')).toHaveLength(0);
  });

  it('accounts for pin divider width when computing strip overflow capacity to avoid clipping', async () => {
    await withMeasuredWidth(216, async () => {
      mocks.profiles = Array.from({ length: 5 }, (_, index) => bot({
        id: `mate-${index}`,
        name: `Mate ${index}`,
        lastMessageAt: 500 - index,
      }));
      writeTeammatesViewMode('fixture-owner', 'icons');
      const view = await renderSidebar();
      expect(screen.queryByRole('button', { name: /bots\.list\.sectionExpand/ })).toBeNull();
      expect(view.container.querySelectorAll('[data-teammate-pin-divider]')).toHaveLength(0);

      mocks.profiles = Array.from({ length: 5 }, (_, index) => bot({
        id: `mate-${index}`,
        name: `Mate ${index}`,
        pinnedAt: index < 2 ? 200 - index : null,
        lastMessageAt: 500 - index,
      }));
      view.rerender(<TeammatesSection />);
      expect(screen.getByRole('button', { name: 'bots.list.sectionExpand · +2' })).toBeTruthy();
      expect(view.container.querySelectorAll('button[data-teammate-pinned]')).toHaveLength(2);
      expect(view.container.querySelectorAll('[data-teammate-pin-divider]')).toHaveLength(1);

      mocks.profiles = Array.from({ length: 5 }, (_, index) => bot({
        id: `mate-${index}`,
        name: `Mate ${index}`,
        pinnedAt: index < 3 ? 300 - index : null,
        lastMessageAt: 500 - index,
      }));
      view.rerender(<TeammatesSection />);
      expect(screen.getByRole('button', { name: 'bots.list.sectionExpand · +2' })).toBeTruthy();
      expect(view.container.querySelectorAll('button[data-teammate-pinned]')).toHaveLength(3);
      expect(view.container.querySelectorAll('[data-teammate-pin-divider]')).toHaveLength(0);
    });
  });

  it('opens the local companion context menu from the horizontal avatar strip and supports pinning/unpinning', async () => {
    mocks.profiles = [
      bot({ id: 'local-1', name: '日程助手', pinnedAt: 100 }),
      bot({ id: 'local-2', name: '写作伙伴' }),
    ];
    writeTeammatesSectionCollapsed('fixture-owner', true);
    await renderSidebar();
    await waitFor(() => expect(readCollapsedTeammateAvatars('fixture-owner')).toBe(true));

    const pinnedAvatar = screen.getByRole('button', { name: '日程助手 · bots.list.pinned' });
    expect(pinnedAvatar.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.contextMenu(pinnedAvatar);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.unpin' }));
    expect(mocks.setBotPinned).toHaveBeenCalledWith('local-1', false);

    const unpinnedAvatar = screen.getByRole('button', { name: '写作伙伴' });
    fireEvent.keyDown(unpinnedAvatar, { key: 'ContextMenu' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));
    expect(mocks.setBotPinned).toHaveBeenCalledWith('local-2', true);

    cleanup();
    mocks.profiles = [bot({ id: 'cindy-default', name: 'Cindy', templateId: 'cindy' })];
    mocks.remoteBots = [{
      id: 'cindy-default', deviceId: 'mini', deviceName: 'Mini', name: 'Cindy', templateId: 'cindy',
      avatar: '🧭', avatarColor: 'violet', description: '', preview: '', sessionId: null,
      online: true, activityAt: 1, pinned: false,
    }];
    writeTeammatesViewMode('fixture-owner', 'icons');
    writeTeammatesSectionCollapsed('fixture-owner', false);
    await renderSidebar();
    const cindyAvatar = screen.getByRole('button', { name: 'Cindy' });
    fireEvent.contextMenu(cindyAvatar);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));
    expect(mocks.setBotPinned).toHaveBeenCalledWith('cindy-default', true);
  });

  it('syncs collapsed avatars preference across windows via storage events', async () => {
    mocks.profiles = [
      bot({ id: 'mate-1', name: '日程助手' }),
      bot({ id: 'mate-2', name: '写作伙伴' }),
    ];
    writeTeammatesSectionCollapsed('fixture-owner', true);
    await renderSidebar();
    expect(screen.queryByRole('button', { name: '日程助手' })).toBeNull();

    act(() => {
      writeCollapsedTeammateAvatars('other-owner', true);
      window.dispatchEvent(new StorageEvent('storage', { key: 'sidebar.teammatesCollapsedAvatars.v1.owner.other-owner' }));
    });
    expect(screen.queryByRole('button', { name: '日程助手' })).toBeNull();

    act(() => {
      writeCollapsedTeammateAvatars('fixture-owner', true);
      window.dispatchEvent(new StorageEvent('storage', { key: 'sidebar.teammatesCollapsedAvatars.v1.owner.fixture-owner' }));
    });
    expect(screen.getByRole('button', { name: '日程助手' })).toBeTruthy();

    act(() => {
      writeCollapsedTeammateAvatars('fixture-owner', false);
      window.dispatchEvent(new StorageEvent('storage', { key: 'sidebar.teammatesCollapsedAvatars.v1.owner.fixture-owner' }));
    });
    expect(screen.queryByRole('button', { name: '日程助手' })).toBeNull();
  });
});

describe('teammate list drop', () => {
  const names = () => Array.from(document.querySelectorAll('[data-teammate-order]'), el => JSON.parse(el.getAttribute('data-teammate-order')!)[2]);
  const drag = (from: string, to: string, y = 75, route = '/bots/' + from) => {
    const source = screen.getByText(from).closest('[data-teammate-order]')!
      .querySelector<HTMLElement>('[data-split-group-drag-source]')!;
    const target = screen.getByText(to).closest<HTMLElement>('[data-teammate-order]')!;
    const transfer = { setData: vi.fn(), dropEffect: 'none' };
    const send = (node: HTMLElement, type: string, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
      Object.defineProperty(event, 'dataTransfer', { value: transfer });
      fireEvent(node, event);
    };
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 40, 220, 40));
    send(source, 'dragstart', 20);
    expect(transfer.setData).toHaveBeenCalledWith('application/x-cindy-session-id', route);
    return {
      end: () => send(source, 'dragend', y),
      drop: () => { send(target, 'dragover', y); send(target, 'drop', y); send(source, 'dragend', y); },
    };
  };
  const setup = () => {
    mocks.profiles = ['A', 'B', 'C'].map((id, i) => bot({ id, name: id, lastMessageAt: 30 - i }));
  };

  it('freezes on drag, persists across reload, isolates accounts and resets to latest activity', async () => {
    setup();
    const view = await renderSidebar();
    const gesture = drag('A', 'B');
    mocks.profiles = [...mocks.profiles.slice(0, 2), bot({ id: 'C', name: 'C', lastMessageAt: 100 })];
    view.rerender(<TeammatesSection />);
    expect(names()).toEqual(['A', 'B', 'C']);
    gesture.drop();
    expect(names()).toEqual(['B', 'A', 'C']);
    cleanup();
    const next = await renderSidebar();
    expect(names()).toEqual(['B', 'A', 'C']);
    mocks.dataOwnerId = 'other';
    setDataOwnerGeneration('other', 2);
    next.rerender(<TeammatesSection />);
    expect(names()).toEqual(['C', 'A', 'B']);
    mocks.dataOwnerId = 'fixture-owner';
    setDataOwnerGeneration('fixture-owner', 3);
    next.rerender(<TeammatesSection />);
    expect(names()).toEqual(['B', 'A', 'C']);
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.restoreAutoOrder' }));
    expect(names()).toEqual(['C', 'A', 'B']);
    cleanup();
    await renderSidebar();
    expect(names()).toEqual(['C', 'A', 'B']);
  });

  it('keeps local, remote and group identities distinct when a device reconnects', async () => {
    mocks.profiles = [bot({ id: 'A', name: 'A', lastMessageAt: 30 })];
    const remote = {
      id: 'A', deviceId: 'mini', deviceName: 'Mini', name: 'Remote Mate',
      avatar: '', avatarColor: 'violet', description: '', preview: '', sessionId: null,
      online: true, activityAt: 10,
    };
    mocks.remoteBots = [remote];
    const spy = vi.spyOn(botGroupStore, 'useBotGroupList').mockReturnValue({
      groups: [{
        id: 'A', name: 'Group Mate', replyMode: 'all', speakingMode: 'auto', members: [],
        speakingBotIds: [], organizerBotId: 'm1', projectDir: null, lastMessage: null,
        planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 50,
      }],
      loaded: true,
    });
    try {
      const view = await renderSidebar();
      const keys = () => Array.from(view.container.querySelectorAll('[data-teammate-order]'),
        el => JSON.parse(el.getAttribute('data-teammate-order')!));
      drag('Group Mate', 'A', 75, '/bots/groups/A').drop();
      drag('Remote Mate', 'A', 45, '/bots/remote/mini/A').drop();
      expect(keys()).toEqual([['bot', 'mini', 'A'], ['bot', null, 'A'], ['group', 'A']]);
      mocks.remoteBots = [];
      view.rerender(<TeammatesSection />);
      expect(keys()).toEqual([['bot', null, 'A'], ['group', 'A']]);
      mocks.remoteBots = [remote];
      view.rerender(<TeammatesSection />);
      expect(keys()).toEqual([['bot', 'mini', 'A'], ['bot', null, 'A'], ['group', 'A']]);
    } finally {
      spy.mockRestore();
    }
  });

  const cloudHome = (homeDeviceId: string) => {
    mocks.cloud = {
      enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [],
      actors: [{ id: 'actor-a', externalId: 'A', name: 'A', avatar: null, homeDeviceId }],
    };
  };
  const order = () => Array.from(document.querySelectorAll('[data-teammate-order]'),
    el => JSON.parse(el.getAttribute('data-teammate-order')!));

  const savedOrder = () => JSON.parse(localStorage.getItem(
    Object.keys(localStorage).find(key => key.startsWith('sidebar.teammateOrder'))!,
  )!);

  it.each([true, false])('promotes only a freshly arranged local key when cloud identity arrives (pinned=%s)', async pinned => {
    mocks.profiles = ['A', 'B', 'C'].map((id, i) => bot({ id, name: id, lastMessageAt: 30 - i, pinnedAt: pinned ? 30 - i : null }));
    const view = await renderSidebar();
    drag('A', 'B').drop();
    expect(names()).toEqual(['B', 'A', 'C']);
    cloudHome('desk');
    view.rerender(<TeammatesSection />);
    const expected = [['bot', null, 'B'], ['actor', 'actor-a'], ['bot', null, 'C']];
    expect(order()).toEqual(expected);
    expect(savedOrder()[pinned ? 'pinned' : 'regular']).toEqual(expected.map(key => JSON.stringify(key)));
    mocks.cloud = { ...mocks.cloud, actors: [] };
    view.rerender(<TeammatesSection />);
    drag('A', 'B', 45).drop();
    cloudHome('desk');
    view.rerender(<TeammatesSection />);
    expect(order()).toEqual(expected);
    expect(savedOrder()[pinned ? 'pinned' : 'regular']).toEqual(expected.map(key => JSON.stringify(key)));
  });

  it('promotes the matching remote device key when the actor arrives after dragging', async () => {
    setup();
    mocks.profiles = mocks.profiles.slice(1);
    mocks.remoteBots = [{
      id: 'A', deviceId: 'mini', deviceName: 'Mini', name: 'Remote Alpha', pinned: false,
      avatar: '', avatarColor: 'violet', description: '', preview: '', sessionId: null,
      online: true, activityAt: 40,
    }];
    const view = await renderSidebar();
    drag('Remote Alpha', 'B', 75, '/bots/remote/mini/A').drop();
    cloudHome('mini');
    view.rerender(<TeammatesSection />);
    expect(order()).toEqual([['bot', null, 'B'], ['actor', 'actor-a'], ['bot', null, 'C']]);
  });

  it.each(['other device', 'changed local device', 'generation', 'other account', 'ambiguous'])('does not infer a temporary identity from %s', async scenario => {
    setup();
    if (scenario === 'changed local device') mocks.cloud.selfDeviceId = 'old-desk';
    const view = await renderSidebar();
    drag('A', 'B').drop();
    cloudHome(scenario === 'other device' ? 'mini' : 'desk');
    if (scenario === 'generation') setDataOwnerGeneration('fixture-owner', 2);
    if (scenario === 'other account') {
      mocks.dataOwnerId = 'second';
      setDataOwnerGeneration('second', 2);
    }
    if (scenario === 'ambiguous') mocks.cloud.actors.push({ ...mocks.cloud.actors[0], id: 'unrelated' });
    view.rerender(<TeammatesSection />);
    if (scenario === 'ambiguous') expect(order()[1]).toEqual(['bot', null, 'A']);
    else if (scenario === 'other account') expect(order()[0]).toEqual(['actor', 'actor-a']);
    else expect(order()[2]).toEqual(['actor', 'actor-a']);
    expect(savedOrder().regular).toContain(JSON.stringify(['bot', null, 'A']));
  });

  it('keeps a cloud actor in place across local and remote home changes', async () => {
    setup();
    cloudHome('desk');
    const view = await renderSidebar();
    drag('A', 'B').drop();
    for (const device of ['mini', 'laptop', 'desk']) {
      cloudHome(device);
      view.rerender(<TeammatesSection />);
      expect(order()).toEqual([['bot', null, 'B'], ['actor', 'actor-a'], ['bot', null, 'C']]);
    }
  });

  it('preserves pin rank through missing remote metadata but honors an explicit unpin', async () => {
    cloudHome('mini');
    mocks.profiles = [bot({ id: 'B', name: 'B', pinnedAt: 20 }), bot({ id: 'C', name: 'C', pinnedAt: 10 })];
    const remote = {
      id: 'A', deviceId: 'mini', deviceName: 'Mini', name: 'Remote Alpha', pinned: true, pinnedAt: 30,
      avatar: '', avatarColor: 'violet', description: '', preview: '', sessionId: null,
      online: true, activityAt: 10,
    };
    mocks.remoteBots = [remote];
    const view = await renderSidebar();
    drag('B', 'Remote Alpha', 45).drop();
    const expected = [['bot', null, 'B'], ['actor', 'actor-a'], ['bot', null, 'C']];
    expect(order()).toEqual(expected);
    mocks.remoteBots = [];
    view.rerender(<TeammatesSection />);
    expect(order()).toEqual(expected);
    cleanup();
    mocks.remoteBots = [remote];
    const next = await renderSidebar();
    expect(order()).toEqual(expected);
    mocks.remoteBots = [{ ...remote, pinned: false, pinnedAt: null }];
    next.rerender(<TeammatesSection />);
    expect(order()).toEqual([expected[0], expected[2], expected[1]]);
  });

  it('cancels a pending drop when the account generation changes', async () => {
    setup();
    await renderSidebar();
    const gesture = drag('A', 'B');
    setDataOwnerGeneration('fixture-owner', 2);
    gesture.drop();
    expect(names()).toEqual(['A', 'B', 'C']);
    expect(Object.keys(localStorage).some(key => key.startsWith('sidebar.teammateOrder'))).toBe(false);
  });

  it('does not enter manual mode on cancel, outside drop, same position, tiny motion or crossed pins', async () => {
    setup();
    mocks.profiles.unshift(bot({ id: 'P', name: 'P', pinnedAt: 123 }));
    await renderSidebar();
    drag('A', 'B').end();
    drag('A', 'B', 42).drop();
    drag('A', 'B', 22).drop();
    drag('A', 'A').drop();
    drag('A', 'P').drop();
    expect(names()).toEqual(['P', 'A', 'B', 'C']);
    expect(Object.keys(localStorage).some(key => key.startsWith('sidebar.teammateOrder'))).toBe(false);
    expect(mocks.setBotPinned).not.toHaveBeenCalled();
  });
});
