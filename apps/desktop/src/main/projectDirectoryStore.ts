import path from 'node:path';
import { captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import {
  parseProjectDirectories,
  type ProjectDirectory,
} from '@cindy/maker-shared/project-alias-sync';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from './appSessionState.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { createLogger } from './logger.js';
import { normalizeProjectKey, projectKeyComparisonKey } from '../shared/projectKeys.js';

interface RegisteredDirectories {
  directories: Record<string, ProjectDirectory[]>;
  roots: Record<string, ProjectRootIdentity>;
  directoryIdentities: Record<string, ProjectRootIdentity[]>;
}

const store = createOverrideSettingsFile<RegisteredDirectories>({
  filePath: () => ownerScopedUserDataPath('project-directories.json'),
  defaults: { directories: {}, roots: {}, directoryIdentities: {} },
  normalize: (raw) => {
    const directories: Record<string, ProjectDirectory[]> = {};
    const source = (raw as { directories?: unknown })?.directories;
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      for (const [key, value] of Object.entries(source)) {
        const parsed = parseProjectDirectories(value);
        if (normalizeProjectKey(key) && parsed) directories[key] = parsed;
      }
    }
    const stored = raw as Partial<RegisteredDirectories>;
    return { directories, roots: stored.roots ?? {}, directoryIdentities: stored.directoryIdentities ?? {} };
  },
  scopeKey: activeOwnerScopeKey,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  maxBytes: 1024 * 1024,
  log: createLogger('project-directories'),
  label: 'project-directories',
});

export function readProjectDirectories(): Record<string, ProjectDirectory[]> {
  store.invalidateIfChanged();
  return store.read().directories;
}

function rootKey(dir: string): string {
  const absolute = path.resolve(dir);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

export function readAtResourceRootIdentities(projects: string[]): ProjectRootIdentity[] {
  const { roots, directories, directoryIdentities } = store.readStrict();
  const keys = new Set(projects.filter(dir => path.isAbsolute(dir)).map(rootKey));
  const allowed: ProjectRootIdentity[] = [];
  for (const key of keys) {
    const root = roots[key];
    if (root && rootKey(root.path) === key) allowed.push(root);
  }
  for (const [scope, registered] of Object.entries(directories)) {
    if (!scope.startsWith('local:') || !keys.has(rootKey(scope.slice(6)))) continue;
    for (const identity of directoryIdentities[scope] ?? []) {
      if (registered.some(entry => entry.path === identity.path)) allowed.push(identity);
    }
  }
  return allowed;
}

export async function recordProjectRoot(identity: ProjectRootIdentity, assertCurrent: () => void): Promise<void> {
  await store.updateAtomic(current => ({
    roots: { ...current.value.roots, [rootKey(identity.path)]: identity },
  }), { assertWritable: assertCurrent });
}

export function readProjectDirectoryIdentities(projectKey: string): ProjectRootIdentity[] {
  return store.readStrict().directoryIdentities[projectKey] ?? [];
}

export async function setProjectDirectories(
  projectKey: string,
  value: readonly ProjectDirectory[] | undefined,
  assertCurrent: () => void,
  previousIdentities?: ProjectRootIdentity[],
): Promise<void> {
  assertCurrent();
  const candidates = projectKey.startsWith('local:') ? value ?? [] : [];
  const captured = previousIdentities ?? (await Promise.all(candidates.map(entry =>
    captureProjectRoot(entry.path).catch(() => null)))).filter(identity => identity !== null);
  await store.updateAtomic((current) => {
    assertCurrent();
    const directories = { ...current.value.directories };
    const directoryIdentities = { ...current.value.directoryIdentities };
    const identity = projectKeyComparisonKey(projectKey, process.platform);
    for (const key of Object.keys(directories)) {
      if (projectKeyComparisonKey(key, process.platform) === identity) {
        delete directories[key];
        delete directoryIdentities[key];
      }
    }
    if (value !== undefined) directories[projectKey] = [...value];
    if (captured.length) directoryIdentities[projectKey] = captured;
    return { directories, directoryIdentities };
  }, { assertWritable: assertCurrent });
}
