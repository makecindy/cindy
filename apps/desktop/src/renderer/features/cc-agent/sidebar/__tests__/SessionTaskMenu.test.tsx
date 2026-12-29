// @vitest-environment jsdom
import { Profiler, useRef, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import type { HostProjectAliasesSnapshot } from '@cindy/maker-shared/project-alias-sync';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import type { Session } from '@/lib/ccAgent.types';
import { DropdownMenu, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SessionTaskMenu } from '../SessionTaskMenu';
import { TaskTagMenuSection } from '@/features/task-tags/TaskTags';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { excludeClosedOwnedShares, subscribeOwnedShareClosure } from '@/features/device-link/sharedTaskVisibility';
import {
  addSessionAttention,
  clearSessionAttention,
  getSessionAttentionKind,
  hasSessionAttention,
  isManualUnreadHeld,
} from '@/lib/sessionAttentionStore';
import {
  getRemoteSessionActivity,
  removeRemoteSessionActivityEntry,
} from '@/features/device-link/remoteSessionActivityStore';
import { toast } from '@/lib/toast';
import { __resetInstalledGhostsStoreForTest, readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import type { InstalledGhost } from '../../../../../shared/ghost';

const state = vi.hoisted(() => ({
  host: vi.fn(),
  rowClick: vi.fn(),
  rename: vi.fn(),
  pin: vi.fn(),
  unarchive: vi.fn(),
  account: vi.fn(),
  closeLink: vi.fn(),
  openLink: vi.fn(),
  invoke: vi.fn(),
  getCreationPreview: vi.fn(),
  getDeviceSessions: vi.fn(),
  remoteListeners: new Set<() => void>(),
  removeDevice: vi.fn(),
  writeClipboard: vi.fn(),
  setMuted: vi.fn(),
  markRead: vi.fn(async () => {}),
  markAttention: vi.fn(async () => {}),
  runningSnapshot: new Map<string, Record<string, boolean | undefined>>(),
  installed: [] as InstalledGhost[],
  listGhosts: vi.fn(),
  ghostsChanged: vi.fn(),
  publishGhosts: null as null | ((value: { ghosts: InstalledGhost[] }) => void),
  runtimePlugins: vi.fn(),
  candidates: vi.fn(),
  setOwner: vi.fn(),
  botProfiles: [] as Array<{ id: string; name: string; avatar: string; avatarColor: string; enabled: boolean; status: string; hiddenAt?: number | null }>,
  attachedBot: null as { id: string; name: string; avatar: string; avatarColor: string } | null,
  openSideChatTab: vi.fn(async () => true),
  sidebarWindow: false,
}));
const projectInfo = vi.hoisted(() => ({
  local: undefined as HostProjectAliasesSnapshot | undefined,
  remote: new Map<string, HostProjectAliasesSnapshot>(),
}));
vi.mock('@/features/right-sidebar/lib/openSideChatTab', () => ({
  openSideChatTab: state.openSideChatTab,
}));
vi.mock('@/lib/sidebarWindow', () => ({
  isSidebarWindow: () => state.sidebarWindow,
}));
vi.mock('../../hooks/useProjectInfo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useProjectInfo')>()),
  useAllProjectInfo: () => projectInfo,
}));
vi.mock('../SessionProjectMenuButton', () => ({
  SessionProjectSettingsDialog: ({ session: target, onClose }: { session: Session; onClose(): void }) => (
    <div role="dialog" aria-label={`project settings ${target.id}`}>
      <button onClick={onClose}>Close project settings</button>
    </div>
  ),
}));
vi.mock('../sessionNotificationMute', () => ({ setSessionNotificationsMuted: state.setMuted }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string, values?: { title: string; link: string }) => key === 'sharedTask.invitationMessage' ? `Join ${values?.title}\n${values?.link}\nOpen Cindy on mobile.` : key === 'runtimePlugins.title' ? 'taskPlugins' : key === 'projectSettings.title' ? 'projectSettings' : key === 'chat.sideChat.title' ? 'sideChat' : key.startsWith('taskMigration.') ? key : key.split('.').at(-1) }),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    removeDevice: state.removeDevice,
    getDeviceName: () => undefined,
    getCreationPreview: state.getCreationPreview,
    getDeviceSessions: state.getDeviceSessions,
    subscribe(listener: () => void) {
      state.remoteListeners.add(listener);
      return () => { state.remoteListeners.delete(listener); };
    },
  },
  isRemoteDeviceMarkedDisconnected: () => false,
  getSessionDeviceId: () => undefined,
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'owner', isAuthenticated: true }) }));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => state.runningSnapshot, subscribeAll: () => () => {}, stopSession: vi.fn() },
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/features/bots/botStore', () => ({
  useBotProfiles: () => state.botProfiles,
  ensureBotProfilesLoaded: vi.fn(async () => state.botProfiles),
}));
vi.mock('@/features/bots/botFollowScopes', () => ({
  useSessionDelegatingBot: () => null,
  useSessionAttachedBot: () => state.attachedBot,
}));
vi.mock('@/features/device-link/JoinSharedTaskDialog', () => ({
  JoinSharedTaskDialog: ({ onOpenChange }: { onOpenChange: (open: boolean) => void }) => (
    <div role="dialog" aria-label="join">
      <button onClick={() => onOpenChange(false)}>Cancel join</button>
    </div>
  ),
}));

const session = { id: 'task', title: 'Task', status: 'active' } as Session;
function Harness({
  target = session,
  loadTags = false,
  blocked = false,
  snooze = false,
  contextMenu = false,
  allowSnoozeWhenWriteBlocked = false,
  allowUnarchiveWhenWriteBlocked = false,
  teammateTask = false,
  showActiveTaskShortcuts = false,
  hasUnreadOrBusyState = false,
}: {
  target?: Session;
  loadTags?: boolean;
  blocked?: boolean;
  snooze?: boolean;
  contextMenu?: boolean;
  allowSnoozeWhenWriteBlocked?: boolean;
  allowUnarchiveWhenWriteBlocked?: boolean;
  teammateTask?: boolean;
  showActiveTaskShortcuts?: boolean;
  hasUnreadOrBusyState?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const slot = (text: string) => <DropdownMenuItem>{text}</DropdownMenuItem>;
  return (
    <MemoryRouter><div onClick={state.rowClick}>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        {contextMenu ? (
          <>
            <div role="button" tabIndex={0} ref={row} onContextMenu={() => setOpen(true)}>Task row</div>
            <DropdownMenuTrigger asChild><span aria-hidden /></DropdownMenuTrigger>
          </>
        ) : <DropdownMenuTrigger ref={trigger}>More</DropdownMenuTrigger>}
        <SessionTaskMenu
          session={target}
          open={open}
          teammateTask={teammateTask}
          showActiveTaskShortcuts={showActiveTaskShortcuts}
          hasUnreadOrBusyState={hasUnreadOrBusyState}
          writeBlocked={blocked}
          snoozeAction={snooze ? { snooze: async () => {}, saving: false } : undefined}
          allowSnoozeWhenWriteBlocked={allowSnoozeWhenWriteBlocked}
          allowUnarchiveWhenWriteBlocked={allowUnarchiveWhenWriteBlocked}
          returnFocus={() => (contextMenu ? row.current : trigger.current)?.focus()}
          restoreFocusOnEscape={contextMenu}
          onRename={state.rename}
          onPin={state.pin}
          onArchive={vi.fn()}
          onUnarchive={state.unarchive}
          onDelete={vi.fn()}
          onOpenInNewWindow={vi.fn()}
          move={target.status === 'active' ? slot('move') : null}
          tags={loadTags ? <TaskTagMenuSection session={target} onMore={() => {}} /> : slot('tags')}
          copy={slot('copy')}
          exportShare={slot('export')}
        />
      </DropdownMenu>
    </div></MemoryRouter>
  );
}
function openMenu() {
  fireEvent.keyDown(screen.getByRole('button', { name: 'More' }), { key: 'Enter' });
}
function labels() {
  return screen.getAllByRole('menuitem').map((item) => item.textContent);
}
async function openSharingSubmenu() {
  const trigger = await screen.findByRole('menuitem', { name: 'manageSharing' });
  fireEvent.keyDown(trigger, { key: 'ArrowRight' });
  await screen.findByRole('menuitem', { name: 'manageMembers' });
}
beforeEach(() => {
  __resetInstalledGhostsStoreForTest();
  vi.clearAllMocks();
  state.invoke.mockReset();
  state.getCreationPreview.mockReturnValue(undefined);
  state.getDeviceSessions.mockReturnValue([]);
  state.runningSnapshot = new Map();
  state.sidebarWindow = false;
  state.openSideChatTab.mockResolvedValue(true);
  projectInfo.local = undefined;
  projectInfo.remote.clear();
  state.installed = [{ manifest: { id: 'runtime', subscribe: { hooks: ['will-start-turn'] } } } as InstalledGhost];
  state.listGhosts.mockImplementation(() => ({ ghosts: state.installed }));
  state.ghostsChanged.mockImplementation(listener => {
    state.publishGhosts = listener;
    return () => { state.publishGhosts = null; };
  });
  state.runtimePlugins.mockResolvedValue({});
  state.candidates.mockResolvedValue([]);
  setDataOwnerGeneration('owner');
  state.host.mockResolvedValue({ available: false, detail: null });
  state.account.mockImplementation(async ({ action, sharedTaskId }) => action === 'close' ? { closed: [sharedTaskId], failed: [] } : []);
  state.closeLink.mockResolvedValue(undefined);
  state.openLink.mockResolvedValue(undefined);
  state.writeClipboard.mockResolvedValue(undefined);
  state.setMuted.mockResolvedValue(undefined);
  state.setOwner.mockResolvedValue({ botId: null, updatedSessionIds: [], unchangedSessionIds: [] });
  state.botProfiles = [];
  state.attachedBot = null;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: state.writeClipboard } });
  Object.assign(window, {
    electronAPI: { notificationClearSessionAttention: state.markRead, notificationMarkSessionAttention: state.markAttention, sharedTask: { host: state.host, account: state.account }, deviceLink: { openLink: state.openLink, closeLink: state.closeLink, invoke: state.invoke },
      localDb: { bots: { tasks: { setOwner: state.setOwner } } },
      ghosts: { listSync: state.listGhosts, onChanged: state.ghostsChanged,
        runtimePlugins: state.runtimePlugins, listControlPointCandidates: state.candidates } },
  });
});
afterEach(() => {
  clearSessionAttention(session.id, { intent: 'explicit' });
  cleanup();
});

it('closes the task context menu on Escape and restores the row instead of the positioning anchor', async () => {
  render(<Harness contextMenu />);
  const row = screen.getByRole('button', { name: 'Task row' });
  await act(async () => { fireEvent.contextMenu(row, { button: 2 }); });
  const menu = screen.getByRole('menu');
  expect(document.activeElement).toBe(menu);
  fireEvent.keyDown(menu, { key: 'Escape' });
  await waitFor(() => {
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(row);
  });
});

it('restores the task row when Escape dismisses the move submenu and its context menu', async () => {
  render(<Harness contextMenu />);
  const row = screen.getByRole('button', { name: 'Task row' });
  await act(async () => { fireEvent.contextMenu(row, { button: 2 }); });
  fireEvent.keyDown(screen.getByRole('menuitem', { name: 'moveToProject' }), { key: 'ArrowRight' });
  const submenu = await screen.findByRole('menu', { name: 'moveToProject' });
  fireEvent.keyDown(submenu, { key: 'Escape' });
  await waitFor(() => {
    expect(screen.queryAllByRole('menu')).toHaveLength(0);
    expect(document.activeElement).toBe(row);
  });
});

it('dismisses on an outside click without restoring the task row', async () => {
  const user = userEvent.setup();
  render(<><button>Outside control</button><Harness contextMenu /></>);
  const row = screen.getByRole('button', { name: 'Task row' });
  await act(async () => { fireEvent.contextMenu(row, { button: 2 }); });
  const menu = screen.getByRole('menu');
  const outside = screen.getByRole('button', { name: 'Outside control' });
  expect(document.activeElement).toBe(menu);
  await user.click(outside);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(document.body);
  await user.click(outside);
  expect(document.activeElement).toBe(outside);
});

it('marks an archived plugin task read through the native Session receipt', async () => {
  render(<Harness target={{ ...session, source: 'plugin-page', status: 'archived' }} />);
  await act(async () => openMenu());
  expect(labels()).toContain('openInNewWindow');
  expect(labels()).not.toContain('export');
  expect(state.markRead).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('menuitem', { name: 'markRead' }));
  expect(state.markRead).toHaveBeenCalledExactlyOnceWith('task', 'explicit');
});

it('hides runtime plugins when no installed plugin declares a runtime control', () => {
  state.installed = [];
  render(<Harness />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'taskPlugins' })).toBeNull();
  expect(labels()).toEqual(['pin', 'markAsUnread', 'rename', 'muteNotifications', 'tags', 'copy', 'title',
    'moveToProject', 'export', 'sideChat', 'openInNewWindow', 'archived', 'delete']);
});

it('shows runtime plugins for a declared static fragment without runtime hooks', () => {
  state.installed = [{ manifest: { id: 'prompt', systemPrompt: [
    { id: 'style', text: 'Task instructions', scope: 'selected-task', order: 1 },
  ] } } as InstalledGhost];
  render(<Harness />);
  openMenu();
  expect(screen.getByRole('menuitem', { name: 'taskPlugins' })).toBeTruthy();
});

it('keeps an uninstalled runtime plugin selection visible and clearable', async () => {
  state.installed = [];
  state.runtimePlugins.mockResolvedValue({ 'will-compose-context': [{ pluginId: 'removed', onFailure: 'block' }] });
  render(<Harness target={{ ...session, runtimePluginsSelected: true } as Session} />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'taskPlugins' }));
  const selected = await screen.findByRole('checkbox', { name: 'unavailable' });
  expect((selected as HTMLInputElement).checked).toBe(true);
  fireEvent.click(selected);
  fireEvent.click(screen.getByRole('button', { name: 'save' }));
  await waitFor(() => expect(state.runtimePlugins).toHaveBeenLastCalledWith('task', { 'will-compose-context': [] }));
});

it('does not subscribe or rerender closed menus when the installed list changes', () => {
  state.installed = [];
  const committed = vi.fn();
  const props = { session, open: false, writeBlocked: false, returnFocus: () => {}, onRename: () => {},
    onPin: () => {}, onArchive: () => {}, onUnarchive: () => {}, onDelete: () => {},
    onOpenInNewWindow: () => {}, move: null, tags: null, copy: null, exportShare: null };
  render(<Profiler id="rows" onRender={committed}>{Array.from({ length: 100 }, (_, index) =>
    <SessionTaskMenu key={index} {...props} />)}</Profiler>);
  expect(state.listGhosts).not.toHaveBeenCalled();
  expect(state.ghostsChanged).not.toHaveBeenCalled();
  expect(committed).toHaveBeenCalledTimes(1);
  readInstalledGhostsSnapshot();
  expect(state.listGhosts).toHaveBeenCalledTimes(1);
  expect(state.ghostsChanged).toHaveBeenCalledTimes(1);
  act(() => state.publishGhosts?.({ ghosts: [] }));
  expect(committed).toHaveBeenCalledTimes(1);
  render(<Harness />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'taskPlugins' })).toBeNull();
  expect(committed).toHaveBeenCalledTimes(1);
  expect(state.listGhosts).toHaveBeenCalledTimes(1);
  expect(state.ghostsChanged).toHaveBeenCalledTimes(1);
});

it('loads only on open and groups task organization, sharing, viewing and removal in order', () => {
  render(<Harness />);
  expect(state.host).not.toHaveBeenCalled();
  openMenu();
  expect(labels()).toEqual([
    'pin',
    'markAsUnread',
    'rename',
    'muteNotifications',
    'tags',
    'taskPlugins',
    'copy',
    'title',
    'moveToProject',
    'export',
    'sideChat',
    'openInNewWindow',
    'archived',
    'delete',
  ]);
  expect(screen.getAllByRole('separator')).toHaveLength(3);
  expect(state.host).toHaveBeenCalledWith({ action: 'state', sessionId: 'task' });
  fireEvent.click(screen.getByRole('menuitem', { name: 'rename' }));
  expect(state.rename).toHaveBeenCalledTimes(1);
  expect(state.rowClick).not.toHaveBeenCalled();
});

it('offers moving a task whose agent runs on another computer to another project', () => {
  render(<Harness target={{ ...session, agentDeviceId: 'device-b' } as Session} />);
  openMenu();
  expect(labels()).toContain('moveToProject');
  expect(labels()).toContain('openInNewWindow');
});

it('shows selectable computers for a local-agent task and explains why moving is unavailable once its agent runs on another computer', async () => {
  const listDevices = vi.fn().mockResolvedValue({
    devices: [
      { deviceId: 'device-a', name: 'Mac A', online: true, isSelf: true, platform: 'darwin' },
      { deviceId: 'device-b', name: 'Mac B', online: true, isSelf: false, platform: 'darwin' },
    ],
  });
  Object.assign(window.electronAPI.deviceLink, { listDevices });

  const localView = render(<Harness target={{ ...session, workspaceKind: 'project', workingDir: '/repo' } as Session} />);
  openMenu();
  fireEvent.keyDown(screen.getByRole('menuitem', { name: 'moveToProject' }), { key: 'ArrowRight' });
  expect(await screen.findByRole('menuitem', { name: /toComputer/ })).toBeTruthy();
  expect(screen.getByText('otherComputers')).toBeTruthy();
  expect(screen.queryByText('remoteAgentUnavailable')).toBeNull();
  expect(listDevices).toHaveBeenCalledTimes(1);
  localView.unmount();

  listDevices.mockClear();
  render(<Harness target={{ ...session, workspaceKind: 'project', workingDir: '/repo', agentDeviceId: 'device-b' } as Session} />);
  openMenu();
  fireEvent.keyDown(screen.getByRole('menuitem', { name: 'moveToProject' }), { key: 'ArrowRight' });
  expect(await screen.findByText('otherComputers')).toBeTruthy();
  expect(screen.getByText('remoteAgentUnavailable')).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: 'move' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: /toComputer/ })).toBeNull();
  expect(listDevices).not.toHaveBeenCalled();
});

it('mutes and unmutes one task from the menu', async () => {
  render(<Harness />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'muteNotifications' }));
  await waitFor(() => expect(state.setMuted).toHaveBeenCalledWith(session, true));
});

it('offers to allow notifications again once a task is muted', async () => {
  const muted = { ...session, notificationsMuted: true } as Session;
  render(<Harness target={muted} />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'unmuteNotifications' }));
  await waitFor(() => expect(state.setMuted).toHaveBeenCalledWith(muted, false));
});

it('reports a failed mute instead of leaving the row showing a state that never persisted', async () => {
  state.setMuted.mockRejectedValue(new Error('write failed'));
  render(<Harness />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'muteNotifications' }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('muteNotificationsFailed'));
});

it.each(['pending', 'failed'])('skips remote menu metadata for a %s preview until the session arrives', async (phase) => {
  const target = { ...session, deviceLinkDeviceId: 'device-b' };
  state.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:task-tags:execute'
    ? { tags: [], sessions: [] }
    : { available: false, detail: null });
  state.getCreationPreview.mockReturnValue({ row: target, editAfterFailure: phase === 'failed' ? vi.fn() : undefined });
  const view = render(<Harness target={target} loadTags />);
  expect(state.remoteListeners.size).toBe(0);
  await act(async () => openMenu());
  expect(state.invoke).not.toHaveBeenCalled();
  expect(labels()).not.toContain('title');
  expect(state.getCreationPreview).toHaveBeenCalledWith(target.id);
  expect(state.getDeviceSessions).toHaveBeenCalledWith('device-b');

  state.getDeviceSessions.mockReturnValue([{ ...target }]);
  await act(async () => state.remoteListeners.forEach(listener => listener()));
  expect(state.invoke).toHaveBeenCalledTimes(2);
  expect(state.invoke).toHaveBeenCalledWith('device-b', 'local-db:task-tags:execute', [{ action: 'get', sessionIds: [target.id] }]);
  expect(state.invoke).toHaveBeenCalledWith('device-b', 'maker:shared-task', [{ action: 'state', sessionId: target.id }]);
  view.unmount();
  expect(state.remoteListeners.size).toBe(0);
});

it.each(['handed-off', 'other-device'])('keeps metadata available for %s previews', async (kind) => {
  const target = { ...session, deviceLinkDeviceId: 'device-b' };
  state.getCreationPreview.mockReturnValue({
    row: kind === 'other-device' ? { ...target, deviceLinkDeviceId: 'device-a' } : target,
    handedOff: kind === 'handed-off',
  });
  render(<Harness target={target} />);
  await act(async () => openMenu());
  expect(labels()).toContain('tags');
  expect(state.invoke).toHaveBeenCalledWith('device-b', 'maker:shared-task', [{ action: 'state', sessionId: target.id }]);
});

it('hides the mute entry for a task whose notifications another device sends', () => {
  render(<Harness target={{ ...session, deviceLinkDeviceId: 'device-b' } as Session} />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'muteNotifications' })).toBeNull();
});

it('shows unpin without a branch entry even for a forked Pi task', () => {
  render(
    <Harness
      target={{ ...session, pinnedAt: '2026-09-23', agentKind: 'pi', parentSessionId: 'parent' }}
    />,
  );
  openMenu();
  expect(labels()).toEqual([
    'unpin',
    'markAsUnread',
    'rename',
    'muteNotifications',
    'tags',
    'taskPlugins',
    'copy',
    'title',
    'moveToProject',
    'export',
    'sideChat',
    'openInNewWindow',
    'archived',
    'delete',
  ]);
});

it('keeps restore and delete last for archived tasks and does not expose sharing', () => {
  render(<Harness target={{ ...session, status: 'archived' }} />);
  openMenu();
  expect(labels()).toEqual(['rename', 'tags', 'taskPlugins', 'copy', 'export', 'unarchive', 'delete']);
});

it('keeps archived Worker history available without offering to reactivate it', () => {
  render(<Harness target={{ ...session, status: 'archived', orcaRole: 'worker' }} />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'unarchive' })).toBeNull();
  expect(screen.getByRole('menuitem', { name: 'copy' })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: 'delete' })).toBeTruthy();
});

it.each([false, true])('respects writeBlocked=%s when unpinning an archived task', (blocked) => {
  render(<Harness target={{ ...session, status: 'archived', pinnedAt: '2026-09-23' }} blocked={blocked} />);
  openMenu();
  const unpin = screen.getByRole('menuitem', { name: 'unpin' });
  expect(unpin.getAttribute('aria-disabled') === 'true').toBe(blocked);
  fireEvent.click(unpin);
  expect(state.pin).toHaveBeenCalledTimes(blocked ? 0 : 1);
  expect(state.unarchive).not.toHaveBeenCalled();
});

it('offers guests the task link and leave action without owner controls or separators', () => {
  render(
    <Harness target={{ ...session, deviceLinkDeviceId: sharedTaskHostPeer('share', 'device') }} />,
  );
  openMenu();
  expect(labels()).toEqual(['copy', 'leaveShort']);
  expect(screen.queryByRole('separator')).toBeNull();
  expect(screen.getByRole('menuitem', { name: 'leaveShort' }).getAttribute('aria-disabled')).not.toBe('true');
});

it('opens only a leave confirmation for guests and preserves the task on cancel', async () => {
  render(
    <Harness target={{ ...session, deviceLinkDeviceId: sharedTaskHostPeer('share', 'device') }} />,
  );
  const more = screen.getByRole('button', { name: 'More' });
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'leaveShort' }));
  expect(screen.getByRole('alertdialog', { name: 'leaveTitle' })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'leaveKeep' }));
  fireEvent.click(screen.getByRole('button', { name: 'leaveKeep' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(more));
  expect(state.account).not.toHaveBeenCalled();
  expect(state.removeDevice).not.toHaveBeenCalled();
  expect(state.rowClick).not.toHaveBeenCalled();
});

it('disables mutations while retaining read-only actions for an unavailable remote task', () => {
  render(<Harness blocked />);
  openMenu();
  for (const name of ['pin', 'rename', 'openInNewWindow', 'archived', 'delete']) {
    expect(screen.getByRole('menuitem', { name }).getAttribute('aria-disabled')).toBe('true');
  }
  expect(screen.getByRole('menuitem', { name: 'copy' }).getAttribute('aria-disabled')).not.toBe(
    'true',
  );
});

it('keeps the shared dialog after closing the menu and isolates its clicks from the row', async () => {
  render(<Harness />);
  const more = screen.getByRole('button', { name: 'More' });
  openMenu();
  await waitFor(() => expect(screen.getByRole('menuitem', { name: 'title' }).getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'title' }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  const dialog = screen.getByRole('dialog');
  expect(dialog.contains(document.activeElement)).toBe(true);
  fireEvent.click(within(dialog).getByRole('button', { name: 'dismiss' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(more));
  expect(state.rowClick).not.toHaveBeenCalled();
});

it('shows stop sharing for an active host and closes only after confirmation', async () => {
  state.host.mockResolvedValue({ available: true, detail: { sharedTaskId: 'share', status: 'active' } });
  render(<Harness />); openMenu();
  await screen.findByRole('menuitem', { name: 'manageSharing' });
  expect(labels()).toEqual(['pin', 'markAsUnread', 'rename', 'muteNotifications', 'tags', 'taskPlugins', 'copy', 'manageSharing', 'moveToProject', 'export', 'sideChat', 'openInNewWindow', 'archived', 'delete']);
  expect(screen.queryByRole('menuitem', { name: 'cancelSharing' })).toBeNull();
  await openSharingSubmenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'cancelSharing' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(state.account).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'closeAllKeep' }));
  fireEvent.click(screen.getByRole('button', { name: 'cancelSharing' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(state.account).toHaveBeenCalledWith({ action: 'close', sharedTaskId: 'share' });
  expect(state.rowClick).not.toHaveBeenCalled();
});

it('routes the state lookup through the owning remote computer', async () => {
  state.invoke.mockResolvedValue({ available: true, detail: { sharedTaskId: 'remote-share', status: 'active' } });
  render(<Harness target={{ ...session, deviceLinkDeviceId: 'own-computer' }} />); openMenu();
  await screen.findByRole('menuitem', { name: 'manageSharing' });
  expect(state.invoke).toHaveBeenCalledWith('own-computer', 'maker:shared-task', [{ action: 'state', sessionId: 'task' }]);
  expect(state.host).not.toHaveBeenCalled();
});

it('opens management while the remote menu lookup is pending and offers retry there', async () => {
  state.invoke.mockReturnValueOnce(new Promise(() => {}))
    .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timeout'))
    .mockResolvedValue({ available: false, detail: null });
  render(<Harness target={{ ...session, deviceLinkDeviceId: 'own-computer' }} />); openMenu();
  const entry = screen.getByRole('menuitem', { name: 'title' });
  expect(entry.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(entry);
  await screen.findByText('requestTimedOut');
  fireEvent.click(screen.getByRole('button', { name: 'retryAction' }));
  await screen.findByText('upgrade');
  expect(state.openLink).toHaveBeenCalledWith('own-computer');
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'close' }));
});

it('waits for the remote host close acknowledgment without using the local account close API', async () => {
  let finish!: (value: unknown) => void;
  state.invoke.mockImplementation(async (_device, _channel, [command]) => command.action === 'close'
    ? new Promise(resolve => { finish = resolve; })
    : { available: true, detail: { sharedTaskId: 'remote-share', status: 'active' } });
  render(<Harness target={{ ...session, deviceLinkDeviceId: 'own-computer' }} />); openMenu();
  await openSharingSubmenu(); fireEvent.click(screen.getByRole('menuitem', { name: 'cancelSharing' }));
  fireEvent.click(screen.getByRole('button', { name: 'cancelSharing' }));
  await waitFor(() => expect(state.invoke).toHaveBeenCalledWith('own-computer', 'maker:shared-task', [{ action: 'close', sharedTaskId: 'remote-share' }]));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  expect(state.openLink).toHaveBeenCalledWith('own-computer');
  expect(state.account).not.toHaveBeenCalled();
  await act(async () => finish({ ok: true }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
});

it.each(['connect', 'close'])('keeps remote cancellation retryable after %s failure without account fallback', async failure => {
  state.invoke.mockImplementation(async (_device, _channel, [command]) => {
    if (command.action === 'close') throw new Error('[DEVICE_LINK_TIMEOUT] timeout');
    return { available: true, detail: { sharedTaskId: 'remote-share', status: 'active' } };
  });
  if (failure === 'connect') state.openLink.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] timeout'));
  render(<Harness target={{ ...session, deviceLinkDeviceId: 'own-computer' }} />); openMenu();
  await openSharingSubmenu(); fireEvent.click(screen.getByRole('menuitem', { name: 'cancelSharing' }));
  fireEvent.click(screen.getByRole('button', { name: 'cancelSharing' }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('requestTimedOut'));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  expect(state.account).not.toHaveBeenCalled();
  if (failure === 'connect') expect(state.invoke.mock.calls.every(([, , [command]]) => command.action === 'state')).toBe(true);
  state.openLink.mockResolvedValue(undefined); state.invoke.mockResolvedValue({ ok: true });
  fireEvent.click(screen.getByRole('button', { name: 'cancelSharing' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
});

it.each(['account', 'unmount'])('does not cancel on the remote host when %s changes while connecting', async invalidation => {
  let connected!: () => void;
  state.openLink.mockReturnValue(new Promise<void>(resolve => { connected = resolve; }));
  state.invoke.mockResolvedValue({ available: true, detail: { sharedTaskId: 'remote-share', status: 'active' } });
  render(<Harness target={{ ...session, deviceLinkDeviceId: 'own-computer' }} />); openMenu();
  await openSharingSubmenu(); fireEvent.click(screen.getByRole('menuitem', { name: 'cancelSharing' }));
  fireEvent.click(screen.getByRole('button', { name: 'cancelSharing' }));
  await act(async () => { if (invalidation === 'account') setDataOwnerGeneration('other'); else cleanup(); connected(); });
  expect(state.invoke.mock.calls.every(([, , [command]]) => command.action === 'state')).toBe(true);
  expect(state.account).not.toHaveBeenCalled();
});

it('opens the existing member management panel from the sharing submenu', async () => {
  state.host.mockResolvedValue({ available: true, detail: { sharedTaskId: 'share', sessionId: 'task', status: 'active', title: 'Task', guests: [], memberLabels: [], hostDeviceId: 'device' } });
  render(<Harness />); openMenu(); await openSharingSubmenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'manageMembers' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByRole('button', { name: 'invite' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(state.account).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'close' }));
  expect(state.rowClick).not.toHaveBeenCalled();
});

it.each([false, true])('copies an invitation for the correct host (remote: %s)', async remote => {
  const api = remote ? state.invoke : state.host;
  api.mockImplementation(async (...args) => (remote ? args[2][0] : args[0]).action === 'invite'
    ? { invitation: 'test-invitation' }
    : { available: true, detail: { sharedTaskId: 'share', status: 'active' } });
  render(<Harness target={{ ...session, deviceLinkDeviceId: remote ? 'own-computer' : undefined }} />);
  openMenu(); await openSharingSubmenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'invite' }));
  await waitFor(() => expect(state.writeClipboard).toHaveBeenCalledWith('test-invitation'));
  expect(toast.success).toHaveBeenCalledWith('invitationCopied');
  if (remote) expect(state.invoke).toHaveBeenCalledWith('own-computer', 'maker:shared-task', [{ action: 'invite', sharedTaskId: 'share' }]);
  else expect(state.host).toHaveBeenCalledWith({ action: 'invite', sharedTaskId: 'share' });
  expect(state.rowClick).not.toHaveBeenCalled();
});

it('does not copy a late invitation after the account changes', async () => {
  let finish!: (value: { invitation: string }) => void;
  state.host.mockImplementation(async command => command.action === 'invite'
    ? new Promise(resolve => { finish = resolve; })
    : { available: true, detail: { sharedTaskId: 'share', status: 'active' } });
  render(<Harness />); openMenu(); await openSharingSubmenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'invite' }));
  setDataOwnerGeneration('other-account');
  await act(async () => finish({ invitation: 'old-account-invitation' }));
  expect(state.writeClipboard).not.toHaveBeenCalled();
});
it('copies the public link and joining instructions from the quick sharing submenu', async () => {
  const invitationLink = 'https://relay.example.test/shared-task/join#' + 'A'.repeat(43);
  state.host.mockImplementation(async command => command.action === 'invite'
    ? { invitation: 'A'.repeat(43), invitationLink }
    : { available: true, detail: { sharedTaskId: 'share', status: 'active', title: 'Shared task' } });
  render(<Harness />); openMenu(); await openSharingSubmenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'invite' }));
  await waitFor(() => expect(state.writeClipboard).toHaveBeenCalledWith(`Join Shared task\n${invitationLink}\nOpen Cindy on mobile.`));
});

it('reports clipboard failure separately and allows retrying', async () => {
  state.host.mockImplementation(async command => command.action === 'invite'
    ? { invitation: 'test-invitation' }
    : { available: true, detail: { sharedTaskId: 'share', status: 'active' } });
  state.writeClipboard.mockRejectedValueOnce(new Error('clipboard unavailable'));
  render(<Harness />); openMenu(); await openSharingSubmenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'invite' }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('invitationCopyFailed'));
  await waitFor(() => expect(screen.getByRole('menuitem', { name: 'invite' }).getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'invite' }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('invitationCopied'));
});

it('leaves the confirmed shared peer without calling host management', async () => {
  const peer = sharedTaskHostPeer('share', 'device');
  render(<Harness target={{ ...session, deviceLinkDeviceId: peer }} />); openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'leaveShort' }));
  fireEvent.click(screen.getByRole('button', { name: 'leaveShort' }));
  await waitFor(() => expect(state.removeDevice).toHaveBeenCalledWith(peer));
  expect(state.account).toHaveBeenCalledWith({ action: 'leave', sharedTaskId: 'share' });
  expect(state.closeLink).toHaveBeenCalledWith(peer);
  expect(state.host).not.toHaveBeenCalled();
});

it('does not submit a confirmation from an old account', async () => {
  render(<Harness target={{ ...session, deviceLinkDeviceId: sharedTaskHostPeer('share', 'device') }} />); openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'leaveShort' }));
  setDataOwnerGeneration('other-account');
  fireEvent.click(screen.getByRole('button', { name: 'leaveShort' }));
  expect(state.account).not.toHaveBeenCalled();
});


it('does not reopen custom snooze after remote write access recovers', async () => {
  const target = { ...session, deviceLinkDeviceId: 'device-b' } as Session;
  const view = render(<Harness target={target} snooze />);
  openMenu();
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'snooze' }), { key: 'ArrowRight' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'custom' }));
  await screen.findByRole('alertdialog');
  view.rerender(<Harness target={target} snooze blocked />);
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  view.rerender(<Harness target={target} snooze />);
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

it('allows snooze when writeBlocked with offline inbox opt-in, while keeping other owner actions disabled', async () => {
  const target = { ...session, deviceLinkDeviceId: 'device-offline', deviceLinkConnectionStatus: 'disconnected' } as Session;
  render(<Harness target={target} blocked snooze allowSnoozeWhenWriteBlocked />);
  openMenu();
  const snoozeTrigger = await screen.findByRole('menuitem', { name: 'snooze' });
  expect(snoozeTrigger.getAttribute('aria-disabled')).not.toBe('true');
  for (const name of ['pin', 'rename', 'archived', 'delete', 'openInNewWindow']) {
    expect(screen.getByRole('menuitem', { name }).getAttribute('aria-disabled')).toBe('true');
  }
  fireEvent.keyDown(snoozeTrigger, { key: 'ArrowRight' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'custom' }));
  expect(await screen.findByRole('alertdialog')).toBeTruthy();
});

it('keeps snooze hidden for shared-task guests even when offline snooze opt-in is passed', () => {
  const target = { ...session, deviceLinkDeviceId: sharedTaskHostPeer('share', 'device-offline') } as Session;
  render(<Harness target={target} blocked snooze allowSnoozeWhenWriteBlocked />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'snooze' })).toBeNull();
});

it('enables unarchive when writeBlocked for an offline-completed task while keeping delete disabled', () => {
  const target = {
    ...session,
    status: 'archived',
    deviceLinkDeviceId: 'device-offline',
    deviceLinkConnectionStatus: 'disconnected',
  } as Session;
  render(<Harness target={target} blocked allowUnarchiveWhenWriteBlocked />);
  openMenu();
  const unarchiveItem = screen.getByRole('menuitem', { name: 'unarchive' });
  expect(unarchiveItem.getAttribute('aria-disabled')).not.toBe('true');
  expect(screen.getByRole('menuitem', { name: 'delete' }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(unarchiveItem);
  expect(state.unarchive).toHaveBeenCalledTimes(1);
});

it('prevents horizontal scrollbar bleed in the scroll region and shows active-task shortcuts', () => {
  const { rerender } = render(<Harness />);
  openMenu();
  const scroller = document.querySelector('[data-task-menu-scroll]') as HTMLElement;
  expect(scroller).toBeTruthy();
  expect(scroller.className).toContain('overflow-x-hidden');
  expect(scroller.className).toContain('-mx-1');
  expect(scroller.className).toContain('px-1');

  const tagsSlot = vi.fn((shortcut: string | undefined) => (
    <DropdownMenuItem>{shortcut ? `tags:${shortcut}` : 'tags'}</DropdownMenuItem>
  ));
  rerender(
    <MemoryRouter>
      <DropdownMenu open>
        <DropdownMenuTrigger>More</DropdownMenuTrigger>
        <SessionTaskMenu
          session={session}
          open
          writeBlocked={false}
          showActiveTaskShortcuts
          archiveShortcutEnabled
          returnFocus={() => {}}
          onRename={state.rename}
          onPin={state.pin}
          onArchive={vi.fn()}
          onUnarchive={state.unarchive}
          onDelete={vi.fn()}
          onOpenInNewWindow={vi.fn()}
          move={null}
          tags={tagsSlot}
          copy={<DropdownMenuItem>copy</DropdownMenuItem>}
          exportShare={null}
        />
      </DropdownMenu>
    </MemoryRouter>,
  );
  expect(tagsSlot).toHaveBeenCalledWith(expect.stringMatching(/T$/));
  expect(screen.getByRole('menuitem', { name: 'archived' }).textContent).toMatch(/E$/);
  expect(screen.getByRole('menuitem', { name: 'delete' }).textContent).toMatch(/⌫|Backspace/);
});

const projectSnapshot = (settingsVersion: number): HostProjectAliasesSnapshot => ({
  aliases: [], platform: 'darwin', settingsVersion,
});
const projectTask = { ...session, workspaceKind: 'project', workingDir: '/repo' } as Session;

it('keeps the regular actions for teammate tasks and omits only pin, tags and project settings', () => {
  projectInfo.local = projectSnapshot(6);
  const ordinary = render(<Harness target={projectTask} snooze />);
  openMenu();
  const ordinaryLabels = labels();
  for (const label of ['pin', 'tags', 'projectSettings']) expect(ordinaryLabels).toContain(label);
  ordinary.unmount();

  render(<Harness target={projectTask} snooze teammateTask />);
  openMenu();
  expect(labels()).toEqual(ordinaryLabels.filter((label) => !['pin', 'tags', 'projectSettings'].includes(label)));
});

it('opens project settings from its own group above archive and delete', async () => {
  projectInfo.local = projectSnapshot(6);
  render(<Harness target={projectTask} />);
  openMenu();
  expect(labels().slice(-4)).toEqual(['openInNewWindow', 'projectSettings', 'archived', 'delete']);
  const more = screen.getByRole('button', { name: 'More' });
  fireEvent.click(screen.getByRole('menuitem', { name: 'projectSettings' }));
  const dialog = await screen.findByRole('dialog', { name: 'project settings task' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close project settings' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(more));
  expect(state.rowClick).not.toHaveBeenCalled();
});

it('offers project settings only where the composer entry is available', () => {
  const visible = (target: Session) => {
    render(<Harness target={target} />);
    openMenu();
    const shown = labels().includes('projectSettings');
    cleanup();
    return shown;
  };
  projectInfo.local = projectSnapshot(5);
  expect(visible(projectTask)).toBe(false);
  projectInfo.local = projectSnapshot(6);
  expect(visible({ ...projectTask, workspaceKind: 'dialogue' } as Session)).toBe(false);
  const remoteTask = { ...projectTask, deviceLinkDeviceId: 'own-computer' };
  expect(visible(remoteTask)).toBe(false);
  projectInfo.remote.set('own-computer', projectSnapshot(10));
  expect(visible(remoteTask)).toBe(true);
  const guestPeer = sharedTaskGuestPeer('share', 'member', 'device');
  projectInfo.remote.set(guestPeer, projectSnapshot(10));
  expect(visible({ ...projectTask, deviceLinkDeviceId: guestPeer })).toBe(false);
});

it('marks a read active task unread and notifies system attention', () => {
  render(<Harness />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'markAsUnread' }));
  expect(getSessionAttentionKind(session.id)).toBe('done');
  expect(isManualUnreadHeld(session.id)).toBe(false);
  expect(state.markAttention).toHaveBeenCalledWith(session.id);
  expect(state.rowClick).not.toHaveBeenCalled();
});

it('holds passive clear when marking the currently open task unread from the menu', () => {
  render(<Harness showActiveTaskShortcuts />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'markAsUnread' }));
  expect(getSessionAttentionKind(session.id)).toBe('done');
  expect(isManualUnreadHeld(session.id)).toBe(true);
  expect(clearSessionAttention(session.id)).toBe(false);
  expect(hasSessionAttention(session.id)).toBe(true);
});

it('isolates remote manual unread across devices sharing the same sessionId and blocks offline remote tasks', () => {
  const deviceATask = { ...session, deviceLinkDeviceId: 'device-a' } as Session;
  const deviceBTask = { ...session, deviceLinkDeviceId: 'device-b' } as Session;
  render(<Harness target={deviceATask} blocked />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'markAsUnread' })).toBeNull();
  cleanup();

  render(<Harness target={deviceATask} />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'markAsUnread' }));
  expect(getRemoteSessionActivity(deviceATask.id, 'device-a')?.phase).toBe('completed');
  expect(getRemoteSessionActivity(deviceATask.id, 'device-a')?.attention).toBe(true);
  expect(getRemoteSessionActivity(deviceBTask.id, 'device-b')).toBeUndefined();
  expect(getSessionAttentionKind(session.id)).toBeUndefined();
  cleanup();

  render(<Harness target={deviceBTask} />);
  openMenu();
  expect(screen.getByRole('menuitem', { name: 'markAsUnread' })).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: 'markAsUnread' }));
  expect(getRemoteSessionActivity(deviceBTask.id, 'device-b')?.phase).toBe('completed');

  expect(clearSessionAttention(deviceBTask.id, { deviceId: 'device-b' })).toBe(true);
  expect(getRemoteSessionActivity(deviceATask.id, 'device-a')?.phase).toBe('completed');
  expect(getRemoteSessionActivity(deviceBTask.id, 'device-b')).toBeUndefined();
  removeRemoteSessionActivityEntry(deviceATask.id, 'device-a');
  removeRemoteSessionActivityEntry(deviceBTask.id, 'device-b');
});

it('hides markAsUnread for already-unread, busy, archived, empty, plugin-page, and guest tasks', () => {
  addSessionAttention(session.id, 'done');
  render(<Harness />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'markAsUnread' })).toBeNull();
  cleanup();
  clearSessionAttention(session.id, { intent: 'explicit' });

  render(<Harness hasUnreadOrBusyState />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'markAsUnread' })).toBeNull();
  cleanup();

  render(<Harness target={{ ...session, status: 'archived' }} />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'markAsUnread' })).toBeNull();
  cleanup();

  render(<Harness target={{ ...session, title: DEFAULT_DRAFT_SESSION_TITLE, _count: { messages: 0 } } as Session} />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'markAsUnread' })).toBeNull();
  cleanup();

  render(<Harness target={{ ...session, source: 'plugin-page' } as Session} />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'markAsUnread' })).toBeNull();
  cleanup();

  render(<Harness target={{ ...session, deviceLinkDeviceId: sharedTaskHostPeer('share', 'device') } as Session} />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'markAsUnread' })).toBeNull();
});

it('hides markAsUnread when an active local task is waiting for user interaction without an awaiting badge', () => {
  for (const flags of [
    { isRunning: false, hasPendingAskUser: true },
    { isRunning: false, hasPendingPermission: true },
    { isRunning: false, hasPendingPlanReview: true },
    { isRunning: false, hasError: true },
    { isRunning: true },
  ]) {
    state.runningSnapshot = new Map([[session.id, flags]]);
    render(<Harness showActiveTaskShortcuts />);
    openMenu();
    expect(screen.queryByRole('menuitem', { name: 'markAsUnread' })).toBeNull();
    expect(hasSessionAttention(session.id)).toBe(false);
    cleanup();
  }
});

it('assigns and removes partner ownership for eligible ordinary tasks via the buddy submenu', async () => {
  state.botProfiles = [{ id: 'bot-1', name: 'Cindy', avatar: '', avatarColor: 'blue', enabled: true, status: 'active' }];
  state.setOwner.mockResolvedValueOnce({ botId: 'bot-1', updatedSessionIds: ['task'], unchangedSessionIds: [] });
  const { rerender } = render(<Harness target={{ ...session, source: 'desktop' } as Session} />);
  openMenu();
  const trigger = await screen.findByRole('menuitem', { name: 'assignToBuddy' });
  fireEvent.keyDown(trigger, { key: 'ArrowRight' });
  const botItem = await screen.findByRole('menuitem', { name: /Cindy/ });
  fireEvent.click(botItem);
  await waitFor(() => expect(state.setOwner).toHaveBeenCalledWith('task', 'bot-1'));
  expect(toast.success).toHaveBeenCalledWith('assignToBuddyDone');

  state.attachedBot = { id: 'bot-1', name: 'Cindy', avatar: '', avatarColor: 'blue' };
  state.setOwner.mockResolvedValueOnce({ botId: null, updatedSessionIds: ['task'], unchangedSessionIds: [] });
  rerender(<Harness target={{ ...session, source: 'desktop' } as Session} />);
  openMenu();
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'assignToBuddy' }), { key: 'ArrowRight' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'removeBuddy' }));
  await waitFor(() => expect(state.setOwner).toHaveBeenCalledWith('task', null));
  expect(toast.success).toHaveBeenCalledWith('removeBuddyDone');
});

it.each([false, true])('keeps a share cancelled from the task menu out of stale owned lists (remote=%s)', async remote => {
  const share = {
    sharedTaskId: remote ? 'remote-share-menu' : 'local-share-menu',
    sessionId: session.id,
    ownerAccountId: 'owner',
    hostDeviceId: remote ? 'own-computer' : 'local-pc',
    title: 'Task',
    revision: 1,
    status: 'active' as const,
    guests: [],
    memberLabels: [],
    local: !remote,
  };
  const target = remote ? { ...session, deviceLinkDeviceId: 'own-computer' } : session;
  state.host.mockResolvedValue({ available: true, detail: share });
  state.invoke.mockImplementation(async (_device, _channel, [command]) =>
    command.action === 'close' ? { ok: true } : { available: true, detail: share });
  state.account.mockImplementation(async ({ action, sharedTaskId }) =>
    action === 'close' ? { closed: [sharedTaskId], failed: [] } : []);
  const notified = vi.fn();
  const off = subscribeOwnedShareClosure(notified);
  try {
    render(<Harness target={target} />);
    openMenu();
    await openSharingSubmenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'cancelSharing' }));
    fireEvent.click(screen.getByRole('button', { name: 'cancelSharing' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(notified).toHaveBeenCalledTimes(1);
    expect(excludeClosedOwnedShares([share])).toEqual([]);
    expect(excludeClosedOwnedShares([{ ...share, sharedTaskId: 'reopened' }])).toHaveLength(1);
  } finally {
    off();
  }
});

it('does not record a cancelled share from the task menu when close fails or the snapshot identity mismatches', async () => {
  const share = {
    sharedTaskId: 'share-guard',
    sessionId: session.id,
    ownerAccountId: 'owner',
    hostDeviceId: 'local-pc',
    title: 'Task',
    revision: 1,
    status: 'active' as const,
    guests: [],
    memberLabels: [],
    local: true,
  };
  state.host.mockResolvedValue({ available: true, detail: share });
  state.account.mockResolvedValue({ closed: [], failed: [{ sharedTaskId: share.sharedTaskId }] });
  const notified = vi.fn();
  const off = subscribeOwnedShareClosure(notified);
  try {
    render(<Harness />);
    openMenu();
    await openSharingSubmenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'cancelSharing' }));
    fireEvent.click(screen.getByRole('button', { name: 'cancelSharing' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('closeFailedToast'));
    expect(notified).not.toHaveBeenCalled();
    expect(excludeClosedOwnedShares([share])).toEqual([share]);
    cleanup();

    const mismatched = { ...share, sharedTaskId: 'share-mismatch', sessionId: 'other-session' };
    state.host.mockResolvedValue({ available: true, detail: mismatched });
    state.account.mockImplementation(async ({ action, sharedTaskId }) =>
      action === 'close' ? { closed: [sharedTaskId], failed: [] } : []);
    render(<Harness />);
    openMenu();
    await openSharingSubmenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'cancelSharing' }));
    fireEvent.click(screen.getByRole('button', { name: 'cancelSharing' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(notified).not.toHaveBeenCalled();
    expect(excludeClosedOwnedShares([mismatched])).toEqual([mismatched]);
  } finally {
    off();
  }
});

it('opens a new side chat for local and remote tasks and suppresses duplicate clicks while opening', async () => {
  let resolveLocal!: (value: boolean) => void;
  state.openSideChatTab.mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveLocal = resolve; }));

  render(<Harness />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'sideChat' }));
  await waitFor(() => expect(state.openSideChatTab).toHaveBeenCalledWith(session.id, {
    deviceId: null,
    parentSession: session,
    activateTargetSession: true,
  }));

  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'sideChat' }));
  expect(state.openSideChatTab).toHaveBeenCalledTimes(1);

  resolveLocal(true);
  await waitFor(() => {
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'sideChat' }));
    expect(state.openSideChatTab).toHaveBeenCalledTimes(2);
  });
  cleanup();

  const remoteTask = { ...session, id: 'remote-task', deviceLinkDeviceId: 'device-b' } as Session;
  render(<Harness target={remoteTask} />);
  openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'sideChat' }));
  await waitFor(() => expect(state.openSideChatTab).toHaveBeenCalledWith('remote-task', {
    deviceId: 'device-b',
    parentSession: remoteTask,
    activateTargetSession: true,
  }));
});

it('hides sideChat when unsupported and disables it when writes are blocked', () => {
  for (const target of [
    { ...session, status: 'archived' as const },
    { ...session, title: DEFAULT_DRAFT_SESSION_TITLE, _count: { messages: 0 } } as Session,
    { ...session, source: 'side-chat' as const },
    { ...session, source: 'side-chat' as const, sideChatPromoted: true as const },
    { ...session, source: 'review' as const },
    { ...session, source: 'plugin-page' as const },
    { ...session, remoteHostId: 'ssh-host' },
    { ...session, deviceLinkDeviceId: sharedTaskHostPeer('share', 'device') },
  ]) {
    render(<Harness target={target} />);
    openMenu();
    expect(screen.queryByRole('menuitem', { name: 'sideChat' })).toBeNull();
    cleanup();
  }

  state.sidebarWindow = true;
  render(<Harness />);
  openMenu();
  expect(screen.queryByRole('menuitem', { name: 'sideChat' })).toBeNull();
  cleanup();

  state.sidebarWindow = false;
  render(<Harness blocked />);
  openMenu();
  const entry = screen.getByRole('menuitem', { name: 'sideChat' });
  expect(entry.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(entry);
  expect(state.openSideChatTab).not.toHaveBeenCalled();
});
