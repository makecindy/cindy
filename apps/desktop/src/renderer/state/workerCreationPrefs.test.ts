// @vitest-environment jsdom
import { dataOwnerStorageKey } from '../../main/dataOwnerPath';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  readLocalWorkerCreationSelection,
  readWorkerCreationPrefs,
  readWorkerRolePrefs,
  rememberWorkerRoleSubmission,
  restoreWorkerPermissionModePreference,
  setWorkerPermissionModePreference,
  workerModelSelectionScope,
  workerPermissionOverride,
  writeWorkerCreationPrefs,
  type WorkerModelSelection,
} from './workerCreationPrefs';

// Test value: the production localStorage entry used to expose account ids in its
// nested keys. A legacy role and model route must survive one read, while the
// stored bytes lose the old keys. Unit/jsdom; no UI or credential fixture needed.
const route: WorkerModelSelection = {
  agent: 'codex', agentDeviceId: null, model: 'test-model', effort: 'high',
  fast: false, providerId: null,
};
const scope = dataOwnerStorageKey;

beforeEach(() => {
  window.localStorage.clear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { workerPrefsOwnerScopeKey: scope };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

it('migrates legacy owner and host keys without losing roles or model selections', () => {
  const owner = 'sensitive-owner-A';
  const oldRoleKey = JSON.stringify([owner]);
  const oldModelKey = JSON.stringify([owner, 'local']);
  window.localStorage.setItem('workerCreationPrefs', JSON.stringify({
    ...DEFAULT_WORKER_CREATION_PREFS,
    modelSelectionByHost: { [oldModelKey]: route },
    rolesByOwner: { [oldRoleKey]: {
      recentRoles: ['tester'], removedBuiltinRoles: [],
      memory: { tester: { task: 'Keep this task', modelSelectionByHost: { [oldModelKey]: route } } },
    } },
  }));

  const prefs = readWorkerCreationPrefs();
  expect(readWorkerRolePrefs(prefs, owner).memory.tester?.task).toBe('Keep this task');
  expect(readWorkerRolePrefs(prefs, owner).memory.tester?.modelSelectionByHost?.[
    workerModelSelectionScope(owner, 'local')
  ]).toEqual(route);
  expect(readLocalWorkerCreationSelection(owner)).toEqual(route);
  const saved = window.localStorage.getItem('workerCreationPrefs') ?? '';
  expect(saved).not.toContain(owner);
  expect(saved).not.toContain(oldRoleKey);
  expect(saved).not.toContain(oldModelKey);
  expect(saved).toContain(scope(owner));
});

it('keeps two accounts isolated without storing either raw account id', () => {
  const ownerA = 'sensitive-owner-A';
  const ownerB = 'sensitive-owner-B';
  const first = rememberWorkerRoleSubmission(DEFAULT_WORKER_CREATION_PREFS, ownerA,
    { role: 'tester-a', task: 'Task A' });
  writeWorkerCreationPrefs(rememberWorkerRoleSubmission(first, ownerB,
    { role: 'tester-b', task: 'Task B' }));

  const prefs = readWorkerCreationPrefs();
  expect(readWorkerRolePrefs(prefs, ownerA).recentRoles).toEqual(['tester-a']);
  expect(readWorkerRolePrefs(prefs, ownerB).recentRoles).toEqual(['tester-b']);
  const saved = window.localStorage.getItem('workerCreationPrefs') ?? '';
  expect(saved).not.toContain(ownerA);
  expect(saved).not.toContain(ownerB);
});

// O1 unit/jsdom: the real preference setter clears only the current account's
// override, even when the older file carries a shared legacy default.
it('preserves another owner’s preference, role and route when clearing the current override', () => {
  const ownerA = 'fixture-owner-a';
  const ownerB = 'fixture-owner-b';
  const modelScope = workerModelSelectionScope(ownerA, 'local');
  const initial = rememberWorkerRoleSubmission({
    ...DEFAULT_WORKER_CREATION_PREFS,
    workerPermissionMode: 'auto',
    modelSelectionByHost: { [modelScope]: route },
  }, ownerA, { role: 'tester', permission: 'auto' });
  writeWorkerCreationPrefs(initial);
  setWorkerPermissionModePreference(null, ownerA);
  const prefs = readWorkerCreationPrefs();
  expect(workerPermissionOverride(prefs, ownerA)).toBeNull();
  expect(workerPermissionOverride(prefs, ownerB)).toBe('auto');
  expect(readWorkerRolePrefs(prefs, ownerA).memory.tester?.permission).toBe('auto');
  expect(readLocalWorkerCreationSelection(ownerA)).toEqual(route);
});

// Renderer storage can be newer than the main mirror. Only the current
// Full access override can be cleared without explicit upgrade confirmation.
it('rechecks the stored permission at the point of reset', () => {
  const owner = 'fixture-owner';
  setWorkerPermissionModePreference('auto', owner);
  restoreWorkerPermissionModePreference(owner, false);
  expect(workerPermissionOverride(readWorkerCreationPrefs(), owner)).toBe('auto');

  setWorkerPermissionModePreference('bypassPermissions', owner);
  restoreWorkerPermissionModePreference(owner, false);
  expect(workerPermissionOverride(readWorkerCreationPrefs(), owner)).toBeNull();
});

// Regression: a detached or stale preload may temporarily lack the scope bridge.
// Reading it must leave the one shared localStorage document byte-for-byte intact.
it.each(['missing', 'throwing'] as const)('leaves legacy preferences untouched when scope derivation is %s', mode => {
  const owner = 'owner-before-bridge';
  const legacy = JSON.stringify({
    ...DEFAULT_WORKER_CREATION_PREFS,
    rolesByOwner: { [JSON.stringify([owner])]: {
      recentRoles: ['tester'], removedBuiltinRoles: [], memory: { tester: { task: 'Keep me' } },
    } },
  });
  window.localStorage.setItem('workerCreationPrefs', legacy);
  if (mode === 'missing') delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  else (window as unknown as { electronAPI: unknown }).electronAPI = {
    workerPrefsOwnerScopeKey: () => { throw new Error('bridge unavailable'); },
  };

  const prefs = readWorkerCreationPrefs();
  expect(prefs.lastAgent).toBe(DEFAULT_WORKER_CREATION_PREFS.lastAgent);
  expect(window.localStorage.getItem('workerCreationPrefs')).toBe(legacy);
  writeWorkerCreationPrefs(prefs);
  expect(window.localStorage.getItem('workerCreationPrefs')).toBe(legacy);
});
