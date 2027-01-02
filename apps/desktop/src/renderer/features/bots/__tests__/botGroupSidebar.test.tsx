// @vitest-environment jsdom
import { readLocallyHiddenBotGroupIds, readPinnedBotGroups, readTeammatesViewMode, writeLocallyHiddenBotGroupIds, writePinnedBotGroups, writeTeammatesViewMode } from '../teammatesSectionPrefs';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createIpcError } from '../../../../shared/ipc-errors';
import { toast } from '@/lib/toast';
import { clearLocalUnread } from '@/components/sidebar/localUnread';
import { addSessionAttention, clearSessionAttention } from '@/lib/sessionAttentionStore';
import type { BotGroupOpenPlanSummary, BotGroupSummary } from '../../../../shared/botGroupChat';
import { botGroupReadKey, markBotRead, resetBotReadStateForTests } from '../botReadState';
import { clearBotGroupDetails } from '../botGroupDetailCache';
import { TeammateStatusDot } from '../TeammateStatusDot';
import type { Session } from '@/lib/ccAgent.types';

vi.mock('@/hooks/useProviderOnboarding', () => ({
  useProviderOnboarding: () => ({ visible: false }),
}));
vi.mock('@/components/onboarding/ConnectProviderCard', () => ({
  ConnectProviderCard: () => null,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: mocks.ownerId }),
}));

const translate = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { resolvedLanguage: 'en' } }),
}));

const mocks = vi.hoisted(() => ({
  ownerId: 'owner',
  navigate: vi.fn(),
  openWindow: vi.fn(async () => undefined),
  profiles: [] as unknown[],
  unreadByBotId: {} as Record<string, number>,
  groups: [] as BotGroupSummary[],
  sessions: [] as Session[],
  params: {} as { botId?: string; groupId?: string },
  pathname: '/bots',
  islandActivity: new Map<string, { sessionId: string; phase: string; workingPhase?: string }>(),
  islandListeners: new Set<() => void>(),
  confirm: vi.fn(),
  manage: vi.fn(),
  refreshGroups: vi.fn(),
  ownerGeneration: 1,
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: mocks.ownerGeneration }),
  isDataOwnerGenerationCurrent: (owner: { generation: number }) => owner.generation === mocks.ownerGeneration,
  isDataOwnerPushCurrent: () => true,
  subscribeDataOwnerGeneration: () => () => {},
}));

vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => [], useRemoteCindyIds: () => new Set() }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [],
}));
vi.mock('@/state/agentIslandActivity', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    mocks.islandListeners.add(listener);
    return () => { mocks.islandListeners.delete(listener); };
  };
  const read = () => mocks.islandActivity;
  return {
    useAgentIslandActivityMap: () => mocks.islandActivity,
    useAgentIslandActivitiesFor: () => useSyncExternalStore(subscribe, read, read),
    useLocalTurnInboxPolicies: () => new Map(),
  };
});
vi.mock('@/hooks/useCCSessions', async importOriginal => ({
  ...await importOriginal<typeof import('@/hooks/useCCSessions')>(),
  useCCSessions: () => ({ sessions: mocks.sessions }),
}));
vi.mock('react-router-dom', async importOriginal => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useNavigate: () => mocks.navigate,
  useLocation: () => ({ pathname: mocks.pathname, search: '', hash: '' }),
  useParams: () => mocks.params,
}));
vi.mock('../botStore', () => ({
  useBotProfiles: () => mocks.profiles,
  hasLoadedBotProfiles: () => true,
  useBotProfilesLoadState: () => 'ready',
  useBotUnreadCounts: () => mocks.unreadByBotId,
  refreshBotProfiles: vi.fn(),
  setBotHidden: vi.fn(),
  setBotPinned: vi.fn(),
  duplicateBotProfile: vi.fn(),
  canonicalBotSessionId: (bot: { sessions?: Array<{ id: string; role?: string }> }) =>
    bot.sessions?.find((session) => session.role === 'canonical')?.id,
}));
vi.mock('../botGroupStore', () => ({
  useBotGroupList: () => ({ groups: mocks.groups, loaded: true }),
  refreshBotGroups: mocks.refreshGroups,
}));
vi.mock('@/lib/makerChatStore', () => {
  const running = new Map();
  return { makerChatStore: { ensureInitialMessages: vi.fn(), getRunningSnapshot: () => running, subscribeAll: () => () => {}, subscribePendingInteractions: () => () => {}, peekPendingInteractions: () => null } };
});
vi.mock('../BotDeleteDialog', () => ({ BotDeleteDialog: () => null }));
vi.mock('../BotGroupCreateDialog', () => ({
  BotGroupCreateDialog: () => <div role="dialog">create-group-dialog</div>,
}));
vi.mock('../BotRosterView', () => ({
  BotRosterView: () => <div role="dialog">create-teammate-dialog</div>,
}));
vi.mock('../ChatInviteDialog', () => ({
  ChatInviteDialog: ({ groupId, initialLink, onJoined }: { groupId?: string; initialLink?: string; onJoined?: (id: string) => void }) =>
    <div role="dialog"><span>{`join-dialog:${groupId ?? ''}:${initialLink ?? ''}`}</span>
      <button type="button" onClick={() => onJoined?.('joined-room')}>joined</button></div>,
}));
vi.mock('../BotGenerationLabel', () => ({
  BotGenerationLabel: ({ sessionId }: { sessionId?: string }) => <span>{`generation:${sessionId}`}</span>,
}));

import { railPanelStore } from '@/features/cc-agent/sidebar/railPanelStore';
import { TeammatesSection } from '../TeammatesSection';

function bot(id: string, name: string, extraSessions: unknown[] = []) {
  return {
    id,
    name,
    description: '',
    avatar: '🧭',
    avatarColor: 'violet',
    enabled: true,
    status: 'active',
    skills: [],
    capabilities: {},
    createdAt: 0,
    lastMessagePreview: `${name} private preview`,
    sessions: [{ id: `${id}-chat`, kind: 'chat', role: 'canonical', title: name }, ...extraSessions],
  };
}

function group(overrides: Partial<BotGroupSummary> = {}): BotGroupSummary {
  return {
    id: 'g1',
    name: '周末出游',
    replyMode: 'all',
    speakingMode: 'auto',
    members: [
      { botId: 'mimi', name: '咪咪', avatar: '', avatarColor: 'red', status: 'active' },
      { botId: 'xiaoman', name: '小满', avatar: '', avatarColor: 'blue', status: 'active' },
    ],
    organizerBotId: 'mimi',
    projectDir: null,
    lastMessage: { authorKind: 'bot', authorName: '阿布', preview: '下午\n有小概率阵雨', createdAt: 10 },
    speakingBotIds: [],
    planningBotId: null,
    openPlan: null,
    createdAt: 1,
    updatedAt: 10,
    ...overrides,
  };
}

function openPlan(overrides: Partial<BotGroupOpenPlanSummary> = {}): BotGroupOpenPlanSummary {
  return {
    id: 'p1',
    status: 'waiting',
    currentStep: 0,
    stepCount: 3,
    currentBotName: '咪咪',
    currentStepStatus: 'done',
    ...overrides,
  };
}

async function renderSidebar() {
  const view = render(<TeammatesSection />);
  await waitFor(() => expect(view.container.querySelector('button')).not.toBeNull());
  return view;
}

beforeEach(() => {
  mocks.ownerId = 'owner';
  mocks.navigate.mockReset();
  mocks.openWindow.mockClear();
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.manage.mockReset().mockResolvedValue({ ok: true });
  mocks.refreshGroups.mockReset();
  mocks.ownerGeneration = 1;
  mocks.params = {};
  mocks.pathname = '/bots';
  mocks.groups = [];
  mocks.unreadByBotId = {};
  mocks.sessions = [];
  mocks.islandActivity = new Map();
  mocks.profiles = [
    bot('mimi', '咪咪', [{ id: 'lane-mimi', kind: 'group', role: 'group', title: 'group lane' }]),
    bot('xiaoman', '小满'),
  ];
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: { localDb: { messages: { onCreated: () => () => undefined } }, maker: { openSessionInNewWindow: mocks.openWindow, chatServer: {
      manage: mocks.manage, status: async () => ({ enabled: false }),
    } } },
  });
});

afterEach(() => {
  cleanup();
  clearBotGroupDetails();
  vi.restoreAllMocks();
});

describe('TeammatesSection group chats', () => {
  it('finds and restores a personally hidden group from the sidebar display menu', async () => {
    const hiddenGroups = vi.fn()
      .mockResolvedValueOnce({ ok: true, groups: [{ id: 'hidden-group', name: 'Hidden project', revision: 3 }] })
      .mockResolvedValueOnce({ ok: true, groups: [] });
    window.electronAPI.maker.chatServer.hiddenGroups = hiddenGroups;
    await renderSidebar();
    expect(screen.queryByText('Hidden project')).toBeNull();
    expect(hiddenGroups).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.lifecycle.hiddenGroups' }));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.list.unhideNamed:{"name":"Hidden project"}' }));
    await screen.findByText('bots.groupChat.lifecycle.hiddenGroupsEmpty');
    expect(hiddenGroups.mock.calls).toEqual([[{ type: 'list' }], [{ type: 'restore', id: 'hidden-group', revision: 3 }]]);
    expect(mocks.refreshGroups).toHaveBeenCalledOnce();
  });

  it('checks the list after an unknown restore and removes the notice when the list is confirmed', async () => {
    const verified = Promise.withResolvers<{ ok: true; groups: [] }>();
    const hiddenGroups = vi.fn()
      .mockResolvedValueOnce({ ok: true, groups: [{ id: 'hidden-group', name: 'Hidden project', revision: 3 }] })
      .mockRejectedValueOnce(createIpcError('RESULT_UNKNOWN', 'The response was lost'))
      .mockReturnValueOnce(verified.promise);
    window.electronAPI.maker.chatServer.hiddenGroups = hiddenGroups;
    await renderSidebar();
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.lifecycle.hiddenGroups' }));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.list.unhideNamed:{"name":"Hidden project"}' }));
    expect((await screen.findByRole('status')).textContent).toBe('bots.groupChat.lifecycle.checkingRestore');
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { verified.resolve({ ok: true, groups: [] }); });
    await screen.findByText('bots.groupChat.lifecycle.hiddenGroupsEmpty');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(hiddenGroups.mock.calls).toEqual([[{ type: 'list' }], [{ type: 'restore', id: 'hidden-group', revision: 3 }], [{ type: 'list' }]]);
  });

  it('never shows error or awaiting dots on group rows or avatars', async () => {
    mocks.profiles = [bot('mimi', '咪咪', [{ id: 'failed-step', kind: 'group', role: 'group', groupId: 'g1' }])];
    mocks.islandActivity = new Map([['failed-step', { sessionId: 'failed-step', phase: 'error' }]]);
    mocks.groups = [group({ serverBacked: true, serverUnread: { count: 0, mentioned: false },
      teammateActivity: { phase: 'error' } })];
    const view = await renderSidebar();
    const status = () => view.container.querySelector('[data-bot-group-id="g1"] [data-teammate-status]')?.getAttribute('data-teammate-status');
    expect(status()).toBeUndefined();
    mocks.groups = [{ ...mocks.groups[0]!, serverBacked: false, teammateActivity: { phase: 'error' } }];
    view.rerender(<TeammatesSection />);
    expect(status()).toBeUndefined();
    mocks.groups = [{ ...mocks.groups[0]!, serverBacked: true, teammateActivity: { phase: 'idle' } }];
    view.rerender(<TeammatesSection />);
    expect(status()).toBeUndefined();
    mocks.profiles = [];
    view.rerender(<TeammatesSection />);
    expect(status()).toBeUndefined();
    mocks.groups = [{ ...mocks.groups[0]!, teammateActivity: { phase: 'error' } }];
    view.rerender(<TeammatesSection />);
    expect(status()).toBeUndefined();
    mocks.groups = [{ ...mocks.groups[0]!, teammateActivity: { phase: 'needs-interaction' } }];
    view.rerender(<TeammatesSection />);
    expect(status()).toBeUndefined();
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'bots.list.viewIcons' }));
    expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
    writeTeammatesViewMode('owner', 'list');
  });

  it('keeps the group timestamp and unread count in the compact list', async () => {
    mocks.groups = [group({ serverBacked: true, serverUnread: { count: 2, mentioned: false } })];
    writeTeammatesViewMode('owner', 'compact');
    const view = await renderSidebar();
    const row = view.container.querySelector('[data-bot-group-id="g1"]')!;
    expect(row.querySelector('.w-9.h-9')).toBeTruthy();
    expect(row.querySelector('[data-teammate-timestamp]')).toBeTruthy();
    expect(row.querySelector('[data-teammate-unread-count]')?.textContent).toBe('2');
  });

  it('leaves archived groups out of the section', async () => {
    mocks.groups = [group(), group({ id: 'saved', name: '已完成的旅行', archived: true })];
    const view = await renderSidebar();
    expect(screen.getByText('周末出游')).toBeTruthy();
    expect(screen.queryByText('已完成的旅行')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    mocks.groups = mocks.groups.map(item => ({ ...item, archived: false }));
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('已完成的旅行')).toBeTruthy();
  });

  it('shows the add entry when only archived groups remain and no teammates exist', async () => {
    mocks.profiles = [];
    mocks.groups = [group({ archived: true })];
    await renderSidebar();
    expect(document.querySelector('[data-bot-group-id]')).toBeNull();
    expect(screen.getByText('bots.add')).toBeTruthy();
  });

  const managedGroup = (archived = false) => group({ serverBacked: true, archived, revision: 7,
    members: [{ ...group().members[0]!, isOwned: true, role: 'owner' }],
  });
  const archiveKey = 'bots.groupChat.server.settings.archive';
  async function selectArchive() {
    fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }), { clientX: 20, clientY: 30 });
    fireEvent.click(await screen.findByRole('menuitem', { name: archiveKey }));
  }
  const firstSectionButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>('[data-sidebar-section="teammates"] button');

  it('confirms archive with the current revision and drops the row after refresh', async () => {
    mocks.groups = [managedGroup()];
    const view = await renderSidebar();
    await selectArchive();
    await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'g1', action: {
      type: 'archive', archived: true, expectedRevision: 7,
    } }));
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: archiveKey,
      confirmText: archiveKey, description: 'bots.groupChat.server.settings.archiveHint',
    }));
    expect(mocks.refreshGroups).toHaveBeenCalledOnce();
    expect(screen.getByText('周末出游')).toBeTruthy();
    mocks.groups = [managedGroup(true)];
    view.rerender(<TeammatesSection />);
    expect(screen.queryByText('周末出游')).toBeNull();
  });

  it('keeps focus inside the section after keyboard archive removes the row', async () => {
    mocks.groups = [managedGroup()];
    const view = await renderSidebar();
    const row = screen.getByRole('button', { name: '周末出游' });
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true });
    fireEvent.click(await screen.findByRole('menuitem', { name: archiveKey }));
    await waitFor(() => expect(mocks.manage).toHaveBeenCalledOnce());
    mocks.groups = [managedGroup(true)];
    view.rerender(<TeammatesSection />);
    await waitFor(() => expect(document.activeElement).toBe(firstSectionButton(view.container)));
  });

  it.each([false, true])('recovers focus when settings archives the selected group (route already cleared: %s)', async cleared => {
    mocks.params = { groupId: 'g1' };
    mocks.pathname = '/bots/groups/g1';
    mocks.groups = [managedGroup()];
    const view = await renderSidebar();
    mocks.groups = [managedGroup(true)];
    if (cleared) { mocks.params = {}; mocks.pathname = '/bots/list'; }
    view.rerender(<TeammatesSection />);
    await waitFor(() => expect(document.activeElement).toBe(firstSectionButton(view.container)));
  });

  it('keeps a new sidebar selection when settings archive finishes', async () => {
    mocks.params = { groupId: 'g1' };
    mocks.pathname = '/bots/groups/g1';
    mocks.groups = [managedGroup()];
    const view = await renderSidebar();
    const next = screen.getByText('咪咪').closest('button')!;
    act(() => next.focus());
    mocks.groups = [managedGroup(true)];
    mocks.params = {};
    mocks.pathname = '/bots/list';
    view.rerender(<TeammatesSection />);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
    expect(document.activeElement).toBe(next);
  });

  it('restores the original row after archive confirmation is cancelled', async () => {
    let settle!: (accepted: boolean) => void;
    mocks.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { settle = resolve; }));
    mocks.groups = [managedGroup()];
    await renderSidebar();
    const row = screen.getByRole('button', { name: '周末出游' });
    row.focus();
    await selectArchive();
    await waitFor(() => expect(document.activeElement).toBe(row));
    row.blur();
    await act(async () => { settle(false); });
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(mocks.manage).not.toHaveBeenCalled();
    expect(mocks.refreshGroups).not.toHaveBeenCalled();
  });

  it.each(['list', 'icons'] as const)('shows an archive error and restores the group focus in %s view', async mode => {
    writeTeammatesViewMode('owner', mode);
    try {
      let settle!: (result: { ok: false; errorCode: string }) => void;
      mocks.manage.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
      mocks.groups = [managedGroup()];
      await renderSidebar();
      const row = screen.getByRole('button', { name: '周末出游' });
      row.focus();
      await selectArchive();
      await waitFor(() => expect(mocks.manage).toHaveBeenCalledOnce());
      row.blur();
      await act(async () => { settle({ ok: false, errorCode: 'REVISION_CONFLICT' }); });
      expect(screen.getByRole('alert').textContent).toBe('bots.groupChat.server.settings.conflict');
      await waitFor(() => expect(document.activeElement).toBe(row));
      expect(mocks.refreshGroups).not.toHaveBeenCalled();
    } finally {
      writeTeammatesViewMode('owner', 'list');
    }
  });

  describe('from the collapsed rail panel', () => {
    async function archiveFromPanel() {
      mocks.groups = [managedGroup()];
      const trigger = document.createElement('button');
      trigger.dataset.railPanelTrigger = 'teammates';
      document.body.append(trigger);
      const view = await renderSidebar();
      view.rerender(<TeammatesSection railCollapsed />);
      act(() => railPanelStore.openSection('teammates', { right: 56, top: 190 }, trigger, true));
      const panel = document.querySelector<HTMLElement>('[data-rail-panel-level="1"]')!;
      const row = panel.querySelector<HTMLElement>('[data-bot-group-id="g1"]')!;
      const button = row.matches('button') ? row : row.querySelector('button')!;
      button.focus();
      fireEvent.keyDown(button, { key: 'F10', shiftKey: true });
      fireEvent.click(await screen.findByRole('menuitem', { name: archiveKey }));
      await waitFor(() => expect(mocks.manage).toHaveBeenCalledOnce());
      return { view, trigger, panel, button };
    }
    afterEach(() => {
      act(() => railPanelStore.closeAll());
      document.querySelector('[data-rail-panel-trigger="teammates"]')?.remove();
    });

    it('moves focus to a visible row after the archived group disappears', async () => {
      const { view, panel } = await archiveFromPanel();
      mocks.groups = [managedGroup(true)];
      view.rerender(<TeammatesSection railCollapsed />);
      await waitFor(() => expect(document.activeElement).toBe(panel.querySelector('button')));
    });

    it('returns focus to the buddies icon when the panel has already closed', async () => {
      const { view, trigger } = await archiveFromPanel();
      act(() => railPanelStore.closeAll());
      mocks.groups = [managedGroup(true)];
      view.rerender(<TeammatesSection railCollapsed />);
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    });

    it('reports a failed archive outside the hidden sidebar and keeps focus on the panel row', async () => {
      const toastError = vi.spyOn(toast, 'error');
      mocks.manage.mockResolvedValueOnce({ ok: false, errorCode: 'REVISION_CONFLICT' });
      const { button } = await archiveFromPanel();
      await waitFor(() => expect(toastError)
        .toHaveBeenCalledExactlyOnceWith('bots.groupChat.server.settings.conflict'));
      expect(screen.queryByRole('alert')).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(button));
      toastError.mockRestore();
    });
  });

  it('keeps cancelled archives untouched and blocks old-account confirmations and responses', async () => {
    mocks.groups = [managedGroup()];
    mocks.confirm.mockResolvedValueOnce(false);
    await renderSidebar();
    await selectArchive();
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
    expect(mocks.manage).not.toHaveBeenCalled();
    mocks.confirm.mockImplementationOnce(async () => { mocks.ownerGeneration += 1; return true; });
    await selectArchive();
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(2));
    expect(mocks.manage).not.toHaveBeenCalled();
    mocks.manage.mockImplementationOnce(async () => { mocks.ownerGeneration += 1; return { ok: true }; });
    await selectArchive();
    await waitFor(() => expect(mocks.manage).toHaveBeenCalledOnce());
    expect(mocks.refreshGroups).not.toHaveBeenCalled();
    expect(screen.getByText('周末出游')).toBeTruthy();
  });

  it('blocks duplicate archive triggers while a confirmation is pending', async () => {
    mocks.groups = [managedGroup()];
    let accept!: (value: boolean) => void;
    mocks.confirm.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    await renderSidebar();
    await selectArchive();
    fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
    const action = await screen.findByRole('menuitem', { name: archiveKey });
    expect(action.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(action);
    expect(mocks.confirm).toHaveBeenCalledOnce();
    await act(async () => { accept(true); });
    await waitFor(() => expect(mocks.manage).toHaveBeenCalledOnce());
  });

  it.each(['list', 'icons'] as const)('opens the targeted group in a separate window from the %s view', async mode => {
    writeTeammatesViewMode('owner', mode);
    try {
      mocks.groups = [group({ id: 'week/end' })];
      await renderSidebar();
      fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'rightSidebar.tabs.contextMenu.openInWindow' }));
      expect(mocks.openWindow).toHaveBeenCalledExactlyOnceWith('/bots/groups/week%2Fend');
      expect(mocks.navigate).not.toHaveBeenCalled();
    } finally {
      writeTeammatesViewMode('owner', 'list');
    }
  });

  it('offers settings but no archive for ordinary members, with keyboard access', async () => {
    mocks.groups = [group({ serverBacked: true, revision: 1 })];
    await renderSidebar();
    fireEvent.keyDown(screen.getByRole('button', { name: '周末出游' }), { key: 'F10', shiftKey: true });
    expect(screen.queryByRole('menuitem', { name: archiveKey })).toBeNull();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.settings.title' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/g1?groupSettings=1');
  });

  it.each([false, true])('keeps dissolved groups out of archive actions (archived: %s)', async archived => {
    mocks.groups = [{ ...managedGroup(archived), dissolvedAt: '2026-10-15T12:00:00Z' }];
    await renderSidebar();
    if (archived) expect(screen.queryByText('周末出游')).toBeNull();
    else {
      fireEvent.keyDown(screen.getByRole('button', { name: '周末出游' }), { key: 'F10', shiftKey: true });
      expect(screen.queryByRole('menuitem', { name: archiveKey })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'bots.groupChat.server.settings.unarchive' })).toBeNull();
      expect(await screen.findByRole('menuitem', { name: 'bots.groupChat.settings.title' })).toBeTruthy();
    }
    expect(mocks.manage).not.toHaveBeenCalled();
  });

  it('hides a cloud group from the sidebar context menu after confirmation', async () => {
    mocks.confirm.mockResolvedValueOnce(true);
    mocks.groups = [group({ serverBacked: true, supportsListRemoval: true, revision: 3 })];
    mocks.pathname = '/bots/groups/g1';
    mocks.params = { groupId: 'g1' };
    await renderSidebar();
    fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.lifecycle.hideOnAllDevices' }));
    await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'g1', action: { type: 'hide' } }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots');
  });

  it('lists groups alongside teammates with an author preview and opens them', async () => {
    mocks.groups = [group(), group({ id: 'g2', name: '读书会', lastMessage: null, updatedAt: 1 })];
    mocks.pathname = '/bots/groups/g1';
    await renderSidebar();
    expect(screen.queryByText('bots.groupChat.sidebar.title')).toBeNull();
    const rows = screen.getAllByRole('button', { current: 'page' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute('aria-label')).toBe('周末出游');
    expect(
      screen.getByText('bots.groupChat.sidebar.preview:{"name":"阿布","text":"下午 有小概率阵雨"}'),
    ).toBeTruthy();
    expect(screen.getByText('bots.groupChat.sidebar.empty')).toBeTruthy();
    fireEvent.click(screen.getByText('读书会'));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/g2');

    fireEvent.keyDown(screen.getByRole('button', { name: 'bots.list.createMenu' }), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: 'bots.list.createTeammate' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'bots.groupChat.create.title' }));
    expect(screen.getByRole('dialog').textContent).toBe('create-group-dialog');
  });

  it('keeps only the plus menu in the header and offers pasting an invitation as a separate fallback', async () => {
    await renderSidebar();
    expect(screen.queryByRole('button', { name: 'bots.groupChat.server.join' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'bots.list.createMenu' }), { key: 'Enter' });
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      'bots.list.createTeammate', 'bots.groupChat.create.title', 'bots.list.joinWithLink',
    ]);
    expect(screen.getAllByRole('separator')).toHaveLength(1);
    fireEvent.click(screen.getByRole('menuitem', { name: 'bots.list.joinWithLink' }));
    expect(screen.getByRole('dialog').textContent).toContain('join-dialog::');
    expect(screen.queryByText('create-group-dialog')).toBeNull();
    expect(screen.queryByText('create-teammate-dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'joined' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/joined-room');
  });

  it('opens teammate creation from the same plus menu', async () => {
    await renderSidebar();
    fireEvent.keyDown(screen.getByRole('button', { name: 'bots.list.createMenu' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'bots.list.createTeammate' }));
    expect(screen.getByRole('dialog').textContent).toBe('create-teammate-dialog');
  });

  it('moves a group above older private chats on a new message while preserving pins', async () => {
    mocks.profiles = [{ ...bot('mimi', '咪咪'), lastMessageAt: 20 },
      { ...bot('xiaoman', '小满'), pinnedAt: 1 }];
    mocks.groups = [group()];
    const view = await renderSidebar();
    const order = () => Array.from(view.container.querySelectorAll('button'))
      .map(row => ['咪咪', '小满', '周末出游'].find(name => (name === '周末出游' ? row.getAttribute('aria-label') === name : screen.getByText(name).closest('button') === row)))
      .filter(Boolean);
    expect(order()).toEqual(['小满', '咪咪', '周末出游']);
    mocks.groups = [group({ lastMessage: { ...group().lastMessage!, createdAt: 30 } })];
    view.rerender(<TeammatesSection />);
    expect(order()).toEqual(['小满', '周末出游', '咪咪']);
  });

  it.each([
    { case: 'most recent pin', mimiPin: 1, xiaomanPin: 2, first: '小满', second: '咪咪' },
    { case: 'teammate ID on a tie', mimiPin: 2, xiaomanPin: 2, first: '咪咪', second: '小满' },
  ])('keeps two pinned teammates ordered by $case when activity changes', async ({ mimiPin, xiaomanPin, first, second }) => {
    const mimi = { ...bot('mimi', '咪咪'), pinnedAt: mimiPin, lastMessageAt: second === '咪咪' ? 20 : 10 };
    const xiaoman = { ...bot('xiaoman', '小满'), pinnedAt: xiaomanPin, lastMessageAt: second === '小满' ? 20 : 10 };
    mocks.profiles = [xiaoman, mimi];
    const view = await renderSidebar();
    const expectPinnedOrder = () => {
      const firstRow = screen.getByRole('button', { name: new RegExp(first) });
      const secondRow = screen.getByRole('button', { name: new RegExp(second) });
      expect(firstRow.compareDocumentPosition(secondRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    };
    expectPinnedOrder();

    mocks.profiles = [xiaoman, mimi].map(profile =>
      profile.name === second ? { ...profile, lastMessageAt: 30, lastMessagePreview: 'New reply' } : profile);
    view.rerender(<TeammatesSection />);
    expect(screen.getByText('New reply')).toBeTruthy();
    expectPinnedOrder();
  });

  it('keeps joined groups visible when the account has no local teammates', async () => {
    mocks.profiles = [];
    mocks.groups = [group()];
    await renderSidebar();
    expect(screen.getByRole('button', { name: /周末出游/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.add' })).toBeNull();
  });

  it('keeps showing the latest message on the group while a teammate executes, without leaking onto the teammate’s own row', async () => {
    mocks.groups = [group({ speakingBotIds: ['mimi', 'xiaoman'], lastMessage: { authorKind: 'bot', authorName: '咪咪', preview: '周六去莫干山', createdAt: 10 } })];
    mocks.islandActivity = new Map([
      ['lane-mimi', { sessionId: 'lane-mimi', phase: 'running', workingPhase: 'searching' }],
    ]);
    await renderSidebar();
    expect(screen.queryByTestId('bot-group-running')).toBeNull();
    expect(screen.getByText('bots.groupChat.sidebar.preview:{"name":"咪咪","text":"周六去莫干山"}')).toBeTruthy();
    expect(screen.queryByText('generation:lane-mimi')).toBeNull();
    expect(screen.getByText('咪咪 private preview')).toBeTruthy();
  });

  it('previews a plan waiting for 开始 or for 继续 / 重试 instead of the latest message', async () => {
    mocks.groups = [
      group({ id: 'g1', name: '官网', openPlan: openPlan({ status: 'proposed', currentStep: null }) }),
      group({ id: 'g2', name: '周报', updatedAt: 9, openPlan: openPlan() }),
      group({
        id: 'g3',
        name: '海报',
        updatedAt: 8,
        openPlan: openPlan({ currentStep: 1, currentBotName: '小满', currentStepStatus: 'failed' }),
      }),
      group({
        id: 'g4',
        name: '旧版',
        updatedAt: 7,
        openPlan: openPlan({ currentBotName: null, currentStepStatus: null }),
      }),
    ];
    await renderSidebar();
    expect(screen.getByText('bots.groupChat.sidebar.planProposed:{"name":"咪咪"}')).toBeTruthy();
    expect(screen.getByText('bots.groupChat.sidebar.planStepDone:{"name":"咪咪"}')).toBeTruthy();
    expect(screen.getByText('bots.groupChat.sidebar.planStepFailed:{"name":"小满"}')).toBeTruthy();
    expect(screen.getByText('bots.groupChat.sidebar.planWaitingAnonymous')).toBeTruthy();
    expect(screen.queryByText(/sidebar\.preview:/)).toBeNull();
    expect(screen.queryByTestId('bot-group-running')).toBeNull();
  });

  it('keeps showing the latest message when a plan step or planning is in progress', async () => {
    mocks.groups = [
      group({
        id: 'g1',
        name: '官网',
        speakingBotIds: ['mimi'],
        openPlan: openPlan({ status: 'running', currentStep: 1, currentStepStatus: 'running' }),
      }),
      group({
        id: 'g2',
        name: '周报',
        updatedAt: 9,
        speakingBotIds: ['xiaoman'],
        planningBotId: 'xiaoman',
        lastMessage: { authorKind: 'bot', authorName: '小满', preview: '开始整理', createdAt: 9 },
      }),
    ];
    mocks.islandActivity = new Map([
      ['lane-mimi', { sessionId: 'lane-mimi', phase: 'running', workingPhase: 'editing' }],
    ]);
    await renderSidebar();
    expect(screen.queryByTestId('bot-group-running')).toBeNull();
    expect(document.querySelector('[data-teammate-row-status] [data-teammate-status="running"]')).toBeNull();
    expect(screen.getByText('bots.groupChat.sidebar.preview:{"name":"阿布","text":"下午 有小概率阵雨"}')).toBeTruthy();
    expect(screen.getByText('bots.groupChat.sidebar.preview:{"name":"小满","text":"开始整理"}')).toBeTruthy();
  });

  it('keeps the confirmation hint when the teammate doing a step waits for the user', async () => {
    mocks.groups = [
      group({
        speakingBotIds: ['mimi'],
        openPlan: openPlan({ status: 'running', currentStepStatus: 'running' }),
      }),
    ];
    mocks.islandActivity = new Map([['lane-mimi', { sessionId: 'lane-mimi', phase: 'needs-interaction' }]]);
    await renderSidebar();
    const running = screen.getByTestId('bot-group-running');
    expect(running.textContent).toContain('咪咪');
    expect(running.textContent).toContain('bots.groupChat.sidebar.waiting');
  });
});

it('omits member-joined notices from the sidebar preview', async () => {
  mocks.groups = [group({ lastMessage: { authorKind: 'system', authorName: 'Taylor',
    noticeCode: 'member-joined', preview: 'Fallback text', createdAt: 30 } })];
  await renderSidebar();
  expect(screen.getByText('bots.groupChat.sidebar.empty')).toBeTruthy();
  expect(screen.queryByText(/memberJoined/)).toBeNull();
  expect(screen.queryByText(/Fallback text/)).toBeNull();
});

it('preserves the new group message on same-count replacement without acknowledging the old one', async () => {
  const serverUnread = { count: 1, mentioned: false };
  const row = (id: string) => group({ serverUnread,
    unreadEvents: [{ root: '', id, listed: true, mentioned: false }] });
  mocks.groups = [row('a')];
  const view = await renderSidebar();
  const badge = () => document.querySelector('[data-teammate-unread-count]')?.textContent;
  expect(badge()).toBe('1');
  let result!: ReturnType<typeof clearLocalUnread>;
  act(() => { result = clearLocalUnread(); });
  expect(result.cleared).toBe(1);
  expect(badge()).toBeUndefined();
  expect(serverUnread.count).toBe(1);
  view.unmount();
  mocks.groups = [row('b')];
  await renderSidebar();
  expect(badge()).toBe('1');
  act(() => result.undo());
  expect(badge()).toBe('1');
});

it('shows unread counts for current hosts and the one-message fallback for older hosts', async () => {
  window.localStorage.clear();
  resetBotReadStateForTests();
  markBotRead(botGroupReadKey('g1'), 15);
  markBotRead(botGroupReadKey('g2'), 15);
  const at = (ms: number) => new Date(ms).toISOString();
  mocks.groups = [
    group({ teammateActivity: { phase: 'idle' }, lastReplyAt: 30, incomingMessageTimes: [at(10), at(20), at(30)] } as Partial<BotGroupSummary>),
    group({ id: 'g2', name: '读书会', teammateActivity: { phase: 'idle' }, lastReplyAt: 30 }),
  ];
  try {
    await renderSidebar();
    expect(Array.from(document.querySelectorAll('[data-teammate-unread-count]'), node => node.textContent)).toEqual(['2', '1']);
  } finally {
    resetBotReadStateForTests();
    window.localStorage.clear();
  }
});

it('updates the group unread badge when read state advances without clearing all unread messages', async () => {
  window.localStorage.clear();
  resetBotReadStateForTests();
  markBotRead(botGroupReadKey('g1'), 5);
  const at = (ms: number) => new Date(ms).toISOString();
  mocks.groups = [
    group({ teammateActivity: { phase: 'idle' }, lastReplyAt: 30, incomingMessageTimes: [at(10), at(20), at(30)] } as Partial<BotGroupSummary>),
  ];
  try {
    await renderSidebar();
    expect(document.querySelector('[data-teammate-unread-count]')?.textContent).toBe('3');
    act(() => {
      markBotRead(botGroupReadKey('g1'), 15);
    });
    expect(document.querySelector('[data-teammate-unread-count]')?.textContent).toBe('2');
    act(() => {
      markBotRead(botGroupReadKey('g1'), 25);
    });
    expect(document.querySelector('[data-teammate-unread-count]')?.textContent).toBe('1');
    act(() => {
      markBotRead(botGroupReadKey('g1'), 30);
    });
    expect(document.querySelector('[data-teammate-unread-count]')).toBeNull();
  } finally {
    resetBotReadStateForTests();
    window.localStorage.clear();
  }
});
it.each([[false, 'bots.groupChat.sidebar.sharedReply:{"name":"Alice"}'], [true, 'bots.groupChat.sidebar.sharedReplyYou']] as const)(
  'names who shared a thread reply without quoting any card text (self: %s)', async (isSelf, label) => {
    mocks.groups = [group({ lastMessage: { authorKind: 'user', isSelf, authorName: 'Alice', threadShare: true,
      preview: '↪ 冒充: 卡片文字', createdAt: 30 } })];
    await renderSidebar();
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByText(/冒充|卡片文字/)).toBeNull();
  });

it.each(['reply', 'step'] as const)('keeps showing the latest message when a %s is queued in the group', async activity => {
  mocks.groups = [group({ speakingBotIds: ['mimi'],
    ...(activity === 'step' ? { openPlan: openPlan({ status: 'running', currentStepStatus: 'running' }) } : {}),
    round: { status: 'running', canContinue: false, speakers: [{ botId: 'mimi', activity,
      executionId: 'queued', executionStatus: 'queued', sessionId: null }] },
  })];
  mocks.islandActivity = new Map([['lane-mimi', { sessionId: 'lane-mimi', phase: 'running', workingPhase: 'searching' }]]);
  await renderSidebar();
  expect(screen.queryByTestId('bot-group-running')).toBeNull();
  expect(screen.getByText('bots.groupChat.sidebar.preview:{"name":"阿布","text":"下午 有小概率阵雨"}')).toBeTruthy();
  expect(screen.queryByText('generation:lane-mimi')).toBeNull();
});

it.each([false, true])('keeps showing the latest message and real message timestamp while teammates execute (plan: %s)', async hasPlan => {
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  mocks.groups = [group({ speakingBotIds: ['mimi', 'xiaoman'],
    lastMessage: { authorKind: 'bot', authorName: '咪咪', preview: '周六去莫干山', createdAt: twoHoursAgo },
    ...(hasPlan ? { openPlan: openPlan({ status: 'running', currentStepStatus: 'running' }) } : {}),
    round: { status: 'running', canContinue: false, speakers: [
      { botId: 'mimi', activity: hasPlan ? 'step' : 'reply', executionStatus: 'queued', sessionId: null },
      { botId: 'xiaoman', activity: 'reply', executionStatus: 'running', sessionId: 'lane-xiaoman' },
    ] },
  })];
  const view = await renderSidebar();
  expect(screen.queryByTestId('bot-group-running')).toBeNull();
  expect(screen.getByText('bots.groupChat.sidebar.preview:{"name":"咪咪","text":"周六去莫干山"}')).toBeTruthy();
  const row = view.container.querySelector('[data-bot-group-id="g1"]')!;
  expect(row.querySelector('[data-teammate-timestamp]')?.textContent).not.toBe('bots.list.justNow');
});

describe('icon strip mentions', () => {
  const mentionLabel = 'bots.groupChat.server.thread.hintMentioned';
  const switchView = () => {
    const wasIcons = readTeammatesViewMode('owner') === 'icons';
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: wasIcons ? 'ccAgent.sidebar.viewStyleListWide' : 'bots.list.viewIcons' }));
  };
  afterEach(() => window.localStorage.clear());

  it('counts only new group messages in icon mode until undo', async () => {
    writeTeammatesViewMode('owner', 'icons');
    mocks.profiles = [];
    const row = (...ids: string[]) => group({
      notificationMode: 'all',
      serverUnread: { count: ids.length, mentioned: false },
      unreadEvents: ids.map(id => ({ root: '', id, listed: true, mentioned: false })),
    });
    mocks.groups = [row('a')];
    const view = await renderSidebar();
    let result!: ReturnType<typeof clearLocalUnread>;
    act(() => { result = clearLocalUnread(); });
    expect(result.cleared).toBe(1);
    view.unmount();
    mocks.groups = [row('a', 'b')];
    const next = await renderSidebar();
    const count = () => next.container.querySelector('[data-teammate-unread-count]')?.textContent;
    expect(count()).toBe('1');
    act(() => result.undo());
    expect(count()).toBe('2');
    expect(mocks.groups[0].serverUnread?.count).toBe(2);
  });

  it('keeps an assistant task error off the group row and avatar while showing group mentions', async () => {
    writeTeammatesViewMode('owner', 'list');
    mocks.profiles = [];
    mocks.groups = [group({ assistantSessionIds: ['group-assistant'], teammateActivity: { phase: 'idle' },
      serverUnread: { count: 2, mentioned: true } })];
    mocks.sessions = [{
      id: 'group-assistant', title: 'Group assistant', userId: 'owner', workingDir: null, workspaceKind: 'dialogue',
      model: 'test', effort: 'medium', permissionMode: 'default', sdkSessionId: null, totalTokenUsage: 0,
      totalCostUsd: 0, contextTokens: 0, contextWindow: 0, fastMode: false, clearedAt: null, pinnedAt: null,
      userSendAt: null, status: 'active', agentKind: 'codex', extraDirs: [],
      createdAt: '2026-12-10T17:00:00Z', updatedAt: '2026-12-10T17:00:00Z',
    }];
    mocks.islandActivity = new Map([['group-assistant', { sessionId: 'group-assistant', phase: 'error' }]]);

    const view = await renderSidebar();
    const row = view.container.querySelector('[data-bot-group-id="g1"]')!;
    expect(row.querySelector('[data-testid="bot-nested-toggle"]')).not.toBeNull();
    expect(row.querySelector('[data-teammate-unread-count]')?.textContent).toBe('2');
    expect(row.querySelector('[data-teammate-row-status] [data-teammate-status="error"]')).toBeNull();

    switchView();
    const avatar = screen.getByRole('button', { name: /^周末出游 ·/ });
    expect(avatar.querySelector('[data-teammate-status="error"]')).toBeNull();
    expect(avatar.querySelector('[data-teammate-mention]')).not.toBeNull();
  });

  it('shows minimal-ink numeric badges on group avatars for both ordinary unread and @me mentions', async () => {
    mocks.groups = [
      group({ speakingBotIds: ['mimi'], serverUnread: { count: 2, mentioned: true } }),
      group({ id: 'g2', name: '读书会', teammateActivity: { phase: 'idle' }, serverUnread: { count: 1, mentioned: false } }),
    ];
    mocks.islandActivity = new Map([['lane-mimi', { sessionId: 'lane-mimi', phase: 'running' }]]);
    const view = await renderSidebar();
    switchView();
    const marked = screen.getByRole('button', {
      name: new RegExp(`^周末出游 · bots\\.avatarStatus\\.unread · .* · ${mentionLabel}$`),
    });
    expect(marked.querySelectorAll('[data-teammate-status]')).toHaveLength(1);
    const mentionPill = marked.querySelector<HTMLElement>('[data-teammate-mention]');
    expect(mentionPill?.getAttribute('data-teammate-status')).not.toBe('running');
    expect(mentionPill?.textContent).toBe('2');
    expect(mentionPill?.className).toContain('teammate-unread-pill-mention');
    const plain = screen.getByRole('button', { name: /^读书会 · / });
    expect(plain.getAttribute('aria-label')).not.toContain(mentionLabel);
    const plainPill = plain.querySelector<HTMLElement>('[data-teammate-unread-count]');
    expect(plainPill?.textContent).toBe('1');
    expect(plainPill?.className).toContain('teammate-unread-pill');
    expect(plainPill?.className).toContain('teammate-unread-pill-single');
    expect(plainPill?.className).not.toContain('teammate-unread-pill-mention');
    expect(plain.querySelectorAll('[data-teammate-mention]')).toHaveLength(0);
    expect(view.container.querySelector('[data-teammate-header-unread]')).toBeNull();
  });

  it.each([false, true])('keeps normal unread styling without running progress or dot while executing (mentioned: %s)', async mentioned => {
    mocks.profiles = [];
    mocks.groups = [group({ speakingBotIds: ['mimi'], teammateActivity: { phase: 'idle' }, serverUnread: { count: 2, mentioned } })];
    mocks.islandActivity = new Map([['lane-mimi', { sessionId: 'lane-mimi', phase: 'running' }]]);
    const view = await renderSidebar();
    const row = view.container.querySelector('[data-bot-group-id="g1"]')!;
    expect(screen.queryByTestId('bot-group-running')).toBeNull();
    expect(row.querySelector('[data-teammate-unread-count]')?.textContent).toBe('2');
    if (mentioned) {
      expect(row.querySelector('[data-teammate-unread-count] > span')?.className).toContain('bg-[var(--bot-unread-bg)]');
    } else {
      expect(row.querySelector('[data-teammate-unread-count] > span')?.className).not.toContain('bg-[var(--bot-unread-bg)]');
    }
    expect(row.querySelector('[data-teammate-status]')).toBeNull();
    mocks.groups = [group({ speakingBotIds: ['mimi'], teammateActivity: { phase: 'idle' }, serverUnread: { count: 0, mentioned: false } })];
    view.rerender(<TeammatesSection />);
    expect(row.querySelector('[data-teammate-unread-count]')).toBeNull();
    expect(screen.queryByTestId('bot-group-running')).toBeNull();
    switchView();
    expect(view.container.querySelector('[data-teammate-status="running"]')).toBeNull();
  });

  it('keeps the inverse-ink @me badge even when a group nested task is running', async () => {
    writeTeammatesViewMode('owner', 'list');
    mocks.profiles = [];
    mocks.groups = [group({ assistantSessionIds: ['group-task'], serverUnread: { count: 2, mentioned: true } })];
    mocks.sessions = [{
      id: 'group-task', title: 'Group task', userId: 'owner', workingDir: null, workspaceKind: 'dialogue',
      model: 'test', effort: 'medium', permissionMode: 'default', sdkSessionId: null, totalTokenUsage: 0,
      totalCostUsd: 0, contextTokens: 0, contextWindow: 0, fastMode: false, clearedAt: null, pinnedAt: null,
      userSendAt: null, status: 'active', agentKind: 'codex', extraDirs: [],
      createdAt: '2026-12-10T17:00:00Z', updatedAt: '2026-12-10T17:00:00Z',
    }];
    mocks.islandActivity = new Map([['group-task', { sessionId: 'group-task', phase: 'running' }]]);
    const view = await renderSidebar();
    const row = view.container.querySelector('[data-bot-group-id="g1"]')!;
    expect(row.querySelector('[data-teammate-unread-count]')?.textContent).toBe('2');
    expect(row.querySelector('[data-teammate-unread-count] > span')?.className).toContain('bg-[var(--bot-unread-bg)]');
    switchView();
    const avatar = screen.getByRole('button', { name: new RegExp(`^周末出游 · .* · ${mentionLabel}$`) });
    const badge = avatar.querySelector<HTMLElement>('[data-teammate-mention]');
    expect(badge?.textContent).toBe('2');
    expect(badge?.className).toContain('teammate-unread-pill-mention');
  });

  it.each(['completed', 'idle'] as const)('uses a blue count for list group mentions and an inverse-ink count in icon mode (%s)', async phase => {
    mocks.profiles = [];
    mocks.groups = [group({ teammateActivity: { phase }, serverUnread: { count: 12, mentioned: true } })];
    const view = await renderSidebar();
    const count = view.container.querySelector('[data-teammate-unread-count]')!;
    expect(count.textContent).toBe('12');
    expect(count.firstElementChild?.className).toContain('bg-[var(--bot-unread-bg)]');
    expect(count.firstElementChild?.className).toContain('text-[var(--bot-unread-fg)]');
    expect(count.firstElementChild?.getAttribute('aria-label')).toBe(
      `${translate('sidebar.teammateUnreadMessageCount', { count: 12 })} · ${translate('bots.groupChat.server.thread.hintMentioned')}`,
    );
    expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
    switchView();
    const stripBadge = screen.getByRole('button', { name: /^周末出游 ·/ }).querySelector<HTMLElement>('[data-teammate-mention]');
    expect(stripBadge?.textContent).toBe('12');
    expect(stripBadge?.className).toContain('teammate-unread-pill-mention');
    mocks.groups = [group({ teammateActivity: { phase }, serverUnread: { count: 0, mentioned: false } })];
    view.rerender(<TeammatesSection />);
    switchView();
    expect(view.container.querySelector('[data-teammate-unread-count]')).toBeNull();
    expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
  });

  it('shows ordinary group unread as a neutral pill on the strip avatar capped at 99+, clearing on read', async () => {
    mocks.groups = [group({ teammateActivity: { phase: 'idle' }, serverUnread: { count: 120, mentioned: false } })];
    const view = await renderSidebar();
    expect(view.container.querySelector('[data-teammate-unread-count]')?.textContent).toBe('99+');
    expect(view.container.querySelector('[data-teammate-unread-count] > span')?.className).not.toContain('bg-[var(--bot-unread-bg)]');
    expect(view.container.querySelector('[data-teammate-header-unread]')).toBeNull();
    switchView();
    const avatar = screen.getByRole('button', { name: /^周末出游 · / });
    const badge = avatar.querySelector<HTMLElement>('[data-teammate-unread-count]');
    expect(badge?.textContent).toBe('99+');
    expect(badge?.className).toContain('teammate-unread-pill');
    expect(badge?.className).not.toContain('teammate-unread-pill-single');
    expect(view.container.querySelector('[data-teammate-header-unread]')).toBeNull();
    mocks.groups = [group({ teammateActivity: { phase: 'idle' }, serverUnread: { count: 0, mentioned: false } })];
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
    expect(view.container.querySelector('[data-teammate-unread-count]')).toBeNull();
    expect(view.container.querySelector('[data-teammate-header-unread]')).toBeNull();
  });

  it('treats ordinary bot replies as normal unread with a numeric pill on avatars', async () => {
    mocks.profiles = [];
    mocks.groups = [group({ teammateActivity: { phase: 'completed' }, serverUnread: { count: 3, mentioned: false } })];
    const view = await renderSidebar();
    const row = view.container.querySelector('[data-bot-group-id="g1"]')!;
    const status = row.querySelector('[data-teammate-row-status]')!;
    expect(status.querySelector('[data-teammate-unread-count]')?.textContent).toBe('3');
    expect(status.querySelector('[data-teammate-status="done"]')).toBeNull();
    switchView();
    const avatar = screen.getByRole('button', { name: /^周末出游 · / });
    expect(avatar.querySelector('[data-teammate-unread-count]')?.textContent).toBe('3');
    expect(avatar.querySelector('[data-teammate-status="done"]')).toBeNull();
    expect(view.container.querySelector('[data-teammate-header-unread]')).toBeNull();
    mocks.groups = [group({ teammateActivity: { phase: 'completed' }, serverUnread: { count: 0, mentioned: false } })];
    view.rerender(<TeammatesSection />);
    expect(view.container.querySelector('[data-teammate-status]')).toBeNull();
    expect(view.container.querySelector('[data-teammate-unread-count]')).toBeNull();
    switchView();
    expect(view.container.querySelector('[data-teammate-unread-count]')).toBeNull();
  });

  it.each(['completed', 'idle'] as const)('surfaces hidden %s ordinary unread groups on +N overflow and header aggregate', async (phase) => {
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { this.callback([{ contentRect: { width: 48 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    try {
      mocks.groups = [group({ teammateActivity: { phase }, serverUnread: { count: 3, mentioned: false } })];
      const view = await renderSidebar();
      switchView();
      const more = screen.getByRole('button', {
        name: `bots.list.sectionExpand · +3 · ${translate('sidebar.teammateUnreadMessageCount', { count: 3 })}`,
      });
      expect(more.querySelector('[data-teammate-status="unread"]')).not.toBeNull();
      expect(view.container.querySelector('[data-teammate-header-unread]')?.textContent).toBe('3');
      mocks.groups = [group({ teammateActivity: { phase }, serverUnread: { count: 0, mentioned: false } })];
      view.rerender(<TeammatesSection />);
      expect(more.querySelector('[data-teammate-status]')).toBeNull();
      expect(view.container.querySelector('[data-teammate-header-unread]')).toBeNull();
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('respects group notificationMode in expanded list, collapsed section, and icon strip', async () => {
    mocks.profiles = [];
    mocks.groups = [
      group({ id: 'g-all', name: '关注群', notificationMode: 'all', serverUnread: { count: 6, mentioned: false } }),
      group({ id: 'g-muted', name: '静音大群', notificationMode: 'none', serverUnread: { count: 5, mentioned: true } }),
      group({ id: 'g-mentions-plain', name: '仅提及无at', notificationMode: 'mentions', serverUnread: { count: 4, mentioned: false } }),
      group({ id: 'g-mentions-hit', name: '仅提及有at', notificationMode: 'mentions', serverUnread: { count: 2, mentioned: true } }),
    ];
    const view = await renderSidebar();

    expect(view.container.querySelector('[data-bot-group-id="g-all"] [data-teammate-unread-count]')?.textContent).toBe('6');
    expect(view.container.querySelector('[data-bot-group-id="g-muted"] [data-teammate-muted="none"]')).not.toBeNull();
    expect(view.container.querySelector('[data-bot-group-id="g-muted"] [data-teammate-unread-count]')).toBeNull();
    expect(view.container.querySelector('[data-bot-group-id="g-mentions-plain"] [data-teammate-muted="mentions"]')).not.toBeNull();
    expect(view.container.querySelector('[data-bot-group-id="g-mentions-plain"] [data-teammate-unread-count]')).toBeNull();
    expect(view.container.querySelector('[data-bot-group-id="g-mentions-hit"] [data-teammate-unread-count]')?.textContent).toBe('2');
    expect(view.container.querySelector('[data-bot-group-id="g-mentions-hit"] [data-teammate-unread-count] > span')?.className).toContain('bg-[var(--bot-unread-bg)]');

    switchView();
    expect(view.container.querySelector('[data-teammate-header-unread]')).toBeNull();
    const allAvatar = view.container.querySelector('[data-bot-group-id="g-all"]')!;
    expect(allAvatar.querySelector('[data-teammate-unread-count]')?.textContent).toBe('6');
    expect(allAvatar.querySelector('[data-teammate-unread-count]')?.className).toContain('teammate-unread-pill');
    const mentionAvatar = view.container.querySelector('[data-bot-group-id="g-mentions-hit"]')!;
    expect(mentionAvatar.querySelector('[data-teammate-mention]')?.textContent).toBe('2');
    expect(mentionAvatar.querySelector('[data-teammate-mention]')?.className).toContain('teammate-unread-pill-mention');
    expect(view.container.querySelector('[data-bot-group-id="g-muted"] [data-teammate-status]')).toBeNull();
    const mutedMentionsAvatar = view.container.querySelector('[data-bot-group-id="g-mentions-plain"]')!;
    expect(mutedMentionsAvatar.querySelector('[data-teammate-muted-unread]')).not.toBeNull();
    expect(mutedMentionsAvatar.querySelector('[data-teammate-unread-count]')).toBeNull();

    switchView();
    fireEvent.click(screen.getByRole('button', { name: 'bots.title' }));
    expect(view.container.querySelector('[data-bot-group-id="g-all"]')).not.toBeNull();
    expect(view.container.querySelector('[data-bot-group-id="g-muted"]')).toBeNull();
    expect(view.container.querySelector('[data-bot-group-id="g-mentions-plain"]')).toBeNull();
    expect(view.container.querySelector('[data-bot-group-id="g-mentions-hit"]')).not.toBeNull();
  });

  it('reveals unread groups beyond the preview limit when clicking the header unread aggregate', async () => {
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { this.callback([{ contentRect: { width: 220 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    try {
      mocks.profiles = [];
      mocks.groups = [
        ...Array.from({ length: 5 }, (_, index) =>
          group({
            id: `g-read-${index}`,
            name: `已读群${index}`,
            updatedAt: 1000 - index,
            serverUnread: { count: 0, mentioned: false },
          }),
        ),
        group({
          id: 'g-tail-unread',
          name: '第六个未读群',
          updatedAt: 10,
          notificationMode: 'all',
          serverUnread: { count: 7, mentioned: false },
        }),
      ];
      const view = await renderSidebar();
      expect(view.container.querySelector('[data-bot-group-id="g-tail-unread"]')).toBeNull();
      switchView();
      const headerBadge = view.container.querySelector<HTMLButtonElement>('[data-teammate-header-unread]');
      expect(headerBadge?.textContent).toBe('7');
      fireEvent.click(headerBadge!);
      expect(view.container.querySelector('[data-bot-group-id="g-tail-unread"] [data-teammate-unread-count]')?.textContent).toBe('7');
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('keeps completed tasks out of group avatars and the collapsed sidebar', async () => {
    mocks.profiles = [];
    mocks.groups = [group({ notificationMode: 'none', assistantSessionIds: ['group-task'] })];
    mocks.sessions = [{
      id: 'group-task', title: 'Group task', userId: 'owner', workingDir: null, workspaceKind: 'dialogue',
      model: 'test', effort: 'medium', permissionMode: 'default', sdkSessionId: null, totalTokenUsage: 0,
      totalCostUsd: 0, contextTokens: 0, contextWindow: 0, fastMode: false, clearedAt: null, pinnedAt: null,
      userSendAt: null, status: 'active', agentKind: 'codex', extraDirs: [],
      createdAt: '2026-12-10T17:00:00Z', updatedAt: '2026-12-10T17:00:00Z',
    }];
    addSessionAttention('group-task', 'done');
    try {
      const view = await renderSidebar();
      const row = () => view.container.querySelector('[data-bot-group-id="g1"]');
      expect(row()).not.toBeNull();
      expect(row()?.querySelector('[data-teammate-status="done"]')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'bots.title' }));
      expect(row()).toBeNull();

      mocks.groups = [{ ...mocks.groups[0]!, notificationMode: 'mentions' }];
      view.rerender(<TeammatesSection />);
      expect(row()).toBeNull();
      mocks.groups = [{ ...mocks.groups[0]!, serverUnread: { count: 1, mentioned: true } }];
      view.rerender(<TeammatesSection />);
      expect(row()).not.toBeNull();
    } finally {
      act(() => { clearSessionAttention('group-task'); });
    }
  });

  it('drops the mark once the mention is no longer unread', async () => {
    mocks.groups = [group({ serverUnread: { count: 0, mentioned: true } })];
    const view = await renderSidebar();
    switchView();
    expect(screen.getByRole('button', { name: '周末出游' })).toBeTruthy();
    expect(view.container.querySelector('[data-teammate-mention]')).toBeNull();
  });

  it('carries a hidden group mention onto the +N overflow entry', async () => {
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { this.callback([{ contentRect: { width: 48 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    try {
      mocks.groups = [group({ serverUnread: { count: 1, mentioned: true } })];
      await renderSidebar();
      switchView();
      const expectedName = `bots.list.sectionExpand · +3 · ${translate('sidebar.teammateUnreadMessageCount', { count: 1 })} · ${mentionLabel}`;
      const more = screen.getByRole('button', { name: expectedName });
      expect(more.querySelector('[data-teammate-mention]')).not.toBeNull();
      fireEvent.pointerEnter(more);
      fireEvent.pointerMove(more, { pointerType: 'mouse' });
      expect(await screen.findByRole('tooltip', { name: expectedName })).toBeTruthy();
    } finally {
      globalThis.ResizeObserver = original;
    }
  });
});


describe('group row line', () => {
  const preview = (name: string, text: string) => `bots.groupChat.sidebar.preview:${JSON.stringify({ name, text })}`;
  it('quotes a task card as its speaker and 「[任务] 标题」, inside the one row button', async () => {
    mocks.groups = [group({ lastMessage: { authorKind: 'bot', authorName: '阿布', preview: '修登录', createdAt: 10, task: true } })];
    const view = await renderSidebar();
    const line = screen.getByText(preview('阿布', '[bots.groupChat.task.label] 修登录'));
    expect(view.container.querySelectorAll('[data-bot-group-id="g1"] button')).toHaveLength(1);
    fireEvent.click(line);
    expect(mocks.navigate).toHaveBeenLastCalledWith('/bots/groups/g1');
  });

  it('keeps the line while a teammate works and gives way only to a confirmation hint', async () => {
    mocks.groups = [group({ speakingBotIds: ['mimi'] })];
    await renderSidebar();
    expect(screen.queryByTestId('bot-group-running')).toBeNull();
    expect(screen.getByText(preview('阿布', '下午 有小概率阵雨'))).toBeTruthy();
    mocks.islandActivity = new Map([['lane-mimi', { sessionId: 'lane-mimi', phase: 'needs-interaction' }]]);
    act(() => mocks.islandListeners.forEach((listener) => listener()));
    expect(screen.getByTestId('bot-group-running')).toBeTruthy();
    expect(screen.queryByText(preview('阿布', '下午 有小概率阵雨'))).toBeNull();
  });
});

describe('server group own-agent working status', () => {
  const members = [
    { botId: 'cindy', actorKind: 'bot' as const, assistant: true, isOwned: false, name: 'Cindy', avatar: '', avatarColor: 'violet', status: 'active' as const },
    { botId: 'mimi', actorKind: 'bot' as const, isOwned: true, name: '咪咪', avatar: '', avatarColor: 'blue', status: 'active' as const },
    { botId: 'peer-bot', actorKind: 'bot' as const, isOwned: false, name: '别人伙伴', ownerName: 'Ann', avatar: '', avatarColor: 'emerald', status: 'active' as const },
  ];
  const switchView = () => {
    const wasIcons = readTeammatesViewMode('owner') === 'icons';
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: wasIcons ? 'ccAgent.sidebar.viewStyleListWide' : 'bots.list.viewIcons' }));
  };
  afterEach(() => window.localStorage.clear());

  it.each([
    { label: 'peer-requested Cindy', speaker: { botId: 'cindy', executionId: 'e1', isSelfRequested: false, executionStatus: 'running' as const, sessionId: null, activity: 'reply' as const } },
    { label: 'peer companion', speaker: { botId: 'peer-bot', executionId: 'e2', isSelfRequested: true, executionStatus: 'running' as const, sessionId: null, activity: 'reply' as const } },
  ])('hides working indicator in list and icon modes when only $label is running', async ({ speaker }) => {
    mocks.profiles = [];
    mocks.groups = [group({
      serverBacked: true,
      members,
      speakingBotIds: [speaker.botId],
      teammateActivity: { phase: 'idle' },
      round: { status: 'running', canContinue: false, othersActive: true, speakers: [speaker] },
    })];
    const view = await renderSidebar();
    expect(screen.queryByTestId('bot-group-running')).toBeNull();
    expect(view.container.querySelector('[data-teammate-status="running"]')).toBeNull();
    switchView();
    const button = screen.getByRole('button', { name: '周末出游' });
    expect(button.getAttribute('aria-label')).not.toContain('bots.avatarStatus.running');
    expect(view.container.querySelector('[data-teammate-status="running"]')).toBeNull();
  });

  it.each([
    { label: 'self-requested Cindy', speaker: { botId: 'cindy', executionId: 'e1', isSelfRequested: true, executionStatus: 'running' as const, sessionId: null, activity: 'reply' as const } },
    { label: 'own companion alongside peer Cindy', speaker: { botId: 'mimi', executionId: 'e2', isSelfRequested: false, executionStatus: 'running' as const, sessionId: 'lane-mimi', activity: 'reply' as const } },
  ])('keeps the group preview for own agents ($label)', async ({ speaker }) => {
    mocks.profiles = [];
    mocks.groups = [group({
      serverBacked: true,
      members,
      speakingBotIds: ['peer-bot', speaker.botId],
      teammateActivity: { phase: 'running' },
      round: { status: 'running', canContinue: false, othersActive: true, speakers: [
        { botId: 'peer-bot', executionId: 'e0', isSelfRequested: false, executionStatus: 'running', sessionId: null, activity: 'reply' },
        speaker,
      ] },
    })];
    const view = await renderSidebar();
    expect(screen.queryByTestId('bot-group-running')).toBeNull();
    switchView();
    expect(screen.getByRole('button', { name: '周末出游' })).toBeTruthy();
    expect(view.container.querySelector('[data-teammate-status="running"]')).toBeNull();
  });

  it('opens a group chat in a new window on primary-mod click, middle click, and context menu', async () => {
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
      mocks.groups = [group()];
      await renderSidebar();
      const row = screen.getByRole('button', { name: '周末出游' });
      const line = screen.getByText('bots.groupChat.sidebar.preview:{"name":"阿布","text":"下午 有小概率阵雨"}');

      fireEvent.click(row, { metaKey: true });
      fireEvent(line, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
      expect(openSessionInNewWindow).toHaveBeenNthCalledWith(1, '/bots/groups/g1', undefined, undefined);
      expect(openSessionInNewWindow).toHaveBeenNthCalledWith(2, '/bots/groups/g1', undefined, undefined);
      expect(mocks.navigate).not.toHaveBeenCalled();

      fireEvent.contextMenu(row);
      const menuItem = await screen.findByRole('menuitem', { name: 'rightSidebar.tabs.contextMenu.openInWindow' });
      fireEvent.click(menuItem);
      expect(openSessionInNewWindow).toHaveBeenNthCalledWith(3, '/bots/groups/g1');
    } finally {
      (window as unknown as { electronAPI: unknown }).electronAPI = prevApi;
    }
  });
});

describe('locally hidden groups', () => {
  const hideLocallyKey = 'bots.groupChat.lifecycle.hideLocally';
  const hideOnAllDevicesKey = 'bots.groupChat.lifecycle.hideOnAllDevices';
  const locallyHiddenGroupsKey = 'bots.groupChat.lifecycle.locallyHiddenGroups';
  beforeEach(() => window.localStorage.clear());
  afterEach(() => {
    window.localStorage.clear();
    mocks.ownerId = 'owner';
    writeTeammatesViewMode('owner', 'list');
  });

  async function hideGroupLocally(name: string) {
    fireEvent.contextMenu(screen.getByRole('button', { name }));
    fireEvent.click(await screen.findByRole('menuitem', { name: hideLocallyKey }));
  }

  async function openLocallyHiddenDialog() {
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: locallyHiddenGroupsKey }));
  }

  it('hides only on this device, survives remount, keeps the pin preference, and can be entered and restored from the hidden section', async () => {
    writePinnedBotGroups('owner', { g1: 321 });
    mocks.groups = [group(), group({ id: 'g2', name: '读书会' })];
    const view = await renderSidebar();
    expect(screen.getByText('周末出游')).toBeTruthy();

    fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
    expect(screen.queryByRole('menuitem', { name: hideOnAllDevicesKey })).toBeNull();
    fireEvent.click(await screen.findByRole('menuitem', { name: hideLocallyKey }));

    await waitFor(() => expect(screen.queryByText('周末出游')).toBeNull());
    expect(screen.getByText('读书会')).toBeTruthy();
    expect(mocks.manage).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.refreshGroups).not.toHaveBeenCalled();
    expect(readLocallyHiddenBotGroupIds('owner')).toEqual(['g1']);
    expect(readLocallyHiddenBotGroupIds('other-owner')).toEqual([]);
    expect(readPinnedBotGroups('owner')).toEqual({ g1: 321 });

    view.unmount();
    const remounted = await renderSidebar();
    expect(screen.queryByText('周末出游')).toBeNull();
    expect(screen.getByText('读书会')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'bots.list.showHidden' }));
    fireEvent.click(await screen.findByRole('button', { name: '周末出游' }));
    expect(mocks.navigate).toHaveBeenLastCalledWith('/bots/groups/g1');

    fireEvent.click(screen.getByRole('button', { name: 'bots.list.unhideNamed:{"name":"周末出游"}' }));
    await waitFor(() => expect(remounted.container.querySelector('[data-bot-group-id="g1"] [aria-label="bots.list.pinned"]')).not.toBeNull());
    expect(readLocallyHiddenBotGroupIds('owner')).toEqual([]);
    expect(readPinnedBotGroups('owner')).toEqual({ g1: 321 });
    expect(mocks.manage).not.toHaveBeenCalled();
  });

  it('keeps a recovery entry reachable after every group is hidden locally', async () => {
    mocks.profiles = [];
    mocks.groups = [group(), group({ id: 'g2', name: '读书会' })];
    const view = await renderSidebar();
    await hideGroupLocally('周末出游');
    await waitFor(() => expect(screen.queryByText('周末出游')).toBeNull());
    await hideGroupLocally('读书会');
    await waitFor(() => expect(view.container.querySelector('[data-bot-group-id="g2"]')).toBeNull());
    expect(view.container.querySelector('[data-bot-group-id="g1"]')).toBeNull();
    expect(readLocallyHiddenBotGroupIds('owner')).toEqual(['g1', 'g2']);
    expect(mocks.manage).not.toHaveBeenCalled();

    await openLocallyHiddenDialog();
    expect(await screen.findByText('周末出游')).toBeTruthy();
    expect(screen.getByText('读书会')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.list.unhideNamed:{"name":"读书会"}' }));
    await waitFor(() => expect(view.container.querySelector('[data-bot-group-id="g2"]')).not.toBeNull());
    expect(screen.queryByRole('button', { name: 'bots.list.unhideNamed:{"name":"读书会"}' })).toBeNull();
    expect(readLocallyHiddenBotGroupIds('owner')).toEqual(['g1']);

    fireEvent.click(screen.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
    expect(view.container.querySelector('[data-bot-group-id="g2"]')).not.toBeNull();
    expect(view.container.querySelector('[data-bot-group-id="g1"]')).toBeNull();
    expect(mocks.manage).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('isolates locally hidden groups by account', async () => {
    mocks.groups = [group()];
    writeLocallyHiddenBotGroupIds('other-owner', ['g1']);
    const view = await renderSidebar();
    await hideGroupLocally('周末出游');
    await waitFor(() => expect(screen.queryByText('周末出游')).toBeNull());
    expect(readLocallyHiddenBotGroupIds('owner')).toEqual(['g1']);
    expect(readLocallyHiddenBotGroupIds('other-owner')).toEqual(['g1']);

    mocks.ownerId = 'other-owner';
    view.rerender(<TeammatesSection />);
    await waitFor(() => expect(screen.queryByText('周末出游')).toBeNull());
    expect(readLocallyHiddenBotGroupIds('other-owner')).toEqual(['g1']);

    act(() => {
      writeLocallyHiddenBotGroupIds('other-owner', []);
      window.dispatchEvent(new StorageEvent('storage', { key: 'sidebar.locallyHiddenBotGroups.v1.owner.other-owner' }));
    });
    await waitFor(() => expect(screen.getByText('周末出游')).toBeTruthy());
    expect(readLocallyHiddenBotGroupIds('owner')).toEqual(['g1']);

    mocks.ownerId = 'owner';
    view.rerender(<TeammatesSection />);
    await waitFor(() => expect(screen.queryByText('周末出游')).toBeNull());
  });

  it('isolates locally hidden groups between devices of the same account using independent local storage', async () => {
    mocks.groups = [group()];
    const originalStorage = window.localStorage;
    const createStorage = () => {
      const backing = new Map<string, string>();
      const storage: Storage = {
        get length() {
          return backing.size;
        },
        clear() {
          backing.clear();
        },
        getItem(key: string) {
          return backing.get(key) ?? null;
        },
        setItem(key: string, value: string) {
          backing.set(key, String(value));
        },
        removeItem(key: string) {
          backing.delete(key);
        },
        key(index: number) {
          return Array.from(backing.keys())[index] ?? null;
        },
      };
      return storage;
    };
    const installStorage = (storage: Storage) => {
      Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    };
    const deviceAStorage = createStorage();
    const deviceBStorage = createStorage();
    try {
      installStorage(deviceAStorage);
      const deviceA = await renderSidebar();
      await hideGroupLocally('周末出游');
      await waitFor(() => expect(screen.queryByText('周末出游')).toBeNull());
      expect(readLocallyHiddenBotGroupIds('owner')).toEqual(['g1']);
      deviceA.unmount();

      installStorage(deviceBStorage);
      expect(readLocallyHiddenBotGroupIds('owner')).toEqual([]);
      const deviceB = await renderSidebar();
      expect(screen.getByText('周末出游')).toBeTruthy();
      expect(deviceB.container.querySelector('[data-bot-group-id="g1"]')).not.toBeNull();
      expect(mocks.manage).not.toHaveBeenCalled();
      deviceB.unmount();

      installStorage(deviceAStorage);
      expect(readLocallyHiddenBotGroupIds('owner')).toEqual(['g1']);
      const deviceAReturned = await renderSidebar();
      expect(screen.queryByText('周末出游')).toBeNull();
      expect(deviceAReturned.container.querySelector('[data-bot-group-id="g1"]')).toBeNull();
      expect(mocks.manage).not.toHaveBeenCalled();
    } finally {
      installStorage(originalStorage);
    }
  });

  it('keeps a locally hidden group put when the preference write fails and lets the user retry', async () => {
    mocks.groups = [group()];
    await renderSidebar();
    const error = vi.spyOn(toast, 'error').mockReturnValue('toast');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    await hideGroupLocally('周末出游');
    expect(error).toHaveBeenCalledWith('bots.groupChat.lifecycle.hideLocallyFailed');
    expect(screen.getByText('周末出游')).toBeTruthy();
    expect(readLocallyHiddenBotGroupIds('owner')).toEqual([]);

    await hideGroupLocally('周末出游');
    await waitFor(() => expect(screen.queryByText('周末出游')).toBeNull());
    expect(readLocallyHiddenBotGroupIds('owner')).toEqual(['g1']);
    expect(mocks.manage).not.toHaveBeenCalled();
  });

  it('distinguishes this-device hiding from the all-devices removal and keeps its confirmation and capability check', async () => {
    mocks.groups = [group({ serverBacked: true, supportsListRemoval: true, revision: 3 })];
    mocks.pathname = '/bots/groups/g1';
    mocks.params = { groupId: 'g1' };
    await renderSidebar();

    fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
    expect(await screen.findByRole('menuitem', { name: hideLocallyKey })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: hideOnAllDevicesKey })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: hideLocallyKey }));
    await waitFor(() => expect(screen.queryByText('周末出游')).toBeNull());
    expect(mocks.manage).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(readLocallyHiddenBotGroupIds('owner')).toEqual(['g1']);

    await openLocallyHiddenDialog();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.list.unhideNamed:{"name":"周末出游"}' }));
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
    expect(await screen.findByRole('button', { name: '周末出游' })).toBeTruthy();

    fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: hideOnAllDevicesKey }));
    await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'g1', action: { type: 'hide' } }));
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: hideOnAllDevicesKey,
      confirmText: hideOnAllDevicesKey,
      description: 'bots.groupChat.lifecycle.hideNote',
    }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots');
    expect(readLocallyHiddenBotGroupIds('owner')).toEqual([]);
  });
});

describe('group pinning and unpinning', () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => window.localStorage.clear());

  const visibleOrder = (container: HTMLElement, names: readonly string[]) =>
    Array.from(container.querySelectorAll('button'))
      .map((row) => names.find((name) => {
        const label = row.getAttribute('aria-label');
        if (label === name) return true;
        return Array.from(row.querySelectorAll('span')).some((node) => node.textContent === name);
      }))
      .filter((name): name is string => Boolean(name));

  it('pins and unpins a group from the context menu, persists across remount, and keeps pin order with bots', async () => {
    mocks.profiles = [
      { ...bot('mimi', '咪咪'), lastMessageAt: 500 },
      { ...bot('xiaoman', '小满'), pinnedAt: 100, lastMessageAt: 10 },
    ];
    mocks.groups = [
      group({ id: 'g1', name: '周末出游', lastMessage: { ...group().lastMessage!, createdAt: 20 } }),
      group({ id: 'g2', name: '读书会', lastMessage: { ...group().lastMessage!, createdAt: 300 } }),
    ];

    const view = await renderSidebar();
    const names = ['咪咪', '小满', '周末出游', '读书会'];
    expect(visibleOrder(view.container, names)).toEqual(['小满', '咪咪', '读书会', '周末出游']);
    expect(view.container.querySelector('[data-bot-group-id="g1"] [aria-label="bots.list.pinned"]')).toBeNull();

    fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));

    expect(visibleOrder(view.container, names)).toEqual(['周末出游', '小满', '咪咪', '读书会']);
    expect(view.container.querySelector('[data-bot-group-id="g1"] [aria-label="bots.list.pinned"]')).not.toBeNull();
    expect(readPinnedBotGroups('owner').g1).toBeGreaterThan(100);

    mocks.profiles = [
      { ...bot('mimi', '咪咪'), lastMessageAt: 500 },
      { ...bot('xiaoman', '小满'), pinnedAt: 100, lastMessageAt: 999 },
    ];
    view.rerender(<TeammatesSection />);
    expect(visibleOrder(view.container, names)).toEqual(['周末出游', '小满', '咪咪', '读书会']);

    view.unmount();
    const remounted = await renderSidebar();
    expect(visibleOrder(remounted.container, names)).toEqual(['周末出游', '小满', '咪咪', '读书会']);
    expect(remounted.container.querySelector('[data-bot-group-id="g1"] [aria-label="bots.list.pinned"]')).not.toBeNull();

    fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.unpin' }));

    expect(visibleOrder(remounted.container, names)).toEqual(['小满', '咪咪', '读书会', '周末出游']);
    expect(remounted.container.querySelector('[data-bot-group-id="g1"] [aria-label="bots.list.pinned"]')).toBeNull();
    expect(readPinnedBotGroups('owner')).toEqual({});
  });

  it('supports pinning/unpinning groups in icon strip mode and syncs cross-window storage updates', async () => {
    writeTeammatesViewMode('owner', 'icons');
    mocks.profiles = [{ ...bot('mimi', '咪咪'), lastMessageAt: 500 }];
    mocks.groups = [group({ id: 'g1', name: '周末出游', lastMessage: { ...group().lastMessage!, createdAt: 10 } })];

    const view = await renderSidebar();
    const stripOrder = () => Array.from(view.container.querySelectorAll('button[aria-label]'))
      .map((btn) => btn.getAttribute('aria-label'))
      .filter((label): label is string => Boolean(label && (label.startsWith('咪咪') || label.startsWith('周末出游'))));

    expect(stripOrder()).toEqual(['咪咪', '周末出游']);
    fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));
    expect(stripOrder()).toEqual(['周末出游 · bots.list.pinned', '咪咪']);

    act(() => {
      writePinnedBotGroups('owner', {});
      window.dispatchEvent(new StorageEvent('storage', { key: 'sidebar.pinnedBotGroups.v1.owner.owner' }));
    });
    expect(stripOrder()).toEqual(['咪咪', '周末出游']);
  });

  it('keeps the group unpinned and lets the user retry after a failed preference write', async () => {
    mocks.groups = [group()];
    const view = await renderSidebar();
    const row = screen.getByRole('button', { name: '周末出游' });
    const error = vi.spyOn(toast, 'error').mockReturnValue('toast');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });

    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));
    expect(error).toHaveBeenCalledWith('bots.list.pinFailed');
    expect(view.container.querySelector('[aria-label="bots.list.pinned"]')).toBeNull();

    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.list.pin' }));
    expect(readPinnedBotGroups('owner').g1).toBeGreaterThan(0);
  });

  it('clears a group pin when the group is archived from the context menu', async () => {
    writePinnedBotGroups('owner', { g1: 200 });
    mocks.groups = [group({
      id: 'g1',
      name: '周末出游',
      serverBacked: true,
      archived: false,
      revision: 3,
      members: [{ ...group().members[0]!, isOwned: true, role: 'owner' }],
    })];

    await renderSidebar();
    expect(readPinnedBotGroups('owner')).toEqual({ g1: 200 });

    fireEvent.contextMenu(screen.getByRole('button', { name: '周末出游' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.server.settings.archive' }));
    await waitFor(() => expect(mocks.manage).toHaveBeenCalledOnce());
    expect(readPinnedBotGroups('owner')).toEqual({});
  });
});

describe('group pointerDown prefetch', () => {
  it('only reads the server-group disk snapshot on pointerDown before a click commits navigation', async () => {
    const getBotGroup = vi.fn(async () => ({ ok: false as const, errorCode: 'NOT_FOUND' as const, message: 'pending' }));
    window.electronAPI.maker.getBotGroup = getBotGroup;
    window.electronAPI.maker.onBotGroupChanged = () => () => {};
    mocks.groups = [
      group({ id: 'g-active', name: '当前群聊' }),
      group({ id: 'g-local', name: '本地群聊' }),
      group({ id: 'g-server', name: '云端群聊', serverBacked: true }),
    ];
    mocks.params = { groupId: 'g-active' };
    mocks.pathname = '/bots/groups/g-active';

    const view = await renderSidebar();
    const activeRow = view.container.querySelector('[data-bot-group-id="g-active"]')!;
    const localRow = view.container.querySelector('[data-bot-group-id="g-local"]')!;
    const serverRow = view.container.querySelector('[data-bot-group-id="g-server"]')!;

    fireEvent.pointerDown(activeRow, { button: 0 });
    fireEvent.pointerDown(serverRow, { button: 2 });
    fireEvent.pointerDown(serverRow, { button: 0, metaKey: true });
    fireEvent.pointerDown(serverRow, { button: 0, shiftKey: true });
    fireEvent.pointerDown(localRow, { button: 0 });
    expect(getBotGroup).not.toHaveBeenCalled();

    fireEvent.pointerDown(serverRow, { button: 0 });
    expect(getBotGroup.mock.calls).toEqual([['g-server', { cacheOnly: true }]]);

    clearBotGroupDetails();
    getBotGroup.mockClear();
    writeTeammatesViewMode('owner', 'icons');
    view.unmount();
    await renderSidebar();
    fireEvent.pointerDown(screen.getByRole('button', { name: '本地群聊' }), { button: 0 });
    expect(getBotGroup).not.toHaveBeenCalled();
    fireEvent.pointerDown(screen.getByRole('button', { name: '云端群聊' }), { button: 0 });
    expect(getBotGroup.mock.calls).toEqual([['g-server', { cacheOnly: true }]]);
  });
});

describe('collapsed group unread badge edge cases', () => {
  it('switches single-digit, multi-digit, 99+, mention, muted dot, and urgent status priority on TeammateStatusDot', () => {
    const view = render(<TeammateStatusDot status="unread" group unreadCount={7} />);
    const single = view.container.querySelector('[data-teammate-unread-count]')!;
    expect(single.textContent).toBe('7');
    expect(single.className).toContain('teammate-unread-pill-single');
    expect(single.className).not.toContain('teammate-unread-pill-overflow');
    expect(single.className).not.toContain('teammate-unread-pill-mention');
    expect(single.querySelector('.teammate-unread-pill-plus')).toBeNull();

    view.rerender(<TeammateStatusDot status="unread" group unreadCount={12} />);
    const multi = view.container.querySelector('[data-teammate-unread-count]')!;
    expect(multi.textContent).toBe('12');
    expect(multi.className).not.toContain('teammate-unread-pill-single');
    expect(multi.className).not.toContain('teammate-unread-pill-overflow');
    expect(multi.querySelector('.teammate-unread-pill-plus')).toBeNull();

    view.rerender(<TeammateStatusDot status="unread" group unreadCount={100} mentioned />);
    const cappedMention = view.container.querySelector('[data-teammate-unread-count]')!;
    expect(cappedMention.textContent).toBe('99+');
    expect(cappedMention.className).toContain('teammate-unread-pill-overflow');
    expect(cappedMention.className).toContain('teammate-unread-pill-mention');
    expect(cappedMention.querySelector('.teammate-unread-pill-plus')?.textContent).toBe('+');
    expect(cappedMention.getAttribute('data-teammate-mention')).toBe('true');

    view.rerender(<TeammateStatusDot status="idle" group mutedUnread />);
    expect(view.container.querySelector('[data-teammate-muted-unread]')?.className).toContain('teammate-muted-unread-dot');
    expect(view.container.querySelector('[data-teammate-unread-count]')).toBeNull();

    view.rerender(<TeammateStatusDot status="awaiting" group unreadCount={5} mentioned />);
    expect(view.container.querySelector('[data-teammate-unread-count]')).toBeNull();
    expect(view.container.querySelector('[data-teammate-status="awaiting"]')).not.toBeNull();

    view.rerender(<TeammateStatusDot status="error" group unreadCount={5} mutedUnread />);
    expect(view.container.querySelector('[data-teammate-unread-count]')).toBeNull();
    expect(view.container.querySelector('[data-teammate-muted-unread]')).toBeNull();
    expect(view.container.querySelector('[data-teammate-status="error"]')).not.toBeNull();

    view.rerender(<TeammateStatusDot status="idle" group unreadCount={0} />);
    expect(view.container.firstElementChild).toBeNull();
  });

  it('keeps direct unread color on overflow when a hidden direct bot is unread alongside a hidden ordinary group', async () => {
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { this.callback([{ contentRect: { width: 220 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    try {
      writeTeammatesViewMode('owner', 'icons');
      mocks.profiles = [
        { id: 'cindy-main', name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet', channel: 'local', status: 'active', enabled: true, skills: [], capabilities: {}, createdAt: 1, lastMessageAt: 90, sessions: [{ id: 's-cindy', kind: 'chat', role: 'canonical' }] },
        { id: 'b-hidden', name: '隐藏伙伴', avatar: 'cindy://avatar/preset/dash', avatarColor: 'violet', channel: 'local', status: 'active', enabled: true, skills: [], capabilities: {}, createdAt: 1, lastMessageAt: 5, sessions: [{ id: 's-hidden', kind: 'chat', role: 'canonical' }] },
      ];
      mocks.groups = Array.from({ length: 6 }, (_, index) => group({
        id: `g-${index}`,
        name: `群${index}`,
        updatedAt: 80 - index * 10,
        serverUnread: index === 5 ? { count: 4, mentioned: false } : { count: 0, mentioned: false },
      }));

      const view = await renderSidebar();
      const overflowButton = screen.getByRole('button', { name: /\+\d+/ });
      const overflowDotCore = overflowButton.querySelector<HTMLElement>('[data-teammate-status="unread"] > span');
      expect(overflowDotCore?.style.backgroundColor).toBe('var(--bot-avatar-unread-pill-bg)');

      mocks.unreadByBotId = { 'b-hidden': 1 };
      view.rerender(<TeammatesSection />);
      await waitFor(() => {
        const nextCore = screen.getByRole('button', { name: /\+\d+/ }).querySelector<HTMLElement>('[data-teammate-status="unread"] > span');
        expect(nextCore?.style.backgroundColor).toBe('var(--card-status-done)');
      });
    } finally {
      globalThis.ResizeObserver = original;
    }
  });
});
