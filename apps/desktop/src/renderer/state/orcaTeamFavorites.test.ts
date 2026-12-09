// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { dataOwnerStorageKey } from '../../main/dataOwnerPath';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../main/profile/profileRegistryModel';
import {
  listOrcaTeamFavorites,
  MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH,
  removeOrcaTeamFavorite,
  renameOrcaTeamFavorite,
  saveOrcaTeamFavorite,
  subscribeOrcaTeamFavorites,
  type OrcaTeamFavoriteMember,
} from './orcaTeamFavorites';

const ownerA = 'fixture-owner-a';
const ownerB = 'fixture-owner-b';
const member = { role: 'reviewer', agent: 'codex', model: 'fixture-model', providerId: null } satisfies OrcaTeamFavoriteMember;
const input = { name: 'Review team', members: [member] };

function createLocks() {
  const queues = new Map<string, Promise<void>>();
  return {
    request<T>(key: string, run: () => T | PromiseLike<T>): Promise<T> {
      const result = (queues.get(key) ?? Promise.resolve()).then(run);
      queues.set(key, result.then(() => undefined, () => undefined));
      return result;
    },
  };
}

const logToMain = vi.fn();
let locks: ReturnType<typeof createLocks>;

beforeEach(() => {
  window.localStorage.clear();
  setDataOwnerGeneration(ownerA);
  locks = createLocks();
  logToMain.mockClear();
  vi.stubGlobal('navigator', { locks });
  vi.stubGlobal('electronAPI', { workerPrefsOwnerScopeKey: dataOwnerStorageKey, logToMain });
});

afterEach(() => {
  setDataOwnerGeneration(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function saveFixture(ownerId = ownerA) {
  const result = await saveOrcaTeamFavorite(ownerId, input);
  if (!result.ok) throw new Error(`Unable to save test favorite: ${result.reason}`);
  return result.value;
}

it('switches account lists without exposing raw account IDs or mixing worker preferences', async () => {
  window.localStorage.setItem('workerCreationPrefs', 'existing worker prefs');
  const savedA = await saveFixture(ownerA);
  setDataOwnerGeneration(ownerB);
  expect(listOrcaTeamFavorites(ownerB)).toEqual([]);
  const savedB = await saveFixture(ownerB);
  expect(listOrcaTeamFavorites(ownerB)).toEqual([savedB]);
  setDataOwnerGeneration(LOCAL_PROFILE_DATA_OWNER_ID);
  expect(listOrcaTeamFavorites(LOCAL_PROFILE_DATA_OWNER_ID)).toEqual([]);
  const savedLocal = await saveFixture(LOCAL_PROFILE_DATA_OWNER_ID);
  expect(listOrcaTeamFavorites(LOCAL_PROFILE_DATA_OWNER_ID)).toEqual([savedLocal]);
  setDataOwnerGeneration(ownerA);
  expect(listOrcaTeamFavorites(ownerA)).toEqual([savedA]);
  setDataOwnerGeneration(ownerB);
  expect(listOrcaTeamFavorites(ownerB)).toEqual([savedB]);
  expect(Object.keys(window.localStorage).join()).not.toMatch(/fixture-owner-[ab]|local-v1/);
  expect(window.localStorage.getItem('workerCreationPrefs')).toBe('existing worker prefs');
});

it('ignores legacy anonymous favorites while the active account is unresolved', async () => {
  setDataOwnerGeneration(null);
  const key = 'cindy.orcaTeamFavorites:["v2",null]';
  const raw = JSON.stringify({ version: 1, favorites: [{ ...input, id: 'anonymous', createdAt: 0 }] });
  window.localStorage.setItem(key, raw);
  const listener = vi.fn();
  const unsubscribe = subscribeOrcaTeamFavorites(null, listener);

  expect(listOrcaTeamFavorites(null)).toEqual([]);
  expect(await saveOrcaTeamFavorite(null, input)).toEqual({ ok: false, reason: 'storage-unavailable' });
  window.dispatchEvent(new StorageEvent('storage', { key, storageArea: window.localStorage }));
  unsubscribe();

  expect(listener).not.toHaveBeenCalled();
  expect(window.localStorage.length).toBe(1);
  expect(window.localStorage.getItem(key)).toBe(raw);
});

it('round-trips only the member configuration, in order, through a rename', async () => {
  const companion = {
    role: 'developer', botId: 'fixture-bot', agent: 'acp', model: '', modelGroup: 'fixture-group',
    providerId: 'fixture-provider', effort: 'high', fast: 'ultrafast', agentDeviceId: null,
    followsWorkerPermissionDefault: true, workingDir: '/fixture/remote', executionDeviceId: 'fixture-device',
  } satisfies OrcaTeamFavoriteMember;
  const worker = {
    ...member, workerPermissionMode: 'auto', projectPath: '/fixture/local', agentDeviceId: 'fixture-model-device',
    worktree: { sourceBranch: 'refs/heads/feature' },
  } satisfies OrcaTeamFavoriteMember;
  const dialogueWorker = { ...member, workerDialogue: true } satisfies OrcaTeamFavoriteMember;
  const companionForm = { ...companion, initialTask: 'private task', executionDeviceName: 'private device', carrySourceContext: true };
  const workerForm = { ...worker, worktree: { ...worker.worktree, path: 'private worktree path' } };
  const result = await saveOrcaTeamFavorite(ownerA, {
    name: '  My team  ',
    members: [companionForm, workerForm, dialogueWorker, member],
  });
  if (!result.ok) throw new Error(`Unable to save test favorite: ${result.reason}`);
  const favorite = { ...result.value, name: 'My team', members: [companion, worker, dialogueWorker, member] };
  expect(listOrcaTeamFavorites(ownerA)).toEqual([favorite]);
  const raw = window.localStorage.getItem(window.localStorage.key(0)!);
  expect(raw).not.toContain('private');
  expect(raw).not.toContain('carrySourceContext');

  const newer = await saveFixture();
  const renamed = { ...favorite, name: 'Renamed team' };
  expect(await renameOrcaTeamFavorite(ownerA, favorite.id, ' Renamed team ')).toEqual({ ok: true, value: renamed });
  expect(listOrcaTeamFavorites(ownerA)).toEqual([newer, renamed]);
});

it('reads corrupt JSON as empty, emits a fixed warning and repairs it on explicit save', async () => {
  await saveFixture();
  const key = window.localStorage.key(0)!;
  const corrupt = '{"favorites":[{"projectPath":"/private/project"}';
  window.localStorage.setItem(key, corrupt);
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  expect(listOrcaTeamFavorites(ownerA)).toEqual([]);
  expect(window.localStorage.getItem(key)).toBe(corrupt);
  expect(logToMain.mock.calls).toEqual([['warn', 'OrcaTeamFavorites', 'Unable to parse stored team favorites']]);
  const recovered = await saveFixture();
  expect(listOrcaTeamFavorites(ownerA)).toEqual([recovered]);
});

it.each([0, 2])('leaves version %s untouched when the client cannot read it', async (version) => {
  const existing = await saveFixture();
  const key = window.localStorage.key(0)!;
  const raw = JSON.stringify({ version, favorites: [existing] });
  window.localStorage.setItem(key, raw);

  expect(listOrcaTeamFavorites(ownerA)).toEqual([]);
  const unsupported = { ok: false, reason: 'unsupported-version' };
  expect(await saveOrcaTeamFavorite(ownerA, input)).toEqual(unsupported);
  expect(await renameOrcaTeamFavorite(ownerA, existing.id, 'New name')).toEqual(unsupported);
  expect(await removeOrcaTeamFavorite(ownerA, existing.id)).toEqual(unsupported);
  expect(window.localStorage.getItem(key)).toBe(raw);
});

it('keeps readable favorites alongside malformed rows without rewriting on read', async () => {
  const existing = await saveFixture();
  const key = window.localStorage.key(0)!;
  const raw = JSON.stringify({ version: 1, favorites: [null, { ...existing, members: [] }, existing] });
  window.localStorage.setItem(key, raw);

  expect(listOrcaTeamFavorites(ownerA)).toEqual([existing]);
  expect(window.localStorage.getItem(key)).toBe(raw);
});

it('reports a failed write without changing the stored list or notifying subscribers', async () => {
  const existing = await saveFixture();
  const listener = vi.fn();
  const unsubscribe = subscribeOrcaTeamFavorites(ownerA, listener);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Test quota exceeded', 'QuotaExceededError');
  });

  expect(await renameOrcaTeamFavorite(ownerA, existing.id, 'New name'))
    .toEqual({ ok: false, reason: 'storage-unavailable' });
  unsubscribe();
  expect(listOrcaTeamFavorites(ownerA)).toEqual([existing]);
  expect(listener).not.toHaveBeenCalled();
});

it('preserves stored favorites when the write lock or stable account scope is unavailable', async () => {
  const existing = await saveFixture();
  const unavailable = { ok: false, reason: 'storage-unavailable' };
  vi.spyOn(locks, 'request').mockRejectedValueOnce(new DOMException('Test lock request rejected', 'SecurityError'));
  expect(await removeOrcaTeamFavorite(ownerA, existing.id)).toEqual(unavailable);
  expect(listOrcaTeamFavorites(ownerA)).toEqual([existing]);

  vi.stubGlobal('navigator', {});
  expect(await removeOrcaTeamFavorite(ownerA, existing.id)).toEqual(unavailable);
  expect(listOrcaTeamFavorites(ownerA)).toEqual([existing]);

  vi.stubGlobal('navigator', { locks });
  vi.stubGlobal('electronAPI', {});
  expect(listOrcaTeamFavorites(ownerA)).toEqual([]);
  expect(await saveOrcaTeamFavorite(ownerA, input)).toEqual(unavailable);
  expect(window.localStorage.length).toBe(1);
});

it('reads the latest list under the shared write lock when two windows save together', async () => {
  const existing = await saveFixture();
  const key = window.localStorage.key(0)!;
  let release!: () => void;
  const heldLock = new Promise<void>((resolve) => { release = resolve; });
  const otherWriter = locks.request(key, () => heldLock);
  const first = saveOrcaTeamFavorite(ownerA, { ...input, name: 'First window' });
  const second = saveOrcaTeamFavorite(ownerA, { ...input, name: 'Second window' });

  await Promise.resolve();
  expect(listOrcaTeamFavorites(ownerA)).toEqual([existing]);
  release();
  await otherWriter;
  expect((await Promise.all([first, second])).map((result) => result.ok)).toEqual([true, true]);
  expect(listOrcaTeamFavorites(ownerA).map(({ name }) => name)).toEqual(['Second window', 'First window', existing.name]);
});

it.each([ownerB, ownerA])('cancels a queued save after an account switch ending at %s', async (nextOwner) => {
  const existing = await saveFixture();
  const key = window.localStorage.key(0)!;
  let release!: () => void;
  const heldLock = new Promise<void>((resolve) => { release = resolve; });
  const otherWriter = locks.request(key, () => heldLock);
  const pending = saveOrcaTeamFavorite(ownerA, { ...input, name: 'Queued favorite' });

  setDataOwnerGeneration(ownerB);
  if (nextOwner === ownerA) setDataOwnerGeneration(ownerA);
  release();
  await otherWriter;

  expect(await pending).toEqual({ ok: false, reason: 'owner-changed' });
  expect(listOrcaTeamFavorites(ownerA)).toEqual([existing]);
  expect(listOrcaTeamFavorites(ownerB)).toEqual([]);
});

it('withholds the saved snapshot if the account changes before the lock request returns', async () => {
  const request = locks.request.bind(locks);
  vi.spyOn(locks, 'request').mockImplementation(async (key, run) => {
    const result = await request(key, run);
    setDataOwnerGeneration(ownerB);
    return result;
  });

  expect(await saveOrcaTeamFavorite(ownerA, input)).toEqual({ ok: false, reason: 'owner-changed' });
  expect(listOrcaTeamFavorites(ownerA).map(({ name }) => name)).toEqual([input.name]);
  expect(listOrcaTeamFavorites(ownerB)).toEqual([]);
});

it('admits only one concurrent save when the last of 50 slots is free', async () => {
  for (let index = 0; index < 49; index += 1) await saveFixture();
  const previous = listOrcaTeamFavorites(ownerA);
  const [last, excess] = await Promise.all([
    saveOrcaTeamFavorite(ownerA, { ...input, name: 'Last slot' }),
    saveOrcaTeamFavorite(ownerA, { ...input, name: 'Extra entry' }),
  ]);
  if (!last.ok) throw new Error(`Unable to save the 50th favorite: ${last.reason}`);
  expect(excess).toEqual({ ok: false, reason: 'limit' });
  expect(listOrcaTeamFavorites(ownerA)).toEqual([last.value, ...previous]);
  expect(await removeOrcaTeamFavorite(ownerA, last.value.id)).toEqual({ ok: true, value: undefined });
  expect(listOrcaTeamFavorites(ownerA)).toEqual(previous);
});

it('rejects invalid names and member counts before writing', async () => {
  const invalid = { ok: false, reason: 'invalid-input' };
  for (const candidate of [
    { ...input, name: '  ' },
    { ...input, name: 'x'.repeat(MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH + 1) },
    { ...input, members: [] },
    { ...input, members: Array.from({ length: 21 }, () => member) },
  ]) {
    expect(await saveOrcaTeamFavorite(ownerA, candidate)).toEqual(invalid);
  }
  expect(window.localStorage.length).toBe(0);

  const boundary = {
    name: 'x'.repeat(MAX_ORCA_TEAM_FAVORITE_NAME_LENGTH),
    members: Array.from({ length: 20 }, () => member),
  };
  const saved = await saveOrcaTeamFavorite(ownerA, boundary);
  if (!saved.ok) throw new Error(`Unable to save valid team favorite: ${saved.reason}`);
  expect(await renameOrcaTeamFavorite(ownerA, saved.value.id, '  ')).toEqual(invalid);
  expect(listOrcaTeamFavorites(ownerA)).toEqual([saved.value]);
});

it('notifies only the matching account on successful writes and peer window changes', async () => {
  const localListener = vi.fn();
  const otherOwnerListener = vi.fn();
  const unsubscribe = subscribeOrcaTeamFavorites(ownerA, localListener);
  const unsubscribeOther = subscribeOrcaTeamFavorites(ownerB, otherOwnerListener);
  await saveFixture();
  const key = window.localStorage.key(0)!;
  const peerChange = new StorageEvent('storage', { key, storageArea: window.localStorage });
  window.dispatchEvent(peerChange);
  unsubscribe();
  window.dispatchEvent(peerChange);
  unsubscribeOther();

  expect(localListener).toHaveBeenCalledTimes(2);
  expect(otherOwnerListener).not.toHaveBeenCalled();
});
