// @vitest-environment jsdom
/**
 * 测试价值(本轮新增伙伴集错误反馈用例)
 * - 生产入口与可观察结果:TeammatesSection 渲染 ErrorNotice;读失败和写失败各有可见重试入口,
 *   点击调用 hook 对应的恢复动作。
 * - Bug／规则依据:docs/dev-rules/engineering-conventions.md §8.2;DESIGN.md §4 Error notices;
 *   PR #11701 写失败回传界面 P2。
 * - 现有覆盖缺口:其它用例只覆盖名册行、拖拽、收起偏好,不覆盖伙伴集持久化失败的可观察反馈。
 * - 最小失败输入:useBuddySets 返回 status=error 或 saveFailed=true,重渲染段落后查找重试入口。
 * - tier:unit(jsdom,真实组件 + hook 替身),纯同步、无真实等待。
 * - 实测耗时:7.54s(单独运行整个既有 78 用例 jsdom 文件,含启动与真实组件装配;
 *   本轮只新增两条断言,未另建重复文件)。
 */
import { useBotUnreadSync } from '../useBotUnreadSync';

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyBuddySets, type BuddySetsState } from '@cindy/maker-shared/buddy-sets';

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
  refreshBotProfiles: vi.fn(),
  setBotHidden: vi.fn(async () => undefined),
  setBotPinned: vi.fn(async () => undefined),
  duplicateBotProfile: vi.fn(async () => ({ id: 'copy' })),
  toastError: vi.fn(),
  logToMain: vi.fn(),
  /** 灵动岛活动镜像:sessionId -> phase。侧栏据此显示「正在输入…」。 */
  islandActivity: new Map<string, { sessionId: string; phase: string; compactDetail?: string }>(),
  cloud: { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] } as import('../../../../shared/companionCloud').CompanionCloudSnapshot,
  buddySets: { version: 1 as const, sets: [] as Array<{ buddySetId: string; name: string; buddyIds: string[]; collapsed?: boolean }> },
  buddySetsStatus: 'ready' as string,
  buddySetsSaveFailed: false,
  updateBuddySets: vi.fn(),
  retryBuddySets: vi.fn(),
  retrySaveBuddySets: vi.fn(),
  cancelBuddySetChange: vi.fn(),
}));
vi.mock('../useBuddySets', () => ({
  useBuddySets: () => [mocks.buddySets, mocks.updateBuddySets, mocks.buddySetsStatus,
    mocks.retryBuddySets, mocks.buddySetsSaveFailed, mocks.retrySaveBuddySets, mocks.cancelBuddySetChange],
}));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => mocks.cloud }));
vi.mock('@/lib/toast', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return { ...actual, toast: { ...actual.toast, error: mocks.toastError } };
});

vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => mocks.remoteBots }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.devices,
}));

vi.mock('@/state/agentIslandActivity', () => ({
  useAgentIslandActivityMap: () => mocks.islandActivity,
}));
// The section must never observe session transitions: the task sidebar is the only
// notification owner (CCAgentSidebarUpper), also on /bots routes.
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
  useLocation: () => ({ pathname: mocks.params.deviceId
    ? `/bots/remote/${mocks.params.deviceId}/${mocks.params.botId}`
    : mocks.params.botId ? `/bots/${mocks.params.botId}` : '/bots', search: '', hash: '' }),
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

import { TeammatesSection } from '../TeammatesSection';
import { botListSubtitleText } from '../botListDisplay';
import { BotModelSelectionRequiredError } from '../botStore';
import { BotConnectionStatus } from '../BotConnectionStatus';
import { markBotRead, resetBotReadStateForTests } from '../botReadState';
import { readCollapsedTeammateAvatars, readHiddenRemoteBotKeys, writeCollapsedTeammateAvatars, writeHiddenRemoteBotKeys, readTeammatesViewMode, readTeammatesSectionCollapsed, writeTeammatesSectionCollapsed, writeTeammatesViewMode } from '../teammatesSectionPrefs';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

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

async function renderSidebar() {
  const view = render(<TeammatesSection />);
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
  mocks.updateBuddySets.mockReset();
  mocks.retryBuddySets.mockReset();
  mocks.retrySaveBuddySets.mockReset();
  mocks.cancelBuddySetChange.mockReset();
  mocks.buddySets = { version: 1, sets: [] };
  mocks.buddySetsStatus = 'ready';
  mocks.buddySetsSaveFailed = false;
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
        },
      },
      logToMain: mocks.logToMain,
    },
  });
});

// Unit regression: dragging the name inside a companion button must carry
// that chat to the split/window receiver without producing a bogus task link.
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
  vi.useRealTimers();
});

describe('one Cindy entry across devices', () => {
  // #8585, unit: two legacy Cindy choices must not absorb the newly reachable
  // same-home cloud recovery row, which is intentionally outside their picker.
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

  // The selected remote Cindy can retain only its running snapshot after refresh.
  // Other-computer coverage does not exercise this current-row fallback (unit).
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
  // PR #8714: after a resource refresh fails, the remote activity snapshot remains
  // running without generation details. The real row must still show work, then
  // restore its message after completion (unit; prior cases only cover merged Cindy).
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

  // Unit: collapsed avatars only belong to list mode. In list mode the opt-in restores
  // read avatars without changing fold or expanded style; in icons mode the option is
  // hidden and collapsing only keeps attention chats even if the list-mode toggle is stored on.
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

    // Switching to icons mode hides the collapsed-avatars option and collapses read avatars normally.
    openViewMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'bots.list.viewIcons' }));
    expect(readTeammatesViewMode('fixture-owner')).toBe('icons');
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Idle' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Unread ·/ })).toBeTruthy();
    openViewMenu();
    expect(screen.queryByRole('menuitemcheckbox', { name: 'bots.list.showCollapsedTeammateAvatars' })).toBeNull();
    // Switching back to list mode restores the saved collapsed-avatars option and behavior.
    fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.viewStyleListWide' }));
    expect(screen.getByRole('button', { name: 'Idle' })).toBeTruthy();

    toggleAvatars(true);
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Idle' })).toBeNull();
    expect(screen.queryByText('Idle')).toBeNull();
    expect(screen.getByText('Unread')).toBeTruthy();
    expect(readCollapsedTeammateAvatars('fixture-owner')).toBe(false);
  });

  // New collapse contract: ordinary chats disappear, unread and pending feedback survive
  // beyond the five-row preview, then disappear when resolved (real component, unit tier).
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

  // Regression: reading the open chat must not remove its navigation target.
  // Existing collapse coverage only checks unselected chats. Unit: clear unread
  // while selected, then switch route; exercise both production presentations.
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
    // Explicitly expand and collapse while still selected: the read row must hide.
    fireEvent.click(header());
    fireEvent.click(header());
    await waitFor(() => expect(reader()).toBeNull());
    // A new unread event restores the row and its read-until-leaving protection.
    mocks.unread = { reader: 1 };
    view.rerender(<TeammatesSection />);
    expect(reader()).not.toBeNull();
    mocks.unread = {};
    view.rerender(<TeammatesSection />);
    expect(reader()).not.toBeNull();
    mocks.params = { botId: 'other' };
    view.rerender(<TeammatesSection />);
    expect(reader()).toBeNull();
    // Leaving a still-pending chat must not hide its request for feedback.
    mocks.params = { botId: 'reader' };
    mocks.islandActivity = new Map([['reader-chat', { sessionId: 'reader-chat', phase: 'needs-interaction' }]]);
    view.rerender(<TeammatesSection />);
    mocks.params = { botId: 'other' };
    view.rerender(<TeammatesSection />);
    expect(reader()).not.toBeNull();
  });

  it.each([false, true])('folds avatar overflow into +N and opens the full list (collapsed avatars: %s)', async collapsedAvatars => {
    const original = globalThis.ResizeObserver;
    // 5 slots: 4 avatars + the +N chip (40px target, 4px gap).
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
      // The open chat keeps a slot even when it sorts past the cut.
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

  // Unit regression: the real section must measure each newly mounted icon row.
  // Existing capacity coverage starts with a mounted row; six read buddies and an
  // initially collapsed section reproduce the missing +N entry after expansion.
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
      // +N replaces the icon row with the list; switching back must measure again.
      fireEvent.click(screen.getByRole('button', { name: 'bots.list.sectionExpand · +2' }));
      fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
      fireEvent.click(screen.getByRole('menuitem', { name: 'bots.list.viewIcons' }));
      expect(screen.getByRole('button', { name: 'bots.list.sectionExpand · +2' })).not.toBeNull();
      // The roster can also become empty and return without changing view mode.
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
    // Routing alone does not acknowledge a reply; the existing read receipt owns clearing.
    expect(screen.getByRole('button', { name: 'PR steward · bots.avatarStatus.unread' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Writer' }).hasAttribute('aria-current')).toBe(false);
  });

  it('keeps a completed unread reply green after the live snapshot is removed, then clears on read', async () => {
    mocks.profiles = [{ ...bot({ id: 'bot-1', name: 'Writer' }), lastMessageRole: 'assistant' }];
    mocks.unread = { 'bot-1': 1 };
    mocks.islandActivity = new Map([['bot-1-chat', { sessionId: 'bot-1-chat', phase: 'completed' }]]);
    const view = await renderSidebar();
    expect(view.container.querySelector('[data-teammate-status="done"]')).not.toBeNull();
    // Idle is represented by no activity entry, not an AgentIslandSessionPhase.
    mocks.islandActivity = new Map();
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelector('[data-teammate-status="done"]')).not.toBeNull();
    mocks.unread = {};
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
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
    // 进行中时不再同时挂上一句说过什么 —— 这一行只回答「TA 现在怎么样」。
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
    // completed 不是 running:同一份镜像里的终态不该继续显示「正在输入…」。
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
    // Search moved to the sidebar-wide search (teammateSearchResults.test); the section
    // keeps hidden teammates out of the list and offers no search box of its own.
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

  // 远程行的第二行曾直接写 `bot.preview || bot.description || t(...)`：空白或零宽字符串是
  // truthy，于是整行渲染成一条空行。下面三例是修复前会渲染空行的最小输入；第四例守住
  // 正常预览不被兑底替换。
  //
  // 测试价值
  // - 生产入口与可观察结果：`TeammatesSection` 的远程行与跨设备 Cindy 行；用户看到的是
  //   「开始对话」而不是一条空行。
  // - Bug 依据：远程行旧写法把空白/零宽当内容（2026-11 用户反馈；同机数据里该伙伴预览
  //   有 140 字，说明不是取数问题）。
  // - 现有覆盖缺口：相邻用例只覆盖本机 profile 的 preview/description，没覆盖远程行的
  //   空白预览、属性缺失与空白描述。
  // - 最小失败输入：远程行 `{ preview: '   ', description: '' }`（修复前整行空白）。
  // - tier：unit（jsdom，真实组件入口）；单文件实测约 7.8s，主体是既有 84 条用例的收集
  //   成本，本次新增 5 条用例执行约 0.3s。
  const remoteRow = (extra: Record<string, unknown> = {}) => ({
    id: 'remote-bot', deviceId: 'studio', deviceName: 'Studio', name: 'Remote steward',
    avatar: '🤖', avatarColor: 'violet', description: '', preview: 'Remote reply',
    activityAt: 1, sessionId: 'remote-session', online: true, ...extra,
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
    // 旧写法 `'preview' in bot ? bot.preview || bot.description || t(...) : ''` 在属性缺失时
    // 直接给空串。RemoteBot 类型上 `preview` 必须有，这里刻意用一条残缺名册行做输入
    // （旧宿主/异常投影），断言这种行也不再渲染空白。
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

  // 降级诊断：第二行空了要能一眼区分「取到空」还是「没渲染」，同时日志里不能出现正文。
  // 生产入口同上是 TeammatesSection；可观察结果是 `teammateRowPreview` 这条日志的形状。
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

  // 同一个伙伴有两个入口：侧栏行与灵动岛。它们对「最后一条是不是伙伴回复」的处理不同，会交替
  // 传真实预览和空预览；只按 (local|remote, botId) 记去重时两边互相覆盖，每帧都把没变的预览
  // 重记一遍（Greptile P2，PR #14135）。远程行同一 id 还可能存在于两台电脑上，deviceId 也要进身份。
  it('logs each distinct preview shape once when the row and the island alternate', () => {
    const logged = () => mocks.logToMain.mock.calls.filter(([, scope, message]) =>
      scope === 'teammateRowPreview' && String(message).includes('dedupe-bot'));
    for (let round = 0; round < 3; round += 1) {
      botListSubtitleText({ id: 'dedupe-bot', lastMessagePreview: 'a reply' }, 'Start chat');
      botListSubtitleText({ id: 'dedupe-bot', lastMessagePreview: null }, 'Start chat');
    }
    expect(logged()).toHaveLength(2);
  });

  // 同一个 id 的伙伴可能在两台电脑上各占一行（远程名册按 deviceId 区分）；两台电脑的预览互不
  // 相干，去重身份不带 deviceId 时两边会互相覆盖。期望每条各记一次，且行内不出现重复。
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

    // 产品裁决 2026-08-18:伙伴列表是聊天列表,不是权限看板。
    // 2026-08-19:BotTrustedBadge 与 bots.trustedBadge.* 已删除,所以改查 ⚠
    // 图标本身 —— 按已不存在的 i18n key 断言等于没有守卫。
    expect(document.querySelector('.lucide-triangle-alert')).toBeNull();
  });

  it('carries no health icon column at all — a chat row answers "any new messages", nothing else', async () => {
    mocks.profiles = [
      bot({ id: 'bot-healthy', name: 'Healthy' }),
      bot({ id: 'bot-attention', name: 'Attention' }),
    ];
    mocks.health.set('bot-attention', 'attention');

    await renderSidebar();

    // 一行右侧同时挂「未读数 + 待办点 + 状态图标」时三处右对齐元素互相抢注意力。
    // 异常态另有出口:待办点(收件箱)与 TA 的设置页「健康与历史」。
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

    // 进设置的入口收敛到对话顶栏;导入下沉到创建面板与「设置 › 伙伴」。
    expect(screen.queryByRole('button', { name: 'bots.settings' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.portability.import' })).toBeNull();

    fireEvent.click(screen.getByText('PR steward'));
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot-1');
  });

  // A healthy main chat skips the /bots/:botId spinner hand-off; the state lets the
  // chat gate hand back to that page if its fresh read disagrees (see botOpenRoute).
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
    // A read Bot carries no badge at all — zero must never render as "0".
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

    // On macOS the context menu can open before the original button is released.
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

  // Regression: roster writes are not optimistic, so a rejected pin / hide used to
  // leave the row unchanged with no feedback (an unhandled rejection).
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

  // Regression: duplicating reads the avatar and waits for the new profile with no
  // progress, and a missing default model rejected silently.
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

    // A second request while the first is in flight must not start another copy.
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
    // Debounced the same way as the message feed: one refresh per burst.
    expect(mocks.refreshBotProfiles).toHaveBeenCalledTimes(1);
  });

  // Regression / unit: the real sync hook must publish the new preview even if
  // an older list read replaces profiles during the 120 ms refresh window.
  // The ordinary message test below never replaced the profile array mid-burst.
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

  // Regression / unit: message + read receipts previously owned separate timers,
  // so one visible update caused two list reads. Internal tool rows need neither.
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

  // Unit regression: final-seal and message events previously used independent
  // refresh paths. The displayed final preview must update once for their burst.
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
      // Owner publication precedes React's render/cleanup during account switches.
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
    // Debounced: a burst of rows from one turn triggers a single refresh.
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

// #9978 / unit: mount the production sidebar with its real store. Existing row
// fixtures replaced the store and could not distinguish a failed read from empty.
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

// #9706 / unit-jsdom: loading must remain visible in all sidebar presentation
// modes. Execute the production store/section and settle the read in finally.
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

describe('buddy-set persistence feedback', () => {
  it('offers an explicit retry when the local record could not be read', async () => {
    mocks.buddySetsStatus = 'error';
    await renderSidebar();
    expect(screen.getByTestId('buddy-sets-read-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('buddy-sets-read-retry'));
    expect(mocks.retryBuddySets).toHaveBeenCalledOnce();
  });

  it('offers an explicit retry when a buddy-set write did not land', async () => {
    mocks.buddySetsSaveFailed = true;
    await renderSidebar();
    expect(screen.getByTestId('buddy-sets-save-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('buddy-sets-save-retry'));
    expect(mocks.retrySaveBuddySets).toHaveBeenCalledOnce();
  });

  it('keeps the name draft open when the local save fails', async () => {
    mocks.updateBuddySets.mockReturnValueOnce(false);
    await renderSidebar();
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /bots\.buddySets\.new/ }));
    const input = await screen.findByRole('textbox', { name: /bots\.buddySets\.nameLabel/ });
    fireEvent.change(input, { target: { value: 'Writers' } });
    fireEvent.click(screen.getByRole('button', { name: /bots\.buddySets\.createAction/ }));
    expect(mocks.updateBuddySets).toHaveBeenCalledOnce();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect((screen.getByRole('textbox', { name: /bots\.buddySets\.nameLabel/ }) as HTMLInputElement).value).toBe('Writers');
  });

  it('keeps one create identity across resubmissions of the same failed draft', async () => {
    mocks.updateBuddySets.mockReturnValue(false);
    await renderSidebar();
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /bots\.buddySets\.new/ }));
    const input = await screen.findByRole('textbox', { name: /bots\.buddySets\.nameLabel/ });
    fireEvent.change(input, { target: { value: 'Writers' } });
    const submit = screen.getByRole('button', { name: /bots\.buddySets\.createAction/ });
    fireEvent.click(submit);
    fireEvent.click(submit);

    const changes = mocks.updateBuddySets.mock.calls.map(([change]) => change as (state: BuddySetsState) => BuddySetsState);
    expect(changes).toHaveLength(2);
    let state: BuddySetsState = emptyBuddySets();
    for (const change of changes) state = change(state);
    expect(state.sets).toHaveLength(1);
    expect(state.sets[0]?.name).toBe('Writers');
  });

  it('preserves the revised name when retrying an edited failed create draft', async () => {
    mocks.updateBuddySets.mockReturnValue(false);
    await renderSidebar();
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /bots\.buddySets\.new/ }));
    const input = await screen.findByRole('textbox', { name: /bots\.buddySets\.nameLabel/ });
    fireEvent.change(input, { target: { value: 'First name' } });
    const submit = screen.getByRole('button', { name: /bots\.buddySets\.createAction/ });
    fireEvent.click(submit);
    fireEvent.change(input, { target: { value: 'Revised name' } });
    fireEvent.click(submit);

    const changes = mocks.updateBuddySets.mock.calls.map(([change]) => change as (state: BuddySetsState) => BuddySetsState);
    expect(changes).toHaveLength(2);
    expect((changes[0] as unknown as { requestId?: string }).requestId).toBeTruthy();
    expect((changes[1] as unknown as { requestId?: string }).requestId).toBe((changes[0] as unknown as { requestId?: string }).requestId);
    // The hook replaces the pending intent for this request, so replay uses the
    // latest name rather than composing both create closures.
    const state = changes[1](emptyBuddySets());
    expect(state.sets).toHaveLength(1);
    expect(state.sets[0]?.name).toBe('Revised name');
  });

  /**
   * 测试价值(本轮新增命名请求重放成功后的重提交用例)
   * - 生产入口与可观察结果:TeammatesSection 的 BuddySetNameDialog 在首次保存失败后保持同一请求;
   *   另一窗口重放建集成功后,用户把名称改成 B 再提交,最终存储记录里的唯一伙伴集名称应为 B。
   * - Bug／规则依据:PR #11701 的 P2 review thread r4755026388;DESIGN.md §4「表单提交失败恢复编辑」契约。
   * - 现有覆盖缺口:已有用例只覆盖 pending 重提交时的 requestId 替换,未覆盖 pending 已被其它窗口重放清空后的路径。
   * - 最小失败输入:A 保存失败 → 记录中出现同名 ID 的集 A → 同一弹窗改为 B 再保存。
   * - tier:unit(jsdom,真实组件 + hook 替身),纯同步、无真实等待。
   * - 实测耗时:沿用本文件既有定向单测,不另开文件。
   */
  it('applies the latest draft name after another window replayed the create', async () => {
    mocks.updateBuddySets.mockReturnValueOnce(false).mockReturnValueOnce(true);
    const view = await renderSidebar();
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /bots\.buddySets\.new/ }));
    const input = await screen.findByRole('textbox', { name: /bots\.buddySets\.nameLabel/ });
    fireEvent.change(input, { target: { value: 'First name' } });
    fireEvent.click(screen.getByRole('button', { name: /bots\.buddySets\.createAction/ }));
    const firstChange = mocks.updateBuddySets.mock.calls[0]![0] as (state: BuddySetsState) => BuddySetsState;
    const replayed: BuddySetsState = firstChange(emptyBuddySets());
    expect(replayed.sets[0]?.name).toBe('First name');

    // A storage event in another window committed the pending create and cleared
    // the hook's pending slot; this window still owns the open draft.
    mocks.buddySets = replayed;
    await act(async () => { view.rerender(<TeammatesSection />); });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect((screen.getByRole('textbox', { name: /bots\.buddySets\.nameLabel/ }) as HTMLInputElement).value).toBe('First name');
    fireEvent.change(screen.getByRole('textbox', { name: /bots\.buddySets\.nameLabel/ }), { target: { value: 'Revised name' } });
    fireEvent.click(screen.getByRole('button', { name: /bots\.buddySets\.createAction/ }));

    const secondChange = mocks.updateBuddySets.mock.calls[1]![0] as (state: BuddySetsState) => BuddySetsState;
    const finalState = secondChange(replayed);
    expect(finalState.sets).toHaveLength(1);
    expect(finalState.sets[0]?.name).toBe('Revised name');
    expect((secondChange as unknown as { requestId?: string }).requestId)
      .toBe((firstChange as unknown as { requestId?: string }).requestId);
  });

  /**
   * 测试价值(本轮新增取消命名表单请求用例)
   * - 生产入口与可观察结果:TeammatesSection 的 BuddySetNameDialog 在保存失败后按 Cancel 或 Esc 关闭时,
   *   以该命名请求的 requestId 调用 useBuddySets 的撤销入口,弹窗关闭且不把已取消意图留待重放。
   * - Bug／规则依据:PR #11701 的 P2 review thread r4756082633;DESIGN.md §4「表单拥有请求」契约。
   * - 现有覆盖缺口:已有用例只覆盖保存失败时保留草稿与同名请求重提交,未覆盖取消/Esc。
   * - 最小失败输入:新建名称保存失败 → 分别点击 Cancel 或按 Esc。
   * - tier:unit(jsdom,真实组件 + hook 替身),纯同步、无真实等待。
   * - 实测耗时:沿用本文件既有定向单测,不另开文件。
   */
  it.each(['cancel', 'escape'] as const)('drops the pending naming intent on %s', async (mode) => {
    mocks.updateBuddySets.mockReturnValue(false);
    await renderSidebar();
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /bots\.buddySets\.new/ }));
    const input = await screen.findByRole('textbox', { name: /bots\.buddySets\.nameLabel/ });
    fireEvent.change(input, { target: { value: 'Writers' } });
    fireEvent.click(screen.getByRole('button', { name: /bots\.buddySets\.createAction/ }));
    const change = mocks.updateBuddySets.mock.calls[0]![0] as unknown as { requestId?: string };
    expect(change.requestId).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();

    if (mode === 'cancel') {
      fireEvent.click(screen.getByRole('button', { name: /bots\.buddySets\.cancel/ }));
    } else {
      await act(async () => {
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      });
    }
    expect(mocks.cancelBuddySetChange).toHaveBeenCalledOnce();
    expect(mocks.cancelBuddySetChange).toHaveBeenCalledWith(change.requestId);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  /**
   * 测试价值(本轮新增命名弹窗失败反馈用例)
   * - 生产入口与可观察结果:TeammatesSection 的 BuddySetNameDialog 在读取或写入失败时,
   *   弹窗内部显示对应错误与重试用按钮;点击后用同一 requestId 和草稿重提交,不关闭弹窗。
   * - Bug／规则依据:PR #11701 的 P2 review thread r4765734197;DESIGN.md §4
   *   「表单提交失败恢复编辑」与 Error notices;侧栏提示被 Radix 模态隔离。
   * - 现有覆盖缺口:已有用例只覆盖侧栏重试和失败留窗,没有覆盖弹窗内的可见、可操作反馈。
   * - 最小失败输入:读取失败 / 写入失败时打开新建弹窗,输入名称并保存失败,再点击弹窗内重试。
   * - tier:unit(jsdom,真实组件 + hook 替身),纯同步、无真实等待,沿用本文件避免新增文件。
   * - 实测耗时:沿用本文件既有定向单测,不另开文件。
   */
  it.each([
    { mode: 'read', status: 'error', saveFailed: false, message: 'bots.buddySets.loadFailed', retry: 'bots.buddySets.retry' },
    { mode: 'save', status: 'ready', saveFailed: true, message: 'bots.buddySets.saveFailed', retry: 'bots.buddySets.retrySave' },
  ])('shows an actionable $mode failure inside the name dialog', async ({ status, saveFailed, message, retry }) => {
    mocks.buddySetsStatus = status;
    mocks.buddySetsSaveFailed = saveFailed;
    mocks.updateBuddySets.mockReturnValue(false);
    await renderSidebar();
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /bots\.buddySets\.new/ }));
    const input = await screen.findByRole('textbox', { name: /bots\.buddySets\.nameLabel/ });
    fireEvent.change(input, { target: { value: 'Writers' } });
    fireEvent.click(screen.getByRole('button', { name: /bots\.buddySets\.createAction/ }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('alert').textContent).toBe(message);
    expect((screen.getByRole('textbox', { name: /bots\.buddySets\.nameLabel/ }) as HTMLInputElement).value).toBe('Writers');
    fireEvent.click(within(dialog).getByRole('button', { name: retry }));

    const changes = mocks.updateBuddySets.mock.calls.map(([change]) => change as ((state: BuddySetsState) => BuddySetsState) & { requestId?: string });
    expect(changes).toHaveLength(2);
    expect(changes[1]!.requestId).toBe(changes[0]!.requestId);
    expect(changes[1]!(emptyBuddySets()).sets[0]?.name).toBe('Writers');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  /**
   * 测试价值(本轮新增命名弹窗焦点回收用例)
   * - 生产入口与可观察结果:TeammatesSection 从段头视图菜单打开命名弹窗,取消后焦点回到该段头按钮,
   *   而不是落到 body。
   * - Bug／规则依据:PR #11701 的 P2 review thread r4822327958;DESIGN.md §6 键盘可达性。
   * - 现有覆盖缺口:已有命名用例只验证请求撤销与弹窗内失败反馈,不验证段头菜单 opener 的焦点回收。
   * - 最小失败输入:聚焦视图菜单按钮 → 新建伙伴集 → Cancel 关闭。
   * - tier:unit(jsdom,真实侧栏组件 + hook 替身),纯同步、无真实等待,沿用本文件避免新增文件。
   * - 实测耗时:沿用本文件既有定向单测,不另开文件。
   */
  it('returns focus to the view-style opener after closing the buddy-set naming dialog', async () => {
    await renderSidebar();
    const opener = screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' });
    await act(async () => { opener.focus(); });
    await act(async () => { fireEvent.keyDown(opener, { key: 'Enter' }); });
    const newSet = await screen.findByRole('menuitem', { name: /bots\.buddySets\.new/ });
    await act(async () => { fireEvent.click(newSet); });
    const dialog = await screen.findByRole('dialog');
    expect(document.activeElement).not.toBe(opener);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: /bots\.buddySets\.cancel/ }));
    });
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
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
    // macOS Ctrl+click must not trigger new-window open.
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

// Issue #13461 (unit): remote companions must support right-click & keyboard hiding
// into the shared hidden section, fallback navigation when open, device-labeled recovery,
// and restoration without mutating local bot profiles or exposing local delete.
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

  // Keyboard context menu opens and closes cleanly, restoring focus.
  remoteRow.focus();
  fireEvent.keyDown(remoteRow, { key: 'F10', shiftKey: true });
  const openItem = await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' });
  expect(screen.getByRole('menuitem', { name: 'bots.list.hide' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: 'bots.list.pin' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'bots.list.duplicate' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'bots.lifecycle.delete' })).toBeNull();
  fireEvent.keyDown(openItem, { key: 'Escape' });
  await waitFor(() => expect(document.activeElement).toBe(remoteRow));

  // Right-click hide removes the remote bot from the main list and navigates to fallback.
  fireEvent.contextMenu(remoteRow);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.hide' }));

  expect(mocks.setBotHidden).not.toHaveBeenCalled();
  expect(readHiddenRemoteBotKeys('fixture-owner')).toEqual(['studio-a:remote-1']);
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/local-visible');
  expect(screen.queryByText('Ready on Studio')).toBeNull();

  // Remote-only hidden state still renders header eye toggle and bottom Hidden (1) section.
  expect(screen.getByRole('button', { name: 'bots.list.showHidden' })).toBeTruthy();
  const hiddenToggle = screen.getByRole('button', { name: 'bots.list.hidden:{"count":1}' });
  expect(hiddenToggle.getAttribute('aria-expanded')).toBe('false');

  // Expand hidden section: shows remote name + device label, no delete button, supports opening.
  fireEvent.click(hiddenToggle);
  expect(hiddenToggle.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Studio Ops')).toBeTruthy();
  expect(screen.getByText('Mac Studio')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'bots.lifecycle.deleteTitle' })).toBeNull();

  mocks.navigate.mockClear();
  fireEvent.click(screen.getByText('Studio Ops').closest('button')!);
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/studio-a/remote-1');

  // Combined count when a local hidden bot is also present.
  mocks.profiles = [
    bot({ id: 'local-visible', name: 'Local Writer' }),
    bot({ id: 'local-hidden', name: 'Hidden Local', hiddenAt: 5 }),
  ];
  view.rerender(<TeammatesSection />);
  expect(screen.getByRole('button', { name: 'bots.list.hidden:{"count":2}' })).toBeTruthy();
  expect(screen.getByText('Hidden Local')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'bots.lifecycle.deleteTitle' })).toHaveLength(1);

  // Restore remote bot: returns to main list, leaves only the local hidden bot.
  fireEvent.click(screen.getByRole('button', { name: 'bots.list.unhideNamed:{"name":"Studio Ops"}' }));
  expect(readHiddenRemoteBotKeys('fixture-owner')).toEqual([]);
  expect(screen.getByText('Ready on Studio')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'bots.list.hidden:{"count":1}' })).toBeTruthy();
});

// Issue #13461 (unit): hidden remote companions stay hidden in icon mode, persist across
// remount, remain isolated across account switches without cross-writing, preserve hide
// preferences across temporary roster absence, and prune keys when migrated home via cloud.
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

  // Disappears from icon strip immediately; header eye button opens hidden drawer in icon mode.
  expect(screen.queryByRole('button', { name: 'Studio Hide' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.list.showHidden' }));
  expect(screen.getByText('Studio Hide')).toBeTruthy();

  // Remount preserves hidden state for the same account.
  firstMount.unmount();
  const secondMount = await renderSidebar();
  expect(screen.queryByRole('button', { name: 'Studio Hide' })).toBeNull();

  // Switching to another account shows the remote bot and does not leak owner A's hidden keys.
  mocks.dataOwnerId = 'other-owner';
  setDataOwnerGeneration('other-owner', 2);
  secondMount.rerender(<TeammatesSection />);
  expect(screen.getByText('Studio Hide')).toBeTruthy();
  expect(readHiddenRemoteBotKeys('other-owner')).toEqual([]);
  expect(readHiddenRemoteBotKeys('fixture-owner')).toEqual(['studio-a:remote-hide']);

  // Temporary absence on an online host hides the empty hidden section without wiping the hide choice.
  mocks.dataOwnerId = 'fixture-owner';
  setDataOwnerGeneration('fixture-owner', 3);
  mocks.remoteBots = [mocks.remoteBots[0]];
  secondMount.rerender(<TeammatesSection />);
  expect(screen.queryByRole('button', { name: 'bots.list.showHidden' })).toBeNull();
  expect(readHiddenRemoteBotKeys('fixture-owner')).toEqual(['studio-a:remote-hide']);

  // When the remote bot reappears, it remains hidden rather than resurfacing in the main list.
  mocks.remoteBots = [mocks.remoteBots[0], hiddenRemote];
  secondMount.rerender(<TeammatesSection />);
  expect(screen.queryByRole('button', { name: 'Studio Hide' })).toBeNull();
  expect(screen.getByRole('button', { name: 'bots.list.showHidden' })).toBeTruthy();

  // When the cloud companion moves home to this computer, the obsolete remote hide key is pruned.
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

// 侧栏头像条、合体 Cindy 行与普通伙伴行须直达 /bots/:id/session/:sid（跳过 BotsHomeView 跳板），
// 并在非激活条目主按键按下时预取 canonical 会话消息（修饰键／右键／当前激活条目不预取）。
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

  // 当前已选中条目、右键、修饰键按下不触发预取。
  fireEvent.pointerDown(activeButton, { button: 0 });
  fireEvent.pointerDown(otherButton, { button: 2 });
  fireEvent.pointerDown(otherButton, { button: 0, metaKey: true });
  fireEvent.pointerDown(otherButton, { button: 0, shiftKey: true });
  expect(mocks.ensureInitialMessages).not.toHaveBeenCalled();

  // 非选中条目主按键按下即预取 canonical 会话消息；点击直达 canonical 会话路由。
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
