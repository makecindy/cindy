// @vitest-environment jsdom
import { transferableAbortController } from 'node:util';
import type { ComponentType } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { resumePersistedRemoteCreation } from '@/features/cc-agent/remoteSessionHandoff';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { dispatchDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import {
  hydrateDesktopRemoteOutbox, notifyRemoteOutboxReconnect, registerDesktopRemoteOutboxHandlers,
  resetDesktopRemoteOutboxForTest,
} from '@/lib/desktopRemoteOutbox';
import type { Session } from '@/lib/ccAgent.types';
import type { DesktopRemoteOutboxCreationRecord } from '../../../../main/maker-host/remoteOutboxStoreCore';
import { SessionContentHeader } from '../SessionContentHeader';
import { SessionAttentionUrgencyProvider } from '../contexts/SessionAttentionUrgencyContext';
import { SessionCard } from '../sidebar/SessionCard';
import { SessionItem } from '../sidebar/SessionItem';

const toastMock = vi.hoisted(() => ({ warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() }));
const confirmDialog = vi.hoisted(() => vi.fn(async () => true));
const navigateMock = vi.hoisted(() => vi.fn());
const invoke = vi.hoisted(() => vi.fn());
const defaultInvoke = async (_device: string, channel: string) => {
  if (channel === 'local-db:task-tags:execute') throw new Error('[NOT_FOUND] Task tag operation failed');
  if (channel === 'local-db:sessions:patch-meta') throw new Error('[NOT_FOUND] Session not found');
  if (channel === 'maker:shared-task') return { available: false, detail: null };
  return {};
};

vi.mock('@/lib/toast', () => ({ toast: toastMock }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string) => ({
      'ccAgent.sessionHeader.moreActions': 'More actions',
      'ccAgent.sidebar.sessionMenu.moreActions': 'More actions',
      'ccAgent.sidebar.sessionMenu.pin': 'Pin',
      'ccAgent.sidebar.sessionMenu.unpin': 'Unpin',
      'ccAgent.sidebar.sessionMenu.rename': 'Rename',
      'ccAgent.sidebar.sessionMenu.archived': 'Archive',
      'ccAgent.sidebar.sessionMenu.unarchive': 'Unarchive',
      'ccAgent.sidebar.sessionMenu.delete': 'Delete',
      'ccAgent.sidebar.sessionMenu.moveToProject': 'Move',
      'ccAgent.sidebar.sessionMenu.markAsUnread': 'Mark unread',
      'ccAgent.sidebar.sessionMenu.copySessionLink': 'Copy link',
      'ccAgent.sidebar.sessionMenu.openInNewWindow': 'Open in new window',
      'ccAgent.sidebar.inbox.snooze': 'Snooze',
      'ccAgent.sidebar.sessionMenu.snooze': 'Snooze',
    } as Record<string, string>)[key] ?? key,
  }),
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
}));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({
    sessions: [], isLoading: false, error: null, effectiveIncludeArchived: 'active',
    createSession: vi.fn(), refreshSessions: vi.fn(async () => []), patchLocal: vi.fn(),
  }),
}));
vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcut: () => {},
  useAppShortcutDisplay: () => '',
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'owner', isAuthenticated: true }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: confirmDialog, confirmThree: vi.fn() }),
  useOptionalConfirmDialog: () => ({ confirm: confirmDialog, confirmThree: vi.fn() }),
}));
vi.mock('@/features/cc-agent/hooks/useConfirmTaskArchive', () => ({
  useConfirmTaskArchive: () => vi.fn(async () => true),
  normalizeTaskArchiveConfirmation: (value: unknown) => value,
}));
vi.mock('@/features/cc-agent/hooks/useMarkSessionsRead', () => ({
  useMarkSessionsRead: () => vi.fn(async () => true),
}));
vi.mock('@/features/cc-agent/hooks/useProjectInfo', () => ({
  useAllProjectInfo: () => ({ local: undefined, remote: new Map() }),
}));
vi.mock('@/hooks/useTaskListMode', () => ({
  useTaskListMode: () => ({ mode: 'tasks', setMode: vi.fn() }),
}));
vi.mock('@/hooks/useSessionRunningStatus', () => ({
  useSessionRunningStatus: () => ({ runningSessionIds: new Set() }),
}));
vi.mock('@/hooks/useProjectPickerOptions', () => ({
  useProjectPickerOptions: () => [],
}));
vi.mock('@/features/scheduler/lib/scheduleSessionBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/scheduler/lib/scheduleSessionBinding')>()),
  useSessionBoundSchedules: () => [],
}));
vi.mock('@/features/cc-agent/sidebar/useInboxWorkingTask', () => ({
  useInboxWorkingTask: () => false,
}));
vi.mock('@/features/cc-agent/GitContextBadge', () => ({ GitContextBadge: () => null }));
vi.mock('@/features/cc-agent/OrcaRemoteLeadBadge', () => ({ OrcaRemoteLeadBadge: () => null }));
vi.mock('@/features/bots/BotTaskOwnerChip', () => ({ BotTaskOwnerChip: () => null }));
vi.mock('@/features/cc-agent/SessionOriginChip', () => ({ SessionOriginChip: () => null }));
vi.mock('@/features/cc-agent/SessionDeviceIndicator', () => ({ SessionDeviceIndicator: () => null }));
vi.mock('@/features/cc-agent/sidebar/SessionProjectMenuButton', () => ({
  SessionProjectMenuButton: () => null,
  SessionProjectSettingsDialog: () => null,
}));
vi.mock('@/features/cc-agent/sidebar/ScheduleBindingBadge', () => ({ ScheduleBindingBadge: () => null }));
vi.mock('@/features/cc-agent/sidebar/AutomationSessionButton', () => ({ AutomationSessionButton: () => null }));
vi.mock('@/features/cc-agent/sidebar/RemoteProjectIcon', () => ({ RemoteProjectIcon: () => null }));
vi.mock('@/features/cc-agent/sidebar/NewProjectFromTaskDialog', () => ({ NewProjectFromTaskDialog: () => null }));
vi.mock('@/features/cc-agent/sidebar/SessionShareExportDialog', () => ({ SessionShareExportDialog: () => null }));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  PluginUiSlot: () => null,
  PluginUiSessionMenuItems: () => null,
  readPluginUiEntries: () => [],
}));
vi.mock('@/contexts/PrRefsContext', () => {
  const EMPTY: unknown[] = [];
  const ACTIONS = { registerPrConsumer: vi.fn(() => () => undefined) };
  return {
    usePrRefsForSession: () => EMPTY,
    usePrStatuses: () => ({ statuses: new Map(), fetchStatusesForSession: vi.fn() }),
    usePrActions: () => ACTIONS,
  };
});
vi.mock('@/contexts/WorktreeContext', () => {
  const reportLiveness = vi.fn();
  const refreshObserved = vi.fn();
  return {
    useWorktreeForSession: () => null,
    useReportWorktreeLiveness: () => reportLiveness,
    useObservedWorktreeForSession: () => null,
    useRefreshObservedWorktree: () => refreshObserved,
  };
});
vi.mock('@/components/sidebar/WorktreeBadge', () => ({ WorktreeBadge: () => null }));
vi.mock('@/features/scheduler/lib/scheduleSidebarIndexRuns', () => ({
  loadScheduleSidebarIndexRuns: async () => [],
  findLatestSidebarIndexRunForSession: () => undefined,
}));
vi.mock('@/hooks/useMinuteClock', () => ({ useMinuteClock: () => 0 }));
vi.mock('@/features/bots/BotFollowMark', () => ({ BotFollowMark: () => null, useSessionFollowers: () => [] }));

const sessionId = 'failed-preview';
const deviceId = 'fixture-device';
const clientId = 'first-message';
const failed: DesktopRemoteOutboxCreationRecord = {
  id: 'creation:' + sessionId, kind: 'creation', sessionId, clientId, deviceId, deviceName: 'Fixture',
  title: 'Unsent', state: 'failed', createdAt: 1, updatedAt: 2, localSeq: 1,
  createArgs: { id: sessionId, agentKind: 'codex', workspaceKind: 'project', workingDir: '/project' },
  firstMessage: { clientId, content: 'keep this draft', createdAt: '2026-12-15T00:00:00Z' },
};
let records: DesktopRemoteOutboxCreationRecord[];
const send = vi.fn(async () => true);
const remove = vi.fn(async (id: Pick<typeof failed, 'kind' | 'clientId' | 'sessionId'>) => {
  const before = records.length;
  records = records.filter(row => row.kind !== id.kind || row.clientId !== id.clientId || row.sessionId !== id.sessionId);
  return before > records.length;
});

async function restart() {
  resetDesktopRemoteOutboxForTest();
  remoteProjectsStore.clear();
  remoteProjectsStore.setDeviceSessions(deviceId, 'Fixture', []);
  registerDesktopRemoteOutboxHandlers({
    onRehydrateCreation: record => { void resumePersistedRemoteCreation(record, send); },
  });
  await hydrateDesktopRemoteOutbox('fixture');
  notifyRemoteOutboxReconnect(deviceId);
  return remoteProjectsStore.getCreationPreview(sessionId);
}

async function failedPreview() {
  const preview = await restart();
  expect(preview?.editAfterFailure).toBeTypeOf('function');
  return preview!;
}

function renderHeader(session: Session) {
  return render(<SessionContentHeader session={session} />);
}

function renderSidebar(surface: 'list' | 'card', session: Session, handlers?: {
  onAction?: (...args: unknown[]) => void;
  onRename?: (...args: unknown[]) => void;
}) {
  const Surface = (surface === 'list' ? SessionItem : SessionCard) as unknown as ComponentType<Record<string, unknown>>;
  return render(
    <SessionAttentionUrgencyProvider urgentSessionIds={new Set<string>()}>
      <Surface
        session={session}
        isActive={false}
        isRunning={false}
        hasAttentionNotification={false}
        onClick={() => {}}
        onAction={handlers?.onAction ?? vi.fn()}
        onRename={handlers?.onRename ?? vi.fn()}
        onTogglePin={() => {}}
        onMoveSession={() => {}}
        projectOptions={[]}
      />
    </SessionAttentionUrgencyProvider>,
  );
}

async function openHeaderMenu() {
  await act(async () => {
    fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
  });
}

async function openSidebarMenu() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  });
}

function menuActionUnavailable(name: string) {
  const item = screen.queryByRole('menuitem', { name });
  if (!item) return true;
  return item.getAttribute('aria-disabled') === 'true' || item.hasAttribute('data-disabled');
}

function invokedChannels() {
  return invoke.mock.calls.map(call => call[1] as string);
}

async function tryRenameByDoubleClick(target: HTMLElement, nextTitle = 'Renamed') {
  await act(async () => {
    fireEvent.doubleClick(target);
  });
  const input = screen.queryByRole('textbox') as HTMLInputElement | null;
  if (!input) return;
  await act(async () => {
    fireEvent.change(input, { target: { value: nextTitle } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.stubGlobal('AbortController', transferableAbortController().constructor);
  setDataOwnerGeneration('fixture');
  records = [failed];
  invoke.mockReset();
  invoke.mockImplementation(defaultInvoke);
  confirmDialog.mockReset();
  confirmDialog.mockResolvedValue(true);
  navigateMock.mockReset();
  send.mockClear();
  vi.stubGlobal('electronAPI', {
    deviceLink: { invoke, getState: async () => ({}) },
    remoteOutbox: {
      list: async () => [...records], remove,
      upsert: async (record: typeof failed) => { records = [record]; return record; },
    },
    maker: { openSessionInNewWindow: vi.fn() },
  });
});

afterEach(() => {
  cleanup();
  resetDesktopRemoteOutboxForTest();
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  __resetStickySessionOriginForTest();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('does not offer remote metadata actions in the header menu for a failed creation preview', async () => {
  const preview = await failedPreview();
  renderHeader(preview.row);
  await openHeaderMenu();
  for (const name of ['Pin', 'Rename', 'Archive', 'Move']) {
    expect(menuActionUnavailable(name), name).toBe(true);
  }
  expect(invokedChannels()).not.toContain('local-db:task-tags:execute');
  expect(invokedChannels()).not.toContain('maker:shared-task');
});

it('does not offer remote metadata actions in the sidebar menu for a failed creation preview', async () => {
  const preview = await failedPreview();
  renderSidebar('list', preview.row);
  await openSidebarMenu();
  for (const name of ['Pin', 'Rename', 'Archive', 'Move']) {
    expect(menuActionUnavailable(name), name).toBe(true);
  }
});

it.each(['list', 'card'] as const)('hides or disables the quick archive action for a failed creation preview in %s sidebar rows', async (surface) => {
  const preview = await failedPreview();
  const onAction = vi.fn();
  renderSidebar(surface, preview.row, { onAction });
  const archive = screen.queryByRole('button', { name: 'Archive' }) as HTMLButtonElement | null;
  const unavailable = !archive || archive.disabled || archive.getAttribute('aria-disabled') === 'true';
  expect(unavailable).toBe(true);
  if (!unavailable) {
    await act(async () => { fireEvent.click(archive!); });
    const confirm = screen.queryAllByRole('button', { name: 'Archive' }).find(button => button !== archive);
    if (confirm) await act(async () => { fireEvent.click(confirm); });
    expect(onAction).not.toHaveBeenCalled();
  }
});

it('does not send remote title updates when renaming a failed creation preview from the header', async () => {
  const preview = await failedPreview();
  renderHeader(preview.row);
  await tryRenameByDoubleClick(screen.getByText('Unsent'));
  expect(invokedChannels()).not.toContain('local-db:sessions:patch-meta');
});

it.each(['list', 'card'] as const)('does not start renaming a failed creation preview from the %s sidebar row', async (surface) => {
  const preview = await failedPreview();
  const onRename = vi.fn();
  renderSidebar(surface, preview.row, { onRename });
  await tryRenameByDoubleClick(screen.getAllByText('Unsent')[0]!);
  expect(onRename).not.toHaveBeenCalled();
});

it('does not query remote task tags when opening the tag editor shortcut for a failed creation preview', async () => {
  const preview = await failedPreview();
  renderHeader(preview.row);
  await act(async () => {
    dispatchDesktopShortcutCommand({ type: 'edit-task-tags' });
    await Promise.resolve();
  });
  expect(invokedChannels()).not.toContain('local-db:task-tags:execute');
});

it('still discards a failed creation preview from the header delete action and does not restore it after restart', async () => {
  const preview = await failedPreview();
  renderHeader(preview.row);
  await openHeaderMenu();
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
  });
  await waitFor(() => expect(remoteProjectsStore.getCreationPreview(sessionId)).toBeUndefined());
  expect(confirmDialog).toHaveBeenCalledTimes(1);
  expect(records).toEqual([]);
  expect(invokedChannels()).not.toContain('local-db:sessions:patch-meta');
  expect(navigateMock).toHaveBeenCalledWith('/cc-agent');
  expect(await restart()).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
});

it('keeps remote metadata actions and tag loading available for a real remote session', async () => {
  const preview = await failedPreview();
  const realRow = { ...preview.row, id: 'real-remote-task', title: 'Real remote task' } as Session;
  remoteProjectsStore.setDeviceSessions(deviceId, 'Fixture', [realRow]);
  remoteProjectsStore.pinSessionOrigin(deviceId, realRow.id);
  invoke.mockImplementation(async (_device: string, channel: string) => {
    if (channel === 'local-db:task-tags:execute') return { tags: [], sessions: [] };
    if (channel === 'maker:shared-task') return { available: false, detail: null };
    return {};
  });
  renderHeader(realRow);
  await openHeaderMenu();
  for (const name of ['Pin', 'Rename', 'Archive', 'Move']) {
    expect(menuActionUnavailable(name), name).toBe(false);
  }
  expect(invokedChannels()).toContain('local-db:task-tags:execute');
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin' }));
  });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(
    deviceId,
    'local-db:sessions:patch-meta',
    [realRow.id, { pinnedAt: expect.any(String) }],
  ));
});
