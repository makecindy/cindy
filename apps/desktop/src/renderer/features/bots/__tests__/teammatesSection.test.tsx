// @vitest-environment jsdom
import { useBotUnreadSync } from '../useBotUnreadSync';

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    subscribeAll: () => () => {},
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
  navigate: vi.fn(),
  ensureInitialMessages: vi.fn(),
  observeSession: vi.fn(),
  profiles: [] as unknown[],
  running: new Map<string, { isRunning: boolean }>(),
  remoteBots: [] as import('../remoteBotRoster').RemoteBot[],
  devices: [] as Array<{ deviceId: string; name: string; isSelf: boolean }>,
  health: new Map<string, string>(),
  unread: {} as Record<string, number>,
  groupMessages: new Map<string, unknown[]>(),
  params: {} as { botId?: string; deviceId?: string },
  pathname: null as string | null,
  refreshBotProfiles: vi.fn(),
  setBotHidden: vi.fn(async () => undefined),
  setBotPinned: vi.fn(async () => undefined),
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

vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => mocks.remoteBots, useRemoteCindyIds: () => new Set<string>() }));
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
    : mocks.params.botId ? `/bots/${mocks.params.botId}` : '/bots'), search: '', hash: '' }),
}));
vi.mock('../botStore', async importOriginal => {
  const actual = await importOriginal<typeof import('../botStore')>();
  return ({
  ...actual,
  getBotProfiles: () => mocks.realStore ? actual.getBotProfiles() : mocks.profiles,
  useBotProfiles: () => mocks.realStore ? actual.useBotProfiles() : mocks.profiles,
  useBotProfilesLoadState: () => mocks.realStore ? actual.useBotProfilesLoadState() : 'ready',
  hasLoadedBotProfiles: () => mocks.realStore ? actual.hasLoadedBotProfiles() : true,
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
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { LIVE_BLACK_CAT_AVATAR } from '../botAvatarIdentity';
import * as sidebarVisibility from '../companionSidebarVisibility';
import * as workspaceData from '../useBotWorkspaceData';
import { TeammatesSection, localCompanionAvatarProps } from '../TeammatesSection';
import { botListSubtitleText } from '../botListDisplay';
import { BotModelSelectionRequiredError } from '../botStore';
import { BotConnectionStatus } from '../BotConnectionStatus';
import { parseRemoteBots } from '../remoteBotRoster';
import { markBotRead, resetBotReadStateForTests } from '../botReadState';
import { readCollapsedTeammateAvatars, readHiddenRemoteBotKeys, writeCollapsedTeammateAvatars, writeHiddenRemoteBotKeys, readTeammatesViewMode, readTeammatesSectionCollapsed, writeTeammatesSectionCollapsed, writeTeammatesViewMode } from '../teammatesSectionPrefs';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { sessionsStore } from '@/lib/sessionsStore';

interface BotFixture {
  id: string;
  name: string;
  description?: string;
  lastMessagePreview?: string | null;
  lastMessageAt?: number | null;
  hiddenAt?: number | null;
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

let messageListeners: Array<(payload: unknown) => void> = [];

async function renderSidebar(props?: Parameters<typeof TeammatesSection>[0]) {
  const view = render(<TeammatesSection {...props} />);
  await waitFor(() => expect(view.container.querySelector('button')).not.toBeNull());
  return view;
}

beforeEach(() => {
  mocks.realStore = false;
  messageListeners = [];
  window.localStorage.clear();
  resetBotReadStateForTests();
  mocks.dataOwnerId = 'fixture-owner';
  setDataOwnerGeneration('fixture-owner', 1);
  mocks.navigate.mockReset();
  mocks.ensureInitialMessages.mockReset();
  mocks.observeSession.mockReset();
  mocks.refreshBotProfiles.mockReset();
  mocks.setBotHidden.mockReset();
  mocks.setBotPinned.mockReset();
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
  mocks.pathname = null;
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
  vi.useRealTimers();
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

  it('keeps a read merged Cindy row visible while a completed remote chat has a pending choice', async () => {
    mocks.profiles = [{ ...bot({ id: 'cindy-default', name: 'Cindy' }), lastMessageRole: 'assistant' }];
    const updateRemote = (hasPendingChoice: boolean) => {
      mocks.remoteBots = [remote('desk', 'Studio', {
        lastReplyAt: 100, readAt: 100, teammateActivity: { phase: 'completed' }, hasPendingChoice,
      })];
    };
    writeTeammatesViewMode('fixture-owner', 'list');
    writeCollapsedTeammateAvatars('fixture-owner', false);
    writeTeammatesSectionCollapsed('fixture-owner', true);
    mocks.pathname = '/cc-agent';
    updateRemote(false);
    const view = await renderSidebar();
    expect(screen.queryByTestId('cindy-device-row')).toBeNull();

    updateRemote(true);
    view.rerender(<TeammatesSection />);
    const row = screen.getByTestId('cindy-device-row');
    expect(row.querySelector('[data-teammate-status="awaiting"]')).not.toBeNull();
    expect(row.querySelector('[data-teammate-status="done"], [data-teammate-status="unread"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'bots.list.sectionExpand' }).getAttribute('aria-expanded')).toBe('false');

    updateRemote(false);
    view.rerender(<TeammatesSection />);
    expect(screen.queryByTestId('cindy-device-row')).toBeNull();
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
      const action = screen.getByRole('button', { name: 'bots.avatarStatus.awaiting · Child' });
      const childButton = { name: 'Child' };
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByTestId('bot-nested-task-row')).toBeNull();
      fireEvent.click(action);
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/child'));
      expect(toggle.getAttribute('aria-expanded')).toBe('false');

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

  it('uses the task device\'s Cindy responsibility in every view of a fully collapsed merged row', async () => {
    const task = {
      id: 'merged-cindy-remote-error', title: 'Remote Cindy task error', status: 'active',
      createdAt: new Date().toISOString(), deviceLinkDeviceId: 'desk', deviceLinkConnectionStatus: 'connected',
      createdBySession: { kind: 'session', botId: 'desk-cindy', sessionId: 'desk-chat', deviceId: 'desk' },
    } as Session;
    const summary = workspaceData.classifyBotWorkspaceTasks([task], new Set(), new Map(), new Map(), () => ({
      sessionId: task.id, phase: 'error', compactDetail: '', attention: true,
    }));
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['cindy-devices', summary]]));
    const pinOrigin = vi.spyOn(remoteProjectsStore, 'pinSessionOrigin');
    const remoteCindy = (deviceId: string, id: string, relations: string[]) => {
      const [projection] = parseRemoteBots({ collectionId: 'teammates', items: [{
        ref: { collectionId: 'teammates', kind: 'bot', id },
        display: { title: 'Cindy', lastReplyAt: 100, lastReadAt: 100, teammateActivity: { phase: 'completed' } },
        links: [
          { rel: 'conversation', target: { kind: 'session', sessionId: `${deviceId}-chat` } },
          ...relations.map(rel => ({ rel, target: { kind: 'session', sessionId: task.id } })),
        ],
      }] }, deviceId, deviceId === 'desk' ? 'Studio' : 'MacBook');
      return { ...projection!, templateId: 'cindy', readAt: 100 };
    };
    const project = (...relations: string[]) => {
      mocks.remoteBots = [
        remoteCindy('desk', 'desk-cindy', relations),
        remoteCindy('desk', 'another-cindy', ['released']),
        remoteCindy('laptop', 'desk-cindy', ['following']),
      ];
    };
    mocks.profiles = [{ ...bot({ id: 'cindy-default', name: 'Cindy' }), lastMessageRole: 'assistant' }];
    writeTeammatesViewMode('fixture-owner', 'list');
    writeCollapsedTeammateAvatars('fixture-owner', false);
    writeTeammatesSectionCollapsed('fixture-owner', true);
    project('following');
    try {
      const view = await renderSidebar();
      const action = { name: 'bots.avatarStatus.error · Remote Cindy task error' };
      const selectChat = (deviceId?: string) => {
        mocks.params = { botId: deviceId ? 'desk-cindy' : 'cindy-default', deviceId };
        mocks.pathname = null;
        view.rerender(<TeammatesSection />);
        expect(screen.getByTestId('cindy-device-row')
          .querySelector('[aria-current="page"]')?.getAttribute('aria-label'))
          .toBe(deviceId ? 'Cindy · Studio' : 'Cindy · bots.devicePicker.local');
      };
      const leaveChat = () => {
        mocks.params = {};
        mocks.pathname = '/cc-agent';
        view.rerender(<TeammatesSection />);
      };

      for (const deviceId of [undefined, 'desk']) {
        selectChat(deviceId);
        expect(screen.queryByRole('button', action)).toBeNull();
        leaveChat();
        expect(screen.queryByTestId('cindy-device-row')).toBeNull();
      }

      project('following', 'released');
      for (const deviceId of [undefined, 'desk']) {
        selectChat(deviceId);
        mocks.navigate.mockClear();
        pinOrigin.mockClear();
        fireEvent.click(screen.getByRole('button', action));
        await waitFor(() => expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/merged-cindy-remote-error'));
        expect(pinOrigin).toHaveBeenCalledExactlyOnceWith('desk', task.id);
        leaveChat();
        expect(screen.getByRole('button', action)).toBeDefined();
        expect(screen.getByTestId('bot-nested-toggle').getAttribute('aria-expanded')).toBe('false');
      }

      project('following');
      view.rerender(<TeammatesSection />);
      expect(screen.queryByTestId('cindy-device-row')).toBeNull();
    } finally {
      tasks.mockRestore();
      pinOrigin.mockRestore();
    }
  });

  it.each(['done', 'error'] as const)('keeps a legacy remote %s with its partner beyond the following links', async phase => {
    const task = {
      id: 'legacy-remote-task-201', title: 'Legacy remote task', status: 'active',
      createdAt: new Date().toISOString(), deviceLinkDeviceId: 'desk', deviceLinkConnectionStatus: 'connected',
    } as Session;
    const summary = workspaceData.classifyBotWorkspaceTasks([task], new Set(), new Map(), new Map(), () => ({
      sessionId: task.id, phase: phase === 'done' ? 'completed' : 'error', compactDetail: '', attention: true,
    }));
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['cindy-devices', summary]]));
    const followingSessionIds = Array.from({ length: 200 }, (_, index) => `remote-task-${index + 1}`);
    const project = (responsibility: 'delegated' | 'released' | 'unknown') => {
      mocks.remoteBots = [
        remote('desk', 'Studio', {
          templateId: 'cindy', lastReplyAt: 100, readAt: 100, followingSessionIds,
          delegatedSessionIds: responsibility === 'unknown' ? [] : [...followingSessionIds, task.id],
          releasedSessionIds: responsibility === 'released' ? [task.id] : undefined,
        }),
        remote('laptop', 'MacBook', {
          templateId: 'cindy', lastReplyAt: 100, readAt: 100, delegatedSessionIds: [task.id],
        }),
      ];
    };
    mocks.profiles = [{ ...bot({ id: 'cindy-default', name: 'Cindy' }), lastMessageRole: 'assistant' }];
    mocks.pathname = '/cc-agent';
    writeTeammatesViewMode('fixture-owner', 'list');
    writeCollapsedTeammateAvatars('fixture-owner', false);
    writeTeammatesSectionCollapsed('fixture-owner', true);
    const action = { name: `bots.avatarStatus.${phase} · Legacy remote task` };
    try {
      project('unknown');
      const view = await renderSidebar();
      expect(screen.getByRole('button', action)).toBeDefined();

      project('delegated');
      view.rerender(<TeammatesSection />);
      expect(screen.queryByTestId('cindy-device-row')).toBeNull();

      project('released');
      view.rerender(<TeammatesSection />);
      fireEvent.click(screen.getByRole('button', action));
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/legacy-remote-task-201'));
    } finally {
      tasks.mockRestore();
    }
  });

  it('keeps a task created by one remote Cindy and hosted on another device under its creator', async () => {
    const task = {
      id: 'cross-device-cindy-error', title: 'Cross-device Cindy error', status: 'active',
      createdAt: new Date().toISOString(), deviceLinkDeviceId: 'host-device', deviceLinkConnectionStatus: 'connected',
      createdBySession: { kind: 'session', botId: 'sender-cindy', sessionId: 'sender-chat', deviceId: 'sender-device' },
    } as Session;
    const summary = workspaceData.classifyBotWorkspaceTasks([task], new Set(), new Map(), new Map(), () => ({
      sessionId: task.id, phase: 'error', compactDetail: '', attention: true,
    }));
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['cindy-devices', summary]]));
    mocks.remoteBots = [
      remote('sender-device', 'Computer A', {
        id: 'sender-cindy', templateId: 'cindy', lastReplyAt: 100, readAt: 100,
        releasedSessionIds: [task.id],
      }),
      remote('host-device', 'Computer B', {
        id: 'host-cindy', templateId: 'cindy', lastReplyAt: 100, readAt: 100,
      }),
    ];
    writeTeammatesViewMode('fixture-owner', 'list');
    writeCollapsedTeammateAvatars('fixture-owner', false);
    writeTeammatesSectionCollapsed('fixture-owner', true);
    mocks.params = { deviceId: 'sender-device', botId: 'sender-cindy' };
    try {
      const view = await renderSidebar();
      expect(screen.getByRole('button', { name: 'Cindy · Computer A' }).getAttribute('aria-current')).toBe('page');
      expect(screen.queryByRole('button', { name: /Cross-device Cindy error/ })).toBeNull();

      mocks.params = {};
      mocks.pathname = '/cc-agent';
      view.rerender(<TeammatesSection />);
      expect(screen.queryByTestId('cindy-device-row')).toBeNull();

      mocks.params = { deviceId: 'host-device', botId: 'host-cindy' };
      mocks.pathname = null;
      view.rerender(<TeammatesSection />);
      expect(screen.getByRole('button', { name: 'Cindy · Computer B' }).getAttribute('aria-current')).toBe('page');
      expect(screen.queryByRole('button', { name: /Cross-device Cindy error/ })).toBeNull();
    } finally {
      tasks.mockRestore();
    }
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
    fireEvent.click(screen.getByRole('menuitem', { name: 'bots.list.viewIcons' }));
    expect(readTeammatesViewMode('fixture-owner')).toBe('icons');
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Idle' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Unread ·/ })).toBeTruthy();
    openViewMenu();
    expect(screen.queryByRole('menuitemcheckbox', { name: 'bots.list.showCollapsedTeammateAvatars' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.viewStyleListWide' }));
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

  it.each([false, true])('folds avatar overflow into +N and opens the full list (collapsed avatars: %s)', async collapsedAvatars => {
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
      expect(readTeammatesViewMode('fixture-owner')).toBe('list');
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
      fireEvent.click(screen.getByRole('menuitem', { name: 'bots.list.viewIcons' }));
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

  it('keeps a completed unread reply green after the live snapshot is removed, then clears on read', async () => {
    mocks.profiles = [{ ...bot({ id: 'bot-1', name: 'Writer' }), lastMessageRole: 'assistant' }];
    mocks.unread = { 'bot-1': 1 };
    mocks.islandActivity = new Map([['bot-1-chat', { sessionId: 'bot-1-chat', phase: 'completed' }]]);
    const view = await renderSidebar();
    expect(view.container.querySelector('[data-teammate-status="done"]')).not.toBeNull();
    mocks.islandActivity = new Map();
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelector('[data-teammate-status="done"]')).not.toBeNull();
    mocks.unread = {};
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
  });

  it('shows one green dot for the partner delivery while all three child results stay unread', async () => {
    const parent = 'mate-chat';
    const endedAt = Date.now() - 121_000;
    const at = new Date(endedAt).toISOString();
    const titles = ['first', 'second', 'third'];
    const children = titles.map(id => ({
      id, title: id, status: 'active', createdAt: at, updatedAt: at, userSendAt: at,
      lastTurnEndedAt: endedAt,
      createdBySession: { kind: 'session', botId: 'mate', sessionId: parent },
    }) as Session);
    const completed = new Map(children.map(({ id }) => [id, 'done'] as const));
    const summary = workspaceData.classifyBotWorkspaceTasks(children, new Set(), completed, new Map());
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['local:mate', summary]]));
    try {
      mocks.profiles = [bot({ id: 'mate', name: 'Writer' })];
      const view = await renderSidebar();
      const delivery = () => view.container.querySelectorAll('[data-teammate-status="unread"], [data-teammate-status="done"]');
      expect(delivery()).toHaveLength(0);
      expect(screen.getByTestId('bot-nested-toggle').getAttribute('aria-expanded')).toBe('false');

      mocks.profiles = [{ ...bot({ id: 'mate', name: 'Writer' }), lastMessageRole: 'assistant' }];
      mocks.unread = { mate: 1 };
      view.rerender(<TeammatesSection />);
      expect(delivery()).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: /Writer/ }));
      expect(mocks.navigate).toHaveBeenCalledWith('/bots/mate');

      mocks.unread = {};
      view.rerender(<TeammatesSection />);
      expect(delivery()).toHaveLength(0);
      expect(summary.unreadDoneCount).toBe(3);
      const toggle = screen.getByTestId('bot-nested-toggle');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      for (const title of titles) {
        expect(screen.queryByRole('button', { name: new RegExp(title) })).toBeNull();
      }
      fireEvent.click(toggle);
      expect(screen.getAllByTestId('bot-nested-task-row')).toHaveLength(3);
      for (const title of titles) {
        expect(screen.getByRole('button', { name: new RegExp(title) })).toBeDefined();
      }
      expect(summary.unreadDoneCount).toBe(3);
    } finally {
      tasks.mockRestore();
    }
  });

  it('keeps an independent completed task accessible without adding a green dot', async () => {
    mocks.profiles = [bot({ id: 'mate', name: 'Writer' })];
    const at = new Date().toISOString();
    const task = { id: 'independent', title: 'Independent task', status: 'active', createdAt: at, updatedAt: at } as Session;
    const summary = workspaceData.classifyBotWorkspaceTasks([task], new Set(), new Map([['independent', 'done']]), new Map());
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['local:mate', summary]]));
    try {
      const view = await renderSidebar();
      const result = screen.getByRole('button', { name: 'bots.avatarStatus.done · Independent task' });
      expect(view.container.querySelector('[data-teammate-status="done"]')).toBeNull();
      fireEvent.click(result);
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/independent'));
    } finally {
      tasks.mockRestore();
    }
  });

  it.each(['done', 'error'] as const)('keeps a dispatched task with only progress in the expansion after two minutes (%s)', async attention => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const at = new Date().toISOString();
    mocks.profiles = [bot({ id: 'mate', name: 'Writer' })];
    const task = { id: 'child', title: 'Pending return', status: 'active', createdAt: at, updatedAt: at,
      userSendAt: at, lastTurnEndedAt: Date.now(), createdBySession: { kind: 'session', botId: 'mate', sessionId: 'mate-chat' },
    } as Session;
    const summary = workspaceData.classifyBotWorkspaceTasks([task], new Set(), new Map([['child', attention]]), new Map());
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['local:mate', summary]]));
    mocks.groupMessages.set('mate-chat', [{
      role: 'user', createdAt: at, content: { text: 'Progress update' },
      agentMeta: { origin: { kind: 'session', senderSessionId: 'child' } },
    }]);
    try {
      const view = render(<TeammatesSection />);
      await act(() => vi.advanceTimersByTimeAsync(120_001));
      expect(screen.queryByRole('button', { name: /Pending return/ })).toBeNull();
      expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
      fireEvent.click(screen.getByTestId('bot-nested-toggle'));
      expect(screen.getByRole('button', { name: /Pending return/ })).toBeDefined();
    } finally {
      tasks.mockRestore();
    }
  });

  it('keeps the green dot read across 101 newer messages and reopen, with an unmarked result still accessible', async () => {
    const startedAt = Date.now() - 300_000;
    const at = new Date(startedAt).toISOString();
    const child = { id: 'child', title: 'Delivered task', status: 'active', createdAt: at, updatedAt: at,
      userSendAt: at, lastTurnEndedAt: startedAt + 5_000, createdBySession: { kind: 'session', botId: 'mate', sessionId: 'mate-chat' },
    } as Session;
    const summary = workspaceData.classifyBotWorkspaceTasks([child], new Set(), new Map([['child', 'done']]), new Map());
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['local:mate', summary]]));
    const returnMessage = {
      clientId: 'return', role: 'user', createdAt: new Date(startedAt + 5_000).toISOString(),
      agentMeta: { origin: { kind: 'session', senderSessionId: 'child' } },
    };
    const reply = { clientId: 'summary', role: 'assistant', createdAt: new Date(startedAt + 6_000).toISOString() };
    mocks.groupMessages.set('mate-chat', [returnMessage, reply]);
    const reads = window.electronAPI.localDb.messages;
    mocks.profiles = [{ ...bot({ id: 'mate', name: 'Writer' }), lastMessageRole: 'assistant' }];
    mocks.unread = { mate: 1 };
    try {
      const first = await renderSidebar();
      const greenDots = (container: HTMLElement) => container.querySelectorAll('[data-teammate-status="done"], [data-teammate-status="unread"]');
      expect(greenDots(first.container)).toHaveLength(1);
      mocks.unread = {};
      first.rerender(<TeammatesSection />);
      expect(greenDots(first.container)).toHaveLength(0);
      mocks.groupMessages.set('mate-chat', Array.from({ length: 101 }, (_, index) => ({
        clientId: `later-${index}`, role: 'user', createdAt: new Date(startedAt + 7_000 + index).toISOString(),
      })));
      mocks.profiles = [...mocks.profiles, bot({ id: 'other', name: 'Other', lastMessageAt: Date.now() })];
      first.rerender(<TeammatesSection />);
      expect(screen.queryByRole('button', { name: /Delivered task/ })).toBeNull();
      expect(greenDots(first.container)).toHaveLength(0);
      first.unmount();
      const reopened = await renderSidebar();
      expect(screen.queryByRole('button', { name: /Delivered task/ })).toBeNull();
      expect(greenDots(reopened.container)).toHaveLength(0);
      fireEvent.click(screen.getByTestId('bot-nested-toggle'));
      expect(screen.getByRole('button', { name: /Delivered task/ })).toBeDefined();
      expect(summary.unreadDoneCount).toBe(1);
      expect(reads.list).not.toHaveBeenCalledWith('mate-chat', expect.anything());
    } finally {
      tasks.mockRestore();
    }
  });

  it('keeps a rerun reachable after a late unmarked reply and a stopped main conversation', async () => {
    const startedAt = Date.now() - 300_000;
    const at = new Date(startedAt).toISOString();
    const activeRun = { id: 'child', title: 'Rerun', status: 'active', createdAt: at, updatedAt: at,
      userSendAt: new Date(startedAt + 60_000).toISOString(), lastTurnEndedAt: startedAt + 90_000,
      createdBySession: { kind: 'session', botId: 'mate', sessionId: 'mate-chat' },
    } as Session;
    mocks.profiles = [bot({ id: 'mate', name: 'Writer' })];
    const summary = workspaceData.classifyBotWorkspaceTasks([activeRun], new Set(), new Map([['child', 'done']]), new Map());
    mocks.groupMessages.set('mate-chat', [
      { role: 'user', createdAt: new Date(startedAt + 91_000).toISOString(),
        agentMeta: { origin: { kind: 'session', senderSessionId: 'child' } } },
      { role: 'assistant', createdAt: new Date(startedAt + 92_000).toISOString(), agentMeta: { turnCompleted: false } },
    ]);
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['local:mate', summary]]));
    try {
      const view = await renderSidebar();
      expect(screen.queryByRole('button', { name: /Rerun/ })).toBeNull();
      expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
      fireEvent.click(screen.getByTestId('bot-nested-toggle'));
      expect(screen.getByRole('button', { name: /Rerun/ })).toBeDefined();
    } finally {
      tasks.mockRestore();
    }
  });

  it('waits for a connected task projection before offering an independent remote result', async () => {
    const at = new Date(Date.now() - 300_000).toISOString();
    const child = { id: 'child', title: 'Remote result', status: 'active', createdAt: at, updatedAt: at,
      deviceLinkDeviceId: 'peer',
    } as Session;
    function projected(connection: Session['deviceLinkConnectionStatus']) {
      const summary = workspaceData.classifyBotWorkspaceTasks([{ ...child, deviceLinkConnectionStatus: connection }],
        new Set(), new Map(), new Map(), () => ({
          sessionId: child.id, phase: 'completed', compactDetail: '', attention: true,
        }));
      return new Map([['local:mate', summary]]);
    }
    mocks.profiles = [bot({ id: 'mate', name: 'Writer' })];
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(projected('disconnected'));
    try {
      const view = await renderSidebar();
      expect(screen.queryByRole('button', { name: /Remote result/ })).toBeNull();
      tasks.mockReturnValue(projected('connecting'));
      view.rerender(<TeammatesSection />);
      expect(screen.queryByRole('button', { name: /Remote result/ })).toBeNull();
      tasks.mockReturnValue(projected('connected'));
      view.rerender(<TeammatesSection />);
      expect(screen.getByRole('button', { name: /Remote result/ })).toBeDefined();
      expect(view.container.querySelector('[data-teammate-status="done"]')).toBeNull();
    } finally {
      tasks.mockRestore();
    }
  });

  it('uses the expansion for an older remote task that the partner follows', async () => {
    const at = new Date(Date.now() - 121_000).toISOString();
    const task = {
      id: 'child', title: 'Followed result', status: 'active', createdAt: at, updatedAt: at,
      deviceLinkDeviceId: 'peer', deviceLinkConnectionStatus: 'connected',
    } as Session;
    const summary = workspaceData.classifyBotWorkspaceTasks([task], new Set(), new Map(), new Map(), () => ({
      sessionId: task.id, phase: 'completed', compactDetail: '', attention: true,
    }));
    mocks.remoteBots = [{
      id: 'mate', name: 'Writer', deviceId: 'peer', deviceName: 'Peer',
      avatar: '', avatarColor: '', description: '', preview: '', activityAt: 0,
      sessionId: 'mate-chat', online: true, followingSessionIds: [task.id],
    }];
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['peer:mate', summary]]));
    try {
      await renderSidebar();
      expect(screen.queryByRole('button', { name: /Followed result/ })).toBeNull();
      fireEvent.click(screen.getByTestId('bot-nested-toggle'));
      expect(screen.getByRole('button', { name: /Followed result/ })).toBeDefined();
    } finally {
      tasks.mockRestore();
    }
  });

  it('keeps a legacy linked delegation awaiting approval in the fully collapsed list', async () => {
    const canonical = 'legacy-mate-chat';
    const delegation = 'legacy-bot-delegation';
    const profile = { ...bot({ id: 'legacy-mate', name: 'Legacy partner' }), lastMessageRole: 'assistant',
      sessions: [{ id: canonical, kind: 'chat', role: 'canonical' }, { id: delegation, kind: 'worker', role: 'delegation', status: 'active' }] };
    mocks.profiles = [profile];
    mocks.islandActivity = new Map([
      [canonical, { sessionId: canonical, phase: 'completed' }],
      [delegation, { sessionId: delegation, phase: 'needs-interaction' }],
    ]);
    writeTeammatesViewMode('fixture-owner', 'list');
    writeCollapsedTeammateAvatars('fixture-owner', false);
    writeTeammatesSectionCollapsed('fixture-owner', true);

    const view = await renderSidebar();
    expect(screen.getByRole('button', { name: /Legacy partner/ })).toBeDefined();
    expect(view.container.querySelector('[data-teammate-status="awaiting"]')).not.toBeNull();
    expect(screen.queryByTestId('bot-nested-toggle')).toBeNull();

    mocks.profiles = [{ ...profile,
      sessions: [profile.sessions[0], { ...profile.sessions[1], status: 'archived' }] }];
    view.rerender(<TeammatesSection />);
    expect(screen.queryByRole('button', { name: /Legacy partner/ })).toBeNull();

    mocks.profiles = [profile];
    mocks.islandActivity = new Map([[delegation, { sessionId: delegation, phase: 'completed' }]]);
    view.rerender(<TeammatesSection />);
    expect(screen.queryByRole('button', { name: /Legacy partner/ })).toBeNull();
  });

  it('opens the independent error for an explicitly released remote task in the fully collapsed list', async () => {
    const task = {
      id: 'released-remote-task', title: 'Released task error', status: 'active', createdAt: new Date().toISOString(),
      deviceLinkDeviceId: 'peer', deviceLinkConnectionStatus: 'connected',
      createdBySession: { kind: 'session', botId: 'mate', sessionId: 'mate-chat', deviceId: 'peer' },
    } as Session;
    const roster = (rel?: 'following' | 'released') => parseRemoteBots({
      collectionId: 'teammates', items: [{
        ref: { collectionId: 'teammates', kind: 'bot', id: 'mate' },
        display: { title: 'Remote partner' },
        links: [
          { rel: 'conversation', target: { kind: 'session', sessionId: 'mate-chat' } },
          ...(rel ? [{ rel, target: { kind: 'session', sessionId: task.id } }] : []),
        ],
      }],
    }, 'peer', 'Peer');
    const summary = workspaceData.classifyBotWorkspaceTasks([task], new Set(), new Map(), new Map(), () => ({
      sessionId: task.id, phase: 'error', compactDetail: '', attention: true,
    }));
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(new Map([['peer:mate', summary]]));
    writeTeammatesViewMode('fixture-owner', 'list');
    writeCollapsedTeammateAvatars('fixture-owner', false);
    writeTeammatesSectionCollapsed('fixture-owner', true);
    try {
      mocks.remoteBots = roster('following');
      const view = await renderSidebar();
      expect(screen.queryByRole('button', { name: /Remote partner|Released task error/ })).toBeNull();

      mocks.remoteBots = roster();
      view.rerender(<TeammatesSection />);
      expect(screen.queryByRole('button', { name: /Remote partner|Released task error/ })).toBeNull();

      mocks.remoteBots = roster('released');
      view.rerender(<TeammatesSection />);
      const action = screen.getByRole('button', { name: 'bots.avatarStatus.error · Released task error' });
      expect(screen.getByTestId('bot-nested-toggle').getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(action);
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/released-remote-task'));

      mocks.remoteBots = roster('following');
      view.rerender(<TeammatesSection />);
      expect(screen.queryByRole('button', { name: /Remote partner|Released task error/ })).toBeNull();
    } finally {
      tasks.mockRestore();
    }
  });

  it('keeps an independent error and a dispatched approval accessible alongside a dispatched result', async () => {
    const at = new Date(Date.now() - 300_000).toISOString();
    const createTask = (id: string, title: string) => ({ id, title, status: 'active', createdAt: at, updatedAt: at }) as Session;
    const result = { ...createTask('result', 'Aged result'),
      createdBySession: { kind: 'session', botId: 'mate', sessionId: 'mate-chat' } } as Session;
    const error = createTask('error', 'Independent error');
    const approval = { ...createTask('approval', 'Approval'), createdBySession: result.createdBySession } as Session;
    const results = workspaceData.classifyBotWorkspaceTasks([result], new Set(), new Map([['result', 'done']]), new Map());
    const errors = workspaceData.classifyBotWorkspaceTasks([error], new Set(), new Map([['error', 'error']]), new Map());
    const approvals = workspaceData.classifyBotWorkspaceTasks([approval], new Set(), new Map([['approval', 'awaiting']]), new Map());
    const map = (sidebarTasks: workspaceData.BotWorkspaceTaskItem[]) => new Map([['local:mate', { ...results, sidebarTasks }]]);
    const tasks = vi.spyOn(workspaceData, 'useBotNestedTasksMap').mockReturnValue(map([...results.sidebarTasks, ...errors.sidebarTasks]));
    mocks.profiles = [{ ...bot({ id: 'mate', name: 'Writer' }), lastMessageRole: 'assistant' }];
    mocks.unread = { mate: 1 };
    try {
      const view = await renderSidebar();
      expect(screen.queryByRole('button', { name: /Aged result/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'bots.avatarStatus.error · Independent error' })).toBeDefined();
      expect(view.container.querySelectorAll('[data-teammate-status="done"]')).toHaveLength(1);
      tasks.mockReturnValue(map([...results.sidebarTasks, ...errors.sidebarTasks, ...approvals.sidebarTasks]));
      mocks.unread = {};
      view.rerender(<TeammatesSection />);
      expect(screen.queryByRole('button', { name: /Independent error/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /Aged result/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'bots.avatarStatus.awaiting · Approval' })).toBeDefined();
    } finally {
      tasks.mockRestore();
    }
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
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('bot-nested-task-row')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('bot-nested-task-row').textContent).toContain(task.title);
    expect(screen.getByText(preview)).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await waitFor(() => expect(screen.queryByTestId('bot-nested-task-row')).toBeNull());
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

  it('uses a green unread point without an inverse selection color', async () => {
    mocks.profiles = [bot({ id: 'bot-1', name: 'Busy' })];
    mocks.unread = { 'bot-1': 2 };
    const view = await renderSidebar();
    const point = view.container.querySelector('[data-teammate-status="unread"] > span') as HTMLElement;
    expect(point.style.backgroundColor).toBe('var(--card-status-done)');
    expect(point.closest('[data-teammate-row-status]')).not.toBeNull();
    expect(view.container.querySelector('[data-teammate-status]')?.textContent).toBe('');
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

  it('shows a single unread point for unread Bots regardless of count', async () => {
    mocks.profiles = [
      bot({ id: 'bot-read', name: 'Read', lastMessagePreview: 'Nothing new' }),
      bot({ id: 'bot-unread', name: 'Unread', lastMessagePreview: 'Fresh reply' }),
      bot({ id: 'bot-flooded', name: 'Flooded', lastMessagePreview: 'Many replies' }),
    ];
    mocks.unread = { 'bot-unread': 3, 'bot-flooded': 100 };

    await renderSidebar();

    expect(screen.getAllByLabelText('bots.avatarStatus.unread')).toHaveLength(2);
    expect(screen.queryByText('99+')).toBeNull();
    expect(screen.queryByLabelText('bots.list.unread:{"count":0}')).toBeNull();
    expect(screen.getByText('Nothing new').className).not.toContain('font-medium');
    expect(screen.getByText('Fresh reply').className).not.toContain('font-medium');
    expect(screen.getAllByLabelText('bots.avatarStatus.unread').every(point => point.textContent === '')).toBe(true);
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

  expect(await screen.findByRole('button', { name: 'Quiet Bot · bots.workspace.summaryInProgress:{"count":1}' })).toBeTruthy();
  expect(screen.queryByTestId('bot-icons-active-toggle')).toBeNull();
  expect(screen.queryByText('Build partner release')).toBeNull();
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
