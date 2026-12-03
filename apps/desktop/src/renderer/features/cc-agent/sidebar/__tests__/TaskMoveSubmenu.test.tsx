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
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { SessionProjectMoveSubmenu } from '../SessionProjectMoveSubmenu';
import { TaskMoveSubmenu, moveRemoteTaskProject } from '../TaskMoveSubmenu';
const h = vi.hoisted(() => ({
  request: vi.fn(),
  invoke: vi.fn(),
  merge: vi.fn(),
  destination: vi.fn(),
  browse: vi.fn(),
  list: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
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
      deviceLink: { taskMigration: h.request, invoke: h.invoke, listDevices: h.list },
    },
  });
});
afterEach(cleanup);
async function mount(task = session) {
  render(
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger>More</DropdownMenuTrigger>
      <DropdownMenuContent>
        <TaskMoveSubmenu
          session={task}
          disabled={false}
          localProjects={null}
          onMigration={h.destination}
          onBrowseRemote={h.browse}
        />
      </DropdownMenuContent>
    </DropdownMenu>,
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

it('opens the source folder picker and hides offline devices', async () => {
  await mount();
  expect(screen.queryByRole('menuitem', { name: 'A' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: /offline/ })).toBeNull();
  fireEvent.click(
    screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.browseProjectFolder' }),
  );
  expect(h.browse).toHaveBeenCalledOnce();
  expect(h.request).not.toHaveBeenCalled();
});
it('selects a computer project directly and supports moving back to the controller', async () => {
  await mount();
  fireEvent.keyDown(screen.getByRole('menuitem', { name: 'localsettings.devices.thisDevice' }), {
    key: 'ArrowRight',
  });
  fireEvent.click(await screen.findByRole('menuitem', { name: /project\/destination\/project/ }));
  expect(h.request).toHaveBeenCalledWith(null, { action: 'caps' });
  expect(h.destination).toHaveBeenCalledWith({
    deviceId: 'local',
    deviceName: 'local',
    isSelf: true,
    project: '/destination/project',
  });
  expect(h.request.mock.calls.some(([, command]) => command.action === 'start')).toBe(false);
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

it.each(['bot'] as const)(
  'hides cross-computer migration for a %s task',
  async (source) => {
    await mount({ ...session, source });
    expect(screen.queryByText('taskMove.otherComputers')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'B' })).toBeNull();
    expect(h.destination).not.toHaveBeenCalled();
  },
);

it('keeps project moves but hides cross-computer copies when the agent runs on another computer', async () => {
  await mount({ ...session, agentDeviceId: 'C' });
  expect(screen.getByRole('menuitem', { name: /another/ })).toBeTruthy();
  expect(screen.queryByText('taskMove.otherComputers')).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'B' })).toBeNull();
});

it.each(['desktop', 'shared', 'feishu'] as const)(
  'keeps cross-computer migration for a %s task',
  async (source) => {
    await mount({ ...session, source });
    expect(screen.getByRole('menuitem', { name: 'B' })).toBeTruthy();
  },
);

it('explains missing migration support without offering a misleading load retry', async () => {
  h.request.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] MIGRATION_UNSUPPORTED'));
  await mount();
  fireEvent.keyDown(screen.getByRole('menuitem', { name: 'B' }), { key: 'ArrowRight' });
  expect(await screen.findByText('taskMove.upgradeComputer')).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: 'taskMove.retry' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'taskMigration.newProject' })).toBeNull();
});
it('keeps transient connection failures retryable without claiming an old version', async () => {
  h.request.mockRejectedValueOnce(new Error('MIGRATION_FAILED'));
  await mount();
  fireEvent.keyDown(screen.getByRole('menuitem', { name: 'B' }), { key: 'ArrowRight' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'taskMove.retry' }));
  expect(await screen.findByRole('menuitem', { name: 'taskMigration.newProject' })).toBeTruthy();
  expect(screen.queryByText('taskMove.upgradeComputer')).toBeNull();
});

it.each([false, true])(
  'shows other computers for a lead and requires team migration support: %s',
  async (supported) => {
    h.request.mockResolvedValue({
      supported: true,
      deviceId: 'B',
      projects: [],
      ...(supported ? { teamMigration: true } : {}),
    });
    await mount({ ...session, orcaRole: 'lead' });
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'B' }), { key: 'ArrowRight' });
    if (supported)
      expect(
        await screen.findByRole('menuitem', { name: 'taskMigration.newProject' }),
      ).toBeTruthy();
    else expect(await screen.findByText('taskMove.upgradeComputer')).toBeTruthy();
  },
);

it.each([
  ['dialogue', 'taskMigration.dialogue'],
  ['project', 'taskMigration.newProject'],
] as const)('labels the no-project copy of a %s task as %s', async (workspaceKind, label) => {
  await mount({ ...session, workspaceKind });
  fireEvent.keyDown(screen.getByRole('menuitem', { name: 'B' }), { key: 'ArrowRight' });
  fireEvent.click(await screen.findByRole('menuitem', { name: label }));
  expect(h.destination).toHaveBeenCalledWith({
    deviceId: 'B',
    deviceName: 'B',
    isSelf: false,
    project: null,
  });
});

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

// #11034, unit: the local move menu must filter recent workdirs marked missing.
// One missing option reproduces the bug. A valid but sidebar-hidden project
// remains selectable: sidebar visibility is not a move-destination constraint.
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
