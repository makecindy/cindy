// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { recentWorkdirsStore } from '@/lib/recentWorkdirsStore';
import type { HostProjectAliasesSnapshot } from '@cindy/maker-shared/project-alias-sync';
import type { Session } from '@/lib/ccAgent.types';
import { useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import { filterSidebarProjectNodes, groupSessions, type ProjectNode } from '../../lib/projectGrouping';
import { AddFolderAsProjectDialog, AddFolderAsProjectMenuItem } from '../AddFolderAsProject';
import { ProjectMenuItems } from '../sections/ProjectNode';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { getProjectFolderRegistration, setProjectFolderRegistration } from '@/state/headerProjectMenu';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 4 };
const FOLDER = '/Users/me/Imported';
const ITEM = 'ccAgent.sidebar.projectAction.addFolderAsProject';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function session(workingDir: string, overrides: Partial<Session> = {}): Session {
  return {
    id: `s-${workingDir}`,
    workingDir,
    projectDir: null,
    workspaceKind: 'project',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    ...overrides,
  } as unknown as Session;
}

function folderGroup(overrides: Partial<ProjectNode> = {}): ProjectNode {
  const workingDir = overrides.workingDir ?? FOLDER;
  return {
    projectKey: `local:${workingDir}`,
    scope: 'local',
    workingDir,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    displayName: 'Imported',
    segments: 1,
    sessions: [session(workingDir)],
    latestActivityAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

interface HostOptions {
  registered?: string[];
  hidden?: string[];
  platform?: string;
  picked?: string | null;
  pickerError?: Error;
  browserClient?: boolean;
}

function installHost({
  registered = [],
  hidden = [],
  platform = 'darwin',
  picked = FOLDER,
  pickerError,
  browserClient = false,
}: HostOptions = {}) {
  const recent = registered.map((path) => ({ path, lastUsedAt: '2026-12-01T00:00:00.000Z', exists: true }));
  const grants = new Map<string, string>();
  const snapshot: HostProjectAliasesSnapshot = {
    aliases: [],
    icons: {},
    directories: {},
    settingsSupported: true,
    settingsVersion: 7,
    platform,
    ownerStamp: OWNER,
  };
  const showOpenDirectory = vi.fn(async (params?: { defaultPath?: string; projectGrantScope?: string }) => {
    if (pickerError) throw pickerError;
    if (picked === null) return { success: true, path: null };
    if (params?.projectGrantScope) grants.set(params.projectGrantScope, picked);
    return { success: true, path: picked };
  });
  const updateInfo = vi.fn(async (input: Record<string, unknown>) => {
    const path = String(input.projectKey).slice('local:'.length);
    const scope = typeof input.projectGrantScope === 'string' ? input.projectGrantScope : '';
    if (!input.create || grants.get(scope) !== path) {
      throw new Error('WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED');
    }
    grants.delete(scope);
    recent.unshift({ path, lastUsedAt: '2026-12-15T00:00:00.000Z', exists: true });
    return { ...snapshot, createdProjectKey: `local:${path}` };
  });
  const list = vi.fn(async () => recent.map((entry) => ({ ...entry })));
  const logToMain = vi.fn();
  Object.assign(window, {
    electronAPI: {
      platform,
      logToMain,
      ...(browserClient ? { hostConnection: { client: 'browser' } } : {}),
      deviceLink: { invoke: vi.fn() },
      dialog: { showOpenDirectory },
      localDb: {
        recentWorkdirs: { list },
        projectAliases: {
          list: vi.fn().mockResolvedValue([]),
          snapshot: vi.fn().mockResolvedValue(snapshot),
          onChanged: vi.fn(() => () => {}),
          iconImage: vi.fn().mockResolvedValue(null),
          autoIcon: vi.fn().mockResolvedValue(null),
          updateInfo,
          delete: vi.fn(),
        },
      },
      sidebarSettings: {
        loadSnapshot: vi.fn(() => ({
          ...OWNER,
          pinnedOrderIsAuthoritative: false,
          pinnedOrder: [],
          hiddenProjectKeys: hidden,
          hiddenMainViewGhostIds: [],
        })),
      },
    },
  });
  return { recent, grants, list, logToMain, showOpenDirectory, updateInfo };
}

async function renderMenu(project: ProjectNode) {
  await act(async () => {
    await recentWorkdirsStore.forceRefresh();
  });
  return render(
    <>
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <AddFolderAsProjectMenuItem project={project} />
        </DropdownMenuContent>
      </DropdownMenu>
      <AddFolderAsProjectDialog navigate={vi.fn()} />
    </>,
  );
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  localStorage.setItem('featureIntro.project.seen', '1');
  setDataOwnerGeneration(OWNER.dataOwnerId, OWNER.ownerGeneration);
});

afterEach(() => {
  cleanup();
  setProjectFolderRegistration(null);
  vi.unstubAllGlobals();
  recentWorkdirsStore.reset();
  ownerTesting.reset();
  localStorage.clear();
});

describe('adding an unregistered local folder group as a project', () => {
  it('[platform: win32] lets a folder whose only task is pinned enter the move picker after confirmation', async () => {
    const folder = 'F:/工作目录';
    const host = installHost({ platform: 'win32', picked: folder });
    const time = '2026-12-01T00:00:00.000Z';
    const task = session(folder, { status: 'active', userSendAt: time, pinnedAt: time, updatedAt: time });
    const groups = groupSessions([task], { includePinnedInProjects: true, localPlatform: 'win32' });
    const [row] = filterSidebarProjectNodes(groups.projects, { hideEmptyProjects: false });
    expect(groups.pinned).toEqual([task]);
    expect(row.sessions).toEqual([]);
    const view = await renderMenu(row);
    const picker = renderHook(useProjectPickerOptions);
    expect(picker.result.current).toEqual([]);

    fireEvent.click(screen.getByRole('menuitem', { name: ITEM }));
    const create = await screen.findByRole('button', { name: 'projectSettings.createAction' });
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
    expect(host.updateInfo).not.toHaveBeenCalled();
    fireEvent.click(create);
    await waitFor(() => expect(picker.result.current.map((item) => item.path)).toEqual([folder]));
    expect(host.updateInfo).toHaveBeenCalledTimes(1);
    view.unmount();
    await renderMenu(row);
    expect(screen.queryByRole('menuitem', { name: ITEM })).toBeNull();
  });

  it('registers only after the user confirms the folder in the picker and then in the create form', async () => {
    const host = installHost();
    await renderMenu(folderGroup());

    fireEvent.click(screen.getByRole('menuitem', { name: ITEM }));

    await screen.findByText('projectSettings.createTitle');
    expect(host.showOpenDirectory).toHaveBeenCalledTimes(1);
    const pickerRequest = host.showOpenDirectory.mock.calls[0]![0]!;
    expect(pickerRequest.defaultPath).toBe(FOLDER);
    expect(pickerRequest.projectGrantScope).toBeTruthy();
    expect(screen.getByText(FOLDER)).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByLabelText('projectSettings.name') as HTMLInputElement).value).toBe('Imported'),
    );
    expect(host.updateInfo).not.toHaveBeenCalled();
    expect(host.recent).toEqual([]);

    const create = screen.getByRole('button', { name: 'projectSettings.createAction' });
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.click(create);
    });

    await waitFor(() => expect(screen.queryByText('projectSettings.createTitle')).toBeNull());
    expect(host.updateInfo).toHaveBeenCalledTimes(1);
    expect(host.updateInfo.mock.calls[0]![0]).toMatchObject({
      create: true,
      projectKey: `local:${FOLDER}`,
      projectGrantScope: pickerRequest.projectGrantScope,
      ...OWNER,
    });
    expect(host.recent.map((entry) => entry.path)).toEqual([FOLDER]);
    await waitFor(() => expect(recentWorkdirsStore.get()?.map((entry) => entry.path)).toEqual([FOLDER]));
    expect(screen.queryByRole('menuitem', { name: ITEM })).toBeNull();
  });

  it('registers nothing when the user cancels the create form', async () => {
    const host = installHost();
    await renderMenu(folderGroup());

    fireEvent.click(screen.getByRole('menuitem', { name: ITEM }));
    await screen.findByText('projectSettings.createTitle');
    await waitFor(() =>
      expect((screen.getByLabelText('projectSettings.name') as HTMLInputElement).value).toBe('Imported'),
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'projectSettings.cancel' }).at(-1)!);
    const discard = await screen.findByRole('button', { name: 'projectSettings.discard' });
    fireEvent.click(discard);

    await waitFor(() => expect(screen.queryByText('projectSettings.createTitle')).toBeNull());
    expect(host.updateInfo).not.toHaveBeenCalled();
    expect(host.recent).toEqual([]);
  });

  it('releases an open form when its host unmounts', async () => {
    const host = installHost();
    const view = await renderMenu(folderGroup());

    fireEvent.click(screen.getByRole('menuitem', { name: ITEM }));
    await screen.findByText('projectSettings.createTitle');
    expect(getProjectFolderRegistration()?.directory).toBe(FOLDER);

    view.unmount();

    expect(getProjectFolderRegistration()).toBeNull();
    expect(host.updateInfo).not.toHaveBeenCalled();
  });

  it('opens nothing when the system picker is cancelled', async () => {
    const host = installHost({ picked: null });
    await renderMenu(folderGroup());

    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: ITEM }));
    });

    expect(host.showOpenDirectory).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('projectSettings.createTitle')).toBeNull();
    expect(host.updateInfo).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a filesystem failure',
      `Error invoking remote method 'dialog:openDirectory': Error: ENOENT: no such file or directory, realpath '${FOLDER}/Client Secret'`,
      'ENOENT',
    ],
    [
      'a controlled IPC failure',
      `Error invoking remote method 'dialog:openDirectory': Error: [PRECONDITION_FAILED] Project account changed at ${FOLDER}`,
      'PRECONDITION_FAILED',
    ],
    ['an unexpected failure', `Cannot read ${FOLDER}/Client Secret`, 'UNKNOWN'],
  ])('logs only a fixed failure code without the folder path or stack for %s', async (_label, message, code) => {
    const failure = new Error(message);
    failure.stack = `${message}\n    at showOpenDirectory (${FOLDER}/app.js:1:1)`;
    const host = installHost({ pickerError: failure });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await renderMenu(folderGroup());

    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: ITEM }));
    });

    expect(host.logToMain).toHaveBeenCalledTimes(1);
    const [level, scope, line] = host.logToMain.mock.calls[0]!;
    expect(level).toBe('warn');
    expect(scope).toBe('AddFolderAsProject');
    expect(line).toContain(`"code":"${code}"`);
    expect(line).not.toContain('/Users');
    expect(line).not.toContain('Client Secret');
    expect(line).not.toContain('\n');
    expect(line).not.toContain(' at ');
    expect(screen.queryByText('projectSettings.createTitle')).toBeNull();
    warn.mockRestore();
  });

  it('opens nothing for an account that changed while the picker was open', async () => {
    const host = installHost();
    host.showOpenDirectory.mockImplementationOnce(async (params?: { projectGrantScope?: string }) => {
      if (params?.projectGrantScope) host.grants.set(params.projectGrantScope, FOLDER);
      setDataOwnerGeneration('owner-2', 1);
      return { success: true, path: FOLDER };
    });
    await renderMenu(folderGroup());

    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: ITEM }));
    });

    expect(screen.queryByText('projectSettings.createTitle')).toBeNull();
    expect(host.updateInfo).not.toHaveBeenCalled();
  });

  it('shows the real folder the picker resolved for a symlinked group before anything is registered', async () => {
    const host = installHost({ picked: '/Volumes/Data/Imported' });
    await renderMenu(folderGroup({ workingDir: '/Users/me/linked-imported' }));

    fireEvent.click(screen.getByRole('menuitem', { name: ITEM }));

    await screen.findByText('projectSettings.createTitle');
    expect(host.showOpenDirectory.mock.calls[0]![0]!.defaultPath).toBe('/Users/me/linked-imported');
    expect(screen.getByText('/Volumes/Data/Imported')).toBeTruthy();
    expect(host.updateInfo).not.toHaveBeenCalled();
  });

  it('does not offer the action for a folder already registered, even with another Windows spelling', async () => {
    installHost({ registered: ['D:/Work/Imported'], platform: 'win32' });
    await renderMenu(folderGroup({ workingDir: 'd:/work/imported', projectKey: 'local:d:/work/imported' }));

    expect(screen.queryByRole('menuitem', { name: ITEM })).toBeNull();
  });

  it.each([
    ['a Device Link folder', folderGroup({
      scope: 'remote',
      deviceLinkDeviceId: 'device-1',
      projectKey: `device:device-1:${FOLDER}`,
      sessions: [session(FOLDER, { deviceLinkDeviceId: 'device-1' })],
    })],
    ['an SSH folder', folderGroup({
      scope: 'remote',
      remoteHostId: 'ssh-1',
      projectKey: `remote:ssh-1:${FOLDER}`,
      sessions: [session(FOLDER, { remoteHostId: 'ssh-1' })],
    })],
    ['a managed task worktree', folderGroup({ workingDir: '/repo/.cindy-worktrees/task-1' })],
    ['a group without tasks in that folder', folderGroup({ sessions: [] })],
    ['a group whose tasks belong to another folder', folderGroup({ sessions: [session('/Users/me/Other')] })],
    ['a synthetic group without a folder', folderGroup({ workingDir: '', projectKey: 'local:', sessions: [] })],
  ])('does not offer the action for %s', async (_label, project) => {
    installHost();
    await renderMenu(project);

    expect(screen.queryByRole('menuitem', { name: ITEM })).toBeNull();
  });

  it('does not offer the action for a hidden folder', async () => {
    installHost({ hidden: [`local:${FOLDER}`] });
    await renderMenu(folderGroup());

    expect(screen.queryByRole('menuitem', { name: ITEM })).toBeNull();
  });

  it('does not offer the action in the browser Host client without a native picker', async () => {
    installHost({ browserClient: true });
    await renderMenu(folderGroup());

    expect(screen.queryByRole('menuitem', { name: ITEM })).toBeNull();
  });

  it('is offered from the sidebar project group menu only for the unregistered folder', async () => {
    installHost({ registered: ['/Users/me/Registered'] });
    await act(async () => {
      await recentWorkdirsStore.forceRefresh();
    });
    const menu = (project: ProjectNode) => (
      <ConfirmDialogProvider>
        <DropdownMenu defaultOpen modal={false}>
          <DropdownMenuTrigger>menu</DropdownMenuTrigger>
          <DropdownMenuContent>
            <ProjectMenuItems
              project={project}
              statusFilter="active"
              onSettings={vi.fn()}
              onCreateInProject={vi.fn()}
              onOpenConversationSearch={vi.fn()}
              onBrowseFiles={vi.fn()}
              onOpenInExplorer={vi.fn()}
              onArchiveAll={vi.fn()}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </ConfirmDialogProvider>
    );

    const view = render(menu(folderGroup()));
    expect(await screen.findByRole('menuitem', { name: ITEM })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.projectAction.hideProject' })).toBeTruthy();

    view.rerender(menu(folderGroup({ workingDir: '/Users/me/Registered', isPersistentLocal: undefined })));
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: ITEM })).toBeNull());
  });

  it('does not offer the action before the project registry has loaded', async () => {
    installHost();
    render(
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <AddFolderAsProjectMenuItem project={folderGroup()} />
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    expect(screen.queryByRole('menuitem', { name: ITEM })).toBeNull();
    expect(await screen.findByRole('menuitem', { name: ITEM })).toBeTruthy();
  });
});
