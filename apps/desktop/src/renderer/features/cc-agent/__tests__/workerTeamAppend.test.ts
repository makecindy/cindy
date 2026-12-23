import type { TFunction } from 'i18next';
import { expect, it, vi } from 'vitest';
import { getWorkerArchiveDisplayName } from '../workerArchive';
import { existingWorkerTeamIdentities, getWorkerDisplayIdentity, planWorkerTeamNames } from '../workerLabel';
import { snapshotWorkerTeamAppend } from '../workerTeamAppend';
import { revalidateWorkersProjection, type WorkerInfo } from '../hooks/workerProjectionStore';

const findById = vi.hoisted(() => vi.fn());
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { findById } }));
const getVisibleMergedRemoteSessions = vi.hoisted(() => vi.fn());
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ remoteProjectsStore: { getVisibleMergedRemoteSessions } }));

const listWorkersByLead = vi.hoisted(() => vi.fn());
vi.mock('@/features/device-link/stickySessionOrigin', () => ({ getStickySessionDeviceId: () => 'lead-device' }));
vi.mock('@/lib/makerTransport', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/makerTransport')>(),
  isRemoteSessionSticky: () => true,
  orcaWorkflowsForDevice: () => ({ listWorkersByLead }),
}));

const t = ((key: string) => key) as TFunction;

it('keeps the original Bot name and separate IDs in the append team snapshot', () => {
  findById.mockReturnValue(null);
  getVisibleMergedRemoteSessions.mockReturnValue([]);
  const workers = ['developer', 'reviewer'].map((role): WorkerInfo => ({
    workerId: role, sessionId: `session-${role}`, role, label: role, agent: 'pi', model: 'provider/model',
    bot: { id: 'review-buddy', name: '审阅伙伴', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet' },
    effort: null, status: 'idle', focused: false, idleSince: null,
  }));
  const { existingMembers } = snapshotWorkerTeamAppend('team', workers, null, t);
  expect(existingMembers.map(({ id, name }) => ({ id, name }))).toEqual([
    { id: 'developer', name: '审阅伙伴' },
    { id: 'reviewer', name: '审阅伙伴' },
  ]);
});

it('uses known dialogue workspace metadata and keeps full paths for project and remote tooltips', () => {
  const leadPath = '/projects/lead';
  const taskPath = '/local/cindy/worker-task';
  const remotePath = 'C:/projects/remote-project';
  const sessions = {
    lead: { workspaceKind: 'project', workingDir: leadPath },
    own: { workspaceKind: 'dialogue', workingDir: taskPath, permissionMode: 'auto' },
    inherited: { workspaceKind: 'dialogue', workingDir: leadPath },
    project: { workspaceKind: 'project', workingDir: '/projects/worker-project' },
  };
  findById.mockImplementation((id: keyof typeof sessions) => sessions[id] ?? null);
  getVisibleMergedRemoteSessions.mockReturnValue([
    { id: 'remote', deviceLinkDeviceId: 'other-device', workspaceKind: 'dialogue', orcaRemoteLead: { leadSessionId: 'lead', leadDeviceId: 'local-device' } },
    { id: 'remote-task', deviceLinkDeviceId: 'windows', workspaceKind: 'dialogue', permissionMode: 'bypassPermissions', orcaRemoteLead: { leadSessionId: 'lead', leadDeviceId: 'local-device' } },
  ]);
  const workers: WorkerInfo[] = ['own', 'inherited', 'project', 'remote', 'remote-task'].map(id => ({
    workerId: id, leadSessionId: 'lead', sessionId: id, role: 'worker', agent: 'pi', model: 'provider/model',
    providerId: 'provider', effort: 'high', label: null, status: 'idle', focused: false, idleSince: null,
    ...(id.startsWith('remote') ? {
      executionDevice: { deviceId: 'windows', remoteSessionId: id, deviceName: null, reachable: true,
        workingDir: id === 'remote-task' ? 'C:/data/worker-task' : remotePath },
    } : {}),
  }));
  const result = snapshotWorkerTeamAppend('team', workers, null, t, undefined, 'local-device');
  expect(result.existingMembers.map(({ projectLabel, projectPath }) => [projectLabel, projectPath])).toEqual([
    ['newChat.folderPicker.dialogue', taskPath],
    ['lead', leadPath],
    ['worker-project', sessions.project.workingDir],
    ['remote-project', remotePath],
    ['newChat.folderPicker.dialogue', 'C:/data/worker-task'],
  ]);
  expect(result.existingMembers[0]).toMatchObject({ modelId: 'provider/model', providerId: 'provider', effort: 'high' });
  expect(result.existingMembers.map(member => member.permissionMode)).toEqual(['auto', undefined, undefined, undefined, 'bypassPermissions']);
});

it.each([null, 'lead-device'])('labels members sharing a dialogue Lead directory on device %s', (leadDeviceId) => {
  const leadPath = '/data/dialogues/2026-12-14/lead-session';
  const ownPath = '/data/dialogues/2026-12-14/worker-session';
  const sessions = [
    { id: 'lead', workspaceKind: 'dialogue', workingDir: leadPath },
    { id: 'following', workspaceKind: 'dialogue', workingDir: leadPath },
    { id: 'own', workspaceKind: 'dialogue', workingDir: ownPath },
  ];
  findById.mockImplementation((id: string) => leadDeviceId ? null : sessions.find(session => session.id === id) ?? null);
  getVisibleMergedRemoteSessions.mockReturnValue([
    { id: 'lead', deviceLinkDeviceId: 'another-device', workspaceKind: 'project', workingDir: leadPath },
    ...sessions.map(session => ({ ...session, deviceLinkDeviceId: leadDeviceId })),
    { id: 'elsewhere', deviceLinkDeviceId: 'another-device', workspaceKind: 'dialogue',
      workingDir: leadPath, orcaRemoteLead: { leadSessionId: 'lead', leadDeviceId: leadDeviceId ?? 'local-device' } },
  ]);
  const workers: WorkerInfo[] = ['following', 'uncached', 'own', 'elsewhere'].map(id => ({
    workerId: id, leadSessionId: 'lead', sessionId: id, role: 'worker', agent: 'pi', model: 'provider/model',
    effort: null, label: null, status: 'idle', focused: false, idleSince: null, workingDir: leadPath,
    ...(id === 'elsewhere' ? {
      executionDevice: { deviceId: 'another-device', remoteSessionId: id, deviceName: null, reachable: true, workingDir: leadPath },
    } : {}),
  }));

  const { existingMembers } = snapshotWorkerTeamAppend('team', workers, leadDeviceId, t, undefined, 'local-device');

  expect(existingMembers.map(({ projectLabel, projectPath }) => [projectLabel, projectPath])).toEqual([
    ['orca.teamView.followLeadProject', leadPath],
    ['orca.teamView.followLeadProject', leadPath],
    ['newChat.folderPicker.dialogue', ownPath],
    ['newChat.folderPicker.dialogue', leadPath],
  ]);
});

it.each([
  ['cached', '/projects/cached-project'],
  ['uncached', '/projects/roster-project'],
])('uses the %s project path for a Worker on the remote Lead computer', async (cache, projectPath) => {
  listWorkersByLead.mockResolvedValue([{
    id: 'worker',
    sessionId: 'worker-session',
    leadSessionId: 'lead',
    session: { workingDir: '/projects/roster-project', permissionMode: 'auto' },
  }]);
  getVisibleMergedRemoteSessions.mockReturnValue([
    { id: 'worker-session', deviceLinkDeviceId: 'different-device', workingDir: '/projects/wrong-project' },
    ...(cache === 'cached' ? [{
      id: 'worker-session', deviceLinkDeviceId: 'lead-device', workspaceKind: 'project',
      projectDir: '/projects/cached-project', workingDir: '/worktrees/worker-checkout',
    }] : []),
  ]);

  const roster = await revalidateWorkersProjection('lead');
  expect(roster.status).toBe('applied');
  expect(snapshotWorkerTeamAppend('team', roster.workers, 'lead-device', t).existingMembers).toEqual([
    expect.objectContaining({ id: 'worker', projectLabel: projectPath.split('/').at(-1), projectPath, permissionMode: 'auto' }),
  ]);
});

const projectWorker: WorkerInfo = {
  workerId: 'worker', leadSessionId: 'lead', sessionId: 'worker-session', role: 'developer', label: null,
  agent: 'pi', model: 'provider/model', effort: null, status: 'idle', focused: false, idleSince: null,
};

it.each([
  ['/projects/repo', '.cindy-worktrees/review', '/sub'],
  ['/projects/repo', '.cindy-worktrees/review', ''],
  ['/projects/repo', '.xdt-worktrees/review', '/sub'],
  ['/projects/repo', '.worktrees/review', '/sub'],
  ['/projects/repo', '.claude/worktrees/review', '/sub'],
  [String.raw`C:\projects\repo`, String.raw`.CLAUDE\WORKTREES\review`, String.raw`\sub`],
  [String.raw`C:\projects\repo`, String.raw`.cindy-worktrees\review`, String.raw`\sub`],
  [String.raw`\\demo\share\repo`, String.raw`.cindy-worktrees\review`, String.raw`\sub`],
])('shows the checkout root and folder name for %s %s %s', (projectPath, relative, subdirectory) => {
  findById.mockReturnValue(null);
  const separator = projectPath.includes('\\') ? '\\' : '/';
  const worktreePath = projectPath + separator + relative;
  const { existingMembers } = snapshotWorkerTeamAppend('team', [
    { ...projectWorker, workingDir: worktreePath + subdirectory },
  ], null, t);
  expect(existingMembers[0]).toMatchObject({
    projectLabel: 'repo', projectPath, worktreePath, worktreeBranch: 'review',
  });
});

const worktrees = {
  'worker-session': { baseRepo: '/projects/repo', path: '/checkouts/custom', branch: 'feature/live', name: 'custom' },
};

it('prefers local checkout metadata over cached projects and recorded branches', () => {
  findById.mockReturnValue({ projectDir: '/projects/cached', workingDir: '/checkouts/custom/sub' });
  const { existingMembers } = snapshotWorkerTeamAppend('team', [
    { ...projectWorker, worktreeBranch: 'feature/recorded' },
  ], null, t, worktrees);
  expect(existingMembers[0]).toMatchObject({
    projectLabel: 'repo', projectPath: '/projects/repo', worktreePath: '/checkouts/custom', worktreeBranch: 'feature/live',
  });
});

it.each([false, true])('uses remote project metadata without reading the local checkout (cross-device: %s)', crossDevice => {
  const workingDir = '/checkouts/.worktrees/checkout/sub';
  const execution = { deviceId: 'worker-device', remoteSessionId: 'remote-worker', deviceName: null, reachable: true, workingDir };
  getVisibleMergedRemoteSessions.mockReturnValue([{
    id: crossDevice ? execution.remoteSessionId : projectWorker.sessionId,
    deviceLinkDeviceId: crossDevice ? execution.deviceId : 'lead-device',
    projectDir: '/projects/remote/.cindy-worktrees/checkout', workingDir: crossDevice ? '/cached/cwd' : workingDir,
    orcaRemoteLead: { leadSessionId: 'lead', leadDeviceId: 'local-device' },
  }]);
  const worker = { ...projectWorker, worktreeBranch: 'feature/recorded', ...(crossDevice ? { executionDevice: execution } : {}) };
  const { existingMembers } = snapshotWorkerTeamAppend('team', [worker], crossDevice ? null : 'lead-device', t, worktrees, 'local-device');
  expect(existingMembers[0]).toMatchObject({
    projectLabel: 'remote', projectPath: '/projects/remote', worktreePath: '/checkouts/.worktrees/checkout', worktreeBranch: 'feature/recorded',
  });
});

it.each([
  ['local-device', 'lead', 'lead-device', true],
  ['local-device', 'wrong-lead', 'lead-device', false],
  ['local-device', 'lead', 'wrong-device', false],
  [null, 'lead', 'lead-device', false],
])('checks locality and Lead ownership before reading local cross-device project data (%s, %s, %s)', (
  localDeviceId, leadSessionId, leadDeviceId, matches,
) => {
  const localSessionId = 'local-task';
  const executionDevice = {
    deviceId: 'local-device', remoteSessionId: localSessionId, deviceName: null, reachable: true,
    workingDir: '/checkout/.worktrees/worker/sub',
  };
  findById.mockImplementation(id => id === localSessionId ? {
    id, projectDir: '/projects/local-project', permissionMode: 'auto',
    orcaRemoteLead: { leadSessionId, leadDeviceId },
  } : null);
  getVisibleMergedRemoteSessions.mockReturnValue([]);
  const metadata = { ...worktrees, [localSessionId]: worktrees['worker-session'] };
  const { existingMembers } = snapshotWorkerTeamAppend('team', [
    { ...projectWorker, executionDevice },
  ], 'lead-device', t, metadata, localDeviceId);
  expect(existingMembers[0]).toMatchObject(matches ? {
    projectPath: '/projects/repo', worktreePath: '/checkouts/custom', worktreeBranch: 'feature/live', permissionMode: 'auto',
  } : {
    projectPath: '/checkout', worktreePath: '/checkout/.worktrees/worker', worktreeBranch: 'worker',
  });
  if (!matches) expect(existingMembers[0].permissionMode).toBeUndefined();
});

it('ignores a remote session with the matching task and device but a different Lead computer', () => {
  const executionDevice = {
    deviceId: 'worker-device', remoteSessionId: 'remote-worker', deviceName: null, reachable: true,
    workingDir: '/actual-project',
  };
  getVisibleMergedRemoteSessions.mockReturnValue([{
    id: executionDevice.remoteSessionId, deviceLinkDeviceId: executionDevice.deviceId,
    orcaRemoteLead: { leadSessionId: 'lead', leadDeviceId: 'different-lead-device' },
    projectDir: '/unrelated-project', permissionMode: 'auto',
  }]);
  const { existingMembers } = snapshotWorkerTeamAppend('team', [{ ...projectWorker, executionDevice }], 'lead-device', t);
  expect(existingMembers[0].projectPath).toBe('/actual-project');
  expect(existingMembers[0].permissionMode).toBeUndefined();
});

it('reads the local session and metadata when the Lead device refers to this computer', () => {
  findById.mockReturnValue({ projectDir: '/cached-project', workingDir: '/checkouts/custom', permissionMode: 'auto' });
  getVisibleMergedRemoteSessions.mockReturnValue([]);
  const { existingMembers } = snapshotWorkerTeamAppend('team', [projectWorker], 'local-device', t, worktrees, 'local-device');
  expect(existingMembers[0]).toMatchObject({ projectPath: '/projects/repo', worktreeBranch: 'feature/live', permissionMode: 'auto' });
});

it('keeps the checkout path but does not invent a branch for a detached local checkout', () => {
  findById.mockReturnValue({ workingDir: '/projects/repo/.cindy-worktrees/guessed/src' });
  const metadata = { 'worker-session': { ...worktrees['worker-session'], branch: '' } };
  const { existingMembers } = snapshotWorkerTeamAppend('team', [
    { ...projectWorker, worktreeBranch: 'feature/recorded' },
  ], null, t, metadata);
  expect(existingMembers[0]).toMatchObject({ worktreePath: '/checkouts/custom', worktreeBranch: undefined });
});

it('keeps a recorded branch without guessing a checkout path for an ordinary directory', () => {
  findById.mockReturnValue(null);
  const { existingMembers } = snapshotWorkerTeamAppend('team', [
    { ...projectWorker, workingDir: '/projects/repo', worktreeBranch: 'feature/recorded' },
  ], null, t);
  expect(existingMembers[0]).toMatchObject({ worktreePath: undefined, worktreeBranch: 'feature/recorded' });
});

it('keeps a dialogue directory intact even when its name matches a worktree path', () => {
  const workingDir = '/data/task/.cindy-worktrees/dialogue/sub';
  findById.mockImplementation(id => id === projectWorker.sessionId ? { workspaceKind: 'dialogue', workingDir } : null);
  const { existingMembers } = snapshotWorkerTeamAppend('team', [
    { ...projectWorker, worktreeBranch: 'feature/recorded' },
  ], null, t, worktrees);
  expect(existingMembers[0]).toMatchObject({
    projectLabel: 'newChat.folderPicker.dialogue', projectPath: workingDir,
    worktreeBranch: undefined, worktreePath: undefined,
  });
});

it('compares Windows dialogue paths without casing or long path prefix differences', () => {
  const workerPath = 'c:/Users/demo/Lead/worker-project';
  const sessions = {
    lead: { workspaceKind: 'dialogue', workingDir: '\\\\?\\C:\\USERS\\DEMO\\LEAD\\' },
    worker: { workspaceKind: 'dialogue', workingDir: workerPath },
  };
  findById.mockImplementation((id: keyof typeof sessions) => sessions[id] ?? null);

  const worker: WorkerInfo = {
    workerId: 'worker', leadSessionId: 'lead', sessionId: 'worker', role: 'worker',
    agent: 'pi', model: 'provider/model', effort: null, label: null, status: 'idle', focused: false, idleSince: null,
  };
  expect(snapshotWorkerTeamAppend('team', [worker], null, t).existingMembers).toEqual([
    expect.objectContaining({ projectLabel: 'worker-project', projectPath: workerPath }),
  ]);
});

it('preserves the existing custom role number, sidebar identity and archive confirmation from #18851', () => {
  findById.mockReturnValue(null);
  const worker: WorkerInfo = {
    workerId: 'writing-worker', sessionId: 'writing-session', role: 'Writing', label: 'writing-2',
    agent: 'codex', model: 'model', effort: null, status: 'idle', focused: false, idleSince: null,
  };
  const { existingMembers, occupiedLabels } = snapshotWorkerTeamAppend('team', [worker], null, t);
  const { existingNames } = planWorkerTeamNames([], existingWorkerTeamIdentities(existingMembers), occupiedLabels ?? [], t);

  expect(existingMembers[0].name).toBe('Writing 2');
  expect(existingNames.get(worker.workerId)).toBe('Writing 2');
  expect(getWorkerDisplayIdentity(worker, [worker], t).name).toBe('Writing');
  expect(getWorkerArchiveDisplayName(worker, [worker], t)).toBe('Writing #writing-2');
});
