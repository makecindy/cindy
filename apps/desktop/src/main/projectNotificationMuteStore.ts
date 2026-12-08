import { sessionTaskProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from './appSessionState.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { createLogger } from './logger.js';
import {
  normalizeProjectKey,
  projectIdentityKey,
  projectKeyComparisonKey,
} from '../shared/projectKeys.js';
import { throwIpcError } from './utils/ipcValidate.js';

const store = createOverrideSettingsFile<{ mutedProjects: string[] }>({
  filePath: () => ownerScopedUserDataPath('project-notification-mutes.json'),
  defaults: { mutedProjects: [] },
  normalize: (raw) => {
    const mutedProjects: string[] = [];
    const seen = new Set<string>();
    const source = (raw as { mutedProjects?: unknown })?.mutedProjects;
    if (Array.isArray(source)) {
      for (const candidate of source) {
        if (typeof candidate !== 'string') continue;
        const normalized = normalizeProjectKey(candidate);
        if (!normalized || normalized.startsWith('device:')) continue;
        const identity = projectKeyComparisonKey(normalized, process.platform);
        if (!identity || seen.has(identity)) continue;
        seen.add(identity);
        mutedProjects.push(normalized);
      }
    }
    return { mutedProjects };
  },
  scopeKey: activeOwnerScopeKey,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  maxBytes: 1024 * 1024,
  log: createLogger('project-notification-mutes'),
  label: 'project-notification-mutes',
});

export function hasUnreadableProjectMutes(): boolean {
  store.invalidateIfChanged();
  return store.isUnreadable();
}

export function readMutedProjects(): string[] {
  store.invalidateIfChanged();
  return store.read().mutedProjects.filter((key) => !key.startsWith('device:'));
}

export function isProjectKeyMutedSync(projectKey: string | null | undefined): boolean {
  if (!projectKey) return false;
  const target = projectKeyComparisonKey(projectKey, process.platform);
  if (!target || target.startsWith('device:')) return false;
  const muted = readMutedProjects();
  for (const candidate of muted) {
    if (projectKeyComparisonKey(candidate, process.platform) === target) return true;
  }
  return false;
}

export function sessionHostProjectKey(
  session: {
    workingDir?: string | null;
    projectDir?: string | null;
    companion?: { taskProjectDir?: string | null } | null;
    remoteHostId?: string | null;
    workspaceKind?: string | null;
  } | null | undefined,
): string | null {
  if (!session || session.workspaceKind === 'dialogue') return null;
  const dir = sessionTaskProjectDirectory({
    workingDir: session.workingDir ?? null,
    projectDir: session.projectDir ?? null,
    companion: session.companion ?? null,
  });
  if (!dir) return null;
  return projectIdentityKey(session.remoteHostId ? 'remote' : 'local', dir, session.remoteHostId ?? null);
}

export function isSessionProjectMutedSync(
  session: Parameters<typeof sessionHostProjectKey>[0],
): boolean {
  const key = sessionHostProjectKey(session);
  return key ? isProjectKeyMutedSync(key) : false;
}

export async function setProjectNotificationsMuted(
  projectKey: string,
  muted: unknown,
  assertCurrent: () => void = () => {},
): Promise<void> {
  if (typeof muted !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'Invalid project notificationsMuted');
  }
  if (typeof projectKey !== 'string' || (!projectKey.startsWith('local:') && !projectKey.startsWith('remote:'))) {
    throwIpcError('INVALID_PARAMS', 'Invalid host project identity');
  }
  const normalized = normalizeProjectKey(projectKey);
  if (!normalized || (!normalized.startsWith('local:') && !normalized.startsWith('remote:'))) {
    throwIpcError('INVALID_PARAMS', 'Invalid host project identity');
  }
  const identity = projectKeyComparisonKey(normalized, process.platform);
  if (!identity) {
    throwIpcError('INVALID_PARAMS', 'Invalid host project identity');
  }
  await store.updateAtomic((current) => {
    assertCurrent();
    const next = current.value.mutedProjects.filter(
      (key) => projectKeyComparisonKey(key, process.platform) !== identity,
    );
    if (muted) next.push(normalized);
    return { mutedProjects: next };
  });
}
