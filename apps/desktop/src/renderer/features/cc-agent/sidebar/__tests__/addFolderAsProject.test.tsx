// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent } from '@/components/ui/dropdown-menu';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectAliases } from '@/features/device-link/remoteProjectAliases';
import {
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  type HostProjectAliasesSnapshot,
} from '@cindy/maker-shared/project-alias-sync';
import type { Session } from '@/lib/ccAgent.types';
import {
  groupSessions,
  projectIdentityKeyForSession,
  type PersistentLocalProject,
  type PersistentRemoteProject,
  type ProjectNode,
} from '../../lib/projectGrouping';
import { createProjectGroupsSelector } from '../../lib/projectGroupsSelector';
import { findProjectByKey } from '../../lib/sidebarProjectVisibility';
import { ProjectSettingsDialog } from '../ProjectSettingsDialog';
import {
  canAddFolderAsProject,
  prepareAddFolderAsProject,
  ProjectMenuItems,
} from '../sections/ProjectNode';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

const OWNER_STAMP = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
const REMOTE_DEVICE_ID = 'device-remote-1';

function makeProject(overrides: Partial<ProjectNode> = {}): ProjectNode {
  return {
    projectKey: 'local:/Users/alice/imported-codex',
    scope: 'local',
    workingDir: '/Users/alice/imported-codex',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    displayName: 'imported-codex',
    segments: 1,
    sessions: [],
    latestActivityAt: '2026-12-02T00:00:00.000Z',
    ...overrides,
  };
}

function makeSnapshot(
  aliases: HostProjectAliasesSnapshot['aliases'] = [],
): HostProjectAliasesSnapshot {
  return {
    aliases,
    icons: {},
    directories: {},
    settingsSupported: true,
    settingsVersion: 8,
    platform: 'darwin',
    ownerStamp: OWNER_STAMP,
  };
}

function renderMenu(
  project: ProjectNode,
  onAddFolderAsProject?: (target: ProjectNode) => void,
) {
  return render(
    <ConfirmDialogProvider>
      <DropdownMenu open>
        <DropdownMenuContent>
          <ProjectMenuItems
            project={project}
            statusFilter="active"
            onSettings={vi.fn()}
            onAddFolderAsProject={onAddFolderAsProject}
            onCreateInProject={vi.fn()}
            onOpenConversationSearch={vi.fn()}
            onBrowseFiles={vi.fn()}
            onOpenInExplorer={vi.fn()}
            onArchiveAll={vi.fn()}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </ConfirmDialogProvider>,
  );
}

describe('Add folder as project (#14756)', () => {
  const showOpenDirectory = vi.fn();
  const invoke = vi.fn();
  const updateLocalInfo = vi.fn();
  const deleteLocalAlias = vi.fn();

  beforeEach(() => {
    showOpenDirectory.mockReset();
    invoke.mockReset();
    updateLocalInfo.mockReset().mockResolvedValue({ createdProjectKey: 'local:/Users/alice/imported-codex' });
    deleteLocalAlias.mockReset().mockResolvedValue(undefined);
    setDataOwnerGeneration(OWNER_STAMP.dataOwnerId, OWNER_STAMP.ownerGeneration);
    remoteProjectAliases.clear();
    Object.assign(window, {
      electronAPI: {
        platform: 'darwin',
        dialog: {
          showOpenDirectory,
        },
        deviceLink: {
          invoke,
        },
        localDb: {
          projectAliases: {
            delete: deleteLocalAlias,
            updateInfo: updateLocalInfo,
            snapshot: vi.fn().mockResolvedValue(makeSnapshot()),
            onChanged: vi.fn(() => () => {}),
            iconImage: vi.fn().mockResolvedValue(null),
          },
          recentWorkdirs: {
            list: vi.fn().mockResolvedValue([]),
          },
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    remoteProjectAliases.clear();
  });

  it('shows the menu item only for unregistered non-SSH local and online remote folder groups', () => {
    const unregisteredLocal = makeProject();
    const unregisteredOnlineRemote = makeProject({
      projectKey: `device:${REMOTE_DEVICE_ID}:/home/ubuntu/codex-repo`,
      scope: 'remote',
      workingDir: '/home/ubuntu/codex-repo',
      deviceLinkDeviceId: REMOTE_DEVICE_ID,
      deviceLinkDeviceName: 'Work Mac',
      deviceLinkConnectionStatus: 'connected',
      displayName: 'codex-repo',
    });
    const unregisteredOfflineRemote = makeProject({
      ...unregisteredOnlineRemote,
      deviceLinkConnectionStatus: 'disconnected',
    });
    const unregisteredConnectingRemote = makeProject({
      ...unregisteredOnlineRemote,
      deviceLinkConnectionStatus: 'connecting',
    });
    const registeredLocal = makeProject({ isPersistentLocal: true });
    const registeredRemote = makeProject({
      ...unregisteredOnlineRemote,
      isPersistentRemote: true,
    });
    const localSsh = makeProject({
      projectKey: 'remote:prod-box:/srv/app',
      scope: 'remote',
      workingDir: '/srv/app',
      remoteHostId: 'prod-box',
    });
    const remoteDeviceSsh = makeProject({
      ...unregisteredOnlineRemote,
      sessions: [{ id: 's-ssh', remoteHostId: 'prod-box' } as Session],
    });
    const emptyDir = makeProject({ workingDir: '   ' });

    expect(canAddFolderAsProject(unregisteredLocal)).toBe(true);
    expect(canAddFolderAsProject(unregisteredOnlineRemote)).toBe(true);
    expect(canAddFolderAsProject(unregisteredOfflineRemote)).toBe(false);
    expect(canAddFolderAsProject(unregisteredConnectingRemote)).toBe(false);
    expect(canAddFolderAsProject(registeredLocal)).toBe(false);
    expect(canAddFolderAsProject(registeredRemote)).toBe(false);
    expect(canAddFolderAsProject(localSsh)).toBe(false);
    expect(canAddFolderAsProject(remoteDeviceSsh)).toBe(false);
    expect(canAddFolderAsProject(emptyDir)).toBe(false);

    const onAdd = vi.fn();
    const localView = renderMenu(unregisteredLocal, onAdd);
    const localItem = localView.getByRole('menuitem', {
      name: 'ccAgent.sidebar.projectAction.addFolderAsProject',
    });
    fireEvent.click(localItem);
    expect(onAdd).toHaveBeenCalledWith(unregisteredLocal);
    cleanup();

    const remoteView = renderMenu(unregisteredOnlineRemote, onAdd);
    expect(
      remoteView.getByRole('menuitem', {
        name: 'ccAgent.sidebar.projectAction.addFolderAsProject',
      }),
    ).toBeTruthy();
    cleanup();

    for (const ineligible of [
      unregisteredOfflineRemote,
      unregisteredConnectingRemote,
      registeredLocal,
      registeredRemote,
      localSsh,
      remoteDeviceSsh,
      emptyDir,
    ]) {
      const view = renderMenu(ineligible, onAdd);
      expect(
        view.queryByRole('menuitem', {
          name: 'ccAgent.sidebar.projectAction.addFolderAsProject',
        }),
      ).toBeNull();
      cleanup();
    }
  });

  it('requests a local picker grant pre-navigated to workingDir, cancels cleanly, and forwards the same scope into ProjectSettingsDialog', async () => {
    const project = makeProject();

    showOpenDirectory.mockResolvedValueOnce({ success: true, path: null });
    const cancelled = await prepareAddFolderAsProject(project);
    expect(cancelled).toBeNull();
    expect(showOpenDirectory).toHaveBeenCalledWith({
      defaultPath: '/Users/alice/imported-codex',
      projectGrantScope: expect.any(String),
    });

    showOpenDirectory.mockResolvedValueOnce({
      success: true,
      path: '/Users/alice/imported-codex',
    });
    const prepared = await prepareAddFolderAsProject(project);
    expect(prepared).toEqual({
      target: null,
      workingDir: '/Users/alice/imported-codex',
      projectGrantScope: expect.any(String),
    });
    const issuedScope = showOpenDirectory.mock.calls[1]![0].projectGrantScope as string;
    expect(prepared!.projectGrantScope).toBe(issuedScope);

    const onCreated = vi.fn();
    const onClose = vi.fn();
    const view = render(
      <ProjectSettingsDialog
        create
        navigate={vi.fn()}
        initialProjectGrantScope={prepared!.projectGrantScope}
        project={{
          ...project,
          workingDir: prepared!.workingDir,
          displayName: '',
        }}
        onClose={onClose}
        onCreated={onCreated}
      />,
    );

    const nameInput = view.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(nameInput.value).toBe('imported-codex'));
    expect(view.getByText('/Users/alice/imported-codex')).toBeTruthy();

    fireEvent.click(view.getByRole('button', { name: 'projectSettings.createAction' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('/Users/alice/imported-codex'));
    expect(updateLocalInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        create: true,
        projectKey: 'local:/Users/alice/imported-codex',
        projectGrantScope: issuedScope,
        field: 'profile',
        value: { directories: [] },
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('discards a local picker result if the active data owner changes while the picker is open', async () => {
    const project = makeProject();
    let resolvePicker!: (value: { success: boolean; path: string | null }) => void;
    showOpenDirectory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePicker = resolve;
        }),
    );

    const pending = prepareAddFolderAsProject(project);
    setDataOwnerGeneration('owner-2', 2);
    resolvePicker({ success: true, path: '/Users/alice/imported-codex' });
    await expect(pending).resolves.toBeNull();
  });

  it('opens an online remote folder prefilled directly without calling the local folder picker', async () => {
    const remoteProject = makeProject({
      projectKey: `device:${REMOTE_DEVICE_ID}:/home/ubuntu/codex-repo`,
      scope: 'remote',
      workingDir: '/home/ubuntu/codex-repo',
      deviceLinkDeviceId: REMOTE_DEVICE_ID,
      deviceLinkDeviceName: 'Work Mac',
      deviceLinkConnectionStatus: 'connected',
      displayName: 'codex-repo',
    });

    const snap = makeSnapshot();
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return snap;
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) {
        return { createdProjectKey: 'local:/home/ubuntu/codex-repo' };
      }
      return null;
    });
    await remoteProjectAliases.refresh(REMOTE_DEVICE_ID, () => true, true);

    const prepared = await prepareAddFolderAsProject(remoteProject);
    expect(showOpenDirectory).not.toHaveBeenCalled();
    expect(prepared).toEqual({
      target: {
        deviceId: REMOTE_DEVICE_ID,
        deviceName: 'Work Mac',
      },
      workingDir: '/home/ubuntu/codex-repo',
    });

    const onCreated = vi.fn();
    const view = render(
      <ProjectSettingsDialog
        create
        navigate={vi.fn()}
        project={{
          ...remoteProject,
          displayName: '',
        }}
        onClose={vi.fn()}
        onCreated={onCreated}
      />,
    );

    const nameInput = view.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(nameInput.value).toBe('codex-repo'));
    expect(view.getByText('Work Mac')).toBeTruthy();
    expect(view.getByText('/home/ubuntu/codex-repo')).toBeTruthy();

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: 'projectSettings.createAction' }));
    });
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('/home/ubuntu/codex-repo'));
    expect(invoke).toHaveBeenCalledWith(REMOTE_DEVICE_ID, PROJECT_SETTINGS_SET_CHANNEL, [
      expect.objectContaining({
        create: true,
        projectKey: 'local:/home/ubuntu/codex-repo',
        field: 'profile',
        value: { directories: [] },
      }),
    ]);
  });

  it('keeps the regular new-project dialog blank with automatic main directory', async () => {
    const view = render(
      <ProjectSettingsDialog
        create
        navigate={vi.fn()}
        project={makeProject({
          projectKey: 'local:',
          workingDir: '',
          displayName: '',
        })}
        onClose={vi.fn()}
      />,
    );

    const nameInput = view.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(nameInput.disabled).toBe(false));
    expect(nameInput.value).toBe('');
    expect(view.getByText('projectSettings.automaticMain')).toBeTruthy();
    expect(
      (view.getByRole('button', { name: 'projectSettings.createAction' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('preserves registered-project status when creator/activity filters clear persistent lists or hide empty remote projects', () => {
    const localSession = {
      id: 'local-1',
      title: 'Local task',
      workingDir: '/Users/dev/registered-local',
      workspaceKind: 'project',
      status: 'active',
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-01T00:00:00Z',
      _count: { messages: 1 },
    } as Session;
    const unregisteredLocalSession = {
      ...localSession,
      id: 'local-2',
      workingDir: '/Users/dev/ad-hoc-folder',
    } as Session;
    const remoteSession = {
      ...localSession,
      id: 'remote-1',
      workingDir: '/home/ubuntu/registered-remote',
      deviceLinkDeviceId: REMOTE_DEVICE_ID,
      deviceLinkDeviceName: 'Work Mac',
      deviceLinkConnectionStatus: 'connected',
    } as Session;
    const unregisteredRemoteSession = {
      ...remoteSession,
      id: 'remote-2',
      workingDir: '/home/ubuntu/ad-hoc-remote',
    } as Session;

    const registeredLocal: PersistentLocalProject[] = [
      { workingDir: '/Users/dev/registered-local', lastUsedAt: '2026-10-01T00:00:00Z', knownAgentKinds: ['cc'] },
      { workingDir: '/Users/dev/empty-registered-local', lastUsedAt: '2026-10-01T00:00:00Z', knownAgentKinds: ['cc'] },
    ];
    const registeredRemote: PersistentRemoteProject[] = [
      {
        workingDir: '/home/ubuntu/registered-remote',
        lastUsedAt: '2026-10-01T00:00:00Z',
        knownAgentKinds: ['codex'],
        deviceLinkDeviceId: REMOTE_DEVICE_ID,
        deviceLinkDeviceName: 'Work Mac',
        deviceLinkConnectionStatus: 'connected',
      },
      {
        workingDir: '/home/ubuntu/empty-registered-remote',
        lastUsedAt: '2026-10-01T00:00:00Z',
        knownAgentKinds: ['codex'],
        deviceLinkDeviceId: REMOTE_DEVICE_ID,
        deviceLinkDeviceName: 'Work Mac',
        deviceLinkConnectionStatus: 'connected',
      },
    ];

    const grouped = groupSessions(
      [localSession, unregisteredLocalSession, remoteSession, unregisteredRemoteSession],
      {
        persistentLocalProjects: [],
        registeredLocalProjects: registeredLocal,
        persistentRemoteProjects: registeredRemote,
        includeEmptyRemoteProjects: false,
      },
    );

    expect(grouped.projects.map((p) => p.workingDir).sort()).toEqual([
      '/Users/dev/ad-hoc-folder',
      '/Users/dev/registered-local',
      '/home/ubuntu/ad-hoc-remote',
      '/home/ubuntu/registered-remote',
    ]);
    const byDir = new Map(grouped.projects.map((p) => [p.workingDir, p]));
    expect(byDir.get('/Users/dev/registered-local')?.isPersistentLocal).toBeUndefined();
    expect(byDir.get('/Users/dev/registered-local')?.isRegisteredProject).toBe(true);
    expect(canAddFolderAsProject(byDir.get('/Users/dev/registered-local')!)).toBe(false);
    expect(canAddFolderAsProject(byDir.get('/Users/dev/ad-hoc-folder')!)).toBe(true);

    expect(byDir.get('/home/ubuntu/registered-remote')?.isPersistentRemote).toBeUndefined();
    expect(byDir.get('/home/ubuntu/registered-remote')?.isRegisteredProject).toBe(true);
    expect(canAddFolderAsProject(byDir.get('/home/ubuntu/registered-remote')!)).toBe(false);
    expect(canAddFolderAsProject(byDir.get('/home/ubuntu/ad-hoc-remote')!)).toBe(true);

    const select = createProjectGroupsSelector();
    const sessions = [unregisteredLocalSession];
    const before = select(sessions, { persistentLocalProjects: [], registeredLocalProjects: [] });
    expect(canAddFolderAsProject(before.projects[0]!)).toBe(true);
    const after = select(sessions, {
      persistentLocalProjects: [],
      registeredLocalProjects: [
        { workingDir: '/Users/dev/ad-hoc-folder', lastUsedAt: '2026-10-02T00:00:00Z', knownAgentKinds: [] },
      ],
    });
    expect(after.projects[0]?.isRegisteredProject).toBe(true);
    expect(canAddFolderAsProject(after.projects[0]!)).toBe(false);
  });

  it('gates host-local add-folder action in Host browser client while preserving Electron native picker', async () => {
    const localProject = makeProject();
    const onlineRemoteProject = makeProject({
      projectKey: `device:${REMOTE_DEVICE_ID}:/home/ubuntu/codex-repo`,
      scope: 'remote',
      workingDir: '/home/ubuntu/codex-repo',
      deviceLinkDeviceId: REMOTE_DEVICE_ID,
      deviceLinkDeviceName: 'Work Mac',
      deviceLinkConnectionStatus: 'connected',
      displayName: 'codex-repo',
    });

    Object.assign(window.electronAPI, { hostConnection: { client: 'browser' } });
    expect(canAddFolderAsProject(localProject)).toBe(false);
    expect(canAddFolderAsProject(onlineRemoteProject)).toBe(true);
    const browserView = renderMenu(localProject, vi.fn());
    expect(
      browserView.queryByRole('menuitem', {
        name: 'ccAgent.sidebar.projectAction.addFolderAsProject',
      }),
    ).toBeNull();
    cleanup();
    await expect(prepareAddFolderAsProject(localProject)).resolves.toBeNull();
    expect(showOpenDirectory).not.toHaveBeenCalled();

    Object.assign(window.electronAPI, { hostConnection: { client: 'desktop' } });
    expect(canAddFolderAsProject(localProject)).toBe(true);
    showOpenDirectory.mockResolvedValueOnce({
      success: true,
      path: '/Users/alice/imported-codex',
    });
    const prepared = await prepareAddFolderAsProject(localProject);
    expect(prepared?.workingDir).toBe('/Users/alice/imported-codex');
    expect(showOpenDirectory).toHaveBeenCalledTimes(1);
  });

  it('resolves title-bar header project with a platform-aware comparison key so Windows case variants stay registered', () => {
    const winSession = {
      id: 'win-1',
      title: 'Windows task',
      workingDir: 'D:\\AIWork\\Project-A',
      workspaceKind: 'project',
      status: 'active',
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-01T00:00:00Z',
      _count: { messages: 1 },
    } as Session;
    const groupedWin = groupSessions([winSession], {
      localPlatform: 'win32',
      persistentLocalProjects: [
        { workingDir: 'd:/aiwork/project-a', lastUsedAt: '2026-10-01T00:00:00Z', knownAgentKinds: ['cc'] },
      ],
    });
    const fallbackKey = projectIdentityKeyForSession(winSession)!;
    expect(fallbackKey).toBe('local:D:/AIWork/Project-A');
    expect(groupedWin.projects[0]?.projectKey).toBe('local:d:/aiwork/project-a');

    const winScope = { localPlatform: 'win32', remotePlatforms: new Map<string, { platform?: string }>() };
    const resolvedWin = findProjectByKey(groupedWin.projects, fallbackKey, winScope);
    expect(resolvedWin).toBe(groupedWin.projects[0]);
    expect(resolvedWin?.isRegisteredProject).toBe(true);
    expect(canAddFolderAsProject(resolvedWin!)).toBe(false);
    const winMenuView = renderMenu(resolvedWin!, vi.fn());
    expect(
      winMenuView.queryByRole('menuitem', {
        name: 'ccAgent.sidebar.projectAction.addFolderAsProject',
      }),
    ).toBeNull();
    cleanup();

    const remoteWinDrive = makeProject({
      projectKey: `device:${REMOTE_DEVICE_ID}:d:/aiwork/project-a`,
      scope: 'remote',
      workingDir: 'd:/aiwork/project-a',
      deviceLinkDeviceId: REMOTE_DEVICE_ID,
      deviceLinkDeviceName: 'Win PC',
      deviceLinkConnectionStatus: 'connected',
      isRegisteredProject: true,
      isPersistentRemote: true,
    });
    const remoteWinUnc = makeProject({
      ...remoteWinDrive,
      projectKey: `device:${REMOTE_DEVICE_ID}://server/share`,
      workingDir: '//server/share',
    });
    const posixScope = {
      localPlatform: 'darwin',
      remotePlatforms: new Map([[REMOTE_DEVICE_ID, { platform: 'win32' }]]),
    };
    expect(
      findProjectByKey(
        [remoteWinDrive, remoteWinUnc],
        `device:${REMOTE_DEVICE_ID}:D:/AIWork/Project-A`,
        posixScope,
      ),
    ).toBe(remoteWinDrive);
    expect(
      findProjectByKey(
        [remoteWinDrive, remoteWinUnc],
        `device:${REMOTE_DEVICE_ID}://Server/Share`,
        posixScope,
      ),
    ).toBe(remoteWinUnc);

    const posixRegistered = makeProject({
      projectKey: 'local:/Users/alice/repo',
      workingDir: '/Users/alice/repo',
      isRegisteredProject: true,
      isPersistentLocal: true,
    });
    expect(
      findProjectByKey([posixRegistered], 'local:/Users/Alice/Repo', posixScope),
    ).toBeUndefined();
  });
});
