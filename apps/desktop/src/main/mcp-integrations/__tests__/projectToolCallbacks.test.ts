import { expect, it, vi } from 'vitest';
import { createProjectToolCallbacks, type ProjectToolPorts } from '../projectToolCallbacks.js';
import type { HostProjectAliasesSnapshot } from '@cindy/maker-shared/project-alias-sync';
import { admitPluginTaskAction } from '../../maker-ipc/taskActionAuthorization.js';

it('rejects rich icon colors before sending a write to a version 10 host', async () => {
  const f = fixture(10);
  const result = await f.tools.projectManagement!.updateInfo!({
    callerSessionId: 'task', device: 'remote-host', projectKey: 'local:/repo',
    field: 'icon', value: 'symbol:Folder:gradient-holo',
  });
  expect(result).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  expect(f.sendWrite).not.toHaveBeenCalled();
});

function fixture(version = 7) {
  let current = true;
  const snapshot: HostProjectAliasesSnapshot = {
    aliases: [{ projectKey: 'local:/repo', alias: 'Demo' }],
    icons: {},
    directories: { 'local:/repo': [{ path: '/reference', access: 'write' }] },
    platform: 'linux',
    settingsSupported: true,
    settingsVersion: version,
    ownerStamp: { dataOwnerId: 'target-owner', ownerGeneration: 4 },
  };
  const assertCurrentSync = () => {
    if (!current) throw new Error('OWNER_SCOPE_CHANGED');
  };
  const assertCurrent = async () => assertCurrentSync();
  const createProject = vi.fn(async () => ({ ok: true as const, workingDir: '/repo' }));
  const updateProjectInfo = vi.fn(async () => snapshot);
  let afterRead = () => {};
  let beforeWrite = () => {};
  const sendWrite = vi.fn();
  const invokeRemote = vi.fn<NonNullable<ProjectToolPorts['invokeRemote']>>(
    async (_device, channel, _args, options) => {
      if (channel !== 'sidebar-settings:get-project-aliases') beforeWrite();
      options?.preSend?.();
      if (channel === 'sidebar-settings:get-project-aliases') {
        afterRead();
        return { ok: true, result: snapshot };
      }
      sendWrite();
      return { ok: true, result: { ...snapshot, createdProjectKey: 'local:/allocated' } };
    },
  );
  const tools = createProjectToolCallbacks({
    deviceId: () => 'this-host',
    invokeRemote,
    withAccountDataAccess: async (_id, operation) => {
      await assertCurrent();
      const result = await operation(assertCurrent, assertCurrentSync);
      await assertCurrent();
      return result;
    },
    local: { createProject, updateProjectInfo, readProjectInfo: async () => snapshot },
  });
  return {
    tools,
    createProject,
    updateProjectInfo,
    invokeRemote,
    sendWrite,
    snapshot,
    revoke: () => {
      current = false;
    },
    onRead: (callback: () => void) => {
      afterRead = callback;
    },
    onWrite: (callback: () => void) => { beforeWrite = callback; },
  };
}

it('imports a repository with its full profile only on the selected computer', async () => {
  const f = fixture();
  const profile = {
    name: 'Demo',
    icon: 'symbol:Code',
    directories: [{ path: '/reference', access: 'write' as const }],
  };
  expect(
    await f.tools.createProject!({
      callerSessionId: 'task',
      device: 'remote-host',
      repositoryUrl: 'git@gitlab.com:group/demo.git',
      ...profile,
    }),
  ).toEqual({ ok: true, workingDir: '/allocated' });
  expect(f.createProject).not.toHaveBeenCalled();
  expect(f.invokeRemote).toHaveBeenLastCalledWith(
    'remote-host',
    'sidebar-settings:set-project-info',
    [
      {
        ...f.snapshot.ownerStamp,
        create: true,
        projectKey: 'local:',
        repositoryUrl: 'git@gitlab.com:group/demo.git',
        field: 'profile',
        value: profile,
      },
    ],
    { preSend: expect.any(Function) },
  );
});

it('routes a local device identity through the same creation and settings callbacks', async () => {
  const f = fixture();
  const input = {
    callerSessionId: 'task',
    workingDir: '/repo',
    name: 'Demo',
    icon: '🌿',
    directories: [{ path: '/reference', access: 'write' as const }],
  };
  expect(await f.tools.createProject!({ ...input, device: 'this-host' })).toEqual({
    ok: true,
    workingDir: '/repo',
  });
  expect(f.createProject).toHaveBeenCalledWith(input);
  const value = { name: 'New', directories: [] };
  expect(
    await f.tools.projectManagement!.updateInfo!({
      callerSessionId: 'task',
      device: 'this-host',
      projectKey: 'local:/repo',
      field: 'profile',
      value,
    }),
  ).toMatchObject({ ok: true, saved: true });
  expect(f.updateProjectInfo).toHaveBeenCalledWith(
    { ...f.snapshot.ownerStamp, projectKey: 'local:/repo', field: 'profile', value },
    { kind: 'host', assertCurrent: undefined },
  );
  expect(f.invokeRemote).not.toHaveBeenCalled();
});

it('keeps explicit-folder creation on v6 but rejects unsupported allocation, clone and directory writes', async () => {
  const f = fixture(6);
  for (const request of [
    { name: 'Demo' },
    { workingDir: '/repo', repositoryUrl: 'https://github.com/g/demo' },
  ]) {
    expect(
      await f.tools.createProject!({ callerSessionId: 'task', device: 'remote-host', ...request }),
    ).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  }
  expect(
    f.invokeRemote.mock.calls.every((call) => call[1] === 'sidebar-settings:get-project-aliases'),
  ).toBe(true);
  expect(
    await f.tools.createProject!({
      callerSessionId: 'task',
      device: 'remote-host',
      workingDir: '/repo',
    }),
  ).toMatchObject({ ok: true });
  const old = fixture(5);
  expect(
    await old.tools.projectManagement!.updateInfo!({
      callerSessionId: 'task',
      device: 'remote-host',
      projectKey: 'local:/repo',
      field: 'profile',
      value: { directories: [] },
    }),
  ).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  expect(old.invokeRemote).toHaveBeenCalledTimes(1);
});

it('returns main directory, ordered access and capabilities from the target computer', async () => {
  const f = fixture();
  expect(
    await f.tools.projectManagement!.readInfo!({
      callerSessionId: 'task',
      device: 'remote-host',
      projectKey: 'local:/repo',
    }),
  ).toEqual({
    ok: true,
    project: {
      project_key: 'local:/repo',
      device: 'remote-host',
      main_directory: '/repo',
      settings_version: 7,
      directories_supported: true,
      name: 'Demo',
      icon: null,
      directories: [{ path: '/reference', access: 'write' }],
    },
  });
});

it('reads and updates project notification muting through the guarded settings path on either computer', async () => {
  for (const device of ['this-host', 'remote-host']) {
    const f = fixture(9);
    const target = { callerSessionId: 'task', device, projectKey: 'local:/repo' };
    const tools = f.tools.projectManagement!;
    const saveNotifications = (muted: boolean) => {
      f.snapshot.mutedProjects = muted ? [target.projectKey] : [];
    };
    for (const muted of [true, false]) {
      f.onWrite(() => saveNotifications(muted));
      f.updateProjectInfo.mockImplementationOnce(async () => {
        saveNotifications(muted);
        return f.snapshot;
      });
      expect(await tools.updateInfo!({ ...target, field: 'notificationsMuted', value: muted }))
        .toMatchObject({ ok: true, saved: true });
      const request = { ...f.snapshot.ownerStamp, projectKey: target.projectKey, field: 'notificationsMuted', value: muted };
      if (device === 'remote-host') {
        expect(f.invokeRemote).toHaveBeenLastCalledWith(device, 'sidebar-settings:set-project-info', [request], { preSend: expect.any(Function) });
        expect(f.updateProjectInfo).not.toHaveBeenCalled();
      } else {
        expect(f.updateProjectInfo).toHaveBeenLastCalledWith(request, { kind: 'host', assertCurrent: undefined });
        expect(f.invokeRemote).not.toHaveBeenCalled();
      }
      expect(await tools.readInfo!(target)).toMatchObject({ ok: true, project: { notifications_muted: muted } });
    }
  }
});

it('does not send a notification-mute write or report a value on a host older than v9', async () => {
  const f = fixture(8);
  const target = { callerSessionId: 'task', device: 'remote-host', projectKey: 'local:/repo' };
  const tools = f.tools.projectManagement!;
  expect(await tools.updateInfo!({ ...target, field: 'notificationsMuted', value: false }))
    .toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  expect(f.invokeRemote).toHaveBeenCalledTimes(1);
  expect(f.sendWrite).not.toHaveBeenCalled();
  expect(f.updateProjectInfo).not.toHaveBeenCalled();
  const result = await tools.readInfo!(target);
  expect(result).toMatchObject({ ok: true, project: { settings_version: 8 } });
  if (result.ok) expect(result.project).not.toHaveProperty('notifications_muted');
});

it.each(['task', undefined])('rechecks authority between target lookup and mutation for caller %s', async (callerSessionId) => {
  const f = fixture();
  f.onRead(f.revoke);
  await expect(
    f.tools.createProject!({ callerSessionId, device: 'remote-host', name: 'Demo' }),
  ).rejects.toThrow('OWNER_SCOPE_CHANGED');
  expect(f.createProject).not.toHaveBeenCalled();
  expect(f.updateProjectInfo).not.toHaveBeenCalled();
  expect(f.sendWrite).not.toHaveBeenCalled();
});

it('blocks a project write when plugin approval is revoked while the Desktop transport waits to send', async () => {
  const f = fixture();
  let approved = true;
  const admission = admitPluginTaskAction({
    sessionId: undefined, caller: { kind: 'plugin', pluginId: 'fixture', dataOwnerId: 'owner', ownerGeneration: 1 },
    server: 'cindy_helper', tool: 'update_project_info', args: {},
  }, () => { if (!approved) throw new Error('Plugin approval revoked'); });
  if (!admission.ok || !admission.run) throw new Error('Expected plugin admission');
  f.onWrite(() => { approved = false; });
  await expect(admission.run(() => f.tools.projectManagement!.updateInfo!({
    device: 'remote-host', projectKey: 'local:/repo', field: 'name', value: 'Denied',
  }))).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  expect(f.invokeRemote).toHaveBeenCalledTimes(2);
  expect(f.sendWrite).not.toHaveBeenCalled();
});

it('names the host as the limit when it cannot reach other computers, and keeps peer refusals as they are', async () => {
  const listProjects = vi.fn(async () => ({
    ok: true as const, projects: [], total: 0, nextOffset: null,
    projectsRoot: { path: '/projects', source: 'default' as const, exists: true },
  }));
  const ports = (invokeRemote?: ProjectToolPorts['invokeRemote']): ProjectToolPorts => ({
    deviceId: () => 'this-host',
    withAccountDataAccess: async (_id, operation) => operation(async () => {}, () => {}),
    ...(invokeRemote ? { invokeRemote } : {}),
    local: { listProjects },
  });
  const page = { callerSessionId: 'task', includeHidden: true, offset: 0, limit: 10 };
  const target = { callerSessionId: 'task', device: 'peer', projectKey: 'local:/repo' };

  const unwired = createProjectToolCallbacks(ports());
  const management = unwired.projectManagement!;
  expect(management.crossDeviceAvailable).toBe(false);
  for (const result of [
    await management.list({ ...page, device: 'peer' }),
    await unwired.createProject!({ callerSessionId: 'task', device: 'peer', name: 'Demo' }),
    await management.readInfo!(target),
    await management.inspectIcon!(target),
    await management.updateInfo!({ ...target, field: 'name', value: 'Demo' }),
  ]) {
    expect(result).toMatchObject({
      ok: false, errorCode: 'REMOTE_UNSUPPORTED',
      message: expect.stringMatching(/当前宿主尚不支持作为发起端.*重连或升级目标电脑均无效/),
    });
  }
  expect(listProjects).not.toHaveBeenCalled();
  expect(await management.list({ ...page, device: 'this-host' })).toMatchObject({ ok: true });

  const wired = createProjectToolCallbacks(ports(async () => ({
    ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'refused by peer' },
  })));
  expect(wired.projectManagement!.crossDeviceAvailable).toBeUndefined();
  expect(await wired.projectManagement!.list({ ...page, device: 'peer' })).toMatchObject({
    ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('Update it and retry'),
  });
});

it('queries local or remote sparse profiles within account access without passing a local path to a peer', async () => {
  const f = fixture();
  const list = f.tools.listWorktreeSparseProfiles!;
  const caller = { callerSessionId: 'task', workingDir: 'relative' };
  await expect(list(caller)).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  await expect(list({ ...caller, device: 'remote' })).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  expect(f.invokeRemote).not.toHaveBeenCalled();
  const input = { ...caller, device: 'remote', repoDir: '/repo' };
  const profile = { id: 'docs', pathCount: 1, sparsePaths: ['docs'], skipLfsSmudge: true };
  f.invokeRemote.mockResolvedValueOnce({ ok: true, result: { profiles: [profile], defaultProfile: 'docs' } });
  await expect(list(input)).resolves.toEqual({ ok: true, profiles: [profile], defaultProfile: 'docs' });
  expect(f.invokeRemote).toHaveBeenCalledWith('remote', 'worktree:list-sparse-profiles', [{ baseRepo: '/repo', includeDetails: true }], { preSend: expect.any(Function) });
  f.invokeRemote.mockResolvedValueOnce({ ok: true, result: { profiles: [{ id: 'old', pathCount: 1 }] } });
  await expect(list(input)).resolves.toEqual({ ok: true, profiles: [{ id: 'old', pathCount: 1 }] });
  f.invokeRemote.mockResolvedValueOnce({ ok: true, result: { profiles: [{ ...profile, pathCount: 2 }] } });
  await expect(list(input)).resolves.toMatchObject({ ok: false, errorCode: 'REMOTE_UNAVAILABLE' });
});
