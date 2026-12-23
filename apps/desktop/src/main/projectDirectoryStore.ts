import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { withCrossProcessLock } from './device-link/crossProcessLock.js';
import { captureProjectRoot, refreshProjectRootIdentityOnDeviceChange, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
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

const directoryFile = () => ownerScopedUserDataPath('project-directories.json');
const createDirectoryStore = (filePath = directoryFile, scopeKey = activeOwnerScopeKey) => createOverrideSettingsFile<RegisteredDirectories>({
  filePath,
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
  scopeKey,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  maxBytes: 1024 * 1024,
  log: createLogger('project-directories'),
  label: 'project-directories',
});

const store = createDirectoryStore();

export function readProjectDirectories(): Record<string, ProjectDirectory[]> {
  store.invalidateIfChanged();
  return store.read().directories;
}

function rootKey(dir: string): string {
  const absolute = path.resolve(dir);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

export function readAtResourceRootIdentities(projects: string[]): ProjectRootIdentity[] {
  return readAtResourceRootGrants(projects).map(grant => grant.root);
}

export function readAtResourceRootGrants(projects: readonly string[]) {
  const { roots, directories, directoryIdentities } = store.readStrict();
  const keys = new Set(projects.filter(dir => path.isAbsolute(dir)).map(rootKey));
  const allowed: { root: ProjectRootIdentity; project: string; attachmentScope?: string }[] = [];
  for (const key of keys) {
    const root = roots[key];
    if (root && rootKey(root.path) === key) allowed.push({ root, project: key });
  }
  for (const [scope, registered] of Object.entries(directories)) {
    if (!scope.startsWith('local:') || !keys.has(rootKey(scope.slice(6)))) continue;
    for (const identity of directoryIdentities[scope] ?? []) {
      if (registered.some(entry => entry.path === identity.path)) {
        allowed.push({ root: identity, project: rootKey(scope.slice(6)), attachmentScope: scope });
      }
    }
  }
  return allowed;
}

export async function refreshPersistedProjectRoots(projects: readonly string[], check: () => void): Promise<void> {
  await withProjectRootLock(check, async () => {
    store.invalidateIfChanged();
    const snapshot = store.readStrict();
    const keys = new Set(projects.filter(dir => path.isAbsolute(dir)).map(rootKey));
    const refreshed = new Map<string, ProjectRootIdentity | undefined>();
    const refresh = async (identity: ProjectRootIdentity): Promise<ProjectRootIdentity | undefined> => {
      if (!refreshed.has(identity.path)) {
        refreshed.set(identity.path, await refreshProjectRootIdentityOnDeviceChange(identity).catch(() => undefined));
      }
      return refreshed.get(identity.path);
    };
    const roots = { ...snapshot.roots };
    for (const key of keys) {
      const root = roots[key];
      if (!root || rootKey(root.path) !== key) continue;
      const next = await refresh(root);
      if (next) roots[key] = next;
    }
    const directoryIdentities = { ...snapshot.directoryIdentities };
    for (const [scope, identities] of Object.entries(directoryIdentities)) {
      if (!scope.startsWith('local:') || !keys.has(rootKey(scope.slice(6)))) continue;
      const next: ProjectRootIdentity[] = [];
      let changed = false;
      for (const identity of identities) {
        const updated = await refresh(identity);
        if (updated) changed = true;
        next.push(updated ?? identity);
      }
      if (changed) directoryIdentities[scope] = next;
    }
    if (JSON.stringify(roots) === JSON.stringify(snapshot.roots)
      && JSON.stringify(directoryIdentities) === JSON.stringify(snapshot.directoryIdentities)) return;
    await store.updateAtomic(() => ({ roots, directoryIdentities }), { assertWritable: check });
  });
}

export async function recordProjectRoot(identity: ProjectRootIdentity, assertCurrent: () => void,
  onWriteDispatched?: () => void): Promise<boolean> {
  const key = rootKey(identity.path);
  let recorded = false;
  await store.updateAtomic(current => {
    if (current.value.roots[key]) return null;
    recorded = true;
    return { roots: { ...current.value.roots, [key]: identity } };
  }, { assertWritable() {
    assertCurrent();
    if (recorded) onWriteDispatched?.();
  } });
  return recorded;
}

export async function withProjectRootPublication(
  identities: readonly ProjectRootIdentity[], check: () => void,
  operation: (commit: (transaction: (publish: () => void) => void) => void) => Promise<void>,
): Promise<void> {
  check();
  const file = directoryFile();
  const scope = activeOwnerScopeKey();
  const pinned = createDirectoryStore(() => file, () => scope);
  await withCrossProcessLock(file + '.lock', {
    label: 'project-directories-settings', waitMs: 12_000, beforeAttempt: check,
  }, async status => {
    check();
    if (!status.held) throw new Error('Project directories are busy');
    await operation(transaction => {
      check();
      const previous = pinned.readStrict().roots;
      const roots = { ...previous };
      let changed = false;
      for (const root of identities) {
        const key = rootKey(root.path);
        if (roots[key]) continue;
        roots[key] = root;
        changed = true;
      }
      let published = false;
      try {
        transaction(() => {
          check();
          if (!changed) return;
          pinned.writePatch({ roots });
          published = true;
          check();
        });
      } catch (error) {
        if (published) pinned.writePatch({ roots: previous });
        throw error;
      }
    });
  });
}

export async function forgetProjectRootIdentity(dir: string, check: () => void): Promise<void> {
  const key = rootKey(dir);
  await store.updateAtomic(({ value }) => {
    if (!value.roots[key]) return null;
    const roots = { ...value.roots };
    delete roots[key];
    return { roots };
  }, { assertWritable: check });
}

export async function withProjectRootLock<T>(check: () => void, operation: () => Promise<T>): Promise<T> {
  check();
  const file = ownerScopedUserDataPath('project-resource-roots.lock');
  await mkdir(path.dirname(file), { recursive: true });
  return withCrossProcessLock(file, { label: 'project-resource-roots', waitMs: 12_000, beforeAttempt: check }, async state => {
    check();
    if (!state.held) throw new Error('Project registration is busy');
    return operation();
  });
}

export async function forgetProjectRoot(dir: string, check: () => void): Promise<void> {
  const key = rootKey(dir);
  await store.updateAtomic(({ value }) => {
    const roots = { ...value.roots };
    const directories = { ...value.directories };
    const directoryIdentities = { ...value.directoryIdentities };
    delete roots[key];
    for (const scope of new Set([...Object.keys(directories), ...Object.keys(directoryIdentities)])) {
      if (scope.startsWith('local:') && rootKey(scope.slice(6)) === key) {
        delete directories[scope];
        delete directoryIdentities[scope];
      }
    }
    return { roots, directories, directoryIdentities };
  }, { assertWritable: check });
}

export async function resolveAtResourceRoot(projects: string[], requested: string, check: () => void) {
  const key = rootKey(requested);
  const existing = readAtResourceRootIdentities(projects).find(root => rootKey(root.path) === key);
  if (existing) return [existing];
  const registered = new Set(projects.map(rootKey));
  const primary = projects.find(dir => rootKey(dir) === key);
  const includesPath = (entries: readonly ProjectDirectory[]) => entries.some(entry => rootKey(entry.path) === key);
  const attachment = Object.entries(store.readStrict().directories)
    .filter(([scope]) => scope.startsWith('local:') && registered.has(rootKey(scope.slice(6))))
    .flatMap(([scope, entries]) => entries.filter(entry => rootKey(entry.path) === key).map(entry => ({ scope, path: entry.path })))[0];
  const dir = primary ?? attachment?.path;
  if (!dir) return [];
  const identity = await captureProjectRoot(dir, false).catch(() => {
    throw new Error('Project files are unavailable. Select and register the physical directory again.');
  });
  if (primary) await recordProjectRoot(identity, check);
  else if (attachment) await store.updateAtomic(({ value }) => {
    const scope = attachment.scope;
    const saved = value.directoryIdentities[scope] ?? [];
    if (!includesPath(value.directories[scope] ?? []) || saved.some(root => rootKey(root.path) === key)) return null;
    return { directoryIdentities: { ...value.directoryIdentities, [scope]: [...saved, identity] } };
  }, { assertWritable: check });
  return readAtResourceRootIdentities(projects).filter(root => rootKey(root.path) === key);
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
  const identity = projectKeyComparisonKey(projectKey, process.platform);
  const snapshot = store.readStrict();
  const priorKey = Object.keys(snapshot.directories).find(key => projectKeyComparisonKey(key, process.platform) === identity);
  const prior = snapshot.directories[priorKey ?? projectKey] ?? [];
  const newlyGranted = candidates.filter(entry => !prior.some(old => rootKey(old.path) === rootKey(entry.path)
    && (old.access === 'write' || entry.access === 'read')));
  const fresh = previousIdentities ? [] : await Promise.all(newlyGranted.map(entry => captureProjectRoot(entry.path)));
  await store.updateAtomic((current) => {
    const directories = { ...current.value.directories };
    const directoryIdentities = { ...current.value.directoryIdentities };
    const saved = directoryIdentities[priorKey ?? projectKey] ?? [];
    if (JSON.stringify(directories[priorKey ?? projectKey] ?? []) !== JSON.stringify(prior)) throw new Error('Project directories changed');
    const captured = previousIdentities ?? candidates.flatMap(entry => {
      const root = [...fresh, ...saved].find(item => rootKey(item.path) === rootKey(entry.path));
      return root ? [root] : [];
    });
    if (priorKey) {
      delete directories[priorKey];
      delete directoryIdentities[priorKey];
    }
    if (value !== undefined) directories[projectKey] = [...value];
    if (captured.length) directoryIdentities[projectKey] = captured;
    return { directories, directoryIdentities };
  }, { assertWritable: assertCurrent });
}
