import path from 'node:path';
import Store from 'electron-store';

export interface NewMakerWorktreeBranchPreferenceSnapshot {
  baseRepo: string;
  sourceBranch: string;
  revision: number;
}

interface NewMakerWorktreeBranchPreferenceStoreShape {
  preferences: Record<string, NewMakerWorktreeBranchPreferenceSnapshot>;
}

let storeInstance: Store<NewMakerWorktreeBranchPreferenceStoreShape> | null = null;

function getStore(): Store<NewMakerWorktreeBranchPreferenceStoreShape> {
  if (storeInstance) return storeInstance;
  storeInstance = new Store<NewMakerWorktreeBranchPreferenceStoreShape>({
    name: 'new-maker-worktree-branch-preferences',
    defaults: { preferences: {} },
    schema: {
      preferences: { type: 'object' },
    },
    clearInvalidConfig: true,
  });
  return storeInstance;
}

function readPreferences(): Record<string, NewMakerWorktreeBranchPreferenceSnapshot> {
  const raw = getStore().get('preferences', {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, NewMakerWorktreeBranchPreferenceSnapshot>;
}

function writePreferences(
  preferences: Record<string, NewMakerWorktreeBranchPreferenceSnapshot>,
): void {
  getStore().set('preferences', preferences);
}

export function canonicalizeNewMakerWorktreeBaseRepo(baseRepo: string): string {
  return path.resolve(baseRepo.startsWith('/') ? baseRepo : baseRepo.trim());
}

export function getNewMakerWorktreeBranchPreference(
  baseRepo: string,
): NewMakerWorktreeBranchPreferenceSnapshot | null {
  return readPreferences()[canonicalizeNewMakerWorktreeBaseRepo(baseRepo)] ?? null;
}

export function applyNewMakerWorktreeBranchPreference(input: {
  baseRepo: string;
  sourceBranch: string;
}): NewMakerWorktreeBranchPreferenceSnapshot {
  const baseRepo = canonicalizeNewMakerWorktreeBaseRepo(input.baseRepo);
  const preferences = readPreferences();
  const current = preferences[baseRepo];
  const snapshot: NewMakerWorktreeBranchPreferenceSnapshot = {
    baseRepo,
    sourceBranch: input.sourceBranch.trim(),
    revision: (current?.revision ?? 0) + 1,
  };
  preferences[baseRepo] = snapshot;
  writePreferences(preferences);
  return snapshot;
}

export function resetNewMakerWorktreeBranchPreferencesForTest(): void {
  writePreferences({});
}

export function _setNewMakerWorktreeBranchPreferenceStoreForTest(
  store: Store<NewMakerWorktreeBranchPreferenceStoreShape> | null,
): void {
  storeInstance = store;
}
