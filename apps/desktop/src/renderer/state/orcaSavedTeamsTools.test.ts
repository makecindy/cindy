// @vitest-environment jsdom
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { InteractionDecision, InteractionRequest, Session } from '@cindy/maker-core';
import { createOrcaMcpServer, type OrcaMcpDeps } from '@cindy/mcps';
import { waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { dataOwnerStorageKey, ownerScopedPath } from '../../main/dataOwnerPath';
import { restoreWorkerTeamFavoriteMember } from '../features/cc-agent/workerTeamFavoriteDraft';
import { createGroupToolAuthorityRegistry, GroupToolDenial } from '../../main/maker-ipc/botGroupToolAuthorizationCore';
import { installDesktopInteractionHandler } from '../../main/maker-ipc/interactionRouter';
import { createTaskActionConfirmation } from '../../main/maker-ipc/taskActionConfirmation';
import type { SessionRowSnapshot } from '../../main/localDb/sessionDispatchSnapshot';
import type { OrcaWorkerRecord } from '../../main/localDb/orcaTeamStore';
import { createOrcaSavedTeamsIpc } from '../../main/maker-ipc/orcaSavedTeamsIpcCore';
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
});

async function withFixture(run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>, supported = true) {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-saved-team-tools-'));
  try {
    const fixture = await setup(profileDir, supported);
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

async function setup(profileDir: string, supported: boolean) {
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
  const worktrees = new Map<string, { path: string; baseRepo: string; branch: string; sourceBranch: string }>();
  const readWorkerPlacement = createSavedTeamWorkerPlacementReader({
    readWorktree: id => worktrees.get(id) ?? null,
    readSession: async id => sessions.get(id) ?? null,
    dialogueRoots: () => [path.join(profileDir, 'dialogues')],
  });
  const readTask = vi.fn(async () => ({
    status: 'active', orcaRole: caller.role, title: null, userSendAt: null,
    workingDir: null, workspaceKind: null, providerId: null,
  }));
  const lifecycle = { startTeam: vi.fn(), createWorker: vi.fn(), endTeam: vi.fn(), sendToWorker: vi.fn(), archiveWorker: vi.fn() };
  const server = createOrcaMcpServer({
    ...lifecycle,
    isSavedTeamsSupported: () => supported,
    savedTeams: createOrcaSavedTeamsToolPort({
      service, readWorkers, readWorkerPlacement, confirmDelete,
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
      ok: boolean; errorCode?: string;
      saved_team: { saved_team_id: string; revision: number };
      saved_teams: Array<{ saved_team_id: string; revision: number }>;
    };
  };
  return {
    client, server, call, profileFile: ownerScopedPath(profileDir, owner, 'orca-saved-teams.json'),
    caller, worker, service, readTask, confirmDelete, readWorkers, lifecycle, groups, sessions, workerRow, worktrees, profileDir,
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

it('does not advertise the management tools when the host capability is off', () =>
  withFixture(async ({ client, service }) => {
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toContain('start_team');
    for (const name of toolNames) expect(tools.some(tool => tool.name === name)).toBe(false);
    expect(service).not.toHaveBeenCalled();
  }, false));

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

it('restores a hosted worktree using its original project and source ref, not the runtime checkout', () =>
  withFixture(async ({ call, worker, workerRow, worktrees, profileDir, sessions, profileFile }) => {
    const baseRepo = path.join(profileDir, 'project');
    const checkout = path.join(profileDir, 'checkouts', 'member');
    const sourceBranch = 'refs/heads/team-base';
    worker.worktreeBranch = 'cindy/generated-member';
    worktrees.set(worker.sessionId, { path: checkout, baseRepo, branch: worker.worktreeBranch, sourceBranch });
    sessions.set(worker.sessionId, { ...workerRow, workingDir: path.join(checkout, 'packages', 'worker') });
    const project = path.join(baseRepo, 'packages', 'worker');
    const unsubscribe = subscribeOrcaTeamFavorites(owner, () => {});
    try {
      const saved = await call('save_team', { name: 'Worktree', use_current_team: true });
      expect(saved).toMatchObject({ ok: true, saved_team: { members: [
        { working_dir: project, worktree: { source_branch: sourceBranch } },
      ] } });
      await waitFor(() => expect(listOrcaTeamFavorites(owner)).toHaveLength(1));
      const member = listOrcaTeamFavorites(owner)[0]!.members[0]!;
      expect(restoreWorkerTeamFavoriteMember(member).project).toEqual({
        target: { directory: project }, worktreeChecked: true, sourceBranch,
      });
      const file = await fs.readFile(profileFile, 'utf8');
      expect(file).not.toContain(checkout);
      expect(file).not.toContain(worker.worktreeBranch);
    } finally {
      unsubscribe();
    }
  }));

it('does not write or notify when a running worktree member has no reusable source', () =>
  withFixture(async ({ call, worker, workerRow, worktrees, profileDir, sessions, service, profileFile }) => {
    const saved = await call('save_team', { name: 'Keep this team', members: [toolMember] });
    expect(saved.ok).toBe(true);
    const { saved_team_id, revision } = saved.saved_team;
    const checkout = path.join(profileDir, 'checkouts', 'member');
    worker.worktreeBranch = 'cindy/generated-member';
    sessions.set(worker.sessionId, { ...workerRow, workingDir: checkout });
    const before = await fs.readFile(profileFile, 'utf8');
    const apply = vi.spyOn(service()!, 'apply');
    const changed = vi.fn();
    const unsubscribe = subscribeOrcaTeamFavorites(owner, changed);
    try {
      await waitFor(() => expect(listOrcaTeamFavorites(owner)).toHaveLength(1));
      changed.mockClear();
      const args = { saved_team_id, expected_revision: revision, use_current_team: true };
      expect(await call('save_team', args)).toMatchObject({ ok: false, errorCode: 'MEMBER_CONFIG_UNAVAILABLE' });
      worktrees.set(worker.sessionId, { path: checkout, baseRepo: path.join(profileDir, 'project'),
        branch: worker.worktreeBranch, sourceBranch: '' });
      expect(await call('save_team', args)).toMatchObject({ ok: false, errorCode: 'MEMBER_CONFIG_UNAVAILABLE' });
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
