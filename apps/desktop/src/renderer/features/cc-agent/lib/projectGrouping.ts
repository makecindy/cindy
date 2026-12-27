import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';

import { splitPathSegments, tailJoin } from '../../../../shared/projectDisplayName';
export { extractDisplayName } from '../../../../shared/projectDisplayName';

import type { DeviceLinkConnectionStatus, Session } from '@/lib/ccAgent.types';
import { resolveProjectAliasForSessions, type ProjectAliasesByDevice } from '@cindy/maker-shared/project-alias-sync';
import { isOrcaLeadSession, isOrcaWorkerHistory, isTaskListSession } from '@/lib/orcaSessionIdentity';
import { normalizeWorkingDirForGrouping } from '../../../../shared/workingDir';
import { sessionTaskProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import {
  deviceLinkProjectKey,
  normalizeProjectKey,
  projectKeyComparisonKey,
  projectIdentityKey,
  type ProjectScope,
} from '../../../../shared/projectKeys';
import type { RemoteProjectMachineIdentity } from './remoteProjectIdentity';

export { deviceLinkProjectKey, normalizeProjectKey, projectKeyComparisonKey, projectIdentityKey };

export interface ProjectIdentity {
  scope: ProjectScope;
  workingDir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId: string | null;
  deviceLinkDeviceName: string | null;
  deviceLinkConnectionStatus: DeviceLinkConnectionStatus | null;
}

export interface ProjectNode {
  projectKey: string;
  scope: ProjectScope;
  workingDir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId: string | null;
  deviceLinkDeviceName: string | null;
  deviceLinkConnectionStatus: DeviceLinkConnectionStatus | null;
  remoteMachineIdentity?: RemoteProjectMachineIdentity | null;
  displayName: string;
  segments: number;
  sessions: Session[];
  pinnedOnlySessions?: readonly Session[];
  searchableExtraSessionIds?: readonly string[];
  latestActivityAt: string;
  isPersistentLocal?: boolean;
  isPersistentRemote?: boolean;
  persistentKnownAgentKinds?: readonly string[];
}

export function withProjectSessions(project: ProjectNode, sessions: Session[]): ProjectNode {
  return sessions.length === project.sessions.length &&
    sessions.every((session, index) => session === project.sessions[index])
    ? project
    : { ...project, sessions };
}

export function attachArchivedWorkerSearchSessionIds(
  projects: readonly ProjectNode[],
  sessions: readonly Session[],
  localPlatform = '',
): ProjectNode[] {
  if (projects.length === 0 || sessions.length === 0) return projects as ProjectNode[];
  const extraIdsByComparisonKey = new Map<string, string[]>();
  for (const session of sessions) {
    if (
      !isOrcaWorkerHistory(session) ||
      session.deviceLinkDeviceId != null ||
      (session.workspaceKind === 'dialogue' && !session.companion?.taskProjectDir)
    ) {
      continue;
    }
    const projectKey = projectIdentityKeyForSession(session);
    const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
    if (!comparisonKey) continue;
    let list = extraIdsByComparisonKey.get(comparisonKey);
    if (!list) {
      list = [];
      extraIdsByComparisonKey.set(comparisonKey, list);
    }
    list.push(session.id);
  }
  if (extraIdsByComparisonKey.size === 0) return projects as ProjectNode[];
  return projects.map((project) => {
    if (project.deviceLinkDeviceId != null) return project;
    const comparisonKey = projectKeyComparisonKey(project.projectKey, localPlatform);
    const extraIds = comparisonKey ? extraIdsByComparisonKey.get(comparisonKey) : undefined;
    if (!extraIds || extraIds.length === 0) return project;
    return { ...project, searchableExtraSessionIds: extraIds };
  });
}

export function projectSearchSessionIds(
  project: Pick<ProjectNode, 'sessions' | 'searchableExtraSessionIds'>,
): string[] {
  const baseIds = project.sessions.map((session) => session.id);
  if (!project.searchableExtraSessionIds?.length) return baseIds;
  return [...new Set([...baseIds, ...project.searchableExtraSessionIds])];
}

export interface ProjectGroupsResult {
  pinned: Session[];
  dialogues: Session[];
  unclassified: Session[];
  projects: ProjectNode[];
}

export interface GroupSessionsOptions {
  projectAliases?: ReadonlyMap<string, string> | Record<string, string>;
  remoteProjectAliases?: ProjectAliasesByDevice;
  projectAliasMembers?: readonly Session[];
  includePinnedInProjects?: boolean;
  includeDraftsInProjects?: boolean;
  provisionalDraftTaskId?: string | null;
  persistentLocalProjects?: readonly PersistentLocalProject[];
  includeEmptyLocalProjects?: boolean;
  persistentRemoteProjects?: readonly PersistentRemoteProject[];
  includeEmptyRemoteProjects?: boolean;
  localPlatform?: string;
}

export interface PersistentLocalProject {
  workingDir: string;
  lastUsedAt: string;
  knownAgentKinds: readonly string[];
}

export interface PersistentRemoteProject extends PersistentLocalProject {
  deviceLinkDeviceId: string;
  deviceLinkDeviceName: string;
  deviceLinkConnectionStatus: NonNullable<Session['deviceLinkConnectionStatus']>;
}

export interface RecentLocalProjectEntry {
  path: string;
  lastUsedAt: string;
  knownAgentKinds?: readonly string[];
}

export const normalizeWorkingDir = normalizeWorkingDirForGrouping;

export function buildPersistentLocalProjects(
  entries: readonly RecentLocalProjectEntry[],
  sessions: readonly Session[],
  localPlatform: string,
): PersistentLocalProject[] {
  const knownKindsByComparisonKey = new Map<string, Set<string>>();
  for (const session of sessions) {
    if (
      (session.workspaceKind === 'dialogue' && !session.companion?.taskProjectDir) ||
      !isTaskListSession(session) ||
      session.remoteHostId != null ||
      session.deviceLinkDeviceId != null
    ) {
      continue;
    }
    const projectKey = projectIdentityKeyForSession(session);
    const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
    if (!comparisonKey) continue;
    let kinds = knownKindsByComparisonKey.get(comparisonKey);
    if (!kinds) {
      kinds = new Set<string>();
      knownKindsByComparisonKey.set(comparisonKey, kinds);
    }
    kinds.add(session.agentKind ?? 'cc');
  }

  return entries.map((entry) => {
    const projectKey = projectIdentityKey('local', entry.path, null);
    const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
    const persistedKinds = entry.knownAgentKinds ?? [];
    const visibleKinds =
      (comparisonKey && knownKindsByComparisonKey.get(comparisonKey)) ?? new Set<string>();
    return {
      workingDir: entry.path,
      lastUsedAt: entry.lastUsedAt,
      knownAgentKinds: Array.from(new Set([...persistedKinds, ...visibleKinds])).sort(),
    };
  });
}

export function filterPersistentLocalProjectsByLastActivity(
  projects: readonly PersistentLocalProject[],
  cutoffMs: number | null,
): readonly PersistentLocalProject[] {
  if (cutoffMs === null) return projects;
  return [];
}

export function persistentProjectMatchesVendor(
  project: Pick<ProjectNode, 'isPersistentLocal' | 'isPersistentRemote' | 'persistentKnownAgentKinds'>,
  vendor: string | ((session: { agentKind: string }) => boolean),
): boolean {
  if (!project.isPersistentLocal && !project.isPersistentRemote) return false;
  const knownKinds = project.persistentKnownAgentKinds ?? [];
  if (knownKinds.length === 0) return true;
  return typeof vendor === 'string'
    ? knownKinds.includes(vendor)
    : knownKinds.some((agentKind) => vendor({ agentKind }));
}

export function filterSidebarProjectNodes(
  projects: readonly ProjectNode[],
  options: {
    vendorPredicate?: ((session: { agentKind: string; providerId?: string | null; source?: string | null }) => boolean) | null;
    hideEmptyProjects?: boolean;
  } = {},
): ProjectNode[] {
  const { vendorPredicate, hideEmptyProjects = false } = options;
  return projects.flatMap((project) => {
    const matchingSessions = vendorPredicate
      ? project.sessions.filter(vendorPredicate)
      : project.sessions;
    const unpinnedSessions = matchingSessions.filter((session) => session.pinnedAt == null);
    if (hideEmptyProjects) {
      return unpinnedSessions.length > 0 ? [withProjectSessions(project, unpinnedSessions)] : [];
    }
    if (
      matchingSessions.length === 0 &&
      ((!project.isPersistentLocal && !project.isPersistentRemote) ||
        (vendorPredicate && !persistentProjectMatchesVendor(project, vendorPredicate)))
    ) {
      return [];
    }
    // 单独置顶的任务不在项目行重复展示，但文件夹菜单仍需核对任务归属。
    if (unpinnedSessions.length === 0 && matchingSessions.length > 0) {
      return [{ ...project, sessions: unpinnedSessions, pinnedOnlySessions: matchingSessions }];
    }
    return [withProjectSessions(project, unpinnedSessions)];
  });
}

export function projectIdentityKeyForSession(
  session: Pick<Session, 'workingDir' | 'projectDir' | 'companion' | 'remoteHostId' | 'deviceLinkDeviceId'>,
): string | null {
  const workingDir = normalizeWorkingDir(sessionTaskProjectDirectory(session));
  if (workingDir == null) return null;
  if (session.deviceLinkDeviceId)
    return deviceLinkProjectKey(session.deviceLinkDeviceId, workingDir);
  return projectIdentityKey(
    session.remoteHostId ? 'remote' : 'local',
    workingDir,
    session.remoteHostId ?? null,
  );
}

export function getProjectIdentity(session: Session): ProjectIdentity | null {
  const workingDir = normalizeWorkingDir(sessionTaskProjectDirectory(session));
  if (workingDir == null) return null;
  if (session.deviceLinkDeviceId) {
    return {
      scope: 'remote',
      workingDir,
      remoteHostId: null,
      deviceLinkDeviceId: session.deviceLinkDeviceId,
      deviceLinkDeviceName: session.deviceLinkDeviceName ?? null,
      deviceLinkConnectionStatus: session.deviceLinkConnectionStatus ?? 'connected',
    };
  }
  return {
    scope: session.remoteHostId ? 'remote' : 'local',
    workingDir,
    remoteHostId: session.remoteHostId ?? null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
  };
}

interface DisplayNameIndex {
  tailCounts: Map<number, Map<string, number>>;
  workingDirCounts: Map<string, number>;
}

function buildDisplayNameIndex(workingDirs: readonly string[]): DisplayNameIndex {
  const tailCounts = new Map<number, Map<string, number>>();
  const workingDirCounts = new Map<string, number>();
  let maxSegments = 1;

  for (const workingDir of workingDirs) {
    workingDirCounts.set(workingDir, (workingDirCounts.get(workingDir) ?? 0) + 1);
    maxSegments = Math.max(maxSegments, splitPathSegments(workingDir).length);
  }

  for (let n = 1; n <= maxSegments; n += 1) {
    tailCounts.set(n, new Map());
  }

  for (const workingDir of workingDirs) {
    const parts = splitPathSegments(workingDir);
    for (let n = 1; n <= maxSegments; n += 1) {
      const tail = tailJoin(parts, n);
      const counts = getRequiredMapValue(tailCounts, n, 'tail count bucket');
      counts.set(tail, (counts.get(tail) ?? 0) + 1);
    }
  }

  return { tailCounts, workingDirCounts };
}

function extractDisplayNameFromIndex(
  workingDir: string,
  index: DisplayNameIndex,
  minSegments: number = 1,
): { name: string; segments: number } {
  const parts = splitPathSegments(workingDir);
  const ownBasename = parts[parts.length - 1] ?? workingDir;
  const sameWorkingDirCount = index.workingDirCounts.get(workingDir) ?? 0;
  const maxSegments = Math.max(...index.tailCounts.keys(), minSegments, 1);

  for (let n = minSegments; n <= maxSegments; n += 1) {
    const myTail = tailJoin(parts, n);
    const counts = index.tailCounts.get(n);
    const collisionCount = (counts?.get(myTail) ?? 0) - sameWorkingDirCount;
    if (collisionCount <= 0) {
      return { name: myTail || ownBasename, segments: n };
    }
  }

  const fallback = tailJoin(parts, maxSegments) || ownBasename;
  return { name: fallback, segments: maxSegments };
}

export function normalizeProjectAliases(
  raw: GroupSessionsOptions['projectAliases'],
  localPlatform: string,
): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw) return out;
  const entries = raw instanceof Map ? raw.entries() : Object.entries(raw);
  for (const [key, value] of entries) {
    const projectKey = normalizeProjectKey(key);
    const alias = typeof value === 'string' ? value.trim() : '';
    if (!projectKey || alias.length === 0) continue;
    const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey;
    if (!out.has(comparisonKey)) out.set(comparisonKey, alias);
  }
  return out;
}

function getRequiredMapValue<K, V>(map: ReadonlyMap<K, V>, key: K, label: string): V {
  const value = map.get(key);
  if (value === undefined) {
    throw new Error(`projectGrouping invariant failed: missing ${label} for ${String(key)}`);
  }
  return value;
}

const toMs = (iso: string | null | undefined): number => {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
};

const sortTimeMs = (s: Session): number =>
  toMs(getSessionListActivityAt(s));

export const compareSessionsBySortTimeDesc = (a: Session, b: Session): number =>
  sortTimeMs(b) - sortTimeMs(a);

export const comparePinnedByPinnedAtDesc = (a: Session, b: Session): number =>
  toMs(b.pinnedAt) - toMs(a.pinnedAt);

export const compareProjectsByLatestSessionDesc = (a: ProjectNode, b: ProjectNode): number =>
  toMs(b.latestActivityAt) - toMs(a.latestActivityAt);

const statusRank = (s: Session): number => {
  if (s.status === 'active') return 0;
  if (s.status === 'archived') return 1;
  return 2;
};

export const compareSessionsByStatusThenSortTimeDesc = (a: Session, b: Session): number => {
  const r = statusRank(a) - statusRank(b);
  if (r !== 0) return r;
  return sortTimeMs(b) - sortTimeMs(a);
};

function sortedByStatusAndActivity(sessions: readonly Session[], latestIso = '') {
  let latestMs = toMs(latestIso);
  const sorted = sessions
    .map((session) => {
      const iso = getSessionListActivityAt(session);
      const time = toMs(iso);
      if (time > latestMs) {
        latestMs = time;
        latestIso = iso;
      }
      return { session, rank: statusRank(session), time };
    })
    .sort((a, b) => a.rank - b.rank || b.time - a.time)
    .map(({ session }) => session);
  return { sorted, latestIso };
}

export const comparePinnedByStatusThenPinnedDesc = (a: Session, b: Session): number => {
  const r = statusRank(a) - statusRank(b);
  if (r !== 0) return r;
  return toMs(b.pinnedAt) - toMs(a.pinnedAt);
};

export function pinnedSessionIdsInDisplayOrder(sessions: readonly Session[]): string[] {
  return sessions
    .filter((s) => s.pinnedAt != null && isTaskListSession(s))
    .slice()
    .sort(comparePinnedByStatusThenPinnedDesc)
    .map((s) => s.id);
}

export function groupSessions(
  sessions: readonly Session[],
  options: GroupSessionsOptions = {},
): ProjectGroupsResult {
  const localPlatform = options.localPlatform ?? '';
  const aliases = normalizeProjectAliases(options.projectAliases, localPlatform);
  if ((!sessions || sessions.length === 0) && !options.persistentLocalProjects?.length
    && !options.persistentRemoteProjects?.length) {
    return { pinned: [], dialogues: [], unclassified: [], projects: [] };
  }

  const remoteComparisonKey = (deviceId: string, workingDir: string) => {
    const platform = options.remoteProjectAliases?.get(deviceId)?.platform
      ?? (/^[A-Za-z]:\//.test(workingDir) ? 'win32' : '');
    const normalized = projectKeyComparisonKey(`local:${workingDir}`, platform);
    return deviceLinkProjectKey(deviceId, normalized?.slice('local:'.length) ?? workingDir);
  };
  const remoteRepresentativeByComparison = new Map<
    string,
    { projectKey: string; workingDir: string }
  >();
  for (const project of options.persistentRemoteProjects ?? []) {
    const workingDir = normalizeWorkingDir(project.workingDir);
    if (!workingDir) continue;
    const deviceId = project.deviceLinkDeviceId;
    const comparisonKey = remoteComparisonKey(deviceId, workingDir);
    if (!remoteRepresentativeByComparison.has(comparisonKey)) {
      remoteRepresentativeByComparison.set(comparisonKey, {
        projectKey: deviceLinkProjectKey(deviceId, workingDir),
        workingDir,
      });
    }
  }
  const aliasMembers = options.projectAliasMembers ?? sessions;
  const legacyUncKeys = new Set<string>();
  for (const member of aliasMembers) {
    const deviceId = member.deviceLinkDeviceId;
    if (!deviceId || options.remoteProjectAliases?.get(deviceId)?.platform !== 'win32'
      || member.status === 'deleted' || (member.workspaceKind === 'dialogue' && !member.companion?.taskProjectDir)
      || !isTaskListSession(member)) continue;
    const workingDir = normalizeWorkingDir(sessionTaskProjectDirectory(member));
    if (!workingDir?.startsWith('//')) continue;
    const comparisonKey = remoteComparisonKey(deviceId, workingDir);
    if (!remoteRepresentativeByComparison.has(comparisonKey) || legacyUncKeys.has(comparisonKey)) continue;
    legacyUncKeys.add(comparisonKey);
    remoteRepresentativeByComparison.set(comparisonKey, {
      projectKey: deviceLinkProjectKey(deviceId, workingDir),
      workingDir,
    });
  }
  const remoteDirectories = new Map<string, Map<string, { projectKey: string; workingDir: string }>>();
  const remoteIdentity = (deviceId: string, workingDir: string) => {
    let directories = remoteDirectories.get(deviceId);
    if (!directories) {
      directories = new Map();
      remoteDirectories.set(deviceId, directories);
    }
    const cached = directories.get(workingDir);
    if (cached) return cached;
    const representative = remoteRepresentativeByComparison.size > 0
      ? remoteRepresentativeByComparison.get(remoteComparisonKey(deviceId, workingDir))
      : undefined;
    const identity = representative ?? { projectKey: deviceLinkProjectKey(deviceId, workingDir), workingDir };
    directories.set(workingDir, identity);
    return identity;
  };

  const aliasMembersByProject = new Map<string, Session[]>();
  for (const member of aliasMembers) {
    if (member.status === 'deleted' || (member.workspaceKind === 'dialogue' && !member.companion?.taskProjectDir) || !isTaskListSession(member)
      || !member.deviceLinkDeviceId) continue;
    const dir = normalizeWorkingDir(sessionTaskProjectDirectory(member));
    if (!dir) continue;
    const key = remoteIdentity(member.deviceLinkDeviceId, dir).projectKey;
    const members = aliasMembersByProject.get(key);
    if (members) members.push(member);
    else aliasMembersByProject.set(key, [member]);
  }

  const pinned = sessions
    .filter((s) => s.pinnedAt != null && isTaskListSession(s))
    .slice()
    .sort(comparePinnedByStatusThenPinnedDesc);

  const remaining = options.includePinnedInProjects
    ? sessions
    : sessions.filter((s) => s.pinnedAt == null);

  const localRepresentativeByComparison = new Map<
    string,
    { projectKey: string; workingDir: string }
  >();
  for (const project of options.persistentLocalProjects ?? []) {
    const workingDir = normalizeWorkingDir(project.workingDir);
    if (!workingDir) continue;
    const projectKey = projectIdentityKey('local', workingDir, null);
    const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
    if (comparisonKey && !localRepresentativeByComparison.has(comparisonKey)) {
      localRepresentativeByComparison.set(comparisonKey, { projectKey, workingDir });
    }
  }

  const unclassified: Session[] = [];
  const dialogues: Session[] = [];
  const groups = new Map<string, Session[]>();
  const identityByKey = new Map<string, ProjectIdentity>();
  for (const s of remaining) {
    if (!isTaskListSession(s)) continue;
    if (s.workspaceKind === 'dialogue' && !s.companion?.taskProjectDir) {
      dialogues.push(s);
      continue;
    }
    const dir = normalizeWorkingDir(sessionTaskProjectDirectory(s));
    const noPhysicalMessages = (s._count?.messages ?? 0) === 0;
    const isOrcaLead = isOrcaLeadSession(s);
    const isAutoPlacedSession = !!s.companion?.taskProjectDir
      || (s.workspaceKind === 'project' && !!s.createdBySession?.sessionId)
      || s.source === 'scheduler'
      || s.source === 'plugin'
      || s.id === options.provisionalDraftTaskId;
    if (
      dir == null ||
      (!options.includeDraftsInProjects &&
        !isAutoPlacedSession &&
        !isOrcaLead &&
        s.userSendAt == null &&
        noPhysicalMessages)
    ) {
      unclassified.push(s);
    } else {
      const deviceId = s.deviceLinkDeviceId;
      const scope: ProjectScope = deviceId || s.remoteHostId ? 'remote' : 'local';
      const remote = deviceId ? remoteIdentity(deviceId, dir) : undefined;
      let projectKey = remote?.projectKey ?? projectIdentityKey(scope, dir, s.remoteHostId ?? null);
      let identityWorkingDir = remote?.workingDir ?? dir;
      if (scope === 'local') {
        const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
        const representative = comparisonKey
          ? localRepresentativeByComparison.get(comparisonKey)
          : undefined;
        if (representative) {
          projectKey = representative.projectKey;
          identityWorkingDir = representative.workingDir;
        } else if (comparisonKey) {
          localRepresentativeByComparison.set(comparisonKey, { projectKey, workingDir: dir });
        }
      }
      const arr = groups.get(projectKey);
      if (arr) arr.push(s);
      else groups.set(projectKey, [s]);
      if (!identityByKey.has(projectKey)) {
        identityByKey.set(projectKey, {
          scope,
          workingDir: identityWorkingDir,
          remoteHostId: deviceId ? null : (s.remoteHostId ?? null),
          deviceLinkDeviceId: deviceId || null,
          deviceLinkDeviceName: deviceId ? (s.deviceLinkDeviceName ?? null) : null,
          deviceLinkConnectionStatus: deviceId
            ? (s.deviceLinkConnectionStatus ?? 'connected')
            : null,
        });
      }
    }
  }

  const persistentProjectKeys = new Set<string>();
  const persistentLastUsedByKey = new Map<string, string>();
  const persistentKnownAgentKindsByKey = new Map<string, Set<string>>();
  const registerProject = (key: string, project: PersistentLocalProject) => {
    persistentProjectKeys.add(key);
    const current = persistentLastUsedByKey.get(key);
    if (!current || toMs(project.lastUsedAt) > toMs(current)) {
      persistentLastUsedByKey.set(key, project.lastUsedAt);
    }
    const knownKinds = persistentKnownAgentKindsByKey.get(key) ?? new Set<string>();
    for (const agentKind of project.knownAgentKinds) knownKinds.add(agentKind);
    persistentKnownAgentKindsByKey.set(key, knownKinds);
  };
  const localProjectKeyByComparison = new Map<string, string>();
  for (const [projectKey, identity] of identityByKey) {
    if (identity.scope !== 'local') continue;
    const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
    if (comparisonKey) localProjectKeyByComparison.set(comparisonKey, projectKey);
  }
  for (const project of options.persistentLocalProjects ?? []) {
    const workingDir = normalizeWorkingDir(project.workingDir);
    if (!workingDir) continue;
    const seedKey = projectIdentityKey('local', workingDir, null);
    const comparisonKey = projectKeyComparisonKey(seedKey, localPlatform);
    const projectKey = (comparisonKey && localProjectKeyByComparison.get(comparisonKey)) ?? seedKey;
    if (!groups.has(projectKey)) {
      if (options.includeEmptyLocalProjects === false) continue;
      groups.set(projectKey, []);
      identityByKey.set(projectKey, {
        scope: 'local',
        workingDir,
        remoteHostId: null,
        deviceLinkDeviceId: null,
        deviceLinkDeviceName: null,
        deviceLinkConnectionStatus: null,
      });
      if (comparisonKey) localProjectKeyByComparison.set(comparisonKey, projectKey);
    }
    registerProject(projectKey, project);
  }
  for (const project of options.persistentRemoteProjects ?? []) {
    const workingDir = normalizeWorkingDir(project.workingDir);
    if (!workingDir) continue;
    const representative = remoteIdentity(project.deviceLinkDeviceId, workingDir);
    const key = representative.projectKey;
    if (!groups.has(key)) {
      if (options.includeEmptyRemoteProjects === false) continue;
      groups.set(key, []);
      identityByKey.set(key, { ...project, workingDir: representative.workingDir, scope: 'remote', remoteHostId: null });
    }
    if (options.includeEmptyRemoteProjects !== false) {
      registerProject(key, project);
      const knownKinds = persistentKnownAgentKindsByKey.get(key);
      for (const member of aliasMembersByProject.get(key) ?? []) {
        knownKinds?.add(member.agentKind ?? 'cc');
      }
    }
  }

  const allProjectKeys = Array.from(groups.keys());
  const allDisplayDirs = allProjectKeys.map(
    (projectKey) => identityByKey.get(projectKey)?.workingDir ?? projectKey,
  );
  const minSegByDir = new Map<string, number>();

  const dirsByBasename = new Map<string, string[]>();
  for (const projectKey of allProjectKeys) {
    const identity = identityByKey.get(projectKey);
    const workingDir = identity?.workingDir ?? projectKey;
    const segs = splitPathSegments(workingDir);
    const basename = segs[segs.length - 1] ?? workingDir;
    const arr = dirsByBasename.get(basename);
    if (arr) arr.push(projectKey);
    else dirsByBasename.set(basename, [projectKey]);
  }

  for (const [, dirsInBucket] of dirsByBasename) {
    if (dirsInBucket.length === 1) {
      minSegByDir.set(dirsInBucket[0], 1);
      continue;
    }
    const earliestCreatedByDir = new Map<string, number>();
    for (const dir of dirsInBucket) {
      const sess = getRequiredMapValue(groups, dir, 'session group');
      let earliest = Number.POSITIVE_INFINITY;
      for (const s of sess) {
        const t = toMs(s.createdAt);
        if (t > 0 && t < earliest) earliest = t;
      }
      earliestCreatedByDir.set(dir, earliest);
    }
    const sortedBucket = dirsInBucket.slice().sort((a, b) => {
      const da = getRequiredMapValue(earliestCreatedByDir, a, 'earliest createdAt');
      const db = getRequiredMapValue(earliestCreatedByDir, b, 'earliest createdAt');
      if (da !== db) return da - db;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    minSegByDir.set(sortedBucket[0], 1);
    for (let i = 1; i < sortedBucket.length; i += 1) {
      minSegByDir.set(sortedBucket[i], 2);
    }
  }

  const displayNameIndex = buildDisplayNameIndex(allDisplayDirs);
  const projects: ProjectNode[] = [];
  for (const [projectKey, sess] of groups) {
    const identity = identityByKey.get(projectKey);
    const { sorted, latestIso } = sortedByStatusAndActivity(sess, persistentLastUsedByKey.get(projectKey));
    const minSeg = minSegByDir.get(projectKey) ?? 1;

    const workingDir = identity?.workingDir ?? projectKey;
    const segsArr = splitPathSegments(workingDir);
    const ownBasename = segsArr[segsArr.length - 1] ?? workingDir;
    const bucketSize = dirsByBasename.get(ownBasename)?.length ?? 1;
    const isWinner = bucketSize > 1 && minSeg === 1;

    let name: string;
    let segments: number;
    const aliasMembers = aliasMembersByProject.get(projectKey) ?? sess;
    const alias = aliases.get(projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey)
      ?? (options.remoteProjectAliases
        ? resolveProjectAliasForSessions(aliasMembers.length > 0 || !identity?.deviceLinkDeviceId
          ? aliasMembers
          : [{ workingDir, deviceLinkDeviceId: identity.deviceLinkDeviceId }], options.remoteProjectAliases)
        : null);
    if (alias) {
      name = alias;
      segments = 0;
    } else if (isWinner) {
      name = ownBasename;
      segments = 1;
    } else {
      const r = extractDisplayNameFromIndex(workingDir, displayNameIndex, minSeg);
      name = r.name;
      segments = r.segments;
    }

    projects.push({
      projectKey,
      scope: identity?.scope ?? 'local',
      workingDir,
      remoteHostId: identity?.remoteHostId ?? null,
      deviceLinkDeviceId: identity?.deviceLinkDeviceId ?? null,
      deviceLinkDeviceName: identity?.deviceLinkDeviceName ?? null,
      deviceLinkConnectionStatus: identity?.deviceLinkConnectionStatus ?? null,
      displayName: name,
      segments,
      sessions: sorted,
      latestActivityAt: latestIso,
      isPersistentLocal: (identity?.scope === 'local' && persistentProjectKeys.has(projectKey)) || undefined,
      isPersistentRemote: (identity?.scope === 'remote' && persistentProjectKeys.has(projectKey)) || undefined,
      persistentKnownAgentKinds: persistentProjectKeys.has(projectKey)
        ? Array.from(persistentKnownAgentKindsByKey.get(projectKey) ?? []).sort()
        : undefined,
    });
  }

  projects.sort(compareProjectsByLatestSessionDesc);

  return {
    pinned,
    dialogues: sortedByStatusAndActivity(dialogues).sorted,
    unclassified: sortedByStatusAndActivity(unclassified).sorted,
    projects,
  };
}
