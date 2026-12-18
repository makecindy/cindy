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
    { id: 'remote', deviceLinkDeviceId: 'other-device', workspaceKind: 'dialogue', orcaRemoteLead: { leadSessionId: 'lead' } },
    { id: 'remote-task', deviceLinkDeviceId: 'windows', workspaceKind: 'dialogue', permissionMode: 'bypassPermissions', orcaRemoteLead: { leadSessionId: 'lead' } },
  ]);
  const workers: WorkerInfo[] = ['own', 'inherited', 'project', 'remote', 'remote-task'].map(id => ({
    workerId: id, leadSessionId: 'lead', sessionId: id, role: 'worker', agent: 'pi', model: 'provider/model',
    providerId: 'provider', effort: 'high', label: null, status: 'idle', focused: false, idleSince: null,
    ...(id.startsWith('remote') ? {
      executionDevice: { deviceId: 'windows', remoteSessionId: id, deviceName: null, reachable: true,
        workingDir: id === 'remote-task' ? 'C:/data/worker-task' : remotePath },
    } : {}),
  }));
  const result = snapshotWorkerTeamAppend('team', workers, null, t);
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
      workingDir: leadPath, orcaRemoteLead: { leadSessionId: 'lead' } },
  ]);
  const workers: WorkerInfo[] = ['following', 'uncached', 'own', 'elsewhere'].map(id => ({
    workerId: id, leadSessionId: 'lead', sessionId: id, role: 'worker', agent: 'pi', model: 'provider/model',
    effort: null, label: null, status: 'idle', focused: false, idleSince: null, workingDir: leadPath,
    ...(id === 'elsewhere' ? {
      executionDevice: { deviceId: 'another-device', remoteSessionId: id, deviceName: null, reachable: true, workingDir: leadPath },
    } : {}),
  }));

  const { existingMembers } = snapshotWorkerTeamAppend('team', workers, leadDeviceId, t);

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
  ['/projects/repo/.cindy-worktrees/review', '/projects/repo'],
  ['/projects/repo/.cindy-worktrees/review/sub', '/projects/repo'],
  ['/projects/repo/.xdt-worktrees/review/sub', '/projects/repo'],
  ['/projects/repo/.worktrees/review/sub', '/projects/repo'],
  ['/projects/repo/.claude/worktrees/review/sub', '/projects/repo'],
  [String.raw`C:\projects\repo\.CLAUDE\WORKTREES\review\sub`, String.raw`C:\projects\repo`],
])('shows the base project and the first checkout directory for %s', (workingDir, projectPath) => {
  findById.mockReturnValue(null);
  const { existingMembers } = snapshotWorkerTeamAppend('team', [{ ...projectWorker, workingDir }], null, t);
  expect(existingMembers[0]).toMatchObject({
    projectLabel: 'repo', projectPath, worktreePath: workingDir, worktreeBranch: 'review',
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
    orcaRemoteLead: { leadSessionId: 'lead' },
  }]);
  const worker = { ...projectWorker, worktreeBranch: 'feature/recorded', ...(crossDevice ? { executionDevice: execution } : {}) };
  const { existingMembers } = snapshotWorkerTeamAppend('team', [worker], crossDevice ? null : 'lead-device', t, worktrees);
  expect(existingMembers[0]).toMatchObject({
    projectLabel: 'remote', projectPath: '/projects/remote', worktreePath: workingDir, worktreeBranch: 'feature/recorded',
  });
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
