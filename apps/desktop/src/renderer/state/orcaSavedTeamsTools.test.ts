// @vitest-environment jsdom
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOrcaMcpServer, type OrcaMcpDeps } from '@cindy/mcps';
import { waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { dataOwnerStorageKey, ownerScopedPath } from '../../main/dataOwnerPath';
import type { OrcaWorkerRecord } from '../../main/localDb/orcaTeamStore';
import { createOrcaSavedTeamsIpc } from '../../main/maker-ipc/orcaSavedTeamsIpcCore';
import { createOrcaSavedTeamsJsonService } from '../../main/maker-ipc/orcaSavedTeamsJsonCore';
import { admitOrcaSavedTeamsTask, createOrcaSavedTeamsToolPort } from '../../main/maker-ipc/orcaSavedTeamsTools';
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
  const caller = { sessionId: 'lead', role: 'lead' as 'lead' | 'worker', accountInput: true };
  const worker: OrcaWorkerRecord = {
    id: 'worker', teamId: 'running-team', leadSessionId: 'lead', sessionId: 'worker-session',
    status: 'running', label: 'review', worktreeBranch: 'generated-checkout', role: 'reviewer', focused: false,
    idleSince: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    session: {
      id: 'worker-session', title: 'Review', agentKind: 'codex', workingDir: '/generated-checkout',
      model: 'live-model', effort: 'high', permissionMode: 'bypassPermissions', fastMode: true,
      providerId: 'provider', modelGroupRouteName: 'review',
    },
  };
  const readWorkers = vi.fn(async () => [worker]);
  const confirmDelete = vi.fn(async (_id: string, _target: { id: string; name: string; revision: number }) => true);
  const readTask = vi.fn(async () => ({
    status: 'active', orcaRole: caller.role, title: null, userSendAt: null,
    workingDir: null, workspaceKind: null, providerId: null,
  }));
  const lifecycle = { startTeam: vi.fn(), createWorker: vi.fn(), endTeam: vi.fn(), sendToWorker: vi.fn(), archiveWorker: vi.fn() };
  const server = createOrcaMcpServer({
    ...lifecycle,
    isSavedTeamsSupported: () => supported,
    savedTeams: createOrcaSavedTeamsToolPort({
      service, readWorkers, confirmDelete,
      admit: () => admitOrcaSavedTeamsTask({
        isAccountInputCurrent: () => caller.accountInput,
        readTask,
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
    caller, worker, service, readTask, confirmDelete, readWorkers, lifecycle,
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
    expect(save.saved_team).not.toHaveProperty('members.0.working_dir');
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
    expect(confirmDelete).toHaveBeenLastCalledWith('lead', expect.objectContaining({ id: saved_team_id, name: 'Live', revision }));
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
      expect(await call('list_saved_teams')).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(await call('save_team', { name: 'Review', use_current_team: true }))
        .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(await call('delete_saved_team', { saved_team_id: 'some-id', expected_revision: 1 }))
        .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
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
