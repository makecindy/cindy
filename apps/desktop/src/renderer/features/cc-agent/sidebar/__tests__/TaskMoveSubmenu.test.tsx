// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import type { Session } from '@/lib/ccAgent.types';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SessionProjectMoveSubmenu } from '../SessionProjectMoveSubmenu';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getPendingLocalTaskMoveNotice } from '../runningTaskMove';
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
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => new Map(), subscribeAll: () => () => {}, stopSession: vi.fn() },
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
  setDataOwnerGeneration('owner');
  h.list.mockResolvedValue({
    devices: [
      ...['A', 'B', 'offline', 'local'].map((deviceId) => ({
        deviceId,
        name: deviceId,
        online: deviceId !== 'offline',
        isSelf: deviceId === 'local',
        controlEnabled: true,
        remoteControlEnabled: true,
        platform: 'darwin',
      })),
      {
        deviceId: 'harmony-phone',
        name: 'harmony-phone',
        online: true,
        isSelf: false,
        controlEnabled: true,
        remoteControlEnabled: false,
        platform: 'harmonyos',
      },
    ],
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
      deviceLink: { taskMigration: h.request, invoke: h.invoke, listDevices: h.list },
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

function mountLocalMove(
  projectOptions: readonly FolderPickerOption[],
  currentSession?: Pick<Session, 'projectDir' | 'workingDir'>,
) {
  const selectProject = vi.fn();
  const browseProject = vi.fn();
  render(
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger>More</DropdownMenuTrigger>
      <DropdownMenuContent>
        <SessionProjectMoveSubmenu
          projectOptions={projectOptions}
          currentSession={currentSession}
          isDialogue={false}
          onSelectProject={selectProject}
          onBrowseProject={browseProject}
        />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  return { selectProject, browseProject };
}

it('excludes missing move destinations without excluding valid or unknown directories', () => {
  const { selectProject } = mountLocalMove([
    { path: '/projects/gone', name: 'Removed project', missing: true },
    { path: '/projects/hidden', name: 'Hidden valid project', missing: false },
    { path: '/projects/unknown', name: 'Unknown existence' },
    { path: '/projects/current', name: 'Current project' },
  ], { projectDir: '/projects/current', workingDir: null });
  expect(screen.queryByRole('menuitem', { name: 'Removed project' })).toBeNull();
  expect(screen.getByRole('menuitem', { name: 'Unknown existence' }).getAttribute('aria-disabled')).toBeNull();
  expect(screen.getByRole('menuitem', { name: 'Current project' }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Hidden valid project' }));
  expect(selectProject).toHaveBeenCalledWith('/projects/hidden');
});

it('shows the move empty state and retains folder browsing when all projects are missing', () => {
  const { selectProject, browseProject } = mountLocalMove([
    { path: '/projects/gone', name: 'Removed project', missing: true },
  ]);
  expect(screen.getByText('ccAgent.sidebar.sessionMenu.noProjects')).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: 'Removed project' })).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.browseProjectFolder' }));
  expect(browseProject).toHaveBeenCalledTimes(1);
  expect(selectProject).not.toHaveBeenCalled();
});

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
it.each([true, false])('leaves idle remote lead eligibility to the source host (accepted: %s)', async (accepted) => {
  if (!accepted) h.request.mockRejectedValueOnce(new Error('MIGRATION_PROJECT_PRECONDITION_FAILED'));
  await mount({ ...session, orcaRole: 'lead' });
  fireEvent.click(screen.getByRole('menuitem', { name: /another/ }));
  await waitFor(() => {
    if (accepted) expect(toast.success).toHaveBeenCalledWith('taskMove.moved');
    else expect(toast.error).toHaveBeenCalledOnce();
  });
  expect(h.request).toHaveBeenCalledExactlyOnceWith('A', {
    action: 'move-project', sessionId: 'task', workingDir: '/source/another',
  });
  expect(h.invoke).not.toHaveBeenCalledWith('A', 'local-db:orca-workflows:list-workers-by-lead', expect.anything());
  expect(screen.queryByRole('alertdialog')).toBeNull();
  if (!accepted) {
    expect(toast.success).not.toHaveBeenCalled();
    expect(h.merge).not.toHaveBeenCalled();
  }
});
it('asks how to move a running remote task and moves it once the turn ends', async () => {
  applyRemoteSessionActivity('A', { sessionId: 'task', phase: 'running' });
  await mount();
  fireEvent.click(screen.getByRole('menuitem', { name: /another/ }));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toContain('taskMove.running.description');
  expect(screen.getByRole('button', { name: 'taskMove.dialog.whenRunning.stop' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'taskMove.running.wait' }));
  await waitFor(() => expect(getPendingLocalTaskMoveNotice('task', 'A')?.name).toBe('another'));
  expect(toast.info).not.toHaveBeenCalled();
  vi.useFakeTimers();
  try {
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.request).not.toHaveBeenCalledWith('A', expect.objectContaining({ action: 'move-project' }));
    applyRemoteSessionActivity('A', { sessionId: 'task', phase: 'completed' });
    await vi.advanceTimersByTimeAsync(500);
  } finally {
    vi.useRealTimers();
  }
  expect(getPendingLocalTaskMoveNotice('task', 'A')).toBeNull();
  expect(h.request).toHaveBeenCalledWith('A', {
    action: 'move-project',
    sessionId: 'task',
    workingDir: '/source/another',
  });
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('taskMove.moved'));
});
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
  await screen.findByRole('menuitem', { name: /to:B/ });
  expect(screen.queryByRole('menuitem', { name: /to:A/ })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: /to:harmony-phone/ })).toBeNull();
  expect(screen.getByText('taskMove.otherComputers')).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: /to:local/ }).textContent).toContain(
    'settings.devices.thisDevice',
  );
  const offline = screen.getByRole('menuitem', { name: /to:offline/ });
  expect(offline.getAttribute('aria-disabled')).toBe('true');
  expect(offline.textContent).toContain('taskMove.offline');
  fireEvent.click(screen.getByRole('menuitem', { name: /to:B/ }));
  expect(h.elsewhere).toHaveBeenCalledExactlyOnceWith('B');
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

it('skips listDevices and avoids showing Retry when Device Link is stopped', async () => {
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        getState: vi.fn().mockResolvedValue({ linkStatus: 'stopped' }),
        taskMigration: h.request,
        invoke: h.invoke,
        listDevices: h.list,
      },
    },
  });
  await mount(session, h.elsewhere);
  await screen.findByText('taskMigration.noDevices');
  expect(h.list).not.toHaveBeenCalled();
  expect(screen.queryByRole('menuitem', { name: 'taskMove.retry' })).toBeNull();
});

it('keeps the other-computers section with a remote-agent explanation while same-machine project move stays usable', async () => {
  await mount({ ...session, agentDeviceId: 'B' });
  expect(screen.getByText('taskMove.otherComputers')).toBeTruthy();
  expect(screen.getByText('taskMove.remoteAgentUnavailable')).toBeTruthy();
  expect(h.list).not.toHaveBeenCalled();
  expect(screen.queryByRole('menuitem', { name: /to:B/ })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: /to:local/ })).toBeNull();

  fireEvent.click(screen.getByRole('menuitem', { name: /another/ }));
  await waitFor(() =>
    expect(h.request).toHaveBeenCalledWith('A', {
      action: 'move-project',
      sessionId: 'task',
      workingDir: '/source/another',
    }),
  );
});

it('does not show the remote-agent hint when the task is otherwise ineligible for moving to another computer', async () => {
  await mount({ ...session, agentDeviceId: 'B', orcaRole: 'worker' });
  expect(screen.queryByText('taskMove.otherComputers')).toBeNull();
  expect(screen.queryByText('taskMove.remoteAgentUnavailable')).toBeNull();
  expect(h.list).not.toHaveBeenCalled();
});
