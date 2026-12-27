// @vitest-environment jsdom
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { InteractionDecision, InteractionRequest, Session } from '@cindy/maker-core';
import { createOrcaMcpServer, createWorkerBatchStore, type OrcaMcpDeps } from '@cindy/mcps';
import { waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isOrcaTeamModeEnabled } from '../../shared/orcaTeamMode';
import { dataOwnerStorageKey, ownerScopedPath } from '../../main/dataOwnerPath';
import { listBranches } from '../../main/worktree/WorktreeManager';
import { formatToolInput } from '../components/new-chat/PermissionPrompt';
import { createFavoriteProjectCheck, restoreWorkerTeamFavoriteMember } from '../features/cc-agent/workerTeamFavoriteDraft';
import { createGroupToolAuthorityRegistry, GroupToolDenial } from '../../main/maker-ipc/botGroupToolAuthorizationCore';
import { installDesktopInteractionHandler } from '../../main/maker-ipc/interactionRouter';
import { approveSavedTeamBatch } from '../../main/maker-ipc/orcaStartTeamPermissionGate';
import { MAKER_PUSH } from '../../main/maker-ipc/channels';
import { createOrcaTeamEnd } from '../../main/maker-ipc/orcaTeamEnd';
import { OrcaWorkerPermissionConfirmBridge } from '../../main/maker-ipc/orcaWorkerPermissionConfirmBridge';
import { createTaskActionConfirmation } from '../../main/maker-ipc/taskActionConfirmation';
import type { SessionRowSnapshot } from '../../main/localDb/sessionDispatchSnapshot';
import type { OrcaWorkerRecord } from '../../main/localDb/orcaTeamStore';
import { createOrcaSavedTeamsIpc } from '../../main/maker-ipc/orcaSavedTeamsIpcCore';
import { createOrcaWorkerCreationService, type OrcaWorkerCreationDeps } from '../../main/maker-ipc/orcaWorkerCreationService';
import { createOrcaSavedTeamsJsonService } from '../../main/maker-ipc/orcaSavedTeamsJsonCore';
import { admitOrcaSavedTeamsTask, createOrcaSavedTeamsToolPort, createSavedTeamWorkerPlacementReader } from '../../main/maker-ipc/orcaSavedTeamsTools';
import { listOrcaTeamFavorites, saveOrcaTeamFavorite, subscribeOrcaTeamFavorites } from './orcaTeamFavorites';

const owner = 'orca-tool-test-account';
const member = { role: 'reviewer', agent: 'codex', model: 'review-model', providerId: null } as const;
const toolMember = { role: 'reviewer', agent: 'codex', model: 'review-model', provider_id: null } as const;
const toolNames = ['list_saved_teams', 'save_team', 'delete_saved_team'];

beforeEach(() => {
  setDataOwnerGeneration(owner);
  vi.stubGlobal('navigator', { locks: { request: async (_key: string, run: () => unknown) => run() } });
});

afterEach(() => {
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function withFixture(run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>, supported = true, timeoutMs?: number) {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-saved-team-tools-'));
  try {
    const fixture = await setup(profileDir, supported, timeoutMs);
    try {
      await run(fixture);
    } finally {
      await fixture.client.close();
      await fixture.server.close();
    }
  } finally {
    await fs.rm(profileDir, { recursive: true, force: true });
  }
}

async function setup(profileDir: string, supported: boolean, timeoutMs?: number) {
  const listeners = new Set<() => void>();
  const activeOwner = () => {
    const { dataOwnerId, generation } = getDataOwnerGeneration();
    return { dataOwnerId, ownerGeneration: generation };
  };
  const jsonService = createOrcaSavedTeamsJsonService({
    profileDir, owner: activeOwner, canImport: true,
    onChange: () => listeners.forEach(listener => listener()),
  });
  const service = vi.fn(jsonService);
  const ipc = createOrcaSavedTeamsIpc({ owner: activeOwner, service, allowImport: false });
  vi.stubGlobal('electronAPI', {
    workerPrefsOwnerScopeKey: dataOwnerStorageKey,
    orcaSavedTeams: {
      ...ipc,
      onChanged(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  });
  const caller = { sessionId: 'lead', role: 'lead' as 'lead' | 'worker', accountInput: true, group: false };
  const worker: OrcaWorkerRecord = {
    id: 'worker', teamId: 'running-team', leadSessionId: 'lead', sessionId: 'worker-session',
    status: 'running', label: 'review', worktreeBranch: null, role: 'reviewer', focused: false,
    idleSince: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    session: {
      id: 'worker-session', title: 'Review', agentKind: 'codex', workingDir: '/generated-checkout',
      model: 'live-model', effort: 'high', permissionMode: 'bypassPermissions', fastMode: true,
      providerId: 'provider', modelGroupRouteName: 'review',
    },
  };
  const readWorkers = vi.fn(async () => [worker]);
  const groups = createGroupToolAuthorityRegistry(() => new GroupToolDenial('Owner action required'));
  const confirmDelete = vi.fn(async (_id: string, _target: { id: string; name: string; revision: number }, _signal?: AbortSignal) => true);
  const sessions = new Map<string, SessionRowSnapshot>();
  const workerRow = {
    status: 'active', title: null, userSendAt: null, workspaceKind: 'project', providerId: null, workingDir: '/project',
  };
  sessions.set(worker.sessionId, workerRow);
  const worktrees = new Map<string, { path?: string; baseRepo?: string; branch?: string; sourceBranch?: string }>();
  const readWorkerPlacement = createSavedTeamWorkerPlacementReader({
    readWorktree: id => worktrees.get(id) ?? null,
    listWorktrees: () => Array.from(worktrees.values()),
    readSession: async id => sessions.get(id) ?? null,
    dialogueRoots: () => [path.join(profileDir, 'dialogues')],
  });
  const readTask = vi.fn<() => Promise<SessionRowSnapshot | null>>(async () => ({
    status: 'active', orcaRole: caller.role, title: null, userSendAt: null,
    workingDir: null, workspaceKind: null, providerId: null,
  }));
  const team = { active: undefined as string | undefined };
  const lifecycle = {
    startTeam: vi.fn<OrcaMcpDeps['startTeam']>(),
    createWorker: vi.fn<OrcaMcpDeps['createWorker']>(), endTeam: vi.fn(), sendToWorker: vi.fn(), archiveWorker: vi.fn(),
  };
  const authorizeCall = vi.fn<NonNullable<OrcaMcpDeps['authorizeCall']>>(async () => ({ ok: true }));
  const broadcast = vi.fn();
  const confirm = new OrcaWorkerPermissionConfirmBridge({ broadcast, timeoutMs });
  type PermissionMode = 'auto' | 'bypassPermissions';
  const permissions = { preference: 'auto' as PermissionMode, lead: 'auto' as PermissionMode, team: null as PermissionMode | null };
  const approveBatch = vi.fn<NonNullable<OrcaMcpDeps['approveSavedTeamBatch']>>(batch => approveSavedTeamBatch(batch, {
    confirm, getCurrentWorkerPermissionMode: () => permissions.preference, getLeadPermissionMode: () => permissions.lead,
    getActiveTeam: async () => team.active ? { id: team.active, workerPermissionMode: permissions.team } : null,
    copy: { title: 'Full access', description: 'Confirm these workers' },
  }));
  const endTeam = createOrcaTeamEnd({
    getActiveTeamByLead: async () => team.active ? { id: team.active } : null,
    getSessionOrcaRole: async () => 'lead',
    listWorkersByLead: async () => [],
    clearAutoBridgeState() {},
    cancelWorkerResume() {},
    getSession: () => null,
    closeSession: async () => {},
    reconcileInactiveTeamWorkersForLead: async () => [],
    captureSessionRecycleScope: () => undefined,
    recycleSessionWorktreeForStatusChange: async () => {},
    cleanupPendingInteractionsForSession() {},
    forgetKnownOrcaWorkerSession() {},
    async markTeamEnded(id) {
      if (team.active === id) team.active = undefined;
      confirm.cleanupForTeam(id);
    },
    markWorkersStatusByTeam: async () => {},
    archiveWorkersByTeam: async () => [],
    clearLeadOrcaRoleState: async () => {},
    log: { info() {}, warn() {} },
  });
  const readConfirmation = async () => {
    await waitFor(() => expect(confirm.pendingSnapshots('lead')).toHaveLength(1));
    return confirm.pendingSnapshots('lead')[0]!.request;
  };
  const approve = (requestId: string) => confirm.resolve(requestId, { kind: 'permission', behavior: 'allow' });
  const ownerToken = {};
  const server = createOrcaMcpServer({
    ...lifecycle, authorizeCall, approveSavedTeamBatch: approveBatch,
    getWorkerBatchStore: createWorkerBatchStore(() => ownerToken),
    listWorkers: async () => ({ ok: true, workers: [] }),
    isSavedTeamsSupported: () => supported,
    savedTeams: createOrcaSavedTeamsToolPort({
      service, readWorkers, readWorkerPlacement, confirmDelete,
      readActiveTeam: async () => team.active ? { id: team.active } : null,
      admit: () => admitOrcaSavedTeamsTask({
        isAccountInputCurrent: () => caller.accountInput,
        readTask,
        captureGroupAccess: () => caller.group ? groups.authorizeGroupTool('lead', 'group-bot', 'owner-action') : Promise.resolve(null),
        assertOwner: () => {
          if (activeOwner().dataOwnerId !== owner) throw new Error('Owner changed');
        },
      }),
    }),
  } as unknown as OrcaMcpDeps, {
    agentKind: 'codex', workingDir: '/tmp',
    getSessionContext: () => ({ agentKind: 'codex', workingDir: '/tmp', sessionId: caller.sessionId }),
  });
  const client = new Client({ name: 'orca-saved-teams-test', version: '1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await client.callTool({ name, arguments: args });
    const content = (reply.content as Array<{ text?: string }>)[0];
    return JSON.parse(content!.text!) as {
      ok: boolean; errorCode?: string; batch_id?: string; status?: string;
      saved_team: { saved_team_id: string; revision: number };
      saved_teams: Array<{ saved_team_id: string; revision: number }>;
    };
  };
  return {
    client, server, clientTransport, serverTransport, call, authorizeCall, profileFile: ownerScopedPath(profileDir, owner, 'orca-saved-teams.json'),
    caller, worker, service, readTask, confirmDelete, readWorkers, readWorkerPlacement, lifecycle, groups, sessions, workerRow, worktrees, profileDir, team,
    broadcast, confirm, readConfirmation, approve, endTeam, permissions,
  };
}

it('reads UI saves over cindy_orca and refreshes an open UI after tool writes to the same JSON store', () =>
  withFixture(async ({ call, profileFile }) => {
    const unsubscribe = subscribeOrcaTeamFavorites(owner, () => {});
    try {
      expect(await saveOrcaTeamFavorite(owner, { name: 'Review', members: [member] })).toMatchObject({ ok: true });
      const [first] = listOrcaTeamFavorites(owner);
      expect(await call('list_saved_teams')).toMatchObject({
        ok: true, saved_teams: [{ saved_team_id: first!.id, revision: first!.revision, members: [toolMember] }],
      });
      const added = await call('save_team', { name: 'Review', members: [toolMember] });
      expect(added.ok).toBe(true);
      expect(added.saved_team.saved_team_id).not.toBe(first!.id);
      await waitFor(() => expect(listOrcaTeamFavorites(owner)).toHaveLength(2));
      const selected = { saved_team_id: first!.id, expected_revision: first!.revision };
      const changed = await call('save_team', { ...selected, members: [{ ...toolMember, role: 'tester' }] });
      expect(changed).toMatchObject({ ok: true, saved_team: { saved_team_id: first!.id, name: 'Review' } });
      await waitFor(() => expect(listOrcaTeamFavorites(owner).map(team => [team.id, team.members[0]?.role]))
        .toEqual([[added.saved_team.saved_team_id, 'reviewer'], [first!.id, 'tester']]));
      const before = await fs.readFile(profileFile, 'utf8');
      expect(await call('save_team', { ...selected, name: 'Outdated rename' })).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
      expect(await fs.readFile(profileFile, 'utf8')).toBe(before);
      expect(await call('save_team', { saved_team_id: 'Review', expected_revision: first!.revision, name: 'Not an ID' }))
        .toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    } finally {
      unsubscribe();
    }
  }));

it('keeps reliable running member setup, uses default permissions and deletes only the confirmed template', () =>
  withFixture(async ({ call, worker, lifecycle, confirmDelete, readWorkers, profileFile }) => {
    const roster = structuredClone(worker);
    const save = await call('save_team', { name: 'Live', use_current_team: true });
    expect(save).toMatchObject({ ok: true, saved_team: { members: [{
      agent: 'codex', role: 'reviewer', model: 'live-model', provider_id: 'provider',
      model_group: 'review', effort: 'high', fast: true, follows_worker_permission_default: true,
    }] } });
    expect(save.saved_team).not.toHaveProperty('members.0.worker_permission_mode');
    expect(save).toMatchObject({ saved_team: { members: [{ working_dir: '/project' }] } });
    expect(readWorkers).toHaveBeenCalledExactlyOnceWith('lead');
    const { saved_team_id, revision } = save.saved_team;
    expect(await call('delete_saved_team', { saved_team_id: 'Live', expected_revision: revision }))
      .toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(confirmDelete).not.toHaveBeenCalled();
    confirmDelete.mockResolvedValueOnce(false);
    const args = { saved_team_id, expected_revision: revision };
    const before = await fs.readFile(profileFile, 'utf8');
    expect(await call('delete_saved_team', args)).toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
    expect(await fs.readFile(profileFile, 'utf8')).toBe(before);
    expect(await call('delete_saved_team', args)).toEqual({ ok: true, saved_team_id });
    expect(confirmDelete).toHaveBeenLastCalledWith('lead', expect.objectContaining({ id: saved_team_id, name: 'Live', revision }), expect.anything());
    expect(await call('list_saved_teams')).toEqual({ ok: true, saved_teams: [] });
    expect(worker).toEqual(roster);
    for (const action of Object.values(lifecycle)) expect(action).not.toHaveBeenCalled();
  }));

it('does not delete a new revision if another window edits the target while confirmation is open', () =>
  withFixture(async ({ call, confirmDelete }) => {
    const saved = await call('save_team', { name: 'Review', members: [toolMember] });
    const { saved_team_id, revision } = saved.saved_team;
    const args = { saved_team_id, expected_revision: revision };
    confirmDelete.mockImplementationOnce(async () => {
      expect(await call('save_team', { ...args, name: 'Updated' })).toMatchObject({ ok: true });
      return true;
    });
    expect(await call('delete_saved_team', args)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(await call('list_saved_teams', { saved_team_id })).toMatchObject({
      ok: true, saved_teams: [{ saved_team_id, name: 'Updated', revision: revision + 1 }],
    });
  }));

it('rejects unbound, stored Worker and guest calls before touching the saved-teams store', () =>
  withFixture(async ({ call, caller, readTask, service, readWorkers, confirmDelete, profileFile }) => {
    for (const context of [
      { sessionId: '', role: 'lead', accountInput: true },
      { sessionId: 'lead', role: 'worker', accountInput: true },
      { sessionId: 'lead', role: 'lead', accountInput: false },
    ] as const) {
      Object.assign(caller, context);
      const errorCode = context.sessionId ? 'PERMISSION_DENIED' : 'CAPABILITY_NOT_AVAILABLE';
      expect(await call('list_saved_teams')).toMatchObject({ ok: false, errorCode });
      expect(await call('save_team', { name: 'Review', use_current_team: true })).toMatchObject({ ok: false, errorCode });
      expect(await call('delete_saved_team', { saved_team_id: 'some-id', expected_revision: 1 }))
        .toMatchObject({ ok: false, errorCode });
    }
    expect(readTask).toHaveBeenCalledTimes(3);
    expect(service).not.toHaveBeenCalled();
    expect(readWorkers).not.toHaveBeenCalled();
    expect(confirmDelete).not.toHaveBeenCalled();
    await expect(fs.stat(profileFile)).rejects.toMatchObject({ code: 'ENOENT' });
  }));

it('allows an active SSH Lead to list, start, and append from saved teams', () =>
  withFixture(async ({ call, readTask, lifecycle, team, worker, authorizeCall }) => {
    const sshLeadRow = {
      status: 'active', orcaRole: 'lead' as const, orcaRemoteLead: null, remoteHostId: 'ssh-host-1',
      title: null, userSendAt: null, workingDir: '/srv/repo', workspaceKind: 'project', providerId: null,
    };
    readTask.mockResolvedValue(sshLeadRow);
    lifecycle.startTeam.mockImplementation(async ({ savedTeam }) => {
      savedTeam?.assertCurrent();
      team.active = worker.teamId;
      return { ok: true, teamId: team.active, workerPermissionMode: 'auto' };
    });
    lifecycle.createWorker.mockImplementation(async ({ label, savedTeam, leadSessionId, role, agent, model }) => {
      savedTeam?.assertCurrent();
      expect(team.active).toBe(worker.teamId);
      expect(savedTeam?.teamId).toBe(worker.teamId);
      expect({ leadSessionId, role, agent, model }).toEqual({ leadSessionId: 'lead', role: 'reviewer', agent: 'codex', model: 'review-model' });
      return { ok: true, workerId: label, workerSessionId: label };
    });

    expect(await call('list_saved_teams')).toMatchObject({ ok: true, saved_teams: [] });
    const saved = await call('save_team', { name: 'SSH review', members: [toolMember] });
    const id = saved.saved_team.saved_team_id;
    expect(await call('list_saved_teams')).toMatchObject({
      ok: true, saved_teams: [{ saved_team_id: id, revision: saved.saved_team.revision, members: [toolMember] }],
    });
    expect(await call('start_team', { saved_team_id: id, expected_revision: saved.saved_team.revision })).toMatchObject({
      ok: true, team_id: worker.teamId, success_count: 1,
      results: [{ status: 'created', role: 'reviewer', initial_task_state: 'none' }],
    });
    expect(lifecycle.startTeam).toHaveBeenCalledOnce();
    expect(lifecycle.startTeam.mock.calls[0]?.[0]).toMatchObject({ leadSessionId: 'lead', savedTeam: expect.objectContaining({ confirmedUpgrade: false }) });
    expect(await call('create_workers', { saved_team_id: id })).toMatchObject({
      ok: true, request_count: 1, success_count: 1, failure_count: 0,
      results: [{ status: 'created', role: 'reviewer' }],
    });
    expect(lifecycle.createWorker).toHaveBeenCalledTimes(2);
    expect(lifecycle.createWorker.mock.calls.every(([params]) => !('executionDeviceId' in params) && !('worktree' in params))).toBe(true);
    expect(authorizeCall.mock.calls.map(([request]) => request.tool)).toEqual(
      expect.arrayContaining(['list_saved_teams', 'save_team', 'start_team', 'create_workers']),
    );
  }));

it('still rejects remote Leads, Workers and guests from saved teams', () =>
  withFixture(async ({ call, caller, readTask, service, profileFile }) => {
    readTask.mockResolvedValue({
      status: 'active', orcaRole: 'lead', orcaRemoteLead: 'parent-lead', remoteHostId: null,
      title: null, userSendAt: null, workingDir: null, workspaceKind: null, providerId: null,
    });
    expect(await call('list_saved_teams')).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(await call('save_team', { name: 'Review', use_current_team: true })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    readTask.mockResolvedValue({
      status: 'active', orcaRole: 'lead', orcaRemoteLead: null, remoteHostId: 'ssh-host-1',
      title: null, userSendAt: null, workingDir: '/srv/repo', workspaceKind: 'project', providerId: null,
    });
    caller.accountInput = false;
    expect(await call('list_saved_teams')).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    caller.accountInput = true;
    caller.role = 'worker';
    readTask.mockResolvedValue({
      status: 'active', orcaRole: 'worker', orcaRemoteLead: null, remoteHostId: 'ssh-host-1',
      title: null, userSendAt: null, workingDir: '/srv/repo', workspaceKind: 'project', providerId: null,
    });
    expect(await call('list_saved_teams')).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(service).not.toHaveBeenCalled();
    await expect(fs.stat(profileFile)).rejects.toMatchObject({ code: 'ENOENT' });
  }));

it('reports each SSH-incompatible saved member failure separately while creating compatible members', () =>
  withFixture(async ({ call, readTask, lifecycle, team, worker }) => {
    readTask.mockResolvedValue({
      status: 'active', orcaRole: 'lead', orcaRemoteLead: null, remoteHostId: 'ssh-host-1',
      title: null, userSendAt: null, workingDir: '/srv/repo', workspaceKind: 'project', providerId: null,
    });
    team.active = worker.teamId;
    lifecycle.createWorker.mockImplementation(async params => {
      const incompatible = params.executionDeviceId ? 'a Lead on an SSH host cannot place Workers on other devices'
        : params.worktree ? 'Worker worktree requires a local project'
        : params.savedTeam?.workerDialogue ? 'Worker dialogue requires local execution without project or worktree options'
        : params.agent === 'acp' ? 'plugin engines are not supported for SSH Lead Workers'
        : params.model?.startsWith('chatgpt/') ? 'subscription-direct models require the local proxy path'
        : undefined;
      return incompatible
        ? { ok: false as const, errorCode: 'INVALID_PARAMS' as const, message: incompatible }
        : { ok: true as const, workerId: params.label, workerSessionId: params.label };
    });
    const members = [
      { ...toolMember, role: 'local-ok' },
      { ...toolMember, role: 'remote-device', execution_device_id: 'other-pc' },
      { ...toolMember, role: 'with-worktree', worktree: { source_branch: 'release' } },
      { ...toolMember, role: 'with-dialogue', worker_dialogue: true },
      { ...toolMember, role: 'with-plugin', agent: 'acp', model: 'dsh-pro', provider_id: 'acp-plugin:dsh-acp:dsh', effort: 'high' },
      { ...toolMember, role: 'with-subscription', model: 'chatgpt/gpt-5.5', provider_id: 'chatgpt' },
    ];
    const saved = await call('save_team', { name: 'SSH mixed', members });
    expect(await call('create_workers', { saved_team_id: saved.saved_team.saved_team_id })).toMatchObject({
      ok: true, request_count: 6, success_count: 1, failure_count: 5,
      results: [
        { role: 'local-ok', status: 'created' },
        { role: 'remote-device', status: 'failed', error_code: 'INVALID_PARAMS', hint: expect.stringContaining('SSH host') },
        { role: 'with-worktree', status: 'failed', error_code: 'INVALID_PARAMS', hint: expect.stringContaining('local project') },
        { role: 'with-dialogue', status: 'failed', error_code: 'INVALID_PARAMS', hint: expect.stringContaining('local execution') },
        { role: 'with-plugin', status: 'failed', error_code: 'INVALID_PARAMS', hint: expect.stringContaining('plugin engines') },
        { role: 'with-subscription', status: 'failed', error_code: 'INVALID_PARAMS', hint: expect.stringContaining('subscription-direct') },
      ],
    });
    expect(lifecycle.createWorker.mock.calls.map(([params]) => params.role))
      .toEqual(['local-ok', 'remote-device', 'with-worktree', 'with-dialogue', 'with-plugin', 'with-subscription']);
  }));

it('rejects valid local companion and model-group members from an SSH saved team through the real creation service', () =>
  withFixture(async ({ call, readTask, lifecycle, team, worker, sessions, workerRow }) => {
    readTask.mockResolvedValue({
      status: 'active', orcaRole: 'lead', orcaRemoteLead: null, remoteHostId: 'ssh-host-1',
      title: null, userSendAt: null, workingDir: '/srv/repo', workspaceKind: 'project', providerId: null,
    });
    team.active = worker.teamId;
    const prepare = vi.fn(async () => ({
      token: 'ssh-group',
      route: { agentKind: 'cc' as const, model: 'claude-sonnet-4-6', providerId: 'xd', agentDeviceId: null },
    }));
    const linkBot = vi.fn(async () => true);
    const bootstrap = vi.fn<OrcaWorkerCreationDeps['bootstrapSession']>(async opts => {
      const id = opts.id ?? 'worker-session';
      sessions.set(id, { ...workerRow, workingDir: '/srv/repo' });
      return { session: { id, agentKind: opts.agentKind ?? 'codex' }, didInjectOrcaInstructions: true, didInjectProjectContext: false };
    });
    const creation = createOrcaWorkerCreationService({
      getActiveTeamByLead: async () => ({ id: team.active!, leadSessionId: 'lead' }),
      listWorkersByLead: async () => [],
      isActiveWorkerStatus: () => true,
      readCollaborationSettings: () => ({ workerSoftLimit: 3, workerHardLimit: 5 }),
      getLeadSessionRow: async () => ({
        id: 'lead', agentKind: 'codex', workspaceKind: 'project', workingDir: '/srv/repo',
        model: 'review-model', effort: 'medium', permissionMode: 'auto', fastMode: false, providerId: 'xd', remoteHostId: 'ssh-host-1',
      }),
      getWorkerDefaults: () => ({}), getWorkerPermissionMode: () => 'auto',
      resolveWorkerWorkingDir: async directory => directory,
      modelGroupStart: { prepare },
      resolveBotWorkerSpec: async botId => ({ ok: true, botId, displayName: 'Buddy', agent: 'codex' }),
      linkBotToCollabSession: linkBot,
      getAvailableModels: agent => [{
        id: agent === 'claude-code' ? 'claude-sonnet-4-6' : 'review-model',
        efforts: ['medium'], defaultEffort: 'medium', supportsFastMode: false,
      }],
      getProviderRoutingContext: async () => ({
        availability: {
          codex: [{ id: 'xd', name: 'XD', models: ['review-model'] }],
          'claude-code': [{ id: 'xd', name: 'XD', models: ['claude-sonnet-4-6'] }], pi: [],
        },
        resolveDefaultProviderIdForModel: () => 'xd',
      }),
      readClaudeApiKey: () => null,
      reserveWorkerCreation: async () => ({ ok: true, occupiedSlotsBefore: 0 }),
      renewWorkerCreationReservation: async () => true,
      releaseWorkerCreationReservation: async () => {},
      createId: () => 'worker-1',
      createSessionId: () => 'worker-session',
      buildCreateOptsWithStderr: opts => opts,
      bootstrapSession: bootstrap,
      warmPluginEnginePoolAccounts: async () => {},
      addOrUpdateWorker: async () => {}, markOrcaRoleIfNeeded: async () => {},
      closeWorkerSession: async () => {}, archiveWorkerSession: async () => {},
      forgetWorkerSession: () => {}, removeWorker: async () => {},
      dispatchWorkerTask: async () => { throw new Error('no initial task to dispatch'); },
      broadcastSessionCreated: () => {}, broadcastOrcaWorkerChanged: () => {},
    });
    lifecycle.createWorker.mockImplementation(async ({ savedTeam, ...params }) => {
      const result = await creation.createWorker({
        ...params, ...(savedTeam ? {
          workerDialogue: savedTeam.workerDialogue,
          workerPermissionMode: savedTeam.permissionMode, useCreationPrefs: false,
        } : { useCreationPrefs: true }),
      }, savedTeam ? async () => { savedTeam.assertCurrent(); } : undefined);
      return result as Awaited<ReturnType<OrcaMcpDeps['createWorker']>>;
    });
    const members = [
      { ...toolMember, role: 'compatible' },
      { ...toolMember, role: 'companion', bot_id: 'buddy' },
      { ...toolMember, role: 'route', model_group: 'coding' },
    ];
    const saved = await call('save_team', { name: 'SSH service mix', members });
    expect(await call('create_workers', { saved_team_id: saved.saved_team.saved_team_id })).toMatchObject({
      ok: true, request_count: 3, success_count: 1, failure_count: 2,
      results: [
        { role: 'compatible', status: 'created' },
        { role: 'companion', status: 'failed', error_code: 'INVALID_PARAMS',
          hint: expect.stringContaining('Companion Workers are not supported for SSH Lead Workers') },
        { role: 'route', status: 'failed', error_code: 'INVALID_PARAMS',
          hint: expect.stringContaining('Model groups are not supported for SSH Lead Workers') },
      ],
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(linkBot).not.toHaveBeenCalled();
    expect(bootstrap).toHaveBeenCalledOnce();
  }));

it('reads a saved SSH project path with POSIX rules on the remote host', () =>
  withFixture(async ({ readWorkerPlacement, worker, sessions, readWorkers }) => {
    sessions.set(worker.sessionId, {
      status: 'active', title: null, userSendAt: null, workspaceKind: 'project', providerId: null,
      workingDir: '/srv/project/sub', remoteHostId: 'ssh-host-1',
    });
    vi.mocked(readWorkers).mockResolvedValue([worker]);
    expect(await readWorkerPlacement(worker)).toEqual({ workingDir: '/srv/project/sub' });
    sessions.set(worker.sessionId, {
      status: 'active', title: null, userSendAt: null, workspaceKind: 'project', providerId: null,
      workingDir: 'C:\\local\\path', remoteHostId: 'ssh-host-1',
    });
    expect(await readWorkerPlacement(worker)).toBeUndefined();
  }));

it.each([
  { flag: undefined, enabled: true },
  { flag: '0', enabled: false },
])('advertises list_saved_teams, save_team and delete_saved_team only when enabled in production (flag=$flag)', ({ flag, enabled }) => {
  vi.stubEnv('DEV', false);
  vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', flag);
  return withFixture(async ({ client, service }) => {
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toContain('start_team');
    expect(tools.map(tool => tool.name).filter(name => toolNames.includes(name)).sort())
      .toEqual(enabled ? [...toolNames].sort() : []);
    expect(service).not.toHaveBeenCalled();
  }, isOrcaTeamModeEnabled());
});

it('blocks group guests from all three tools before opening the account store', () =>
  withFixture(async ({ call, caller, groups, service, readWorkers, confirmDelete, profileFile }) => {
    caller.group = true;
    groups.registerGroupToolAuthority('lead', {
      botId: 'group-bot', mode: 'tools', isCurrent: () => true, validate: async () => {},
    });
    expect(await call('list_saved_teams')).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(await call('save_team', { name: 'Review', use_current_team: true })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(await call('delete_saved_team', { saved_team_id: 'unknown', expected_revision: 1 })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(service).not.toHaveBeenCalled();
    expect(readWorkers).not.toHaveBeenCalled();
    expect(confirmDelete).not.toHaveBeenCalled();
    await expect(fs.stat(profileFile)).rejects.toMatchObject({ code: 'ENOENT' });
  }));

it('rechecks captured group authority before returning data or writing after confirmation', () =>
  withFixture(async ({ call, caller, groups, service, confirmDelete, profileFile }) => {
    const saved = await call('save_team', { name: 'Review', members: [toolMember] });
    const { saved_team_id, revision } = saved.saved_team;
    const store = service()!;
    const originalGet = store.get;
    const before = await fs.readFile(profileFile, 'utf8');
    caller.group = true;
    const authorize = () => groups.registerGroupToolAuthority('lead', {
      botId: 'group-bot', mode: 'owner', isCurrent: () => true, validate: async () => {},
    });
    const revokeRead = authorize();
    const read = vi.spyOn(store, 'get').mockImplementationOnce(async () => {
      const snapshot = await originalGet();
      revokeRead();
      return snapshot;
    });
    expect(await call('list_saved_teams')).toMatchObject({ ok: false, errorCode: 'OWNER_SCOPE_CHANGED' });
    read.mockRestore();

    const revokeDelete = authorize();
    confirmDelete.mockImplementationOnce(async () => { revokeDelete(); return true; });
    expect(await call('delete_saved_team', { saved_team_id, expected_revision: revision }))
      .toMatchObject({ ok: false, errorCode: 'OWNER_SCOPE_CHANGED' });
    expect(await fs.readFile(profileFile, 'utf8')).toBe(before);
  }));

it('does not write or delete if the server revokes group authority during confirmation', () =>
  withFixture(async ({ call, caller, groups, service, confirmDelete, profileFile }) => {
    const saved = await call('save_team', { name: 'Review', members: [toolMember] });
    const { saved_team_id, revision } = saved.saved_team;
    const apply = vi.spyOn(service()!, 'apply');
    const before = await fs.readFile(profileFile, 'utf8');
    let serverAllows = true;
    const validate = vi.fn(async () => {
      if (!serverAllows) throw new GroupToolDenial('Owner authorization was revoked');
    });
    caller.group = true;
    groups.registerGroupToolAuthority('lead', {
      botId: 'group-bot', mode: 'owner', isCurrent: () => true, validate,
    });
    confirmDelete.mockImplementationOnce(async () => {
      expect(validate).toHaveBeenCalledOnce();
      serverAllows = false;
      return true;
    });

    expect(await call('delete_saved_team', { saved_team_id, expected_revision: revision }))
      .toMatchObject({ ok: false, errorCode: 'OWNER_SCOPE_CHANGED' });
    expect(validate).toHaveBeenCalledTimes(2);
    expect(apply).not.toHaveBeenCalled();
    expect(await fs.readFile(profileFile, 'utf8')).toBe(before);
  }));

it('refreshes group authority once more before returning a list or saving', () =>
  withFixture(async ({ call, caller, groups }) => {
    caller.group = true;
    const validate = vi.fn(async () => {});
    groups.registerGroupToolAuthority('lead', {
      botId: 'group-bot', mode: 'owner', isCurrent: () => true, validate,
    });
    expect(await call('list_saved_teams')).toEqual({ ok: true, saved_teams: [] });
    expect(validate).toHaveBeenCalledTimes(2);
    expect(await call('save_team', { name: 'Review', members: [toolMember] })).toMatchObject({ ok: true });
    expect(validate).toHaveBeenCalledTimes(4);
  }));

it('dismisses the pending confirmation on an MCP timeout and ignores a late approval', () =>
  withFixture(async ({ call, client, confirmDelete, service, profileFile }) => {
    const saved = await call('save_team', { name: 'Review', members: [toolMember] });
    const { saved_team_id, revision } = saved.saved_team;
    const before = await fs.readFile(profileFile, 'utf8');
    const apply = vi.spyOn(service()!, 'apply');
    const session = {
      id: 'lead', setInteractionListener: vi.fn(), onStatusChange: () => () => {},
      runHostInteraction: (_request: InteractionRequest, run: () => Promise<InteractionDecision>) => run(),
    } as unknown as Session;
    const decision = Promise.withResolvers<InteractionDecision>();
    const opened = Promise.withResolvers<string>();
    const dismissed = Promise.withResolvers<InteractionDecision>();
    const settled = Promise.withResolvers<void>();
    const cancel = vi.fn((_requestId: string, value: InteractionDecision) => dismissed.resolve(value));
    installDesktopInteractionHandler(session, request => {
      opened.resolve(request.requestId);
      return decision.promise;
    }, cancel);
    const confirm = createTaskActionConfirmation({ getSession: () => session, t: key => key });
    confirmDelete.mockImplementationOnce(async (id, target, signal) => {
      try {
        return await confirm(id, 'delete_saved_team', target, { server: 'cindy_orca' }, signal);
      } finally {
        settled.resolve();
      }
    });
    const timeout = expect(client.callTool({
      name: 'delete_saved_team', arguments: { saved_team_id, expected_revision: revision },
    }, undefined, { timeout: 500 })).rejects.toThrow(/timed out/i);
    const requestId = await opened.promise;
    await timeout;
    await expect(dismissed.promise).resolves.toMatchObject({ behavior: 'deny' });
    expect(cancel).toHaveBeenCalledWith(requestId, expect.objectContaining({ behavior: 'deny' }));
    decision.resolve({ kind: 'permission', behavior: 'allow' });
    await settled.promise;
    expect(await call('list_saved_teams', { saved_team_id })).toMatchObject({ ok: true, saved_teams: [{ saved_team_id, revision }] });
    expect(apply).not.toHaveBeenCalled();
    expect(await fs.readFile(profileFile, 'utf8')).toBe(before);
  }));

it('overwrites with exactly the selected active Workers in request order, never an archived or foreign Worker', () =>
  withFixture(async ({ call, worker, readWorkers, sessions, workerRow, profileFile }) => {
    const saved = await call('save_team', { name: 'Review', members: [toolMember] });
    const { saved_team_id, revision } = saved.saved_team;
    const makeWorker = (id: string): OrcaWorkerRecord => ({
      ...worker, id, role: id, sessionId: id, session: { ...worker.session, id },
    });
    const first = makeWorker('first');
    const second = makeWorker('second');
    const archived = makeWorker('archived');
    const foreign = { ...makeWorker('foreign'), leadSessionId: 'another-lead' };
    for (const active of [first, second, foreign]) sessions.set(active.sessionId, workerRow);
    sessions.set(archived.sessionId, { ...workerRow, status: 'archived' });
    readWorkers.mockResolvedValue([first, worker, second, archived, foreign]);
    const before = await fs.readFile(profileFile, 'utf8');
    const target = { saved_team_id, expected_revision: revision };
    for (const rejected of [archived, foreign]) {
      expect(await call('save_team', { ...target, worker_ids: [first.id, rejected.id] })).toMatchObject({
        ok: false, errorCode: 'MEMBER_CONFIG_UNAVAILABLE',
      });
      expect(await fs.readFile(profileFile, 'utf8')).toBe(before);
    }
    expect(await call('save_team', { ...target, worker_ids: [second.id, first.id] })).toMatchObject({
      ok: true, saved_team: { saved_team_id, revision: revision + 1, members: [{ role: 'second' }, { role: 'first' }] },
    });
  }));

it.each([
  { sourceRef: 'refs/heads/release', savedRef: 'release' },
  { sourceRef: 'origin/main', savedRef: 'refs/remotes/origin/main' },
  { sourceRef: 'refs/heads/origin/main', savedRef: 'refs/heads/origin/main' },
  { sourceRef: 'cindy/team/release', savedRef: 'cindy/team/release' },
])('preserves the source of a real worktree created from $sourceRef', ({ sourceRef, savedRef }) =>
  withFixture(async ({ call, worker, workerRow, worktrees, profileDir, sessions, profileFile }) => {
    const baseRepo = path.join(profileDir, 'project');
    const project = path.join(baseRepo, 'packages', 'worker');
    const checkout = path.join(profileDir, 'member-checkout');
    const branch = 'cindy/generated-member';
    const remoteDefaultBranch = 'refs/remotes/origin/main';
    const git = (args: string[]) => promisify(execFile)('git', args, { cwd: baseRepo });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'source.txt'), 'worker');
    await git(['init', '-b', 'release']);
    await git(['add', '.']);
    await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initial']);
    await git(['switch', '-c', 'main']);
    if (sourceRef.endsWith('origin/main')) await git(['update-ref', remoteDefaultBranch, 'HEAD']);
    if (sourceRef === 'origin/main') {
      await expect(git(['show-ref', '--verify', 'refs/heads/origin/main'])).rejects.toThrow();
    }
    if (sourceRef === 'refs/heads/origin/main') {
      await fs.writeFile(path.join(project, 'source.txt'), 'local branch with the same name');
      await git(['add', '.']);
      await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Local']);
      await git(['branch', 'origin/main']);
    }
    if (sourceRef === 'cindy/team/release') await git(['branch', sourceRef]);
    const leadSessionId = worker.leadSessionId;
    const leadCheckout = path.join(profileDir, 'lead-checkout');
    await git(['worktree', 'add', '-b', 'cindy/lead', leadCheckout, sourceRef]);
    worktrees.set(leadSessionId, { path: leadCheckout, baseRepo, branch: 'cindy/lead', sourceBranch: sourceRef });
    const restartedId = 'restored-worker-session';
    const restartedCheckout = path.join(profileDir, 'restored-checkout');
    let nextSessionId = worker.sessionId;
    const provider = { id: 'provider', name: 'Provider', models: ['live-model'] };
    const creation = createOrcaWorkerCreationService({
      getActiveTeamByLead: async () => ({ id: worker.teamId, leadSessionId }),
      listWorkersByLead: async () => [],
      isActiveWorkerStatus: () => true,
      readCollaborationSettings: () => ({ workerSoftLimit: 3, workerHardLimit: 5 }),
      getLeadSessionRow: async () => ({
        id: leadSessionId, agentKind: 'codex', workspaceKind: 'project', workingDir: leadCheckout,
        model: 'live-model', effort: 'medium', permissionMode: 'auto', fastMode: false, providerId: provider.id, remoteHostId: null,
      }),
      getWorkerDefaults: () => ({}), getWorkerPermissionMode: () => 'auto',
      resolveWorkerWorkingDir: async directory => directory,
      resolveWorkerWorktreeSource: async (_directory, requested) => {
        if (!requested) throw new Error('explicit worktree source required');
        await git(['rev-parse', '--verify', `${requested}^{commit}`]);
        return requested;
      },
      createWorkerWorktree: async (id, directory, sourceBranch) => {
        expect(directory).toBe(project);
        const root = id === restartedId ? restartedCheckout : checkout;
        const ownedBranch = id === restartedId ? 'cindy/restored-member' : branch;
        await git(['worktree', 'add', '-b', ownedBranch, root, sourceBranch]);
        worktrees.set(id, { path: root, baseRepo, branch: ownedBranch, sourceBranch });
        return path.join(root, path.relative(baseRepo, directory));
      },
      getWorkerWorktree: id => {
        const meta = worktrees.get(id);
        return meta?.path && meta.branch ? { path: meta.path, branch: meta.branch } : undefined;
      },
      discardWorkerWorktree: async id => {
        const root = worktrees.get(id)?.path;
        if (root) await git(['worktree', 'remove', '--force', root]);
      },
      getAvailableModels: () => [{ id: 'live-model', efforts: ['medium'], defaultEffort: 'medium', supportsFastMode: false }],
      getProviderRoutingContext: async () => ({
        availability: { codex: [provider], 'claude-code': [], pi: [] },
        resolveDefaultProviderIdForModel: () => provider.id,
      }),
      readClaudeApiKey: () => null,
      reserveWorkerCreation: async () => ({ ok: true, occupiedSlotsBefore: 0 }),
      renewWorkerCreationReservation: async () => true,
      releaseWorkerCreationReservation: async () => {},
      createId: () => worker.id,
      createSessionId: () => nextSessionId,
      buildCreateOptsWithStderr: opts => opts,
      async bootstrapSession(opts) {
        const id = opts.id!;
        sessions.set(id, { ...workerRow, workingDir: opts.workingDir ?? null, worktreePath: worktrees.get(id)?.path });
        return { session: { id, agentKind: 'codex' }, didInjectOrcaInstructions: true, didInjectProjectContext: false };
      },
      warmPluginEnginePoolAccounts: async () => {},
      async addOrUpdateWorker(record) {
        expect(record).not.toHaveProperty('worktreeBranch');
        expect(record).toMatchObject({ id: worker.id, sessionId: nextSessionId, teamId: worker.teamId });
      },
      markOrcaRoleIfNeeded: async () => {}, closeWorkerSession: async () => {}, archiveWorkerSession: async () => {},
      forgetWorkerSession() {}, removeWorker: async () => {},
      dispatchWorkerTask: async () => { throw new Error('no initial task to dispatch'); },
      broadcastSessionCreated() {}, broadcastOrcaWorkerChanged() {},
    });
    expect(await creation.createWorker({
      leadSessionId, role: worker.role, label: 'review', agent: 'codex', model: 'live-model',
      workingDir: project, worktree: { sourceBranch: sourceRef },
    })).toMatchObject({ ok: true, worktree: { path: checkout, branch } });
    expect(worker.worktreeBranch).toBeNull();

    const selected = { directory: project, baseRepo, branch: 'main', headState: 'branch', exists: true, dirty: false, isWorktree: false };
    Object.assign(window.electronAPI, {
      localDb: { orcaWorkflows: { projectContext: async (_id: string, directory?: string) => directory ? selected : {
        selected, inherited: { ...selected, directory: baseRepo }, recordedDirectory: baseRepo, dialogue: false, projects: [],
      } } },
      worktreeListBranches: async () => ({
        ...await listBranches(baseRepo),
        remoteDefaultBranch: sourceRef.endsWith('origin/main') ? remoteDefaultBranch : undefined,
      }),
    });
    const unsubscribe = subscribeOrcaTeamFavorites(owner, () => {});
    try {
      const saved = await call('save_team', { name: 'Worktree', use_current_team: true });
      expect(saved).toMatchObject({ ok: true, saved_team: { members: [
        { working_dir: project, worktree: { source_branch: savedRef } },
      ] } });
      await waitFor(() => expect(listOrcaTeamFavorites(owner)).toHaveLength(1));
      const member = listOrcaTeamFavorites(owner)[0]!.members[0]!;
      expect(member.worktree).toEqual({ sourceBranch: savedRef });
      const file = await fs.readFile(profileFile, 'utf8');
      expect(file).not.toContain(checkout);
      expect(file).not.toContain(branch);
      if (sourceRef === 'refs/heads/origin/main') return;
      const restored = restoreWorkerTeamFavoriteMember(member).project;
      expect(restored).toEqual({
        target: { directory: project }, worktreeChecked: true, sourceBranch: savedRef,
      });
      const check = createFavoriteProjectCheck({ leadSessionId, leadIsOnCurrentComputer: true, capabilities: null });
      expect(await check(member, true)).toMatchObject({ fields: [] });
      nextSessionId = restartedId;
      expect(await creation.createWorker({
        leadSessionId, role: worker.role, label: 'restored', agent: 'codex', model: 'live-model',
        workingDir: project, worktree: { sourceBranch: restored.sourceBranch },
      })).toMatchObject({ ok: true, worktree: { path: restartedCheckout, branch: 'cindy/restored-member' } });
      const actual = await git(['-C', restartedCheckout, 'rev-parse', 'HEAD']);
      const expected = await git(['rev-parse', '--verify', savedRef]);
      expect(actual.stdout).toBe(expected.stdout);
    } finally {
      unsubscribe();
    }
  }));

it('follows the Lead worktree provenance back to the reusable branch', () =>
  withFixture(async ({ call, worker, workerRow, worktrees, profileDir, sessions, profileFile }) => {
    const baseRepo = path.join(profileDir, 'project');
    const checkout = path.join(profileDir, 'member');
    sessions.set(worker.sessionId, { ...workerRow, workingDir: checkout, worktreePath: checkout });
    worktrees.set(worker.sessionId, { path: checkout, baseRepo, branch: 'cindy/worker', sourceBranch: 'refs/heads/cindy/lead' });
    worktrees.set(worker.leadSessionId, { path: path.join(profileDir, 'lead'), baseRepo, branch: 'cindy/lead', sourceBranch: 'xdt/earlier' });
    worktrees.set('earlier', { path: path.join(profileDir, 'earlier'), baseRepo, branch: 'xdt/earlier', sourceBranch: 'refs/heads/release' });
    expect(await call('save_team', { name: 'Worktree', use_current_team: true })).toMatchObject({
      ok: true, saved_team: { members: [{ working_dir: baseRepo, worktree: { source_branch: 'release' } }] },
    });
    expect(await fs.readFile(profileFile, 'utf8')).not.toContain('cindy/lead');
  }));

it('does not write or notify if the worktree record is incomplete or the temporary source cannot be traced', () =>
  withFixture(async ({ call, worker, workerRow, worktrees, profileDir, sessions, service, profileFile }) => {
    const saved = await call('save_team', { name: 'Keep this team', members: [toolMember] });
    expect(saved.ok).toBe(true);
    const { saved_team_id, revision } = saved.saved_team;
    const checkout = path.join(profileDir, 'checkouts', 'member');
    const worktree = { path: checkout, baseRepo: path.join(profileDir, 'project'), branch: 'cindy/member', sourceBranch: 'release' };
    sessions.set(worker.sessionId, { ...workerRow, workingDir: checkout, worktreePath: checkout });
    const before = await fs.readFile(profileFile, 'utf8');
    const apply = vi.spyOn(service()!, 'apply');
    const changed = vi.fn();
    const unsubscribe = subscribeOrcaTeamFavorites(owner, changed);
    try {
      await waitFor(() => expect(listOrcaTeamFavorites(owner)).toHaveLength(1));
      changed.mockClear();
      const args = { saved_team_id, expected_revision: revision, use_current_team: true };
      expect(await call('save_team', args)).toMatchObject({ ok: false, errorCode: 'MEMBER_CONFIG_UNAVAILABLE' });
      for (const missing of [{ path: undefined }, { baseRepo: undefined }, { sourceBranch: '' }, { sourceBranch: 'cindy/lead' },
        { sourceBranch: 'refs/heads/cindy/member' }]) {
        worktrees.set(worker.sessionId, { ...worktree, ...missing });
        expect(await call('save_team', args)).toMatchObject({ ok: false, errorCode: 'MEMBER_CONFIG_UNAVAILABLE' });
      }
      expect(apply).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(await fs.readFile(profileFile, 'utf8')).toBe(before);
    } finally {
      unsubscribe();
      apply.mockRestore();
    }
  }));

it('restores an independently allocated dialogue in the UI without saving its runtime directory', () =>
  withFixture(async ({ call, worker, workerRow, sessions, profileDir, profileFile }) => {
    worker.worktreeBranch = null;
    const runtimeDir = path.join(profileDir, 'dialogues', '2026-12-01', worker.sessionId);
    worker.session.workingDir = runtimeDir;
    sessions.set(worker.sessionId, { ...workerRow, workingDir: runtimeDir, workspaceKind: 'dialogue' });
    const unsubscribe = subscribeOrcaTeamFavorites(owner, () => {});
    try {
      const saved = await call('save_team', { name: 'Dialogue', use_current_team: true });
      expect(saved).toMatchObject({ ok: true, saved_team: { members: [{ worker_dialogue: true }] } });
      expect(saved.saved_team).not.toHaveProperty('members.0.working_dir');
      await waitFor(() => expect(listOrcaTeamFavorites(owner)).toHaveLength(1));
      const snapshot = listOrcaTeamFavorites(owner)[0]!.members[0]!;
      expect(restoreWorkerTeamFavoriteMember(snapshot).project.target).toEqual({ dialogue: true });
      const before = await fs.readFile(profileFile, 'utf8');
      sessions.set(worker.sessionId, {
        ...workerRow, workingDir: path.join(profileDir, 'unknown-dialogues', '2026-12-01', worker.sessionId), workspaceKind: 'dialogue',
      });
      expect(await call('save_team', {
        saved_team_id: saved.saved_team.saved_team_id, expected_revision: saved.saved_team.revision, use_current_team: true,
      })).toMatchObject({ ok: false, errorCode: 'MEMBER_CONFIG_UNAVAILABLE' });
      expect(await fs.readFile(profileFile, 'utf8')).toBe(before);
    } finally {
      unsubscribe();
    }
  }));

it('starts a team from one saved member and adds twenty in order without dispatching', () =>
  withFixture(async ({ call, lifecycle, team, worker }) => {
    lifecycle.startTeam.mockImplementation(async ({ savedTeam }) => {
      savedTeam?.assertCurrent();
      team.active = worker.teamId;
      return { ok: true, teamId: team.active, workerPermissionMode: 'auto' };
    });
    let inFlight = 0;
    lifecycle.createWorker.mockImplementation(async ({ label, initialTask, savedTeam }) => {
      savedTeam?.assertCurrent();
      expect(team.active).toBe(worker.teamId);
      expect(savedTeam?.teamId).toBe(worker.teamId);
      expect(initialTask).toBeUndefined();
      expect(++inFlight).toBe(1);
      await Promise.resolve();
      inFlight -= 1;
      return { ok: true, workerId: label, workerSessionId: label };
    });
    const saved = await call('save_team', { name: 'One', members: [toolMember] });
    const id = saved.saved_team.saved_team_id;
    expect(await call('create_workers', { saved_team_id: id })).toMatchObject({
      ok: false, errorCode: 'NOT_FOUND',
    });
    expect(await call('start_team', { saved_team_id: id, expected_revision: saved.saved_team.revision + 1 }))
      .toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(await call('start_team', { saved_team_id: 'does-not-exist' }))
      .toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(lifecycle.startTeam).not.toHaveBeenCalled();
    expect(await call('start_team', { saved_team_id: id, expected_revision: saved.saved_team.revision })).toMatchObject({
      ok: true, team_id: worker.teamId, success_count: 1,
      results: [{ initial_task_state: 'none', status: 'created', role: 'reviewer' }],
    });
    expect(await call('start_team', { saved_team_id: id, worker_permission_mode: 'auto' })).toMatchObject({
      ok: false, errorCode: 'ALREADY_ENABLED', data: { hint: expect.stringContaining('create_workers') },
    });
    expect(lifecycle.startTeam).toHaveBeenCalledOnce();

    const members = Array.from({ length: 20 }, (_, i) => ({ ...toolMember, role: `role-${i + 1}` }));
    const twenty = await call('save_team', { name: 'Twenty', members });
    const args = { saved_team_id: twenty.saved_team.saved_team_id, expected_revision: twenty.saved_team.revision };
    expect(await call('create_workers', { ...args, workers: [{ role: 'one', label: 'one' }, { role: 'two', label: 'two' }] }))
      .toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(await call('create_workers', args)).toMatchObject({
      ok: true, request_count: 20, success_count: 20, failure_count: 0,
      results: members.map(({ role }) => ({ role, status: 'created', initial_task_state: 'none' })),
    });
    expect(lifecycle.createWorker.mock.calls.slice(1).map(([params]) => params.role)).toEqual(members.map(({ role }) => role));
    expect(lifecycle.sendToWorker).not.toHaveBeenCalled();
  }));

it('uses the model group for a saved member regardless of its previous Agent device', () =>
  withFixture(async ({ call, lifecycle, team, worker, authorizeCall }) => {
    team.active = worker.teamId;
    worker.session.agentDeviceId = 'previous-model-device';
    const saved = await call('save_team', { name: 'Model group', use_current_team: true });
    expect(saved).toMatchObject({ ok: true, saved_team: { members: [
      { model_group: 'review', agent_device_id: 'previous-model-device' },
    ] } });
    authorizeCall.mockClear();
    lifecycle.createWorker.mockResolvedValue({ ok: true, workerId: 'new-worker', workerSessionId: 'new-session' });

    expect(await call('create_workers', { saved_team_id: saved.saved_team.saved_team_id })).toMatchObject({
      ok: true, success_count: 1, failure_count: 0, results: [{ role: 'reviewer', status: 'created' }],
    });
    expect(authorizeCall.mock.calls[0]?.[0].args).toMatchObject({ workers: [{ model_group: 'review' }] });
    expect(authorizeCall.mock.calls[0]?.[0].args).not.toHaveProperty('workers.0.agent_device_id');
    expect(lifecycle.createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelGroup: 'review' }));
    expect(lifecycle.createWorker.mock.calls[0]?.[0]).not.toHaveProperty('agentDeviceId');
  }));

it('keeps created members and reports model, directory, and device failures separately', () =>
  withFixture(async ({ call, lifecycle, team, worker }) => {
    team.active = worker.teamId;
    const create = vi.fn<OrcaMcpDeps['createWorker']>(async params => {
      const failure = params.model === 'unavailable-model' ? 'PROVIDER_ROUTE_UNAVAILABLE'
        : params.workingDir === '/missing' ? 'INVALID_PARAMS'
        : params.executionDeviceId === 'revoked-device' ? 'DEVICE_LINK_ACCESS_REVOKED' : undefined;
      expect(params.initialTask).toBeUndefined();
      return failure ? { ok: false as const, errorCode: failure, message: `host rejected ${params.role}` }
        : { ok: true as const, workerId: params.label, workerSessionId: params.label };
    });
    lifecycle.createWorker.mockImplementation(create);
    const members = [
      { ...toolMember, role: 'first' },
      { ...toolMember, role: 'model', model: 'unavailable-model' },
      { ...toolMember, role: 'directory', working_dir: '/missing' },
      { ...toolMember, role: 'device', execution_device_id: 'revoked-device' },
      { ...toolMember, role: 'last', worker_dialogue: true },
    ];
    const saved = await call('save_team', { name: 'Mixed', members });
    expect(await call('create_workers', { saved_team_id: saved.saved_team.saved_team_id })).toMatchObject({
      ok: true, success_count: 2, failure_count: 3,
      results: [
        { role: 'first', status: 'created' },
        { role: 'model', error_code: 'PROVIDER_ROUTE_UNAVAILABLE' },
        { role: 'directory', error_code: 'INVALID_PARAMS' },
        { role: 'device', error_code: 'DEVICE_LINK_ACCESS_REVOKED' },
        { role: 'last', status: 'created', initial_task_state: 'none' },
      ],
    });
    expect(create.mock.calls.map(([params]) => params.role)).toEqual(['first', 'model', 'directory', 'device', 'last']);
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ savedTeam: expect.objectContaining({ workerDialogue: true }) }));
    expect(lifecycle.archiveWorker).not.toHaveBeenCalled();
  }));

it('preserves explicit batch and start responses when no template is requested', () =>
  withFixture(async ({ call, lifecycle }) => {
    lifecycle.startTeam.mockResolvedValue({ ok: true, teamId: 'old-team', workerPermissionMode: 'auto' });
    lifecycle.createWorker.mockImplementation(async ({ label }) => ({ ok: true, workerId: label, workerSessionId: label }));
    expect(await call('start_team', { worker_permission_mode: 'auto' })).toEqual({
      ok: true, team_id: 'old-team', worker_permission_mode: 'auto', reused: false,
    });
    expect(lifecycle.startTeam).toHaveBeenCalledWith({ leadSessionId: 'lead', workerPermissionMode: 'auto' });
    const workers = [{ role: 'one', label: 'one' }, { role: 'two', label: 'two' }];
    const explicit = await call('create_workers', { workers });
    expect(explicit).toMatchObject({ ok: true, request_count: 2, success_count: 2 });
    expect(explicit).not.toHaveProperty('team_id');
    expect(lifecycle.createWorker.mock.calls.every(([params]) => !Object.hasOwn(params, 'savedTeam'))).toBe(true);
  }));

it('shows the complete expanded snapshot before authorizing template creation and keeps it for Full access', () =>
  withFixture(async ({ call, team, worker, lifecycle, authorizeCall, readConfirmation, approve }) => {
    team.active = worker.teamId;
    const members = Array.from({ length: 20 }, (_, i) => ({
      ...toolMember, role: `member-${i + 1}`,
      ...(i === 18 ? { working_dir: '/local/project', worktree: { source_branch: 'review-base' } } : {}),
      ...(i === 19 ? { working_dir: '/remote/project', execution_device_id: 'remote-20', worker_permission_mode: 'bypassPermissions' } : {}),
    }));
    const saved = await call('save_team', { name: 'Complete', members });
    authorizeCall.mockClear();
    lifecycle.createWorker.mockImplementation(async params => ({
      ok: true, workerId: params.label, workerSessionId: params.label,
    }));
    const pending = call('create_workers', { saved_team_id: saved.saved_team.saved_team_id });
    const extra = await readConfirmation();
    expect(lifecycle.createWorker).not.toHaveBeenCalled();
    const expanded = authorizeCall.mock.calls[0]![0].args as Record<string, unknown>;
    expect(expanded).toMatchObject({ saved_team_id: saved.saved_team.saved_team_id, expected_revision: saved.saved_team.revision });
    expect(expanded.workers).toHaveLength(20);
    const prompt = formatToolInput('mcp__cindy_orca__create_workers', expanded);
    expect(prompt).toContain('/remote/project');
    expect(prompt).toContain('remote-20');
    expect(prompt).toContain('review-base');
    expect(formatToolInput(extra.toolName, extra.input)).toContain('/remote/project');
    expect(extra.input).toMatchObject({ workers: [{ execution_device_id: 'remote-20', worker_permission_mode: 'bypassPermissions' }] });
    expect(approve(extra.requestId)).toBe(true);
    expect(await pending).toMatchObject({ ok: true, success_count: 20 });
    expect(lifecycle.createWorker.mock.calls[18]![0]).toMatchObject({
      workingDir: '/local/project', worktree: { sourceBranch: 'review-base' },
    });
    expect(lifecycle.createWorker.mock.lastCall![0]).toMatchObject({ workingDir: '/remote/project', executionDeviceId: 'remote-20' });
  }));

it.each(['start_team', 'create_workers'])('rejects a changed revision after %s authorization without creating anything', tool =>
  withFixture(async ({ call, team, worker, lifecycle, authorizeCall, service }) => {
    if (tool === 'create_workers') team.active = worker.teamId;
    const saved = await call('save_team', { name: 'Review', members: [toolMember] });
    const { saved_team_id, revision } = saved.saved_team;
    authorizeCall.mockImplementationOnce(async ({ args }) => {
      expect(args).toMatchObject({ expected_revision: revision, workers: [{ role: 'reviewer' }] });
      expect(await service()!.apply({ kind: 'rename', id: saved_team_id, expectedRevision: revision, name: 'New title' }))
        .toMatchObject({ ok: true });
      return { ok: true };
    });
    expect(await call(tool, { saved_team_id, expected_revision: revision })).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(lifecycle.startTeam).not.toHaveBeenCalled();
    expect(lifecycle.createWorker).not.toHaveBeenCalled();
  }));

it.each(['start_team', 'create_workers'])('returns the original %s batch on MCP request redelivery', tool =>
  withFixture(async ({ call, team, worker, lifecycle, service, clientTransport, serverTransport }) => {
    if (tool === 'create_workers') team.active = worker.teamId;
    lifecycle.startTeam.mockImplementation(async () => {
      team.active = worker.teamId;
      return { ok: true, teamId: worker.teamId, workerPermissionMode: 'auto' };
    });
    lifecycle.createWorker.mockImplementation(async ({ label }) => ({ ok: true, workerId: label, workerSessionId: label }));
    const saved = await call('save_team', { name: 'Review', members: [toolMember] });
    const args = { saved_team_id: saved.saved_team.saved_team_id };
    const outgoing = vi.spyOn(clientTransport, 'send');
    const first = await call(tool, args);
    expect(first).toMatchObject({ ok: true, batch_id: expect.any(String), success_count: 1 });
    const [request] = outgoing.mock.lastCall!;
    expect(request).toMatchObject({ method: 'tools/call' });
    const responses = vi.spyOn(serverTransport, 'send');
    const get = vi.spyOn(service()!, 'get');
    await clientTransport.send(request);
    await waitFor(() => expect(responses.mock.calls.length).toBeGreaterThan(0));
    const [replayed] = responses.mock.calls[0]!;
    expect(replayed).toMatchObject({ result: { content: [{ text: JSON.stringify(first) }] } });
    expect(lifecycle.createWorker).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
    expect(lifecycle.startTeam).toHaveBeenCalledTimes(tool === 'start_team' ? 1 : 0);
    const newRequest = await call('create_workers', args);
    expect(newRequest.batch_id).not.toBe(first.batch_id);
    expect(lifecycle.createWorker).toHaveBeenCalledTimes(2);
  }));

it.each(['start_team', 'create_workers'])('lists a fast, partial-failure %s batch and can wait for its receipt', tool =>
  withFixture(async ({ call, team, worker, lifecycle }) => {
    if (tool === 'create_workers') team.active = worker.teamId;
    lifecycle.startTeam.mockImplementation(async () => {
      team.active = worker.teamId;
      return { ok: true, teamId: worker.teamId, workerPermissionMode: 'auto' };
    });
    lifecycle.createWorker.mockResolvedValueOnce({ ok: true, workerId: 'one', workerSessionId: 'one-session' })
      .mockResolvedValueOnce({ ok: false, errorCode: 'INVALID_PARAMS', message: 'Directory unavailable' });
    const saved = await call('save_team', { name: 'Review', members: [toolMember, { ...toolMember, role: 'tester' }] });
    const batch = await call(tool, { saved_team_id: saved.saved_team.saved_team_id });
    expect(batch).toMatchObject({ ok: true, status: 'completed', batch_id: expect.any(String), success_count: 1, failure_count: 1 });
    expect(await call('list_workers', { wait_for_batch: batch.batch_id })).toMatchObject({
      ok: true, creation_batches: [{ batch_id: batch.batch_id, status: 'completed', success_count: 1, failure_count: 1 }],
    });
  }));

it('marks the remaining members skipped when the bound team changes between creations', () =>
  withFixture(async ({ call, team, worker, lifecycle, readConfirmation, approve, broadcast }) => {
    team.active = worker.teamId;
    lifecycle.createWorker.mockImplementation(async params => {
      team.active = 'replacement-team';
      return { ok: true, workerId: params.label, workerSessionId: params.label };
    });
    const saved = await call('save_team', {
      name: 'Review', members: ['first', 'second', 'third'].map(role => ({ ...toolMember, role, worker_permission_mode: 'bypassPermissions' })),
    });
    const pending = call('create_workers', { saved_team_id: saved.saved_team.saved_team_id });
    expect(approve((await readConfirmation()).requestId)).toBe(true);
    expect(await pending).toMatchObject({
      ok: true, success_count: 1, skipped_count: 2, attempted_count: 1, stop_reason: 'TEAM_ENDED_SKIPPED',
      results: [{ role: 'first', status: 'created' }, { role: 'second', status: 'skipped', error_code: 'TEAM_ENDED_SKIPPED' },
        { role: 'third', status: 'skipped', error_code: 'TEAM_ENDED_SKIPPED' }],
    });
    expect(broadcast.mock.calls.filter(([channel]) => channel === MAKER_PUSH.INTERACTION_REQUEST)).toHaveLength(1);
    expect(lifecycle.createWorker).toHaveBeenCalledOnce();
  }));

it.each(['start_team', 'create_workers'])('checks the revision after the entire mixed-permission %s batch is approved', tool =>
  withFixture(async ({ call, team, worker, lifecycle, service, readConfirmation, approve, broadcast }) => {
    if (tool === 'create_workers') team.active = worker.teamId;
    const saved = await call('save_team', { name: 'Review', members: [
      { ...toolMember, role: 'auto', worker_permission_mode: 'auto' },
      { ...toolMember, role: 'remote', worker_permission_mode: 'bypassPermissions', working_dir: '/remote/project', execution_device_id: 'remote-id' },
      { ...toolMember, role: 'local', worker_permission_mode: 'bypassPermissions', working_dir: '/local/project', worktree: { source_branch: 'main' } },
    ] });
    const { saved_team_id, revision } = saved.saved_team;
    const pending = call(tool, { saved_team_id, ...(tool === 'start_team' ? { worker_permission_mode: 'bypassPermissions' } : {}) });
    const extra = await readConfirmation();
    expect(extra.input).toMatchObject({ saved_team_id, expected_revision: revision, workers: [
      { role: 'remote', working_dir: '/remote/project', execution_device_id: 'remote-id' },
      { role: 'local', working_dir: '/local/project', new_worktree: { source_branch: 'main' } },
    ] });
    expect(lifecycle.startTeam).not.toHaveBeenCalled();
    expect(lifecycle.createWorker).not.toHaveBeenCalled();
    expect(await service()!.apply({ kind: 'rename', id: saved_team_id, expectedRevision: revision, name: 'Updated' }))
      .toMatchObject({ ok: true });
    expect(approve(extra.requestId)).toBe(true);
    expect(await pending).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(lifecycle.startTeam).not.toHaveBeenCalled();
    expect(lifecycle.createWorker).not.toHaveBeenCalled();
    expect(broadcast.mock.calls.filter(([channel]) => channel === MAKER_PUSH.INTERACTION_REQUEST)).toHaveLength(1);
  }));

it('does not start a team or create any member when the mixed-permission batch is denied', () =>
  withFixture(async ({ call, lifecycle, readConfirmation, confirm }) => {
    const saved = await call('save_team', { name: 'Review', members: [
      { ...toolMember, role: 'auto', worker_permission_mode: 'auto' },
      { ...toolMember, role: 'full', worker_permission_mode: 'bypassPermissions' },
    ] });
    const pending = call('start_team', { saved_team_id: saved.saved_team.saved_team_id });
    expect(confirm.resolve((await readConfirmation()).requestId, { kind: 'permission', behavior: 'deny' })).toBe(true);
    expect(await pending).toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
    expect(lifecycle.startTeam).not.toHaveBeenCalled();
    expect(lifecycle.createWorker).not.toHaveBeenCalled();
  }));

it('does not start a team or create any member when the mixed-permission confirmation times out', () =>
  withFixture(async ({ call, lifecycle, confirm }) => {
    const saved = await call('save_team', { name: 'Review', members: [
      { ...toolMember, role: 'auto', worker_permission_mode: 'auto' },
      { ...toolMember, role: 'full', worker_permission_mode: 'bypassPermissions' },
    ] });
    expect(await call('start_team', { saved_team_id: saved.saved_team.saved_team_id }))
      .toMatchObject({ ok: false, errorCode: 'CONFIRM_TIMEOUT' });
    expect(confirm.pendingSnapshots('lead')).toEqual([]);
    expect(lifecycle.startTeam).not.toHaveBeenCalled();
    expect(lifecycle.createWorker).not.toHaveBeenCalled();
  }, true, 20));

it('confirms both an explicit Full access member and one inheriting the new team default before it starts', () =>
  withFixture(async ({ call, worker, team, lifecycle, readConfirmation, approve, confirm, broadcast }) => {
    lifecycle.startTeam.mockImplementation(async params => {
      expect(params.workerPermissionMode).toBe('bypassPermissions');
      expect(params.savedTeam?.confirmedUpgrade).toBe(true);
      team.active = worker.teamId;
      return { ok: true, teamId: worker.teamId, workerPermissionMode: 'bypassPermissions' };
    });
    lifecycle.createWorker.mockImplementation(async params => ({ ok: true, workerId: params.label, workerSessionId: params.label }));
    const saved = await call('save_team', { name: 'Review', members: [
      { ...toolMember, role: 'explicit', worker_permission_mode: 'bypassPermissions', working_dir: '/local/project',
        worktree: { source_branch: 'main' } },
      { ...toolMember, role: 'inherited', follows_worker_permission_default: true, working_dir: '/remote/project',
        execution_device_id: 'remote-device' },
    ] });
    const args = { saved_team_id: saved.saved_team.saved_team_id, worker_permission_mode: 'bypassPermissions' };
    const preview = { worker_permission_mode: 'bypassPermissions', workers: [
      { role: 'explicit', worker_permission_mode: 'bypassPermissions', working_dir: '/local/project', new_worktree: { source_branch: 'main' } },
      { role: 'inherited', worker_permission_mode: 'bypassPermissions', working_dir: '/remote/project', execution_device_id: 'remote-device' },
    ] };
    const first = call('start_team', args);
    const declined = await readConfirmation();
    expect(declined.input).toMatchObject(preview);
    expect(confirm.resolve(declined.requestId, { kind: 'permission', behavior: 'deny' })).toBe(true);
    expect(await first).toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
    expect(team.active).toBeUndefined();
    expect(lifecycle.startTeam).not.toHaveBeenCalled();
    expect(lifecycle.createWorker).not.toHaveBeenCalled();

    broadcast.mockClear();
    const second = call('start_team', args);
    const accepted = await readConfirmation();
    expect(accepted.input).toMatchObject(preview);
    expect(approve(accepted.requestId)).toBe(true);
    expect(await second).toMatchObject({ ok: true, success_count: 2 });
    expect(lifecycle.startTeam).toHaveBeenCalledOnce();
    expect(lifecycle.createWorker.mock.calls.map(([params]) => [params.role, params.savedTeam?.permissionMode]))
      .toEqual([['explicit', 'bypassPermissions'], ['inherited', 'bypassPermissions']]);
    expect(broadcast.mock.calls.filter(([channel]) => channel === MAKER_PUSH.INTERACTION_REQUEST)).toHaveLength(1);
  }));

it('does not upgrade an inherited Auto member when the preference changes during confirmation', () =>
  withFixture(async ({ call, worker, team, lifecycle, readConfirmation, approve, permissions }) => {
    team.active = worker.teamId;
    lifecycle.createWorker.mockImplementation(async params => ({ ok: true, workerId: params.label, workerSessionId: params.label }));
    const saved = await call('save_team', { name: 'Review', members: [
      { ...toolMember, role: 'explicit', worker_permission_mode: 'bypassPermissions' },
      { ...toolMember, role: 'inherited', follows_worker_permission_default: true },
    ] });
    const pending = call('create_workers', { saved_team_id: saved.saved_team.saved_team_id });
    const extra = await readConfirmation();
    expect(extra.input).toMatchObject({ workers: [{ role: 'explicit', worker_permission_mode: 'bypassPermissions' }] });
    permissions.preference = 'bypassPermissions';
    expect(approve(extra.requestId)).toBe(true);
    expect(await pending).toMatchObject({ ok: true, success_count: 2 });
    expect(lifecycle.createWorker.mock.calls.map(([params]) => [params.role, params.savedTeam?.permissionMode]))
      .toEqual([['explicit', 'bypassPermissions'], ['inherited', 'auto']]);
  }));

it('does not ask again when every added member follows an existing Full access team default', () =>
  withFixture(async ({ call, worker, team, lifecycle, broadcast, permissions }) => {
    team.active = worker.teamId;
    permissions.team = 'bypassPermissions';
    permissions.preference = 'bypassPermissions';
    lifecycle.createWorker.mockImplementation(async params => ({ ok: true, workerId: params.label, workerSessionId: params.label }));
    const saved = await call('save_team', { name: 'Review', members: [
      { ...toolMember, follows_worker_permission_default: true },
    ] });
    expect(await call('create_workers', { saved_team_id: saved.saved_team.saved_team_id }))
      .toMatchObject({ ok: true, success_count: 1 });
    expect(broadcast).not.toHaveBeenCalled();
    expect(lifecycle.createWorker).toHaveBeenCalledWith(expect.objectContaining({
      savedTeam: expect.objectContaining({ permissionMode: 'bypassPermissions' }),
    }));
  }, true, 20));

it('does not ask again to start a team using the saved Full access preference and inherited members', () =>
  withFixture(async ({ call, worker, team, lifecycle, broadcast, permissions }) => {
    permissions.preference = 'bypassPermissions';
    lifecycle.startTeam.mockImplementation(async params => {
      expect(params.workerPermissionMode).toBeUndefined();
      expect(params.savedTeam?.confirmedUpgrade).toBe(false);
      team.active = worker.teamId;
      return { ok: true, teamId: worker.teamId, workerPermissionMode: 'bypassPermissions' };
    });
    lifecycle.createWorker.mockImplementation(async params => ({ ok: true, workerId: params.label, workerSessionId: params.label }));
    const saved = await call('save_team', { name: 'Review', members: [
      { ...toolMember, follows_worker_permission_default: true },
    ] });
    expect(await call('start_team', { saved_team_id: saved.saved_team.saved_team_id }))
      .toMatchObject({ ok: true, success_count: 1 });
    expect(broadcast).not.toHaveBeenCalled();
    expect(lifecycle.createWorker).toHaveBeenCalledWith(expect.objectContaining({
      savedTeam: expect.objectContaining({ permissionMode: 'bypassPermissions' }),
    }));
  }, true, 20));

it('asks when the new team default is raised to Full access even with only inherited members', () =>
  withFixture(async ({ call, worker, team, lifecycle, readConfirmation, approve }) => {
    lifecycle.startTeam.mockImplementation(async () => {
      team.active = worker.teamId;
      return { ok: true, teamId: worker.teamId, workerPermissionMode: 'bypassPermissions' };
    });
    lifecycle.createWorker.mockImplementation(async params => ({ ok: true, workerId: params.label, workerSessionId: params.label }));
    const saved = await call('save_team', { name: 'Review', members: [
      { ...toolMember, follows_worker_permission_default: true, working_dir: '/remote/project', execution_device_id: 'remote-device' },
    ] });
    const pending = call('start_team', { saved_team_id: saved.saved_team.saved_team_id, worker_permission_mode: 'bypassPermissions' });
    const extra = await readConfirmation();
    expect(extra.input).toMatchObject({ workers: [{
      role: toolMember.role, worker_permission_mode: 'bypassPermissions', working_dir: '/remote/project', execution_device_id: 'remote-device',
    }] });
    expect(lifecycle.startTeam).not.toHaveBeenCalled();
    expect(lifecycle.createWorker).not.toHaveBeenCalled();
    expect(approve(extra.requestId)).toBe(true);
    expect(await pending).toMatchObject({ ok: true, success_count: 1 });
  }));

it('keeps both explicit and inherited effective modes when the active team default changes during confirmation', () =>
  withFixture(async ({ call, worker, team, lifecycle, readConfirmation, approve, permissions }) => {
    team.active = worker.teamId;
    permissions.team = 'bypassPermissions';
    lifecycle.createWorker.mockImplementation(async params => ({ ok: true, workerId: params.label, workerSessionId: params.label }));
    const saved = await call('save_team', { name: 'Review', members: [
      { ...toolMember, role: 'auto', worker_permission_mode: 'auto' },
      { ...toolMember, role: 'explicit', worker_permission_mode: 'bypassPermissions' },
      { ...toolMember, role: 'inherited', follows_worker_permission_default: true },
    ] });
    const pending = call('create_workers', { saved_team_id: saved.saved_team.saved_team_id });
    const extra = await readConfirmation();
    expect(extra.input).toMatchObject({ workers: [
      { role: 'explicit', worker_permission_mode: 'bypassPermissions' },
      { role: 'inherited', worker_permission_mode: 'bypassPermissions' },
    ] });
    permissions.team = 'auto';
    expect(approve(extra.requestId)).toBe(true);
    expect(await pending).toMatchObject({ ok: true, success_count: 3 });
    expect(lifecycle.createWorker.mock.calls.map(([params]) => [params.role, params.savedTeam?.permissionMode]))
      .toEqual([['auto', 'auto'], ['explicit', 'bypassPermissions'], ['inherited', 'bypassPermissions']]);
  }));

it('dismisses the ending team confirmation, settles the old batch, and lets the next team open a new card', () =>
  withFixture(async ({ call, team, worker, lifecycle, readConfirmation, approve, broadcast, endTeam }) => {
    team.active = worker.teamId;
    lifecycle.createWorker.mockImplementation(async params => ({ ok: true, workerId: params.label, workerSessionId: params.label }));
    const saved = await call('save_team', { name: 'Review', members: [
      { ...toolMember, role: 'auto', worker_permission_mode: 'auto' },
      { ...toolMember, role: 'full', worker_permission_mode: 'bypassPermissions' },
    ] });
    const args = { saved_team_id: saved.saved_team.saved_team_id };
    const pending = call('create_workers', args);
    const old = await readConfirmation();
    await endTeam('lead');
    expect(broadcast).toHaveBeenCalledWith(MAKER_PUSH.INTERACTION_DISMISSED, expect.objectContaining({ requestId: old.requestId }));
    expect(approve(old.requestId)).toBe(false);

    team.active = 'replacement-team';
    const next = call('create_workers', args);
    const fresh = await readConfirmation();
    expect(fresh.requestId).not.toBe(old.requestId);
    expect(await pending).toMatchObject({
      ok: true, status: 'completed', batch_id: expect.any(String), skipped_count: 2, attempted_count: 0,
      stop_reason: 'TEAM_ENDED_SKIPPED',
      results: [{ role: 'auto', error_code: 'TEAM_ENDED_SKIPPED' }, { role: 'full', error_code: 'TEAM_ENDED_SKIPPED' }],
    });
    expect(lifecycle.createWorker).not.toHaveBeenCalled();
    expect(approve(fresh.requestId)).toBe(true);
    expect(await next).toMatchObject({ ok: true, success_count: 2 });
    expect(lifecycle.createWorker.mock.calls.map(([params]) => params.savedTeam?.teamId))
      .toEqual(['replacement-team', 'replacement-team']);
  }));

it('reports cancelling a template read without referring to deletion', () =>
  withFixture(async ({ caller, service }) => {
    const controller = new AbortController();
    controller.abort();
    const port = createOrcaSavedTeamsToolPort({
      service, readWorkers: async () => [], readWorkerPlacement: async () => undefined, confirmDelete: async () => false,
      admit: async () => ({ assertCurrent() {}, groupAccess: null }),
    });
    expect(await port({ sessionId: caller.sessionId, agentKind: 'codex', workingDir: '/tmp' },
      { kind: 'use', id: 'template' }, controller.signal)).toEqual({
      ok: false, errorCode: 'USER_CANCELLED', message: '已取消读取常用团队。',
    });
  }));

it('uses projected modelIdentity fields instead of stale session columns when saving a local worker', () =>
  withFixture(async ({ call, worker, readWorkers, sessions, workerRow }) => {
    const switched: OrcaWorkerRecord = {
      ...worker,
      id: 'switched-worker',
      role: 'implementer',
      sessionId: 'switched-session',
      session: {
        ...worker.session,
        id: 'switched-session',
        agentKind: 'codex',
        model: 'gpt-5.4',
        effort: 'xhigh',
        providerId: 'anthropic',
        modelGroupRouteName: 'coding',
        agentDeviceId: null,
      },
      modelIdentity: {
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        effort: 'low',
        providerId: 'anthropic',
        modelGroupRouteName: 'coding',
      },
    };
    const clearedEffort: OrcaWorkerRecord = {
      ...worker,
      id: 'cleared-worker',
      role: 'reviewer',
      sessionId: 'cleared-session',
      session: {
        ...worker.session,
        id: 'cleared-session',
        agentKind: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        providerId: 'openai',
      },
      modelIdentity: {
        agentKind: 'pi',
        model: 'pi-fast',
        effort: null,
        providerId: 'openai',
      },
    };
    sessions.set(switched.sessionId, workerRow);
    sessions.set(clearedEffort.sessionId, workerRow);
    readWorkers.mockResolvedValue([switched, clearedEffort]);

    const saved = await call('save_team', { name: 'Effective', use_current_team: true });
    expect(saved).toMatchObject({
      ok: true,
      saved_team: {
        members: [
          {
            role: 'implementer',
            agent: 'claude-code',
            model: 'claude-sonnet-4-5',
            provider_id: 'anthropic',
            effort: 'low',
            model_group: 'coding',
            follows_worker_permission_default: true,
          },
          {
            role: 'reviewer',
            agent: 'pi',
            model: 'pi-fast',
            provider_id: 'openai',
            follows_worker_permission_default: true,
          },
        ],
      },
    });
    expect(saved.saved_team).not.toHaveProperty('members.0.agent_device_id');
    expect(saved.saved_team).not.toHaveProperty('members.1.effort');
  }));
