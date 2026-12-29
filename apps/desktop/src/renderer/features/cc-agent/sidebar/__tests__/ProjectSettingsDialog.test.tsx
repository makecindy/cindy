// @vitest-environment jsdom

import { useState } from 'react';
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

  it('renews the project context on the first click after five minutes', async () => {
    const local = makeProject({ scope: 'local', projectKey: 'local:/a', workingDir: '/a', deviceLinkDeviceId: null });
    let count = 0;
    const setProjectSkill = vi.fn(async () => ({ disabled: true }));
    Object.assign(window.electronAPI, {
      skillhub: { projectSkills: async () => ({ contextId: String(++count), skills: [
        { id: 's', name: 'Shared', source: 'codex', exclusive: false, description: '', disabled: false, globallyDisabled: false },
      ] }), setProjectSkill },
      ghosts: { listSync: () => ({ ghosts: [] }), projectPrefs: async () => ({ contextId: 'p', disabled: [] }) },
    });
    const view = await renderDialog(local, vi.fn());
    const toggle = await view.findByRole('switch', { name: 'Shared' });
    const next = String(count + 1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
    try { fireEvent.click(toggle); } finally { clock.mockRestore(); }
    await waitFor(() => expect(setProjectSkill).toHaveBeenCalledExactlyOnceWith({ contextId: next, id: 's', disabled: true }));
  });

  it('renews an expired plugin context without writing to the previous one', async () => {
    const local = makeProject({ scope: 'local', projectKey: 'local:/a', workingDir: '/a', deviceLinkDeviceId: null });
    let version = 0;
    const setProjectPrefs = vi.fn();
    const store = await import('@/cindy-brain/useInstalledGhosts');
    store.__resetInstalledGhostsStoreForTest();
    Object.assign(window.electronAPI, {
      skillhub: { projectSkills: async () => ({ contextId: 's', skills: [] }) },
      ghosts: {
        listSync: () => ({ ghosts: [{ manifest: { id: 'notes', name: 'Notes' }, dir: '/plugins/notes', enabled: true }] }),
        projectPrefs: async () => ({ contextId: String(++version), disabled: [] }), setProjectPrefs,
      },
    });
    try {
      const view = await renderDialog(local, vi.fn());
      const toggle = await view.findByRole('switch', { name: 'Notes' });
      const next = String(version + 1);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
      try { fireEvent.click(toggle); } finally { clock.mockRestore(); }
      await waitFor(() => expect(setProjectPrefs).toHaveBeenCalledExactlyOnceWith({ contextId: next, id: 'notes', disabled: true }));
    } finally { store.__resetInstalledGhostsStoreForTest(); }
  });

  it('saves only the chosen local override even if the profile dialog is dismissed', async () => {
    const local = makeProject({ scope: 'local', projectKey: 'local:/a', workingDir: '/a', deviceLinkDeviceId: null });
    let disabled = false;
    const setProjectSkill = vi.fn(async (input: { disabled: boolean }) => { disabled = input.disabled; return { disabled }; });
    const projectSkills = vi.fn(async () => ({ contextId: 'view', skills: [
      { id: 's', name: 'Shared', source: 'codex', description: '', exclusive: false, globallyDisabled: false, disabled },
      { id: 'g', name: 'Off globally', source: 'codex', description: '', exclusive: false, globallyDisabled: true, disabled: false },
    ] }));
    Object.assign(window.electronAPI, {
      skillhub: { projectSkills, setProjectSkill },
      ghosts: { listSync: () => ({ ghosts: [] }), projectPrefs: async () => ({ contextId: 'p', disabled: [] }) },
    });
    const close = vi.fn();
    const view = await renderDialog(local, close);
    const toggle = await view.findByRole('switch', { name: 'Shared' });
    expect(view.getByRole('switch', { name: 'Off globally' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(setProjectSkill).toHaveBeenCalledWith({ contextId: 'view', id: 's', disabled: true }));
    await waitFor(() => expect(view.getByRole('switch', { name: 'Shared' }).getAttribute('aria-checked')).toBe('false'));
    expect(updateLocalInfo).not.toHaveBeenCalled();
    view.unmount();
    expect(disabled).toBe(true);
    projectSkills.mockClear();
    await renderDialog(makeProject(), close);
    expect(projectSkills).not.toHaveBeenCalled();
  });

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

  it('creates a prefilled local folder with the picker proof it was opened with and its saved name', async () => {
    vi.mocked(window.electronAPI.localDb.projectAliases.snapshot).mockResolvedValue(
      makeSnapshot([{ projectKey: 'local:/work/imported', alias: 'Imported work' }]),
    );
    Object.assign(window.electronAPI.localDb.projectAliases, { autoIcon: vi.fn().mockResolvedValue(null) });
    updateLocalInfo.mockResolvedValue({ createdProjectKey: 'local:/work/imported' });
    const onCreated = vi.fn();
    const view = render(
      <ProjectSettingsDialog
        project={makeProject({
          projectKey: 'local:/work/imported',
          scope: 'local',
          deviceLinkDeviceId: null,
          deviceLinkDeviceName: null,
          deviceLinkConnectionStatus: null,
          workingDir: '/work/imported',
          displayName: '',
        })}
        create
        navigate={vi.fn()}
        projectGrantScope="picked-scope"
        onClose={vi.fn()}
        onCreated={onCreated}
      />,
    );
    const input = view.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('Imported work'));
    expect(view.getByText('/work/imported')).toBeTruthy();
    expect(updateLocalInfo).not.toHaveBeenCalled();

    fireEvent.click(view.getByRole('button', { name: 'projectSettings.createAction' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('/work/imported'));
    expect(updateLocalInfo).toHaveBeenCalledTimes(1);
    expect(updateLocalInfo).toHaveBeenCalledWith(expect.objectContaining({
      create: true,
      projectKey: 'local:/work/imported',
      projectGrantScope: 'picked-scope',
    }));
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

  it('keeps the project settings dialog open on a composing Escape', async () => {
    const project = makeProject({
      projectKey: 'remote:dev:/home/ubuntu/source/smg',
      scope: 'remote',
      deviceLinkDeviceId: null,
      deviceLinkDeviceName: null,
      deviceLinkConnectionStatus: null,
    });
    const onClose = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(true);
      return open ? (
        <ProjectSettingsDialog
          project={project}
          onClose={() => {
            onClose();
            setOpen(false);
          }}
        />
      ) : null;
    }
    const view = render(<Harness />);
    const addDirectory = await view.findByRole('button', { name: 'projectSettings.addDirectory' });
    await waitFor(() => expect((addDirectory as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(addDirectory);
    const input = view.getByLabelText('projectSettings.directoryPath') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '/srv/项目' } });

    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(view.getByRole('dialog')).toBeTruthy();
    expect(input.value).toBe('/srv/项目');
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    expect(view.getByRole('dialog')).toBeTruthy();
    expect(input.value).toBe('/srv/项目');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Escape', keyCode: 27 });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(view.queryByRole('dialog')).toBeNull();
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

  it('opens the empty project preview separately from single removal', async () => {
    const preview = vi.fn();
    const remove = vi.fn();
    const view = render(<ProjectSettingsDialog
      project={makeProject({ scope: 'local', projectKey: 'local:/work', workingDir: '/work',
        deviceLinkDeviceId: null, deviceLinkDeviceName: null, deviceLinkConnectionStatus: null })}
      onClose={vi.fn()} onTogglePin={vi.fn()} onRemove={remove} onRemoveEmpty={preview}
    />);
    fireEvent.click(await view.findByText('ccAgent.sidebar.projectAction.emptyProjects'));
    expect(preview).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
  });
});
