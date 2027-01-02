// @vitest-environment jsdom

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { clearStickySessionOrigin } from '@/features/device-link/stickySessionOrigin';
import { normalizeWorkingDirForStorage } from '../../../../shared/workingDir';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  clearWritableDirectoryPickerGrantsForTesting,
  consumeWritableDirectoryPickerGrants,
  issueWritableDirectoryPickerGrant,
} from '../../../../main/maker-ipc/writableDirectoryPickerGrant';

const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 4 };
const SESSION = {
  id: 'task-1',
  title: 'Task',
  workingDir: '/Users/me/Current',
  workspaceKind: 'project',
  status: 'active',
  updatedAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  _count: { messages: 1 },
} as Session;

const sessions = [SESSION];
let remoteSessions: Session[] = [];

const state = vi.hoisted(() => ({
  running: new Map<string, { isRunning: boolean }>(),
  listeners: new Set<() => void>(),
  confirmThree: vi.fn(),
  listAliases: vi.fn(async () => []),
  patchLocal: vi.fn(),
  patchMeta: vi.fn<typeof import('@/lib/sessionService').patchMeta>(),
  sessionsUpdate: vi.fn(),
  stopSession: vi.fn(),
  toast: { info: vi.fn(() => 'notice'), dismiss: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  logWarn: vi.fn(),
  logError: vi.fn(),
}));

function setRunning(ids: string[]) {
  state.running = new Map(ids.map((id) => [id, { isRunning: true }]));
  for (const listener of state.listeners) listener();
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions, patchLocal: state.patchLocal }),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: { getDeviceName: () => '', subscribe: () => () => {} },
  useRemoteProjectSessions: () => remoteSessions,
  getSessionDeviceId: (id: string) => remoteSessions.find(s => s.id === id)?.deviceLinkDeviceId ?? undefined,
}));
vi.mock('@/hooks/useSessionRunningStatus', () => ({
  useSessionRunningStatus: () => ({ runningSessionIds: new Set<string>() }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), confirmThree: state.confirmThree }),
}));
vi.mock('../hooks/useConfirmTaskArchive', () => ({ useConfirmTaskArchive: () => vi.fn() }));
vi.mock('../hooks/useSessionLifecycleActions', () => ({
  useSessionLifecycleActions: () => ({ runSessionAction: vi.fn(), unarchiveSession: vi.fn(), queueOfflineArchive: vi.fn() }),
}));
vi.mock('@/hooks/useTaskListMode', () => ({ useTaskListMode: () => ({ mode: 'tasks' }) }));
vi.mock('../hooks/useMarkSessionsRead', () => ({ useMarkSessionsRead: () => vi.fn() }));
vi.mock('@/features/device-link/offlineInboxIntentsStore', () => ({
  useOfflineInboxIntent: () => null,
  removeOfflineInboxIntent: vi.fn(),
}));
vi.mock('@/hooks/useRecentWorkdirs', () => ({
  useRecentWorkdirs: () => ({ entries: [{ path: '/Users/me/Existing' }] }),
}));
vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => ({
  useSessionBoundSchedules: () => [],
}));
vi.mock('../sidebar/useInboxWorkingTask', () => ({ useInboxWorkingTask: () => false }));
vi.mock('../sidebar/SessionSnoozeAction', () => ({
  SessionSnoozePickerDialog: () => null,
  SessionSnoozeCustomDialog: () => null,
  useSessionSnooze: () => ({}),
}));
vi.mock('@/components/layout/windowDrag', () => ({
  WINDOW_NO_DRAG_STYLE: {},
  useManualWindowDrag: () => ({}),
}));
vi.mock('@/hooks/useAppShortcut', () => ({ useAppShortcut: vi.fn() }));
vi.mock('../lib/sessionBindingAction', () => ({ readBindingActionState: async () => 'unbound' }));
vi.mock('@/lib/toast', () => ({ toast: state.toast }));
vi.mock('@/lib/desktopShortcutCommands', () => ({
  subscribeDesktopShortcutCommand: () => () => {},
  subscribeForwardedAppShortcut: () => () => {},
}));
vi.mock('@/lib/sessionService', () => ({ patchMeta: state.patchMeta, update: state.sessionsUpdate }));
vi.mock('@/lib/recentWorkdirsStore', () => ({
  recentWorkdirsStore: { forceRefresh: async () => {} },
}));
vi.mock('../sidebar/sessionNotificationMute', () => ({
  setSessionNotificationsMuted: vi.fn(async () => {}),
}));
vi.mock('@cindy/maker-shared/project-alias-sync', () => ({
  isSessionProjectNotificationsMuted: () => false,
}));
vi.mock('../hooks/useProjectInfo', () => ({
  useAllProjectInfo: () => ({ local: [], remote: [] }),
}));
vi.mock('../sidebar/SessionProjectMenuButton', () => ({ SessionProjectMenuButton: () => null }));
vi.mock('../sidebar/SessionTaskMenu', () => ({
  SessionTaskMenu: ({ move }: { move?: ReactNode }) => <div>{move}</div>,
  isUnlandedCreationPreview: () => false,
}));
vi.mock('../sidebar/SessionProjectMoveSubmenu', () => ({
  SessionProjectMoveSubmenu: ({ onBrowseProject }: { onBrowseProject: () => void }) => (
    <button type="button" onClick={() => onBrowseProject()}>browse-project</button>
  ),
}));
vi.mock('../sidebar/NewProjectFromTaskDialog', () => ({ NewProjectFromTaskDialog: () => null }));
vi.mock('../sidebar/SessionShareExportDialog', () => ({ SessionShareExportDialog: () => null }));
vi.mock('../GitContextBadge', () => ({ GitContextBadge: () => null }));
vi.mock('../OrcaRemoteLeadBadge', () => ({ OrcaRemoteLeadBadge: () => null }));
vi.mock('../SessionOriginChip', () => ({ SessionOriginChip: () => null }));
vi.mock('@/features/bots/BotTaskOwnerChip', () => ({ BotTaskOwnerChip: () => null }));
vi.mock('../SessionDeviceIndicator', () => ({ SessionDeviceIndicator: () => null }));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({ PluginUiSlot: () => null }));
vi.mock('@/features/task-tags/TaskTags', () => ({
  TaskTagDots: () => null,
  TaskTagMenuSection: () => null,
  TaskTagEditor: () => null,
}));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  DropdownMenuItem: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuShortcut: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: state.logWarn, error: state.logError }),
}));
vi.mock('@/lib/orcaSessionIdentity', () => ({
  isOrcaLeadSession: () => false,
  resolveSessionRoute: async () => '/cc-agent/task-1',
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getRunningSnapshot: () => state.running,
    subscribeAll: (listener: () => void) => {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
    stopSession: state.stopSession,
  },
}));

const { SessionContentHeader, SessionContentHeaderRegistration } = await import('../SessionContentHeader');
const { FeatureSidebarSlotProvider, useFeatureContentHeader } = await import('../../feature-context');

function Slot() { return <>{useFeatureContentHeader()}</>; }

function showHeader(session: Session) {
  return (
    <FeatureSidebarSlotProvider isCollapsed={false}>
      <SessionContentHeaderRegistration session={session} />
      <Slot />
    </FeatureSidebarSlotProvider>
  );
}

let folder = '';
let showOpenDirectory: ReturnType<typeof vi.fn>;
let updateInfo: ReturnType<typeof vi.fn>;
let sessionsUpdate: ReturnType<typeof vi.fn>;

beforeAll(() => {
  folder = normalizeWorkingDirForStorage(realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-24594-v2-'))))!;
});

afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

beforeEach(() => {
  setDataOwnerGeneration(OWNER.dataOwnerId, OWNER.ownerGeneration);
  state.running = new Map();
  state.listeners.clear();
  vi.clearAllMocks();
  state.toast.info.mockReturnValue('notice');
  state.confirmThree.mockReset();
  state.confirmThree.mockResolvedValue('confirm');
  state.sessionsUpdate.mockImplementation(async (id: string, patch: Record<string, unknown>) => ({
    id,
    projectDir: patch.workingDir ?? null,
    ...patch,
  }));
  updateInfo = vi.fn(async (input: Record<string, unknown>) => {
    await consumeWritableDirectoryPickerGrants({
      scopeId: String(input.projectGrantScope),
      senderId: 1,
      requestedDirs: [folder],
      previousDirs: [],
      projectPaths: [folder],
    });
    return { dataOwnerId: OWNER.dataOwnerId, ownerGeneration: OWNER.ownerGeneration, createdProjectKey: input.projectKey };
  });
  showOpenDirectory = vi.fn(async (input: { projectGrantScope?: string }) => {
    await issueWritableDirectoryPickerGrant({
      scopeId: String(input.projectGrantScope),
      senderId: 1,
      directory: folder,
      useCanonicalPath: true,
    });
    return { success: true, path: folder };
  });
  sessionsUpdate = state.sessionsUpdate;
  Object.assign(window, {
    electronAPI: {
      platform: 'linux',
      dialog: { showOpenDirectory },
      localDb: { projectAliases: { updateInfo, list: state.listAliases, onChanged: () => () => {} } },
      sidebarSettings: {
        loadSnapshot: vi.fn(() => ({
          ...OWNER,
          pinnedOrderIsAuthoritative: false,
          pinnedOrder: [],
          hiddenProjectKeys: [],
          hiddenMainViewGhostIds: [],
        })),
      },
    },
  });
});

afterEach(() => {
  cleanup();
  remoteSessions = [];
  clearStickySessionOrigin(SESSION.id);
  state.patchMeta.mockReset();
  vi.useRealTimers();
  clearWritableDirectoryPickerGrantsForTesting();
  ownerTesting.reset();
});

async function mountAndPick() {
  render(<SessionContentHeader session={SESSION} />);
  fireEvent.click(await screen.findByRole('button', { name: 'browse-project' }));
}

it('registers right after the wait choice so a turn ending after the grant TTL still moves', async () => {
  setRunning([SESSION.id]);
  render(<SessionContentHeader session={SESSION} />);
  fireEvent.click(screen.getByRole('button', { name: 'browse-project' }));
  await waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
  expect(state.confirmThree).toHaveBeenCalled();
  expect(sessionsUpdate).not.toHaveBeenCalled();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6 * 60_000);
  });
  expect(sessionsUpdate).not.toHaveBeenCalled();

  await act(async () => {
    setRunning([]);
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(sessionsUpdate).toHaveBeenCalledWith(SESSION.id, {
    workspaceKind: 'project',
    workingDir: folder,
  });
  expect(state.toast.success).toHaveBeenCalledWith('ccAgent.sidebar.sessionMenu.moveToProjectDone');
});

it('aborts with failure feedback and does not stop or move a running session when the folder grant expired', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  setRunning([SESSION.id]);
  let resolveChoice!: (value: 'tertiary') => void;
  state.confirmThree.mockImplementationOnce(
    () => new Promise<'tertiary'>((resolve) => { resolveChoice = resolve; }),
  );
  await mountAndPick();
  await waitFor(() => expect(state.confirmThree).toHaveBeenCalledTimes(1));

  vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
  await act(async () => {
    resolveChoice('tertiary');
  });
  await waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('ccAgent.sidebar.sessionMenu.moveToProjectFailed'));
  expect(state.stopSession).not.toHaveBeenCalled();
  expect(state.toast.info).not.toHaveBeenCalled();
  expect(sessionsUpdate).not.toHaveBeenCalled();
  expect(state.toast.success).not.toHaveBeenCalled();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await act(async () => {
    setRunning([]);
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(sessionsUpdate).not.toHaveBeenCalled();
  expect(state.toast.success).not.toHaveBeenCalled();
});

it('shows failure feedback and does not move an idle session when project registration fails', async () => {
  updateInfo.mockRejectedValueOnce(new Error('[INVALID_PARAMS] registration rejected'));
  await mountAndPick();
  await waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('ccAgent.sidebar.sessionMenu.moveToProjectFailed'));
  expect(state.logWarn).toHaveBeenCalledWith(
    '[session move to project] project registration failed',
    expect.any(Error),
  );
  expect(sessionsUpdate).not.toHaveBeenCalled();
  expect(state.toast.success).not.toHaveBeenCalled();
});

it('stops and moves a running session when registration succeeds after choosing immediate stop', async () => {
  setRunning([SESSION.id]);
  state.confirmThree.mockResolvedValueOnce('tertiary');
  await mountAndPick();
  await waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(state.stopSession).toHaveBeenCalledWith(SESSION.id, { keepQueue: true, pauseQueue: true, stopTrigger: 'move-task' }));
  expect(state.toast.error).not.toHaveBeenCalled();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await act(async () => {
    setRunning([]);
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(sessionsUpdate).toHaveBeenCalledWith(SESSION.id, {
    workspaceKind: 'project',
    workingDir: folder,
  });
  expect(state.toast.success).toHaveBeenCalledWith('ccAgent.sidebar.sessionMenu.moveToProjectDone');
});

it('does not register or move when the user cancels the wait choice', async () => {
  setRunning([SESSION.id]);
  state.confirmThree.mockResolvedValueOnce(null);
  await mountAndPick();
  await waitFor(() => expect(state.confirmThree).toHaveBeenCalled());
  expect(updateInfo).not.toHaveBeenCalled();
  expect(sessionsUpdate).not.toHaveBeenCalled();
  expect(state.toast.error).not.toHaveBeenCalled();
});

it('does not move when the account changes during registration', async () => {
  updateInfo.mockImplementationOnce(async () => {
    setDataOwnerGeneration('owner-2', 9);
    throw new Error('Project account changed');
  });
  await mountAndPick();
  await waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
  await act(async () => {
    await Promise.resolve();
  });
  expect(sessionsUpdate).not.toHaveBeenCalled();
  expect(state.toast.error).not.toHaveBeenCalled();
});

it.each(['enter', 'blur'])('keeps a title draft out of the task selected by shortcut on %s', async finish => {
  const { useAppShortcut } = await vi.importActual<typeof import('@/hooks/useAppShortcut')>('@/hooks/useAppShortcut');
  const { useState } = await import('react');
  const switched = vi.fn();
  function Switcher() {
    const [session, setSession] = useState(SESSION);
    useAppShortcut('switch-session-2', () => {
      switched();
      setSession({ ...SESSION, id: 'task-2', title: 'Second task' });
      return true;
    });
    return showHeader(session);
  }
  render(<Switcher />);
  await act(async () => {});
  fireEvent.doubleClick(screen.getByTitle(SESSION.title!));
  const field = screen.getByRole('textbox');
  fireEvent.change(field, { target: { value: 'Only belongs to A' } });
  expect(document.activeElement).toBe(field);
  fireEvent.keyDown(field, { key: '2', code: 'Digit2', ctrlKey: true });
  expect(switched).toHaveBeenCalledOnce();
  const target = screen.queryByRole('textbox') ?? document.body;
  if (finish === 'enter') fireEvent.keyDown(target, { key: 'Enter' });
  else fireEvent.blur(target);
  expect.soft(state.patchLocal).not.toHaveBeenCalledWith('task-2', { title: 'Only belongs to A' });
  expect(state.patchMeta).not.toHaveBeenCalledWith('task-2', { title: 'Only belongs to A' });
  expect(screen.getByTitle('Second task')).toBeTruthy();
});

it.each(['enter', 'blur'])('preserves the title draft on a refresh of the same task and saves on %s', async finish => {
  const { rerender } = render(showHeader(SESSION));
  await act(async () => {});
  fireEvent.doubleClick(screen.getByTitle(SESSION.title!));
  const field = screen.getByRole('textbox');
  fireEvent.change(field, { target: { value: 'Updated title' } });
  rerender(showHeader({ ...SESSION, updatedAt: '2026-01-02T00:00:00Z' }));
  expect(screen.getByDisplayValue('Updated title')).toBe(field);
  expect(document.activeElement).toBe(field);
  expect(state.patchMeta).not.toHaveBeenCalled();
  if (finish === 'enter') fireEvent.keyDown(field, { key: 'Enter' });
  else fireEvent.blur(field);
  expect(state.patchLocal).toHaveBeenCalledExactlyOnceWith(SESSION.id, { title: 'Updated title' });
  expect(state.patchMeta).toHaveBeenCalledExactlyOnceWith(SESSION.id, { title: 'Updated title' });
});

it('does not reload project aliases when switching tasks with stable lists', async () => {
  const view = render(showHeader(SESSION));
  await act(async () => {});
  expect(state.listAliases).toHaveBeenCalledOnce();
  view.rerender(showHeader({ ...SESSION, id: 'task-2', title: 'Second task' }));
  expect(screen.getByTitle('Second task')).toBeTruthy();
  view.rerender(showHeader(SESSION));
  expect(screen.getByTitle(SESSION.title!)).toBeTruthy();
  expect(state.listAliases).toHaveBeenCalledOnce();
});

const remote = { ...SESSION, deviceLinkDeviceId: 'device-b', deviceLinkConnectionStatus: 'connected', title: 'Remote task' } as Session;

it('displays and renames the online task when the local task has the same id', async () => {
  remoteSessions = [remote];
  const { patchMeta } = await vi.importActual<typeof import('@/lib/sessionService')>('@/lib/sessionService');
  state.patchMeta.mockImplementationOnce(patchMeta);
  const invoke = vi.fn(async () => remote);
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  render(showHeader(SESSION));
  await act(async () => {});
  const displayed = screen.getByTitle(/^(Task|Remote task)$/);
  expect.soft(displayed.title).toBe(remote.title);
  fireEvent.doubleClick(displayed);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: 'Renamed remote' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(invoke).toHaveBeenCalledExactlyOnceWith('device-b', 'local-db:sessions:patch-meta', [
    SESSION.id, { title: 'Renamed remote' }, { titleRepeatsInput: false },
  ]);
});

it('discards the title draft when device ownership changes for the same id', async () => {
  const view = render(showHeader(SESSION));
  await act(async () => {});
  fireEvent.doubleClick(screen.getByTitle(SESSION.title!));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Local draft' } });
  remoteSessions = [remote];
  view.rerender(showHeader({ ...SESSION }));
  fireEvent.keyDown(screen.queryByRole('textbox') ?? document.body, { key: 'Enter' });
  expect(state.patchLocal).not.toHaveBeenCalled();
  expect(state.patchMeta).not.toHaveBeenCalled();
  fireEvent.doubleClick(screen.getByTitle(remote.title!));
  expect(screen.getByDisplayValue('Remote task')).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Remote draft' } });
  remoteSessions = [];
  view.rerender(showHeader({ ...SESSION }));
  fireEvent.blur(screen.queryByRole('textbox') ?? document.body);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByTitle(SESSION.title!)).toBeTruthy();
  expect(state.patchLocal).not.toHaveBeenCalled();
  expect(state.patchMeta).not.toHaveBeenCalled();
});
