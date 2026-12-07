// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { applyRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { toast } from '@/lib/toast';
import { TaskMoveSubmenu, moveRemoteTaskProject } from '../TaskMoveSubmenu';
const h = vi.hoisted(() => ({
  request: vi.fn(),
  invoke: vi.fn(),
  merge: vi.fn(),
  browse: vi.fn(),
  list: vi.fn(),
  elsewhere: vi.fn(),
  stop: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  push: undefined as undefined | ((event: { deviceId: string; channel: string; payload: unknown }) => void),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) =>
      key === 'taskMove.toComputer' ? `to:${options?.name}` : key,
  }),
}));
vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(() => 'notice'), dismiss: vi.fn() },
}));
// Remote tasks report their turn through the device's activity pushes, not this window's chats.
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => new Map(), subscribeAll: () => () => {}, stopSession: h.stop },
}));
vi.mock('@/features/device-link/remoteProjectsStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/device-link/remoteProjectsStore')>();
  return {
    ...actual,
    remoteProjectsStore: {
      ...actual.remoteProjectsStore,
      captureSessionRead: () => Object.assign(() => true, { mergeActivity: (row: unknown) => row }),
      getDeviceName: () => 'Source Mac',
      mergeDeviceSessions: h.merge,
    },
  };
});
const session = {
  id: 'task',
  title: 'Task',
  status: 'active',
  workspaceKind: 'project',
  workingDir: '/source/current',
  deviceLinkDeviceId: 'A',
} as Session;
beforeEach(() => {
  vi.clearAllMocks();
  h.push = undefined;
  h.subscribe.mockResolvedValue(undefined);
  h.unsubscribe.mockResolvedValue(undefined);
  setDataOwnerGeneration('owner');
  h.list.mockResolvedValue({
    devices: ['A', 'B', 'offline', 'local'].map((deviceId) => ({
      deviceId,
      name: deviceId,
      online: deviceId !== 'offline',
      isSelf: deviceId === 'local',
      controlEnabled: true,
      remoteControlEnabled: true,
      platform: 'darwin',
    })),
  });
  h.request.mockImplementation(async (device, command) => ({
    supported: true,
    deviceId: device ?? 'local',
    ...(command.action === 'caps'
      ? { projects: ['/destination/project'] }
      : {
          projectMove: {
            sessionId: 'task',
            workingDir: command.workingDir,
            workspaceKind: 'project',
          },
        }),
  }));
  h.invoke.mockImplementation(async (_device, channel) =>
    channel === 'local-db:recent-workdirs:list'
      ? [
          { path: '/source/current', lastUsedAt: '' },
          { path: '/source/another', lastUsedAt: '' },
        ]
      : { ...session, workingDir: '/source/another' },
  );
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        taskMigration: h.request, invoke: h.invoke, listDevices: h.list,
        subscribe: h.subscribe, unsubscribe: h.unsubscribe,
        onRemotePush: (listener: typeof h.push) => {
          h.push = listener;
          return () => { h.push = undefined; };
        },
      },
    },
  });
});
afterEach(cleanup);
async function mount(task = session, onContinueElsewhere?: (deviceId: string) => void) {
  render(
    <ConfirmDialogProvider>
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>More</DropdownMenuTrigger>
        <DropdownMenuContent>
          <TaskMoveSubmenu
            session={task}
            disabled={false}
            localProjects={null}
            onBrowseRemote={h.browse}
            onContinueElsewhere={onContinueElsewhere}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </ConfirmDialogProvider>,
  );
  fireEvent.keyDown(
    screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.moveToProject' }),
    { key: 'ArrowRight' },
  );
  await screen.findByRole('menuitem', { name: /another/ });
}
it('moves a remote task to a project on its source computer using the host business action', async () => {
  await mount();
  expect(
    screen
      .getByRole('menuitem', { name: /current\/source\/current/ })
      .getAttribute('aria-disabled'),
  ).toBe('true');
  fireEvent.click(screen.getByRole('menuitem', { name: /another/ }));
  await waitFor(() =>
    expect(h.request).toHaveBeenCalledWith('A', {
      action: 'move-project',
      sessionId: 'task',
      workingDir: '/source/another',
    }),
  );
  await waitFor(() =>
    expect(h.merge).toHaveBeenCalledWith('A', 'Source Mac', [
      expect.objectContaining({ workingDir: '/source/another' }),
    ]),
  );
});
// Unit, real menu and confirmation, fake clock for the wait. Before running-task moves the host
// refused this pick with a generic error; now the user chooses, and nothing moves mid-turn.
it('asks how to move a running remote task and moves it once the turn ends', async () => {
  applyRemoteSessionActivity('A', { sessionId: 'task', phase: 'running' });
  await mount();
  fireEvent.click(screen.getByRole('menuitem', { name: /another/ }));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toContain('taskMove.running.description');
  expect(screen.getByRole('button', { name: 'taskMove.dialog.whenRunning.stop' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'taskMove.running.wait' }));
  await waitFor(() => expect(toast.info).toHaveBeenCalledWith('taskMove.banner.waiting', expect.anything()));
  vi.useFakeTimers();
  try {
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.request).not.toHaveBeenCalledWith('A', expect.objectContaining({ action: 'move-project' }));
    applyRemoteSessionActivity('A', { sessionId: 'task', phase: 'completed' });
    await vi.advanceTimersByTimeAsync(500);
  } finally {
    vi.useRealTimers();
  }
  expect(h.request).toHaveBeenCalledWith('A', {
    action: 'move-project',
    sessionId: 'task',
    workingDir: '/source/another',
  });
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('taskMove.moved'));
});

it.each(['wait', 'stop'] as const)('uses the source team for %s when only Workers are busy', async (choice) => {
  const invoke = h.invoke.getMockImplementation()!;
  let workers = [{ sessionId: 'worker', status: 'running' }];
  h.invoke.mockImplementation((device, channel, args) =>
    channel === 'local-db:orca-workflows:list-workers-by-lead'
      ? Promise.resolve(workers)
      : invoke(device, channel, args),
  );
  await mount({ ...session, orcaRole: 'lead' });
  fireEvent.click(screen.getByRole('menuitem', { name: /another/ }));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toContain('taskMove.running.description');
  const button = choice === 'wait' ? 'taskMove.running.wait' : 'taskMove.dialog.whenRunning.stop';
  vi.useFakeTimers();
  try {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: button }));
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(h.subscribe).toHaveBeenCalledWith('A', ['session:task']);
    expect(h.invoke).toHaveBeenCalledWith('A', 'local-db:orca-workflows:list-workers-by-lead', ['task']);
    expect(h.request).not.toHaveBeenCalledWith('A', expect.objectContaining({ action: 'move-project' }));
    const push = (deviceId: string) => h.push?.({ deviceId, channel: 'maker:orca:worker-changed', payload: { leadSessionId: 'task' } });
    workers = [{ sessionId: 'new-worker', status: 'running' }];
    push('A');
    await vi.advanceTimersByTimeAsync(500);
    expect(h.request).not.toHaveBeenCalledWith('A', expect.objectContaining({ action: 'move-project' }));
    if (choice === 'stop') {
      expect(h.stop.mock.calls).toEqual([
        ['worker', { keepQueue: true, pauseQueue: true }, 'A'],
        ['new-worker', { keepQueue: true, pauseQueue: true }, 'A'],
      ]);
    } else {
      expect(h.stop).not.toHaveBeenCalled();
    }
    workers = [{ sessionId: 'new-worker', status: 'idle' }];
    push('B');
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.request).not.toHaveBeenCalledWith('A', expect.objectContaining({ action: 'move-project' }));
    workers = [{ sessionId: 'new-worker', status: 'running' }];
    applyRemoteSessionActivity('A', { sessionId: 'new-worker', phase: 'running' });
    applyRemoteSessionActivity('A', { sessionId: 'new-worker', phase: 'completed' });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.request).toHaveBeenCalledWith('A', { action: 'move-project', sessionId: 'task', workingDir: '/source/another' });
    expect(h.unsubscribe).toHaveBeenCalledWith('A', ['session:task']);
  } finally {
    vi.useRealTimers();
  }
});
// #7972: the current project must be disabled even when execution uses a checkout.
// Real menu entry; old coverage used identical project/cwd, unit interaction tier.
it('disables explicit membership rather than the execution directory', async () => {
  await mount({ ...session, projectDir: '/source/current', workingDir: '/tmp/checkout' });
  const current = screen.getByRole('menuitem', { name: /current\/source\/current/ });
  expect(current.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(current);
  expect(h.request).not.toHaveBeenCalled();
  expect(screen.getByRole('menuitem', { name: /another/ }).getAttribute('aria-disabled')).toBeNull();
});

it('opens the source folder picker and lists no other computers (they move through the dialog)', async () => {
  await mount();
  expect(screen.queryByRole('menuitem', { name: 'B' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'localsettings.devices.thisDevice' })).toBeNull();
  fireEvent.click(
    screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.browseProjectFolder' }),
  );
  expect(h.browse).toHaveBeenCalledOnce();
  expect(h.request).not.toHaveBeenCalled();
});
it('lists the other computers under Move and opens the move dialog for the one picked', async () => {
  await mount(session, h.elsewhere);
  // The task is on A: the other computers, this one included; offline ones say so.
  await screen.findByRole('menuitem', { name: /to:B/ });
  expect(screen.queryByRole('menuitem', { name: /to:A/ })).toBeNull();
  expect(screen.getByText('taskMove.otherComputers')).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: /to:local/ }).textContent).toContain(
    'settings.devices.thisDevice',
  );
  const offline = screen.getByRole('menuitem', { name: /to:offline/ });
  expect(offline.getAttribute('aria-disabled')).toBe('true');
  expect(offline.textContent).toContain('taskMove.offline');
  fireEvent.click(screen.getByRole('menuitem', { name: /to:B/ }));
  expect(h.elsewhere).toHaveBeenCalledExactlyOnceWith('B');
  // Picking a computer only opens the dialog; nothing moves yet.
  expect(h.request).not.toHaveBeenCalledWith('A', expect.objectContaining({ action: 'start' }));
});

it('does not merge a move response into a different account', async () => {
  h.request.mockImplementationOnce(async () => {
    setDataOwnerGeneration('different-owner');
    return { projectMove: { sessionId: 'task' } };
  });
  await moveRemoteTaskProject(session, null);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.merge).not.toHaveBeenCalled();
});
