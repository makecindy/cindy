// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectAliases } from '@/features/device-link/remoteProjectAliases';
import { toast } from '@/lib/toast';
import {
  HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  type HostProjectAliasesSnapshot,
  type ProjectImportJob,
} from '@cindy/maker-shared/project-alias-sync';
import {
  applyProjectImportsSnapshot,
  resetProjectImportStoreForTests,
  useAllProjectImports,
} from '../../lib/projectImportStore';
import type { ProjectNode } from '../../lib/projectGrouping';
import { ProjectSettingsDialog } from '../ProjectSettingsDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const OWNER_STAMP = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
const DEVICE_ID = 'device-host-1';

function makeProject(overrides: Partial<ProjectNode> = {}): ProjectNode {
  return {
    projectKey: `device:${DEVICE_ID}:/home/ubuntu/source/smg`,
    scope: 'remote',
    workingDir: '/home/ubuntu/source/smg',
    remoteHostId: null,
    deviceLinkDeviceId: DEVICE_ID,
    deviceLinkDeviceName: 'dev-host',
    deviceLinkConnectionStatus: 'connected',
    displayName: 'ubuntu/source/smg',
    segments: 3,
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
    settingsVersion: 7,
    platform: 'linux',
    ownerStamp: OWNER_STAMP,
  };
}

describe('ProjectSettingsDialog', () => {
  const invoke = vi.fn();
  const deleteLocalAlias = vi.fn();
  const updateLocalInfo = vi.fn();

  beforeEach(() => {
    invoke.mockReset();
    deleteLocalAlias.mockReset().mockResolvedValue(undefined);
    updateLocalInfo.mockReset().mockResolvedValue({});
    setDataOwnerGeneration(OWNER_STAMP.dataOwnerId, OWNER_STAMP.ownerGeneration);
    remoteProjectAliases.clear();
    Object.assign(window, {
      electronAPI: {
        deviceLink: { invoke },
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
        dialog: {
          showOpenDirectory: vi.fn(),
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    remoteProjectAliases.clear();
    resetProjectImportStoreForTests();
  });

  async function seedRemoteSnapshot(aliases: HostProjectAliasesSnapshot['aliases'] = []) {
    const snap = makeSnapshot(aliases);
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return snap;
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return {};
      return null;
    });
    await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);
  }

  async function renderDialog(project: ProjectNode, onClose: () => void) {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<ProjectSettingsDialog project={project} onClose={onClose} />);
      await Promise.resolve();
    });
    return view;
  }

  const storageButton = { name: 'settings.tabs.storage · settings.about.storage.projectsRootTitle' };

  async function renderImport(target: 'local' | 'remote' | 'browser' = 'local') {
    const snap: HostProjectAliasesSnapshot = {
      ...makeSnapshot(), creationRoot: '/projects', creationRootSource: 'default',
    };
    if (target === 'remote') {
      invoke.mockResolvedValue(snap);
      await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);
    } else {
      if (target === 'browser') Object.assign(window.electronAPI, { hostConnection: { client: 'browser' } });
      vi.mocked(window.electronAPI.localDb.projectAliases.snapshot).mockResolvedValue(snap);
    }
    const project = makeProject({
      deviceLinkDeviceId: target === 'remote' ? DEVICE_ID : null, workingDir: '', displayName: '',
    });
    const onClose = vi.fn();
    const navigate = vi.fn();
    const view = render(<ProjectSettingsDialog project={project} create onClose={onClose} navigate={navigate} />);
    fireEvent.click(await view.findByRole('radio', { name: 'projectSettings.source_repository' }));
    return { view, onClose, navigate };
  }

  it('opens Storage once from an empty repository import in the main window', async () => {
    const { view, onClose, navigate } = await renderImport();
    fireEvent.click(view.getByRole('button', storageButton));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/settings?tab=storage');
  });

  it('preserves the URL on cancel and only opens Storage after confirming discard', async () => {
    const { view, onClose, navigate } = await renderImport();
    const url = 'https://example.com/team/Demo.git';
    fireEvent.change(view.getByLabelText('projectSettings.repository'), { target: { value: url } });
    fireEvent.click(view.getByRole('button', storageButton));
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.keepEditing' }));
    expect((view.getByLabelText('projectSettings.repository') as HTMLInputElement).value).toBe(url);
    fireEvent.click(view.getByRole('button', storageButton));
    expect(onClose).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.discard' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/settings?tab=storage');
  });

  it('does not navigate for a different owner after the discard prompt', async () => {
    const { view, navigate } = await renderImport();
    fireEvent.change(view.getByLabelText('projectSettings.repository'), { target: { value: 'https://example.com/Demo.git' } });
    fireEvent.click(view.getByRole('button', storageButton));
    setDataOwnerGeneration('owner-2', 2);
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.discard' }));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('uses the sidebar bridge once without also routing inside the sidebar', async () => {
    const open = vi.fn().mockResolvedValue({ ok: true, deviceId: DEVICE_ID });
    window.electronAPI.openSettingsNavigation = open;
    const { view, navigate } = await renderImport();
    fireEvent.click(view.getByRole('button', storageButton));
    expect(open).toHaveBeenCalledExactlyOnceWith('storage');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('reports a failed sidebar handoff without opening a local route', async () => {
    window.electronAPI.openSettingsNavigation = vi.fn().mockRejectedValue(new Error('unavailable'));
    const error = vi.spyOn(toast, 'error').mockReturnValue('');
    try {
      const { view, navigate } = await renderImport();
      fireEvent.click(view.getByRole('button', storageButton));
      await waitFor(() => expect(error).toHaveBeenCalledWith('settings.navigation.unavailable'));
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it.each(['remote', 'browser'] as const)('hides the local Storage shortcut on %s imports', async (target) => {
    const { view } = await renderImport(target);
    expect(view.getByText('/projects/Project')).toBeTruthy();
    expect(view.queryByRole('button', storageButton)).toBeNull();
  });

  it('keeps a cancelled picker on the default and submits a one-time numbered import path', async () => {
    const root = '/default';
    const parent = '/picked';
    const snap: HostProjectAliasesSnapshot = { ...makeSnapshot(), creationRoot: root, creationRootSource: 'default' };
    vi.mocked(window.electronAPI.localDb.projectAliases.snapshot).mockImplementation(async (input) => ({
      ...snap, ...(input && { folderAvailability: { requestedPath: root + '/Demo', availablePath: root + '/Demo', existingKind: null } }),
    }));
    vi.mocked(window.electronAPI.dialog.showOpenDirectory)
      .mockResolvedValueOnce({ success: true, path: null })
      .mockResolvedValueOnce({ success: true, path: parent });
    window.electronAPI.dialog.previewProjectImport = vi.fn().mockResolvedValue(parent + '/Demo-2');
    const project = makeProject({ deviceLinkDeviceId: null, workingDir: '', displayName: '' });
    const view = render(<ProjectSettingsDialog project={project} create navigate={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(await view.findByRole('radio', { name: 'projectSettings.source_repository' }));
    fireEvent.change(view.getByLabelText('projectSettings.repository'), { target: { value: 'https://example.com/team/Demo.git' } });
    const choose = view.getByRole('button', { name: 'projectSettings.chooseImportParent' });
    fireEvent.click(choose);
    expect(await view.findByText(root + '/Demo')).toBeTruthy();
    fireEvent.click(choose);
    expect(await view.findByText(parent + '/Demo-2')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.createAction' }));
    await waitFor(() => expect(updateLocalInfo).toHaveBeenCalledWith(expect.objectContaining({
      projectKey: 'local:', importParent: parent, previewPath: parent + '/Demo-2',
    })));
  });

  it('previews the target location and opens the actual directory from the remote creation receipt', async () => {
    const snap = { ...makeSnapshot(), platform: 'win32', settingsVersion: 8, creationRoot: 'D:\\Projects\\' };
    const candidate = 'D:\\Projects\\Demo-3';
    const actual = 'D:\\Projects\\Demo-4';
    invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) =>
      channel === PROJECT_ALIASES_GET_CHANNEL
        ? args?.length ? { ...snap, folderAvailability: { requestedPath: 'D:\\Projects\\Demo', existingKind: 'directory', availablePath: candidate } } : snap
        : { createdProjectKey: `local:${actual}` },
    );
    await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);
    const onCreated = vi.fn();
    const view = render(
      <ProjectSettingsDialog
        project={makeProject({ workingDir: '', displayName: '' })}
        create
        navigate={vi.fn()}
        onClose={vi.fn()}
        onCreated={onCreated}
      />,
    );
    const input = view.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: 'Demo' } });
    expect(view.getByText('D:\\Projects\\Demo')).toBeTruthy();
    expect(view.getByText('projectSettings.automaticMain')).toBeTruthy();
    expect(view.getByRole('button', { name: 'projectSettings.chooseExistingFolder' })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.createAction' }));
    expect(await view.findByText(candidate)).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
    expect(view.getByRole('button', { name: 'projectSettings.useExistingFolder' })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.changeIcon' }));
    fireEvent.click(view.getByRole('button', { name: 'Folder' }));
    const applyIcon = view.getByRole('button', { name: 'projectSettings.applyIcon' }) as HTMLButtonElement;
    expect(applyIcon.disabled).toBe(false);
    fireEvent.click(applyIcon);
    expect((view.getByRole('button', { name: 'projectSettings.createAction' }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.getByText(candidate)).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.createNamedFolder' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(actual));
    expect(invoke).toHaveBeenCalledWith(DEVICE_ID, PROJECT_SETTINGS_SET_CHANNEL, [
      expect.objectContaining({ projectKey: 'local:', create: true }),
    ]);
  });

  it('saves explicit basename alias when renaming a disambiguated project back to its folder name', async () => {
    await seedRemoteSnapshot([]);
    const onClose = vi.fn();
    const { getByLabelText, getByRole } = await renderDialog(makeProject(), onClose);

    const input = getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: 'smg' } });

    const saveButton = getByRole('button', { name: 'projectSettings.save' });
    await act(async () => {
      fireEvent.click(saveButton);
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      PROJECT_SETTINGS_SET_CHANNEL,
      [
        expect.objectContaining({
          create: false,
          projectKey: 'local:/home/ubuntu/source/smg',
          field: 'profile',
          value: { name: 'smg' },
        }),
      ],
    );
    expect(deleteLocalAlias).toHaveBeenCalledWith(`device:${DEVICE_ID}:/home/ubuntu/source/smg`);
  });

  it('saves explicit basename alias when renaming an already-aliased colliding project to its folder name', async () => {
    await seedRemoteSnapshot([{ projectKey: 'local:/home/ubuntu/source/smg', alias: 'smg-host' }]);
    const onClose = vi.fn();
    const { getByLabelText, getByRole } = await renderDialog(
      makeProject({ displayName: 'smg-host', segments: 0 }),
      onClose,
    );

    const input = getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: 'smg' } });

    const saveButton = getByRole('button', { name: 'projectSettings.save' });
    await act(async () => {
      fireEvent.click(saveButton);
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      PROJECT_SETTINGS_SET_CHANNEL,
      [
        expect.objectContaining({
          value: { name: 'smg' },
        }),
      ],
    );
  });

  it('clears the alias when the user empties the name field', async () => {
    await seedRemoteSnapshot([{ projectKey: 'local:/home/ubuntu/source/smg', alias: 'smg-host' }]);
    const onClose = vi.fn();
    const { getByLabelText, getByRole } = await renderDialog(
      makeProject({ displayName: 'smg-host', segments: 0 }),
      onClose,
    );

    const input = getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: '   ' } });

    const saveButton = getByRole('button', { name: 'projectSettings.save' });
    await act(async () => {
      fireEvent.click(saveButton);
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      PROJECT_SETTINGS_SET_CHANNEL,
      [
        expect.objectContaining({
          value: { name: '' },
        }),
      ],
    );
  });

  it('shows and saves project notification mute toggle only when host supports settingsVersion >= 9', async () => {
    await seedRemoteSnapshot([]);
    const oldView = await renderDialog(makeProject(), vi.fn());
    expect(oldView.queryByRole('switch', { name: 'projectSettings.muteNotifications' })).toBeNull();
    oldView.unmount();

    const snapV9: HostProjectAliasesSnapshot = {
      ...makeSnapshot([]),
      settingsVersion: 9,
      mutedProjects: [],
    };
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return snapV9;
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return { ...snapV9, mutedProjects: ['local:/home/ubuntu/source/smg'] };
      return null;
    });
    await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);

    const onClose = vi.fn();
    const view = await renderDialog(makeProject(), onClose);
    const muteSwitch = await view.findByRole('switch', { name: 'projectSettings.muteNotifications' });
    expect(muteSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(muteSwitch);
    expect(muteSwitch.getAttribute('aria-checked')).toBe('true');

    const saveButton = view.getByRole('button', { name: 'projectSettings.save' });
    await act(async () => {
      fireEvent.click(saveButton);
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      PROJECT_SETTINGS_SET_CHANNEL,
      [
        expect.objectContaining({
          create: false,
          projectKey: 'local:/home/ubuntu/source/smg',
          field: 'profile',
          value: { notificationsMuted: true },
        }),
      ],
    );
  });

  it('starts async repository import with optional shallow clone on v12 hosts and closes immediately', async () => {
    const snapV12: HostProjectAliasesSnapshot = {
      ...makeSnapshot([]),
      settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
      creationRoot: '/Users/dev/Projects',
    };
    const importJob: ProjectImportJob = {
      id: 'imp-123',
      name: 'cindy',
      repositoryUrl: 'https://github.com/makecindy/cindy.git',
      directory: '/Users/dev/Projects/cindy',
      shallow: true,
      icon: null,
      status: 'cloning',
      progress: { phase: 'connecting' },
      startedAt: 1_000,
      updatedAt: 1_000,
    };
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return snapV12;
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return { ...snapV12, importJob };
      return null;
    });
    await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);

    const onClose = vi.fn();
    const onImportStarted = vi.fn();
    let observedImports: ReturnType<typeof useAllProjectImports> = [];
    function Observer() {
      observedImports = useAllProjectImports();
      return null;
    }

    const view = render(
      <>
        <Observer />
        <ProjectSettingsDialog
          project={makeProject({ workingDir: '', displayName: '' })}
          create
          navigate={vi.fn()}
          onClose={onClose}
          onImportStarted={onImportStarted}
        />
      </>,
    );

    const repoTab = await view.findByRole('radio', { name: 'projectSettings.source_repository' });
    fireEvent.click(repoTab);

    const repoInput = view.getByLabelText('projectSettings.repository') as HTMLInputElement;
    await waitFor(() => expect(repoInput.disabled).toBe(false));
    fireEvent.change(repoInput, { target: { value: 'https://github.com/makecindy/cindy' } });

    const shallowSwitch = view.getByRole('switch', { name: 'projectSettings.shallowClone' });
    fireEvent.click(shallowSwitch);
    expect(shallowSwitch.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(view.getByRole('button', { name: 'projectSettings.createAction' }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onImportStarted).toHaveBeenCalledWith(importJob);
    expect(observedImports).toEqual([{ deviceId: DEVICE_ID, job: importJob }]);
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      PROJECT_SETTINGS_SET_CHANNEL,
      [
        expect.objectContaining({
          create: true,
          asyncImport: true,
          shallow: true,
          repositoryUrl: 'https://github.com/makecindy/cindy',
        }),
      ],
    );
  });

  it('surfaces specific clone errors when repository import fails', async () => {
    const snapV12: HostProjectAliasesSnapshot = {
      ...makeSnapshot([]),
      settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
      creationRoot: '/Users/dev/Projects',
    };
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return snapV12;
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) {
        throw new Error('[PRECONDITION_FAILED] Too many repository imports are already running');
      }
      return null;
    });
    await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);

    const view = render(
      <ProjectSettingsDialog
        project={makeProject({ workingDir: '', displayName: '' })}
        create
        navigate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(await view.findByRole('radio', { name: 'projectSettings.source_repository' }));
    const repoInput = view.getByLabelText('projectSettings.repository') as HTMLInputElement;
    await waitFor(() => expect(repoInput.disabled).toBe(false));
    fireEvent.change(repoInput, { target: { value: 'https://github.com/makecindy/cindy' } });
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.createAction' }));

    expect(await view.findByText('projectSettings.importErrors.tooManyImports')).toBeTruthy();
  });

  it('keeps generic edit timeouts labeled as ordinary save failures rather than clone timeouts', async () => {
    const snap = makeSnapshot([]);
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return snap;
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) {
        throw new Error('Device link request timed out');
      }
      return null;
    });
    await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);

    const view = await renderDialog(makeProject(), vi.fn());
    const input = view.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: 'smg-renamed' } });
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.save' }));

    expect(await view.findByText('projectSettings.failed')).toBeTruthy();
    expect(view.queryByText('projectSettings.importErrors.timeout')).toBeNull();
  });

  it('calls onCreated directly instead of onImportStarted when fast completion push arrives before the create reply', async () => {
    const snapV12: HostProjectAliasesSnapshot = {
      ...makeSnapshot([]),
      settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
      creationRoot: '/Users/dev/Projects',
    };
    const importJob: ProjectImportJob = {
      id: 'imp-fast-complete',
      name: 'cindy',
      repositoryUrl: 'https://github.com/makecindy/cindy.git',
      directory: '/Users/dev/Projects/cindy',
      shallow: false,
      icon: null,
      status: 'cloning',
      progress: { phase: 'connecting' },
      startedAt: 1_000,
      updatedAt: 1_000,
    };
    let resolveCreate!: (value: HostProjectAliasesSnapshot & { importJob: ProjectImportJob }) => void;
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return snapV12;
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) {
        return new Promise((resolve) => {
          resolveCreate = resolve;
        });
      }
      return null;
    });
    await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);

    const onClose = vi.fn();
    const onCreated = vi.fn();
    const onImportStarted = vi.fn();
    const view = render(
      <ProjectSettingsDialog
        project={makeProject({ workingDir: '', displayName: '' })}
        create
        navigate={vi.fn()}
        onClose={onClose}
        onCreated={onCreated}
        onImportStarted={onImportStarted}
      />,
    );

    fireEvent.click(await view.findByRole('radio', { name: 'projectSettings.source_repository' }));
    const repoInput = view.getByLabelText('projectSettings.repository') as HTMLInputElement;
    await waitFor(() => expect(repoInput.disabled).toBe(false));
    fireEvent.change(repoInput, { target: { value: 'https://github.com/makecindy/cindy' } });
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.createAction' }));

    await waitFor(() => expect(resolveCreate).toBeDefined());
    act(() => {
      applyProjectImportsSnapshot(DEVICE_ID, [
        {
          ...importJob,
          status: 'completed',
          createdProjectKey: 'local:/Users/dev/Projects/cindy-2',
          updatedAt: 1_050,
          finishedAt: 1_050,
        },
      ]);
      applyProjectImportsSnapshot(DEVICE_ID, []);
    });

    await act(async () => {
      resolveCreate({ ...snapV12, importJob });
      await Promise.resolve();
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onCreated).toHaveBeenCalledWith('/Users/dev/Projects/cindy-2');
    expect(onImportStarted).not.toHaveBeenCalled();
  });

  it('prefills folder name and saved alias in create mode, closes cleanly on cancel without edits, and saves with initialProjectGrantScope', async () => {
    await seedRemoteSnapshot([{ projectKey: 'local:/home/ubuntu/source/smg', alias: 'Saved Alias' }]);
    const onClose = vi.fn();
    const view = render(
      <ProjectSettingsDialog
        project={makeProject({ workingDir: '/home/ubuntu/source/smg', displayName: '' })}
        create
        navigate={vi.fn()}
        initialProjectGrantScope="prefilled-grant-scope"
        onClose={onClose}
      />,
    );

    const input = view.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('Saved Alias'));
    expect(view.getByText('/home/ubuntu/source/smg')).toBeTruthy();

    fireEvent.click(view.getByText('projectSettings.cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(view.queryByText('projectSettings.discardHint')).toBeNull();
    cleanup();

    const localOnClose = vi.fn();
    const localOnCreated = vi.fn();
    updateLocalInfo.mockResolvedValueOnce({ createdProjectKey: 'local:/Users/alice/codex-app' });
    const localView = render(
      <ProjectSettingsDialog
        project={makeProject({
          projectKey: 'local:/Users/alice/codex-app',
          scope: 'local',
          workingDir: '/Users/alice/codex-app',
          deviceLinkDeviceId: null,
          deviceLinkDeviceName: null,
          deviceLinkConnectionStatus: null,
          displayName: '',
        })}
        create
        navigate={vi.fn()}
        initialProjectGrantScope="local-picker-scope"
        onClose={localOnClose}
        onCreated={localOnCreated}
      />,
    );

    const localInput = localView.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(localInput.value).toBe('codex-app'));
    fireEvent.change(localInput, { target: { value: 'Renamed Codex' } });
    fireEvent.click(localView.getByRole('button', { name: 'projectSettings.createAction' }));

    await waitFor(() => expect(localOnCreated).toHaveBeenCalledWith('/Users/alice/codex-app'));
    expect(updateLocalInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        create: true,
        projectKey: 'local:/Users/alice/codex-app',
        projectGrantScope: 'local-picker-scope',
        value: expect.objectContaining({ name: 'Renamed Codex', directories: [] }),
      }),
    );
    expect(localOnClose).toHaveBeenCalledTimes(1);
  });

  it('prompts discard confirmation when clearing a prefilled saved alias in create mode and closes cleanly when restored or untouched', async () => {
    await seedRemoteSnapshot([{ projectKey: 'local:/home/ubuntu/source/smg', alias: 'Saved Alias' }]);
    const onClose = vi.fn();
    const view = render(
      <ProjectSettingsDialog
        project={makeProject({ workingDir: '/home/ubuntu/source/smg', displayName: '' })}
        create
        navigate={vi.fn()}
        onClose={onClose}
      />,
    );

    const input = view.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('Saved Alias'));

    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(view.getByText('projectSettings.cancel'));
    expect(onClose).not.toHaveBeenCalled();
    expect(view.getByText('projectSettings.discardHint')).toBeTruthy();

    fireEvent.click(view.getByText('projectSettings.keepEditing'));
    expect(view.queryByText('projectSettings.discardHint')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(view.getByText('projectSettings.discardHint')).toBeTruthy();

    fireEvent.click(view.getByText('projectSettings.keepEditing'));
    fireEvent.change(view.getByLabelText('projectSettings.name'), { target: { value: 'Saved Alias' } });
    fireEvent.click(view.getByText('projectSettings.cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
    cleanup();

    const discardOnClose = vi.fn();
    const discardView = render(
      <ProjectSettingsDialog
        project={makeProject({ workingDir: '/home/ubuntu/source/smg', displayName: '' })}
        create
        navigate={vi.fn()}
        onClose={discardOnClose}
      />,
    );
    const discardInput = discardView.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(discardInput.value).toBe('Saved Alias'));
    fireEvent.change(discardInput, { target: { value: '' } });
    fireEvent.click(discardView.getByText('projectSettings.cancel'));
    expect(discardOnClose).not.toHaveBeenCalled();
    fireEvent.click(discardView.getByText('projectSettings.discard'));
    expect(discardOnClose).toHaveBeenCalledTimes(1);
    cleanup();

    const saveOnClose = vi.fn();
    const saveView = render(
      <ProjectSettingsDialog
        project={makeProject({ workingDir: '/home/ubuntu/source/smg', displayName: '' })}
        create
        navigate={vi.fn()}
        onClose={saveOnClose}
      />,
    );
    const saveInput = saveView.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(saveInput.value).toBe('Saved Alias'));
    fireEvent.change(saveInput, { target: { value: '' } });
    fireEvent.click(saveView.getByRole('button', { name: 'projectSettings.createAction' }));
    await waitFor(() => expect(saveOnClose).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      PROJECT_SETTINGS_SET_CHANNEL,
      [
        expect.objectContaining({
          create: true,
          projectKey: 'local:/home/ubuntu/source/smg',
          value: expect.objectContaining({ name: '' }),
        }),
      ],
    );
    cleanup();

    const plainOnClose = vi.fn();
    const plainView = render(
      <ProjectSettingsDialog
        project={makeProject({ workingDir: '/home/ubuntu/source/plain-folder', displayName: '' })}
        create
        navigate={vi.fn()}
        onClose={plainOnClose}
      />,
    );
    const plainInput = plainView.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(plainInput.value).toBe('plain-folder'));
    fireEvent.click(plainView.getByText('projectSettings.cancel'));
    expect(plainOnClose).toHaveBeenCalledTimes(1);
    expect(plainView.queryByText('projectSettings.discardHint')).toBeNull();
  });
});
