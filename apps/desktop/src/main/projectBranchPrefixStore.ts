import { normalizeWorktreeBranchPrefix, resolveWorktreeBranchPrefix } from '@cindy/maker-shared/project-alias-sync';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from './appSessionState.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { createLogger } from './logger.js';
import { normalizeProjectKey, projectIdentityKey, projectKeyComparisonKey } from '../shared/projectKeys.js';

const store = createOverrideSettingsFile<{ prefixes: Record<string, string> }>({
  filePath: () => ownerScopedUserDataPath('project-worktree-branch-prefixes.json'),
  defaults: { prefixes: {} },
  normalize(raw) {
    const source = (raw as { prefixes?: unknown })?.prefixes;
    if (source === undefined) return { prefixes: {} };
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('Invalid project prefixes');
    const prefixes: Record<string, string> = {};
    for (const [key, value] of Object.entries(source)) {
      const normalized = normalizeProjectKey(key);
      const prefix = normalizeWorktreeBranchPrefix(value);
      if (!normalized || normalized.startsWith('device:') || !prefix || prefix !== value) {
        throw new Error('Invalid project branch prefix');
      }
      if (prefix !== 'cindy') prefixes[normalized] = prefix;
    }
    return { prefixes };
  },
  scopeKey: activeOwnerScopeKey,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  maxBytes: 1024 * 1024,
  log: createLogger('project-worktree-branch-prefixes'),
  label: 'project-worktree-branch-prefixes',
});

export function readBranchPrefixes() {
  store.invalidateIfChanged();
  return store.readStrict().prefixes;
}

export function projectPrefix(key: string) {
  return resolveWorktreeBranchPrefix({ platform: process.platform, worktreeBranchPrefixes: readBranchPrefixes() }, key);
}

export function repositoryPrefix(repo: string) {
  return projectPrefix(projectIdentityKey('local', repo, null));
}

export async function writeProjectPrefix(key: string, prefix: string, assertCurrent: () => void) {
  const id = projectKeyComparisonKey(key, process.platform);
  await store.updateAtomic(({ value }) => {
    assertCurrent();
    const prefixes = Object.fromEntries(Object.entries(value.prefixes).filter(
      ([other]) => projectKeyComparisonKey(other, process.platform) !== id,
    ));
    if (prefix !== 'cindy') prefixes[key] = prefix;
    return { prefixes };
  });
}
