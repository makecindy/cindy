// @vitest-environment jsdom
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OrcaSavedTeamsMutation, OrcaSavedTeamsOwner } from '@cindy/maker-shared/orca-saved-teams';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { dataOwnerStorageKey, ownerScopedPath } from '../../main/dataOwnerPath';
import { createOrcaSavedTeamsJsonService } from '../../main/maker-ipc/orcaSavedTeamsJsonCore';
import { createOrcaSavedTeamsIpc } from '../../main/maker-ipc/orcaSavedTeamsIpcCore';
import { createOrcaSavedTeamsService, emptyOrcaSavedTeamsSnapshot, type OrcaSavedTeamsRepository } from '../../main/maker-ipc/orcaSavedTeamsCore';
import {
  listOrcaTeamFavorites, readOrcaTeamFavoritesStatus, removeOrcaTeamFavorite, renameOrcaTeamFavorite,
  saveOrcaTeamFavorite, subscribeOrcaTeamFavorites, type OrcaTeamFavoriteMember,
} from './orcaTeamFavorites';

const owner = 'fixture-owner';
const scope = dataOwnerStorageKey(owner);
const key = 'cindy.orcaTeamFavorites:' + JSON.stringify(['v2', scope]);
const member = {
  role: 'reviewer', agent: 'codex', model: '', providerId: null, worktree: { sourceBranch: 'main' },
} satisfies OrcaTeamFavoriteMember;
const input = { name: 'Review team', members: [member] };
const legacy = { ...input, id: 'old', createdAt: 123 };

function fixture(canImport: boolean) {
  let snapshot = emptyOrcaSavedTeamsSnapshot();
  let tail = Promise.resolve();
  const repository: OrcaSavedTeamsRepository = {
    read: async () => snapshot,
    transact(mutate) {
      const run = tail.then(() => {
        const change = mutate(snapshot);
        if (change.next) snapshot = change.next;
        return change.result;
      });
      tail = run.then(() => undefined, () => undefined);
      return run;
    },
  };
  const service = createOrcaSavedTeamsService({ repository, current: () => true, canImport });
  const listeners = new Set<() => void>();
  const api = {
    get: vi.fn((_owner: OrcaSavedTeamsOwner) => service.get()),
    apply: vi.fn((_owner: OrcaSavedTeamsOwner, mutation: OrcaSavedTeamsMutation) => service.apply(mutation)),
    onChanged: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  vi.stubGlobal('electronAPI', { workerPrefsOwnerScopeKey: dataOwnerStorageKey, orcaSavedTeams: api });
  return { api, repository, service, invalidate: () => listeners.forEach(listener => listener()) };
}

beforeEach(() => {
  setDataOwnerGeneration(owner);
  window.localStorage.clear();
  vi.stubGlobal('navigator', { locks: { request: async (_key: string, run: () => unknown) => run() } });
});

afterEach(() => {
  setDataOwnerGeneration(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('imports the unchanged v1 localStorage data to disk once, preserving every ID, setting and order', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-saved-teams-import-'));
  try {
    const completeMember: OrcaTeamFavoriteMember = {
      role: 'designer', botId: 'buddy-example', agent: 'claude-code', model: 'test-model',
      modelGroup: 'test-group', effort: 'high', fast: 'ultrafast', providerId: 'test-provider',
      workerPermissionMode: 'bypassPermissions', executionDeviceId: 'fixture-mac',
      agentDeviceId: 'fixture-model-host', workingDir: '/fixture/sub',
      projectPath: '/fixture', worktree: { sourceBranch: 'review' }, workerDialogue: true,
    };
    const originals = [
      { ...legacy, id: 'b', createdAt: 20, members: [completeMember, member] },
      { ...legacy, id: 'a', createdAt: 200, members: [{ ...member, followsWorkerPermissionDefault: true, fast: false, agentDeviceId: null }] },
    ];
    const old = JSON.stringify({ version: 1, favorites: originals });
    window.localStorage.setItem(key, old);
    const file = ownerScopedPath(profileDir, owner, 'orca-saved-teams.json');
    const attach = () => {
      const current = () => {
        const stamp = getDataOwnerGeneration();
        return { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.generation };
      };
      const service = createOrcaSavedTeamsJsonService({ profileDir, owner: current, canImport: true });
      const ipc = createOrcaSavedTeamsIpc({ owner: current, service, allowImport: true });
      const api = { ...ipc, apply: vi.fn(ipc.apply), onChanged: () => () => {} };
      vi.stubGlobal('electronAPI', { workerPrefsOwnerScopeKey: dataOwnerStorageKey, orcaSavedTeams: api });
      return { api, service };
    };
    const first = attach();
    const unsubscribe = subscribeOrcaTeamFavorites(owner, () => {});
    const imported = originals.map(team => ({ ...team, revision: 1 }));
    await waitFor(() => expect(listOrcaTeamFavorites(owner)).toEqual(imported));
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
      version: 1, snapshot: { revision: 1, favorites: imported, legacyImport: { importedCount: 2 } },
    });
    expect(await removeOrcaTeamFavorite(owner, originals[0]!.id, imported[0]!.revision)).toEqual({ ok: true, value: undefined });
    unsubscribe();
    setDataOwnerGeneration(null);
    setDataOwnerGeneration(owner);
    const reopened = attach();
    const stop = subscribeOrcaTeamFavorites(owner, () => {});
    await waitFor(() => expect(listOrcaTeamFavorites(owner)).toEqual([imported[1]]));
    expect(first.api.apply.mock.calls.filter(([, operation]) => operation.kind === 'import')).toHaveLength(1);
    expect(reopened.api.apply).not.toHaveBeenCalled();
    const stamp = { scope, generation: getDataOwnerGeneration().generation };
    expect(await reopened.api.apply(stamp, { kind: 'import', source: { kind: 'present', raw: old } })).toMatchObject({
      ok: true, snapshot: { revision: 2, favorites: [imported[1]], legacyImport: { importedCount: 2 } },
    });
    expect(window.localStorage.getItem(key)).toBe(old);
    stop();
  } finally {
    await fs.rm(profileDir, { recursive: true, force: true });
  }
});

it('records an explicitly missing key and never touches anonymous or foreign keys', async () => {
  const foreign = 'cindy.orcaTeamFavorites:' + JSON.stringify(['v2', dataOwnerStorageKey('other')]);
  window.localStorage.setItem(foreign, 'other data');
  window.localStorage.setItem('cindy.orcaTeamFavorites:["v2",null]', 'anonymous data');
  const get = vi.spyOn(Storage.prototype, 'getItem');
  const { repository } = fixture(true);
  expect(await saveOrcaTeamFavorite(owner, input)).toMatchObject({ ok: true });
  expect(await repository.read()).toMatchObject({ legacyImport: { importedCount: 0 } });
  expect(get).toHaveBeenCalledExactlyOnceWith(key);
});

it.each([
  ['invalid JSON', '{', 'legacy-invalid'],
  ['future version', '{"version":2,"favorites":[]}', 'unsupported-version'],
  ['duplicate IDs', JSON.stringify({ version: 1, favorites: [legacy, legacy] }), 'legacy-invalid'],
])('keeps the old key on %s and refuses to confirm a save', async (_case, old, reason) => {
  window.localStorage.setItem(key, old);
  const { api, repository } = fixture(true);
  expect(await saveOrcaTeamFavorite(owner, input)).toEqual({ ok: false, reason });
  expect(readOrcaTeamFavoritesStatus(owner)).toEqual({ ready: false, error: reason });
  expect(api.apply).not.toHaveBeenCalled();
  expect(await repository.read()).toEqual(emptyOrcaSavedTeamsSnapshot());
  expect(window.localStorage.getItem(key)).toBe(old);
});

it('reports storage read denial without treating it as a missing key', async () => {
  const { api, repository } = fixture(true);
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
  expect(await saveOrcaTeamFavorite(owner, input)).toEqual({ ok: false, reason: 'legacy-read-denied' });
  expect(api.apply).not.toHaveBeenCalled();
  expect(await repository.read()).toEqual(emptyOrcaSavedTeamsSnapshot());
});

it('does not access localStorage if the host does not allow migration', async () => {
  const get = vi.spyOn(Storage.prototype, 'getItem');
  fixture(false);
  expect(await saveOrcaTeamFavorite(owner, input)).toMatchObject({ ok: true });
  expect(get).not.toHaveBeenCalledWith(key);
});

it('uses the last displayed revision and refreshes rather than overwriting changes from another caller', async () => {
  const { service } = fixture(false);
  const saved = await saveOrcaTeamFavorite(owner, input);
  if (!saved.ok) throw new Error(saved.reason);
  const id = saved.value.id;
  expect(await service.apply({ kind: 'rename', id, expectedRevision: 1, name: 'Other window' })).toMatchObject({ ok: true });
  expect(await renameOrcaTeamFavorite(owner, id, 'Stale', saved.value.revision)).toEqual({ ok: false, reason: 'conflict' });
  await waitFor(() => expect(listOrcaTeamFavorites(owner)[0]?.name).toBe('Other window'));
});

it('ignores an old account response even if the same account is reopened', async () => {
  const { api, service } = fixture(false);
  const release = Promise.withResolvers<void>();
  api.get.mockImplementationOnce(async () => {
    await release.promise;
    return service.get();
  });
  const listener = vi.fn();
  subscribeOrcaTeamFavorites(owner, listener);
  setDataOwnerGeneration('other');
  setDataOwnerGeneration(owner);
  release.resolve();
  await release.promise;
  expect(await saveOrcaTeamFavorite('other', input)).toEqual({ ok: false, reason: 'owner-changed' });
  expect(readOrcaTeamFavoritesStatus(owner).ready).toBe(false);
  expect(listener).not.toHaveBeenCalled();
});

it('refreshes on invalidation without relying on localStorage events', async () => {
  const { service, invalidate } = fixture(false);
  const stop = subscribeOrcaTeamFavorites(owner, () => {});
  await waitFor(() => expect(readOrcaTeamFavoritesStatus(owner).ready).toBe(true));
  expect(await service.apply({ kind: 'add', ...input })).toMatchObject({ ok: true });
  invalidate();
  await waitFor(() => expect(listOrcaTeamFavorites(owner)).toHaveLength(1));
  stop();
});
