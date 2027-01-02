import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('../projectCreation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../projectCreation.js')>();
  return {
    ...actual,
    projectCreationRoot: async () => '/Projects', projectCreationRootDetails: async () => ({ path: '/Projects', source: 'default' }),
    prepareNewProject: vi.fn(async () => ({ directory: '/Projects/Created', cleanup: vi.fn() })),
    reserveNewProject: vi.fn(async () => ({
      directory: '/Projects/Created',
      repository: { url: 'https://github.com/org/repo.git', name: 'repo' },
      owned: true,
      cleanup: vi.fn(),
    })),
    runReservedRepositoryClone: vi.fn(async () => {}),
  };
});
const h = vi.hoisted(() => ({
  stamp: { dataOwnerId: 'a', ownerGeneration: 1 },
  pending: false,
  icons: { 'local:/repo': '🚀' },
  read: vi.fn(),
  set: vi.fn(),
  rename: vi.fn(),
  importImage: vi.fn(),
  cleanup: vi.fn(),
  readImage: vi.fn(),
  setDirectories: vi.fn(),
  hasStaleRoot: vi.fn(),
  refreshRoot: vi.fn(),
  forgetRootIdentity: vi.fn(),
  validateDirectories: vi.fn(),
  register: vi.fn(),
  hasWorkdir: vi.fn(),
  unregister: vi.fn(),
  validateRoot: vi.fn(),
  directories: {} as Record<string, Array<{ path: string; access: 'read' | 'write' }>>,
  mutedProjects: [] as string[],
  setMuted: vi.fn(),
  restoreVisibility: vi.fn(),
}));
vi.mock('../appSessionState.js', () => ({
  ownerScopedUserDataPath: (file: string) => '/mock/' + file,
  getActiveDataOwnerPushStamp: () => h.stamp,
  isAppSessionBoundaryPending: () => h.pending,
}));
vi.mock('../device-link/crossProcessLock.js', () => ({
  withCrossProcessLock: async (
    _p: string,
    _o: unknown,
    fn: (status: { held: true }) => Promise<void>,
  ) => fn({ held: true }),
}));
vi.mock('../projectDirectoryStore.js', () => ({
  readProjectDirectories: () => h.directories,
  readProjectDirectoryIdentities: () => [],
  setProjectDirectories: h.setDirectories,
  hasStaleProjectRoot: h.hasStaleRoot,
  refreshProjectRoot: h.refreshRoot,
  forgetProjectRootIdentity: h.forgetRootIdentity,
}));
vi.mock('../localDb/ipc/recentWorkdirsCore.js', () => ({
  upsertRecentWorkdir: h.register,
  hasRecentWorkdir: h.hasWorkdir,
  removeRecentWorkdir: h.unregister,
}));
vi.mock('../sidebarSettingsStoreCore.js', () => ({
  restoreLocalProjectVisibility: h.restoreVisibility,
}));
vi.mock('../projectDirectoryValidation.js', async (original) => ({
  ...await original<typeof import('../projectDirectoryValidation.js')>(),
  validateProjectDirectories: h.validateDirectories,
}));
vi.mock('../projectDirectoryRoot.js', () => ({
  validateLocalProjectDirectory: (workingDir: string) => ({
    ok: true,
    workingDir: workingDir.replace(/\\/g, '/'),
  }),
  validateExistingLocalProjectDirectory: h.validateRoot,
}));
vi.mock('../projectIconMedia.js', () => ({
  importProjectIcon: h.importImage,
  releasePreviousProjectImages: h.cleanup,
  readProjectIconBytes: h.readImage,
}));
vi.mock('../projectIconStore.js', () => ({
  readProjectIcons: () => h.icons,
  setProjectIcon: h.set,
}));
vi.mock('../projectNotificationMuteStore.js', () => ({
  readMutedProjects: () => h.mutedProjects,
  isProjectKeyMutedSync: (key: string) => h.mutedProjects.includes(key),
  setProjectNotificationsMuted: h.setMuted,
}));
vi.mock('../localDb/ipc/projectAliasesCore.js', () => ({
  listProjectAliases: h.read,
  upsertProjectAlias: h.rename,
}));
vi.mock('../localDb/client/current.js', () => ({ getDbClient: () => ({}) }));
import { readProjectIconImage, readProjectInfo, updateProjectInfo } from '../projectInfoCore';
import {
  prepareNewProject,
  reserveNewProject,
  runReservedRepositoryClone,
} from '../projectCreation.js';
import {
  abortAllProjectImports,
  hasActiveProjectImports,
  listProjectImports,
  resetProjectImportsForTests,
} from '../projectImportCore';
import { GitRunError } from '../git-review/gitRunner';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDirectoryGrantScope, projectRendererAuthorization } from '../projectInfoAuthorization';
import {
  clearWritableDirectoryPickerGrantsForTesting,
  issueWritableDirectoryPickerGrant,
} from '../maker-ipc/writableDirectoryPickerGrant';
const saveFromHost = (input: unknown) => updateProjectInfo(input, { kind: 'host' });
afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  vi.resetAllMocks();
  clearWritableDirectoryPickerGrantsForTesting();
  h.directories = {};
  h.mutedProjects = [];
  h.setMuted.mockReset().mockResolvedValue(undefined);
  h.restoreVisibility.mockReset().mockResolvedValue(undefined);
  h.cleanup.mockResolvedValue(undefined);
  h.register.mockResolvedValue(true);
  h.hasWorkdir.mockResolvedValue(false);
  h.unregister.mockResolvedValue({ deleted: true });
  h.validateRoot.mockImplementation(async (workingDir) => ({ ok: true, workingDir }));
  h.setDirectories.mockResolvedValue(undefined);
  h.hasStaleRoot.mockResolvedValue(false);
  h.refreshRoot.mockResolvedValue(null);
  h.forgetRootIdentity.mockResolvedValue(undefined);
  h.validateDirectories.mockImplementation(async (_key, directories) => directories);
  h.rename.mockResolvedValue(undefined);
  h.importImage.mockResolvedValue(`cindy-media://blobs/${'a'.repeat(64)}.png`);
  h.icons['local:/repo'] = '🚀';
  h.pending = false;
  h.stamp = { dataOwnerId: 'a', ownerGeneration: 1 };
  h.read.mockResolvedValue([]);
  h.set.mockResolvedValue(undefined);
});
it('saves and resets only the addressed icon, preserving names', async () => {
  const request = { ...h.stamp, projectKey: 'local:/repo', field: 'icon', value: '🚀' };
  expect(await saveFromHost(request)).toMatchObject({
    settingsSupported: true,
    icons: { 'local:/repo': '🚀' },
  });
  await saveFromHost({ ...request, value: null });
  expect(h.set.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    ['local:/repo', '🚀'],
    ['local:/repo', null],
  ]);
  expect(h.rename).not.toHaveBeenCalled();
});
it('rejects stale owners and controller-local identities before any write', async () => {
  await expect(
    saveFromHost({
      dataOwnerId: 'a',
      ownerGeneration: 0,
      projectKey: 'local:/repo',
      field: 'icon',
      value: null,
    }),
  ).rejects.toThrow('PRECONDITION_FAILED');
  await expect(
    saveFromHost({ ...h.stamp, projectKey: 'device:other:/repo', field: 'icon', value: null }),
  ).rejects.toThrow('INVALID_PARAMS');
  expect(h.set).not.toHaveBeenCalled();
});
it('cannot publish a read from the previous account', async () => {
  h.read.mockImplementationOnce(async () => {
    h.stamp = { dataOwnerId: 'b', ownerGeneration: 2 };
    return [];
  });
  await expect(readProjectInfo()).rejects.toThrow('PRECONDITION_FAILED');
});

it('rejects an account switch while an icon write waits for the file lock', async () => {
  h.set.mockImplementationOnce(async (_key, _icon, assertCurrent) => {
    h.stamp = { dataOwnerId: 'b', ownerGeneration: 2 };
    assertCurrent();
  });
  await expect(
    saveFromHost({ ...h.stamp, projectKey: 'local:/repo', field: 'icon', value: '🚀' }),
  ).rejects.toThrow('PRECONDITION_FAILED');
});

it('validates the entire profile before writing either field', async () => {
  await expect(
    saveFromHost({
      ...h.stamp,
      projectKey: 'local:/repo',
      field: 'profile',
      value: { name: 'Updated', icon: 'file:///secret' },
    }),
  ).rejects.toThrow('INVALID_PARAMS');
  expect(h.rename).not.toHaveBeenCalled();
  expect(h.set).not.toHaveBeenCalled();
});
it('keeps the name if image ingestion fails', async () => {
  h.importImage.mockRejectedValueOnce(new Error('Invalid image'));
  await expect(
    saveFromHost({
      ...h.stamp,
      projectKey: 'local:/repo',
      field: 'profile',
      value: { name: 'Updated', icon: 'data:image/png;base64,AAAA' },
    }),
  ).rejects.toThrow('Invalid image');
  expect(h.rename).not.toHaveBeenCalled();
  expect(h.set).not.toHaveBeenCalled();
});
it('restores the previous icon if the alias transaction fails', async () => {
  h.rename.mockRejectedValueOnce(new Error('DB unavailable'));
  await expect(
    saveFromHost({
      ...h.stamp,
      projectKey: 'local:/repo',
      field: 'profile',
      value: { name: 'Updated', icon: 'symbol:Rocket' },
    }),
  ).rejects.toThrow('DB unavailable');
  expect(h.set.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    ['local:/repo', 'symbol:Rocket'],
    ['local:/repo', '🚀'],
  ]);
  expect(h.cleanup).toHaveBeenCalledWith('local:/repo', '🚀', expect.any(Function));
});
it('rejects a media address from a different project before reading or writing bytes', async () => {
  await expect(
    saveFromHost({
      ...h.stamp,
      projectKey: 'local:/repo',
      field: 'icon',
      value: `cindy-media://blobs/${'a'.repeat(64)}.png`,
    }),
  ).rejects.toThrow('INVALID_PARAMS');
  expect(h.set).not.toHaveBeenCalled();
  expect(h.importImage).not.toHaveBeenCalled();
});
it('stores an uploaded image address together with the name, then releases the old reference', async () => {
  await saveFromHost({
    ...h.stamp,
    projectKey: 'local:/repo',
    field: 'profile',
    value: { name: 'Updated', icon: 'data:image/png;base64,AAAA' },
  });
  expect(h.set).toHaveBeenCalledWith(
    'local:/repo',
    `cindy-media://blobs/${'a'.repeat(64)}.png`,
    expect.any(Function),
  );
  expect(h.rename).toHaveBeenCalledWith(
    'local:/repo',
    'Updated',
    process.platform,
    expect.any(Object),
  );
  expect(h.cleanup).toHaveBeenCalledTimes(1);
});

it('reads only the image attached to the requested project', async () => {
  h.icons['local:/repo'] = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  expect(await readProjectIconImage({ projectKey: 'local:/different' })).toBeNull();
  expect(h.readImage).not.toHaveBeenCalled();

  h.readImage.mockResolvedValueOnce('data:image/png;base64,PNG');
  expect(await readProjectIconImage({ projectKey: 'local:/repo' })).toBe('data:image/png;base64,PNG');
  expect(h.readImage).toHaveBeenLastCalledWith(`cindy-media://blobs/${'a'.repeat(64)}.png`);

  h.readImage.mockResolvedValueOnce('data:image/png;base64,PNG');
  expect(
    await readProjectIconImage({ projectKey: 'local:/repo', format: 'webp', maxSize: 96 }),
  ).toBe('data:image/png;base64,PNG');
  expect(h.readImage).toHaveBeenLastCalledWith(`cindy-media://blobs/${'a'.repeat(64)}.png`);
});
it('never returns image bytes after the account changes during a read', async () => {
  h.icons['local:/repo'] = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  h.readImage.mockImplementationOnce(async () => {
    h.stamp = { dataOwnerId: 'b', ownerGeneration: 2 };
    return 'data:image/png;base64,AAAA';
  });
  await expect(readProjectIconImage({ projectKey: 'local:/repo' })).rejects.toThrow(
    'PRECONDITION_FAILED',
  );
});

it.each(['symbol:Rocket:blue', 'text:CY:blue', 'text:中A:white', 'text:CY'])(
  'saves %s through the profile endpoint without renaming the project',
  async (icon) => {
    await saveFromHost({
      ...h.stamp,
      projectKey: 'local:/repo',
      field: 'profile',
      value: { icon },
    });
    expect(h.set).toHaveBeenCalledWith('local:/repo', icon, expect.any(Function));
    expect(h.rename).not.toHaveBeenCalled();
  },
);

it('validates every directory before changing any profile field', async () => {
  h.validateDirectories.mockRejectedValueOnce(new Error('Project directories must not overlap'));
  await expect(
    saveFromHost({
      ...h.stamp,
      projectKey: 'local:/repo',
      field: 'profile',
      value: {
        name: 'Updated',
        icon: '🚀',
        directories: [{ path: '/repo/child', access: 'write' }],
      },
    }),
  ).rejects.toThrow('overlap');
  expect(h.rename).not.toHaveBeenCalled();
  expect(h.set).not.toHaveBeenCalled();
  expect(h.setDirectories).not.toHaveBeenCalled();
});
it('rolls back directory settings if alias save fails', async () => {
  h.rename.mockRejectedValueOnce(new Error('DB unavailable'));
  await expect(
    saveFromHost({
      ...h.stamp,
      projectKey: 'local:/repo',
      field: 'profile',
      value: { name: 'Updated', directories: [{ path: '/reference', access: 'read' }] },
    }),
  ).rejects.toThrow('DB unavailable');
  expect(h.setDirectories.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    ['local:/repo', [{ path: '/reference', access: 'read' }]],
    ['local:/repo', undefined],
  ]);
});
it('creates the project with the saved profile and rejects managed workspaces before any write', async () => {
  const request = {
    ...h.stamp,
    create: true,
    projectKey: 'local:/repo',
    field: 'profile',
    value: { name: 'Updated', directories: [] },
  };
  await saveFromHost(request);
  expect(h.register).toHaveBeenCalledWith(
    '/repo',
    expect.any(Number),
    process.platform,
    expect.any(Object),
  );
  h.register.mockClear();
  h.setDirectories.mockClear();
  h.validateRoot.mockResolvedValueOnce({ ok: false, message: 'Managed workspace' });
  await expect(saveFromHost(request)).rejects.toThrow('Managed workspace');
  expect(h.register).not.toHaveBeenCalled();
  expect(h.setDirectories).not.toHaveBeenCalled();
});
it('compensates the profile when registering the new project fails', async () => {
  h.register.mockResolvedValueOnce(false);
  await expect(
    saveFromHost({
      ...h.stamp,
      create: true,
      projectKey: 'local:/repo',
      field: 'profile',
      value: { name: 'Updated', directories: [] },
    }),
  ).rejects.toThrow('register');
  expect(h.rename.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    ['local:/repo', 'Updated'],
    ['local:/repo', ''],
  ]);
  expect(h.setDirectories.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    ['local:/repo', []],
    ['local:/repo', undefined],
  ]);
});

it('does not silently collapse a selected task worktree into a new project registration', async () => {
  await expect(
    saveFromHost({
      ...h.stamp,
      create: true,
      projectKey: 'local:/repo/.cindy-worktrees/task',
      field: 'profile',
      value: { directories: [] },
    }),
  ).rejects.toThrow('main directory');
  expect(h.register).not.toHaveBeenCalled();
  expect(h.setDirectories).not.toHaveBeenCalled();
});

it('allocates an automatic project and returns its real identity', async () => {
  const result = await saveFromHost({
    ...h.stamp,
    create: true,
    projectKey: 'local:',
    field: 'profile',
    value: { name: 'Created', directories: [] },
  });
  expect(result.createdProjectKey).toBe('local:/Projects/Created');
  expect(h.register).toHaveBeenCalled();
});

it('keeps an auto-allocated Windows path authorized through the recursive save', async () => {
  vi.mocked(prepareNewProject).mockResolvedValueOnce({
    directory: 'C:\\Projects\\Demo',
    cleanup: vi.fn(),
  });
  const result = await updateProjectInfo(
    {
      ...h.stamp,
      create: true,
      projectKey: 'local:',
      field: 'profile',
      value: { name: 'Demo', directories: [] },
    },
    projectRendererAuthorization(7, 'form', h.stamp, vi.fn(), () => {}),
  );
  expect(result.createdProjectKey).toBe('local:C:/Projects/Demo');
  expect(h.register).toHaveBeenCalledTimes(1);
  expect(h.register.mock.calls[0]![0]).toBe('C:/Projects/Demo');
});

it('rejects forged caller flags and clone requests before any side effect', async () => {
  const request = {
    ...h.stamp,
    projectKey: 'local:/repo',
    field: 'profile',
    value: { name: 'Changed', directories: [{ path: '/private', access: 'write' }] },
    source: 'host',
    authorized: true,
    projectGrantScope: 'forged',
  };
  await expect(updateProjectInfo(request)).rejects.toThrow('AUTHORIZATION_REQUIRED');
  await expect(
    updateProjectInfo({
      ...request,
      create: true,
      repositoryUrl: 'https://gitlab.com/team/private',
    }),
  ).rejects.toThrow('AUTHORIZATION_REQUIRED');
  expect(h.setDirectories).not.toHaveBeenCalled();
  expect(h.rename).not.toHaveBeenCalled();
  expect(prepareNewProject).not.toHaveBeenCalled();
});

it('consumes only this window, form and account generation picker proof', async () => {
  vi.spyOn(fs, 'realpath').mockImplementation(async (value) => String(value));
  const directory = path.resolve('project-reference');
  const request = {
    ...h.stamp,
    projectKey: 'local:/repo',
    field: 'profile',
    value: { directories: [{ path: directory, access: 'write' }] },
  };
  const forForm = (sender: number, scope: string) => projectRendererAuthorization(sender, scope, h.stamp, vi.fn(), () => {});
  const authorization = forForm(7, 'form');
  const issue = async (stamp = h.stamp) =>
    issueWritableDirectoryPickerGrant({
      useCanonicalPath: true,
      scopeId: projectDirectoryGrantScope(stamp, 'form'),
      senderId: 7,
      directory,
    });
  await issue({ ...h.stamp, ownerGeneration: 0 });
  await expect(updateProjectInfo(request, authorization)).rejects.toThrow('AUTHORIZATION_REQUIRED');
  await issue();
  for (const foreign of [
    forForm(8, 'form'),
    forForm(7, 'other-form'),
  ])
    await expect(updateProjectInfo(request, foreign)).rejects.toThrow('AUTHORIZATION_REQUIRED');
  expect(h.setDirectories).not.toHaveBeenCalled();
  await updateProjectInfo(request, authorization);
  expect(h.setDirectories).toHaveBeenCalledWith(
    'local:/repo',
    request.value.directories,
    expect.any(Function),
  );
  await expect(updateProjectInfo(request, authorization)).rejects.toThrow('AUTHORIZATION_REQUIRED');
});

it('registers a symlinked task folder only by the real path its picker proof names, and not after an account switch', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-add-folder-')));
  try {
    const real = path.join(root, 'real');
    const linked = path.join(root, 'linked');
    await fs.mkdir(real);
    await fs.symlink(real, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const scopeId = projectDirectoryGrantScope(h.stamp, 'sidebar-folder');
    const picked = await issueWritableDirectoryPickerGrant({
      useCanonicalPath: true,
      scopeId,
      senderId: 7,
      directory: linked,
    });
    expect(picked).toBe(real);
    const create = (directory: string, stamp = h.stamp) => updateProjectInfo(
      { ...stamp, create: true, projectKey: `local:${directory}`, field: 'profile', value: {}, projectGrantScope: 'sidebar-folder' },
      projectRendererAuthorization(7, 'sidebar-folder', stamp, vi.fn(), () => {}),
    );

    await expect(create(linked)).rejects.toThrow('AUTHORIZATION_REQUIRED');
    expect(h.register).not.toHaveBeenCalled();
    await create(picked);
    expect(h.register).toHaveBeenCalledTimes(1);
    expect(h.register.mock.calls[0]![0]).toBe(real.split(path.sep).join('/'));

    h.register.mockClear();
    await issueWritableDirectoryPickerGrant({ useCanonicalPath: true, scopeId, senderId: 7, directory: linked });
    h.stamp = { dataOwnerId: 'a', ownerGeneration: 2 };
    await expect(create(picked)).rejects.toThrow('AUTHORIZATION_REQUIRED');
    expect(h.register).not.toHaveBeenCalled();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('retains/revokes existing access without a picker but requires proof for a read-to-write upgrade', async () => {
  const directory = path.resolve('project-reference');
  h.directories = { 'local:/repo': [{ path: directory, access: 'read' }] };
  const request = { ...h.stamp, projectKey: 'local:/repo', field: 'profile' };
  await updateProjectInfo({ ...request, value: { directories: h.directories['local:/repo'] } });
  await expect(
    updateProjectInfo({
      ...request,
      value: { directories: [{ path: directory, access: 'write' }] },
    }),
  ).rejects.toThrow('AUTHORIZATION_REQUIRED');
  await updateProjectInfo({ ...request, value: { directories: [] } });
  expect(h.setDirectories.mock.calls.map((args) => args[1])).toEqual([
    h.directories['local:/repo'],
    [],
  ]);
});

it('authorizes supplied roots before cloning, then saves the same complete profile', async () => {
  vi.spyOn(fs, 'realpath').mockImplementation(async (value) => String(value));
  const directory = path.resolve('project-reference');
  const confirm = vi.fn();
  const authorization = projectRendererAuthorization(7, 'create', h.stamp, confirm, () => {});
  const request = {
    ...h.stamp,
    create: true,
    projectKey: 'local:',
    repositoryUrl: 'https://gitlab.com/team/demo',
    field: 'profile',
    value: { name: 'Demo', icon: '🚀', directories: [{ path: directory, access: 'write' }] },
  };
  await expect(updateProjectInfo(request, authorization)).rejects.toThrow('AUTHORIZATION_REQUIRED');
  expect(prepareNewProject).not.toHaveBeenCalled();
  await issueWritableDirectoryPickerGrant({
    useCanonicalPath: true,
      scopeId: projectDirectoryGrantScope(h.stamp, 'create'),
    senderId: 7,
    directory,
  });
  const prepared = vi.mocked(prepareNewProject);
  prepared.mockImplementation(async ({ confirmImport }) => {
    await confirmImport!('https://gitlab.com/team/demo.git', '/Projects/Created');
    return { directory: '/Projects/Created', cleanup: vi.fn() };
  });
  confirm.mockRejectedValueOnce(new Error('cancelled'));
  await expect(updateProjectInfo(request, authorization)).rejects.toThrow('cancelled');
  expect(h.setDirectories).not.toHaveBeenCalled();
  const result = await updateProjectInfo(request, authorization);
  expect(result.createdProjectKey).toBe('local:/Projects/Created');
  expect(h.setDirectories).toHaveBeenCalledWith(
    result.createdProjectKey,
    request.value.directories,
    expect.any(Function),
  );
  expect(h.set).toHaveBeenCalledWith(result.createdProjectKey, '🚀', expect.any(Function));
});

it('confirms only new SSH access and never writes a cancelled or stale request', async () => {
  const key = 'remote:build%20host:/work/project';
  const read = { path: '/data/art', access: 'read' as const };
  const write = { ...read, access: 'write' as const };
  const confirm = vi.fn();
  const save = (directories: typeof h.directories[string]) => updateProjectInfo({
    ...h.stamp, projectKey: key, field: 'profile', value: { directories },
  }, projectRendererAuthorization(7, 'form', h.stamp, confirm, () => {}));
  h.directories = { [key]: [read] };
  await save([read]);
  await save([]);
  expect(confirm).not.toHaveBeenCalled();
  h.setDirectories.mockClear();
  confirm.mockRejectedValueOnce(new Error('cancelled'));
  await expect(save([write])).rejects.toThrow('cancelled');
  expect(confirm).toHaveBeenCalledWith({ kind: 'ssh', host: 'build host', project: '/work/project', directories: [write] }, undefined);
  expect(h.setDirectories).not.toHaveBeenCalled();
  confirm.mockImplementationOnce(() => { h.stamp = { ...h.stamp, ownerGeneration: 2 }; });
  await expect(save([write])).rejects.toThrow('PRECONDITION_FAILED');
  expect(h.setDirectories).not.toHaveBeenCalled();
  await save([write]);
  expect(h.setDirectories).toHaveBeenCalledWith(key, [write], expect.any(Function));
});

it('toggles notificationsMuted directly and rolls back profile mute changes if alias write fails', async () => {
  await expect(
    saveFromHost({ ...h.stamp, projectKey: 'local:/repo', field: 'notificationsMuted', value: 'yes' }),
  ).rejects.toThrow('INVALID_PARAMS');
  expect(h.setMuted).not.toHaveBeenCalled();

  h.setMuted.mockImplementationOnce(async (key: string, muted: boolean) => {
    h.mutedProjects = muted ? [key] : [];
  });
  const saved = await saveFromHost({
    ...h.stamp,
    projectKey: 'local:/repo',
    field: 'notificationsMuted',
    value: true,
  });
  expect(h.setMuted).toHaveBeenCalledWith('local:/repo', true, expect.any(Function));
  expect(saved.mutedProjects).toEqual(['local:/repo']);
  expect(h.rename).not.toHaveBeenCalled();

  h.setMuted.mockClear();
  h.mutedProjects = [];
  h.rename.mockRejectedValueOnce(new Error('DB unavailable'));
  await expect(
    saveFromHost({
      ...h.stamp,
      projectKey: 'local:/repo',
      field: 'profile',
      value: { name: 'Renamed', notificationsMuted: true },
    }),
  ).rejects.toThrow('DB unavailable');
  expect(h.setMuted.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    ['local:/repo', true],
    ['local:/repo', false],
  ]);
});

it.each(['explicit folder', 'one-time parent'])('reauthorizes the %s on retry without fresh picker grants', async (mode) => {
  const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-info-retry-')));
  const chosenDir = path.join(tmpRoot, 'chosen');
  const extraDir = path.join(tmpRoot, 'extra');
  await fs.mkdir(chosenDir);
  await fs.mkdir(extraDir);
  try {
    const oneTime = mode === 'one-time parent';
    const projectKey = oneTime ? 'local:' : `local:${chosenDir}`;
    resetProjectImportsForTests();
    const confirm = vi.fn();
    const initialAuth = projectRendererAuthorization(7, 'create-form', h.stamp, confirm, () => {});
    const retryAuth = projectRendererAuthorization(7, 'retry-form', h.stamp, confirm, () => {});

    await issueWritableDirectoryPickerGrant({
      useCanonicalPath: true,
      scopeId: projectDirectoryGrantScope(h.stamp, 'create-form'),
      senderId: 7,
      directory: chosenDir,
    });
    await issueWritableDirectoryPickerGrant({
      useCanonicalPath: true,
      scopeId: projectDirectoryGrantScope(h.stamp, 'create-form'),
      senderId: 7,
      directory: extraDir,
    });

    vi.mocked(reserveNewProject).mockImplementation(async ({ directory, importParent, confirmImport, repositoryUrl }) => {
      expect(importParent).toBe(oneTime ? chosenDir : undefined);
      const target = directory || path.join(importParent || tmpRoot, 'Demo');
      await confirmImport?.('https://gitlab.com/team/demo.git', target);
      return {
        directory: target,
        repository: { url: repositoryUrl?.endsWith('.git') ? repositoryUrl : `${repositoryUrl}.git`, name: 'demo' },
        owned: false,
        gitArgs: [],
        markCloneStarted: vi.fn(),
        cleanup: vi.fn(async () => {}),
      };
    });
    vi.mocked(runReservedRepositoryClone)
      .mockRejectedValueOnce(
        new GitRunError({
          args: ['clone'],
          exitCode: 128,
          stdout: '',
          stderr: 'fatal: unable to access',
        }),
      )
      .mockResolvedValueOnce(undefined);

    const first = await updateProjectInfo(
      {
        ...h.stamp,
        create: true,
        asyncImport: true,
        projectKey,
        ...(oneTime ? { importParent: chosenDir } : {}),
        repositoryUrl: 'https://gitlab.com/team/demo',
        field: 'profile',
        value: {
          name: 'Demo',
          directories: [{ path: extraDir, access: 'write' }],
        },
      },
      initialAuth,
    );
    expect(first.importJob?.id).toBeTruthy();
    expect(first.importJob).not.toHaveProperty('importParent');
    await vi.waitFor(() => expect(listProjectImports()[0]?.status).toBe('failed'));
    expect(confirm).toHaveBeenCalledTimes(1);

    const retryRequest = {
      ...h.stamp,
      create: true,
      asyncImport: true,
      replaceImportId: first.importJob!.id,
      projectKey,
      repositoryUrl: 'https://gitlab.com/team/demo.git',
      field: 'profile',
      value: {
        name: 'Demo',
        directories: [{ path: extraDir, access: 'write' }],
      },
    };
    const retried = await updateProjectInfo(retryRequest, retryAuth);
    expect(retried.importJob?.id).toBeTruthy();
    expect(retried.importJob?.id).not.toBe(first.importJob!.id);
    expect(confirm).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(listProjectImports()[0]?.status).toBe('completed'));
    await expect(updateProjectInfo(retryRequest, retryAuth)).rejects.toThrow(/no longer available/);
    expect(confirm).toHaveBeenCalledTimes(2);
  } finally {
    await abortAllProjectImports();
    resetProjectImportsForTests();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

it('preserves uploaded project image drafts across consecutive retries without exposing them in broadcast jobs', async () => {
  const imageDraft = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
  resetProjectImportsForTests();
  try {
    h.importImage.mockResolvedValue('image:imported-icon.png');
    vi.mocked(reserveNewProject).mockImplementation(async ({ repositoryUrl }) => ({
      directory: '/Projects/IconRepo',
      repository: {
        url: repositoryUrl?.endsWith('.git') ? repositoryUrl : `${repositoryUrl}.git`,
        name: 'IconRepo',
      },
      owned: true,
      gitArgs: [],
      markCloneStarted: vi.fn(),
      cleanup: vi.fn(async () => {}),
    }));
    vi.mocked(runReservedRepositoryClone)
      .mockRejectedValueOnce(
        new GitRunError({
          args: ['clone'],
          exitCode: 128,
          stdout: '',
          stderr: 'fatal: unable to access',
        }),
      )
      .mockRejectedValueOnce(
        new GitRunError({
          args: ['clone'],
          exitCode: 128,
          stdout: '',
          stderr: 'fatal: unable to access',
        }),
      )
      .mockResolvedValueOnce(undefined);

    const first = await saveFromHost({
      ...h.stamp,
      create: true,
      asyncImport: true,
      projectKey: 'local:',
      repositoryUrl: 'https://github.com/org/icon-repo',
      field: 'profile',
      value: { name: 'IconRepo', icon: imageDraft },
    });
    expect(first.importJob?.icon).toBeNull();
    await vi.waitFor(() => expect(listProjectImports()[0]?.status).toBe('failed'));
    expect(listProjectImports()[0]?.icon).toBeNull();

    const second = await saveFromHost({
      ...h.stamp,
      create: true,
      asyncImport: true,
      replaceImportId: first.importJob!.id,
      projectKey: 'local:',
      repositoryUrl: 'https://github.com/org/icon-repo.git',
      field: 'profile',
      value: { name: 'IconRepo' },
    });
    expect(second.importJob?.icon).toBeNull();
    await vi.waitFor(() => expect(listProjectImports()[0]?.status).toBe('failed'));

    const third = await saveFromHost({
      ...h.stamp,
      create: true,
      asyncImport: true,
      replaceImportId: second.importJob!.id,
      projectKey: 'local:',
      repositoryUrl: 'https://github.com/org/icon-repo.git',
      field: 'profile',
      value: { name: 'IconRepo' },
    });
    await vi.waitFor(() =>
      expect(listProjectImports().find((job) => job.id === third.importJob!.id)?.status).toBe(
        'completed',
      ),
    );
    expect(h.importImage).toHaveBeenCalledTimes(1);
    expect(h.importImage).toHaveBeenCalledWith(
      imageDraft,
      'local:/Projects/IconRepo',
      expect.any(Function),
    );
    expect(h.set).toHaveBeenCalledWith(
      'local:/Projects/IconRepo',
      'image:imported-icon.png',
      expect.any(Function),
    );

    h.importImage.mockClear();
    vi.mocked(runReservedRepositoryClone)
      .mockRejectedValueOnce(
        new GitRunError({
          args: ['clone'],
          exitCode: 128,
          stdout: '',
          stderr: 'fatal: unable to access',
        }),
      )
      .mockResolvedValueOnce(undefined);
    const failedOther = await saveFromHost({
      ...h.stamp,
      create: true,
      asyncImport: true,
      projectKey: 'local:',
      repositoryUrl: 'https://github.com/org/icon-repo',
      field: 'profile',
      value: { name: 'IconRepo', icon: imageDraft },
    });
    await vi.waitFor(() =>
      expect(listProjectImports().find((job) => job.id === failedOther.importJob!.id)?.status).toBe(
        'failed',
      ),
    );
    const unrelated = await saveFromHost({
      ...h.stamp,
      create: true,
      asyncImport: true,
      replaceImportId: failedOther.importJob!.id,
      projectKey: 'local:',
      repositoryUrl: 'https://github.com/org/other-repo.git',
      field: 'profile',
      value: { name: 'OtherRepo' },
    });
    await vi.waitFor(() =>
      expect(listProjectImports().find((job) => job.id === unrelated.importJob!.id)?.status).toBe(
        'completed',
      ),
    );
    expect(h.importImage).not.toHaveBeenCalled();
  } finally {
    await abortAllProjectImports();
    resetProjectImportsForTests();
  }
});

it('keeps the cloned directory when the account switches right after async import registration commits', async () => {
  resetProjectImportsForTests();
  const cleanup = vi.fn(async () => {});
  try {
    vi.mocked(reserveNewProject).mockResolvedValueOnce({
      directory: '/Projects/PostCommitSwitch',
      repository: { url: 'https://github.com/org/post-commit.git', name: 'post-commit' },
      owned: true,
      gitArgs: [],
      markCloneStarted: vi.fn(),
      cleanup,
    });
    vi.mocked(runReservedRepositoryClone).mockResolvedValueOnce(undefined);
    h.register.mockImplementationOnce(async () => {
      h.stamp = { dataOwnerId: 'b', ownerGeneration: 2 };
      return true;
    });

    await saveFromHost({
      ...h.stamp,
      create: true,
      asyncImport: true,
      projectKey: 'local:',
      repositoryUrl: 'https://github.com/org/post-commit',
      field: 'profile',
      value: { name: 'PostCommitSwitch' },
    });

    await vi.waitFor(() => expect(hasActiveProjectImports()).toBe(false));
    expect(h.register).toHaveBeenCalledTimes(1);
    expect(cleanup).not.toHaveBeenCalled();
    expect(h.restoreVisibility).not.toHaveBeenCalled();
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(listProjectImports()).toEqual([]);
  } finally {
    await abortAllProjectImports();
    resetProjectImportsForTests();
  }
});

it('rolls back sync project creation when visibility restoration fails', async () => {
  h.restoreVisibility.mockRejectedValueOnce(new Error('sidebar settings busy'));

  await expect(
    saveFromHost({
      ...h.stamp,
      create: true,
      projectKey: 'local:/repo',
      field: 'profile',
      value: { name: 'HiddenRestoreFail', directories: [] },
    }),
  ).rejects.toThrow('sidebar settings busy');
  expect(h.unregister).toHaveBeenCalledWith('/repo', process.platform);
  expect(h.rename.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    ['local:/repo', 'HiddenRestoreFail'],
    ['local:/repo', ''],
  ]);
});

it('keeps the cloned directory and marks failed when async visibility restoration fails and rollback cannot unregister', async () => {
  resetProjectImportsForTests();
  const cleanup = vi.fn(async () => {});
  try {
    vi.mocked(reserveNewProject).mockResolvedValueOnce({
      directory: '/Projects/RollbackFail',
      repository: { url: 'https://github.com/org/rollback-fail.git', name: 'rollback-fail' },
      owned: true,
      gitArgs: [],
      markCloneStarted: vi.fn(),
      cleanup,
    });
    vi.mocked(runReservedRepositoryClone).mockResolvedValueOnce(undefined);
    h.restoreVisibility.mockRejectedValueOnce(new Error('sidebar settings busy'));
    h.unregister.mockRejectedValueOnce(new Error('db busy'));

    const created = await saveFromHost({
      ...h.stamp,
      create: true,
      asyncImport: true,
      projectKey: 'local:',
      repositoryUrl: 'https://github.com/org/rollback-fail',
      field: 'profile',
      value: { name: 'RollbackFail' },
    });

    await vi.waitFor(() =>
      expect(listProjectImports().find((job) => job.id === created.importJob!.id)?.status).toBe(
        'failed',
      ),
    );
    expect(cleanup).not.toHaveBeenCalled();
  } finally {
    await abortAllProjectImports();
    resetProjectImportsForTests();
  }
});

it('preserves an already-registered directory and marks failed when visibility restoration fails after rollback', async () => {
  resetProjectImportsForTests();
  const cleanup = vi.fn(async () => {});
  try {
    h.hasWorkdir.mockResolvedValueOnce(true);
    vi.mocked(reserveNewProject).mockResolvedValueOnce({
      directory: '/Projects/ExistingRegistered',
      repository: { url: 'https://github.com/org/existing-registered.git', name: 'existing-registered' },
      owned: false,
      gitArgs: [],
      markCloneStarted: vi.fn(),
      cleanup,
    });
    vi.mocked(runReservedRepositoryClone).mockResolvedValueOnce(undefined);
    h.restoreVisibility.mockRejectedValueOnce(new Error('sidebar settings busy'));

    const created = await saveFromHost({
      ...h.stamp,
      create: true,
      asyncImport: true,
      projectKey: 'local:',
      repositoryUrl: 'https://github.com/org/existing-registered',
      field: 'profile',
      value: { name: 'ExistingRegistered' },
    });

    await vi.waitFor(() =>
      expect(listProjectImports().find((job) => job.id === created.importJob!.id)?.status).toBe(
        'failed',
      ),
    );
    expect(h.unregister).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(h.rename.mock.calls.map((args) => args.slice(0, 2))).toEqual([
      ['local:/Projects/ExistingRegistered', 'ExistingRegistered'],
      ['local:/Projects/ExistingRegistered', ''],
    ]);
  } finally {
    await abortAllProjectImports();
    resetProjectImportsForTests();
  }
});

it('cleans up the cloned directory when async visibility restoration fails and rollback unregisters cleanly', async () => {
  resetProjectImportsForTests();
  const cleanup = vi.fn(async () => {});
  try {
    vi.mocked(reserveNewProject).mockResolvedValueOnce({
      directory: '/Projects/VisibilityRollback',
      repository: { url: 'https://github.com/org/visibility-rollback.git', name: 'visibility-rollback' },
      owned: true,
      gitArgs: [],
      markCloneStarted: vi.fn(),
      cleanup,
    });
    vi.mocked(runReservedRepositoryClone).mockResolvedValueOnce(undefined);
    h.restoreVisibility.mockRejectedValueOnce(new Error('sidebar settings busy'));

    const created = await saveFromHost({
      ...h.stamp,
      create: true,
      asyncImport: true,
      projectKey: 'local:',
      repositoryUrl: 'https://github.com/org/visibility-rollback',
      field: 'profile',
      value: { name: 'VisibilityRollback' },
    });

    await vi.waitFor(() =>
      expect(listProjectImports().find((job) => job.id === created.importJob!.id)?.status).toBe(
        'failed',
      ),
    );
    expect(h.unregister).toHaveBeenCalledWith('/Projects/VisibilityRollback', process.platform);
    expect(cleanup).toHaveBeenCalledTimes(1);
  } finally {
    await abortAllProjectImports();
    resetProjectImportsForTests();
  }
});

it('rolls back metadata and cleans up the cloned directory if async import registration returns false', async () => {
  resetProjectImportsForTests();
  const cleanup = vi.fn(async () => {});
  try {
    vi.mocked(reserveNewProject).mockResolvedValueOnce({
      directory: '/Projects/RegisterFail',
      repository: { url: 'https://github.com/org/register-fail.git', name: 'register-fail' },
      owned: true,
      gitArgs: [],
      markCloneStarted: vi.fn(),
      cleanup,
    });
    vi.mocked(runReservedRepositoryClone).mockResolvedValueOnce(undefined);
    h.register.mockResolvedValueOnce(false);

    const created = await saveFromHost({
      ...h.stamp,
      create: true,
      asyncImport: true,
      projectKey: 'local:',
      repositoryUrl: 'https://github.com/org/register-fail',
      field: 'profile',
      value: { name: 'RegisterFail' },
    });

    await vi.waitFor(() =>
      expect(listProjectImports().find((job) => job.id === created.importJob!.id)?.status).toBe(
        'failed',
      ),
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(h.rename.mock.calls.map((args) => args.slice(0, 2))).toEqual([
      ['local:/Projects/RegisterFail', 'RegisterFail'],
      ['local:/Projects/RegisterFail', ''],
    ]);
  } finally {
    await abortAllProjectImports();
    resetProjectImportsForTests();
  }
});

it('still rejects sync updateProjectInfo if the account changes during project registration', async () => {
  h.register.mockImplementationOnce(async () => {
    h.stamp = { dataOwnerId: 'b', ownerGeneration: 2 };
    return true;
  });

  await expect(
    saveFromHost({
      ...h.stamp,
      create: true,
      projectKey: 'local:/repo',
      field: 'profile',
      value: { name: 'SyncSwitch', directories: [] },
    }),
  ).rejects.toThrow('PRECONDITION_FAILED');
  expect(h.restoreVisibility).not.toHaveBeenCalled();
});

it('requires picker proof to refresh a genuinely stale registered project root and rolls back on failure', async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-stale-reregister-')));
  const normalizedDir = dir.replace(/\\/g, '/');
  try {
    h.hasWorkdir.mockResolvedValue(true);
    h.hasStaleRoot.mockResolvedValue(true);
    const previousIdentity = { path: normalizedDir, canonical: dir, ancestors: ['1:999999'] };
    h.refreshRoot.mockResolvedValue(previousIdentity);
    const authorization = projectRendererAuthorization(7, 'reregister', h.stamp, vi.fn(), () => {});
    const request = {
      ...h.stamp,
      create: true,
      projectKey: `local:${dir}`,
      field: 'profile',
      value: { name: 'Recovered' },
    };

    await expect(updateProjectInfo(request, authorization)).rejects.toThrow('AUTHORIZATION_REQUIRED');
    expect(h.refreshRoot).not.toHaveBeenCalled();

    await issueWritableDirectoryPickerGrant({
      useCanonicalPath: true,
      scopeId: projectDirectoryGrantScope(h.stamp, 'reregister'),
      senderId: 7,
      directory: dir,
    });
    await updateProjectInfo(request, authorization);
    expect(h.refreshRoot).toHaveBeenCalledTimes(1);
    expect(h.refreshRoot.mock.calls[0]![0]).toMatchObject({ path: normalizedDir, canonical: dir });

    h.refreshRoot.mockClear();
    h.restoreVisibility.mockRejectedValueOnce(new Error('visibility write failed'));
    await issueWritableDirectoryPickerGrant({
      useCanonicalPath: true,
      scopeId: projectDirectoryGrantScope(h.stamp, 'reregister'),
      senderId: 7,
      directory: dir,
    });
    await expect(updateProjectInfo(request, authorization)).rejects.toThrow('visibility write failed');
    expect(h.refreshRoot).toHaveBeenCalledTimes(2);
    expect(h.refreshRoot.mock.calls[1]![0]).toEqual(previousIdentity);

    h.refreshRoot.mockClear();
    h.forgetRootIdentity.mockClear();
    h.refreshRoot.mockResolvedValueOnce(null);
    h.restoreVisibility.mockRejectedValueOnce(new Error('visibility write failed again'));
    await issueWritableDirectoryPickerGrant({
      useCanonicalPath: true,
      scopeId: projectDirectoryGrantScope(h.stamp, 'reregister'),
      senderId: 7,
      directory: dir,
    });
    await expect(updateProjectInfo(request, authorization)).rejects.toThrow('visibility write failed again');
    expect(h.forgetRootIdentity).toHaveBeenCalledWith(normalizedDir, expect.any(Function));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('re-registers an already registered folder without rewriting its alias, icon or mute state', async () => {
  h.hasWorkdir.mockResolvedValue(true);
  h.read.mockResolvedValue([{ projectKey: 'local:/repo', alias: 'Alpha' }]);
  const result = await updateProjectInfo(
    { ...h.stamp, create: true, projectKey: 'local:/repo', field: 'profile', value: {} },
    projectRendererAuthorization(7, 'form', h.stamp, vi.fn(), () => {}),
  );
  expect(result.createdProjectKey).toBe('local:/repo');
  expect(h.register).toHaveBeenCalledTimes(1);
  expect(h.restoreVisibility).toHaveBeenCalledTimes(1);
  expect(h.rename).not.toHaveBeenCalled();
  expect(h.set).not.toHaveBeenCalled();
  expect(h.setMuted).not.toHaveBeenCalled();
  expect(h.setDirectories).not.toHaveBeenCalled();
  expect(h.unregister).not.toHaveBeenCalled();
});

it('excludes importParent from project disjointness checks while still authorizing it on import and retry', async () => {
  resetProjectImportsForTests();
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-import-parent-')));
  const extraDir = path.join(root, 'repo-b');
  const clonedDir = path.join(root, 'repo-a');
  await fs.mkdir(extraDir, { recursive: true });
  try {
    const scopeId = projectDirectoryGrantScope(h.stamp, 'import-parent-disjoint');
    await issueWritableDirectoryPickerGrant({
      useCanonicalPath: true,
      scopeId,
      senderId: 9,
      directory: root,
    });
    await issueWritableDirectoryPickerGrant({
      useCanonicalPath: true,
      scopeId,
      senderId: 9,
      directory: extraDir,
    });

    vi.mocked(reserveNewProject).mockImplementationOnce(async (options) => {
      await options.confirmImport?.(options.repositoryUrl ?? 'https://github.com/org/repo-a', clonedDir);
      return {
        directory: clonedDir,
        repository: { url: 'https://github.com/org/repo-a.git', name: 'repo-a' },
        owned: true,
        gitArgs: [],
        markCloneStarted: vi.fn(),
        cleanup: vi.fn(async () => {}),
      };
    });
    vi.mocked(runReservedRepositoryClone).mockRejectedValueOnce(new Error('network failure'));

    const confirm = vi.fn(async () => {});
    const authorization = projectRendererAuthorization(
      9,
      'import-parent-disjoint',
      h.stamp,
      confirm,
      () => {},
    );

    const first = await updateProjectInfo(
      {
        ...h.stamp,
        create: true,
        asyncImport: true,
        projectKey: 'local:',
        importParent: root,
        repositoryUrl: 'https://github.com/org/repo-a',
        field: 'profile',
        value: {
          name: 'RepoA',
          directories: [{ path: extraDir, access: 'write' }],
        },
      },
      authorization,
    );
    expect(first.importJob?.id).toBeTruthy();

    await vi.waitFor(() =>
      expect(listProjectImports().find((job) => job.id === first.importJob!.id)?.status).toBe(
        'failed',
      ),
    );

    vi.mocked(reserveNewProject).mockImplementationOnce(async (options) => {
      await options.confirmImport?.(options.repositoryUrl ?? 'https://github.com/org/repo-a', clonedDir);
      return {
        directory: clonedDir,
        repository: { url: 'https://github.com/org/repo-a.git', name: 'repo-a' },
        owned: true,
        gitArgs: [],
        markCloneStarted: vi.fn(),
        cleanup: vi.fn(async () => {}),
      };
    });
    vi.mocked(runReservedRepositoryClone).mockResolvedValueOnce(undefined);

    const retried = await updateProjectInfo(
      {
        ...h.stamp,
        create: true,
        asyncImport: true,
        replaceImportId: first.importJob!.id,
        projectKey: 'local:',
        importParent: root,
        repositoryUrl: 'https://github.com/org/repo-a',
        field: 'profile',
        value: {
          name: 'RepoA',
          directories: [{ path: extraDir, access: 'write' }],
        },
      },
      authorization,
    );
    expect(retried.importJob?.id).toBeTruthy();
    await vi.waitFor(() =>
      expect(listProjectImports().find((job) => job.id === retried.importJob!.id)?.status).toBe(
        'completed',
      ),
    );
  } finally {
    await abortAllProjectImports();
    resetProjectImportsForTests();
    await fs.rm(root, { recursive: true, force: true });
  }
});
