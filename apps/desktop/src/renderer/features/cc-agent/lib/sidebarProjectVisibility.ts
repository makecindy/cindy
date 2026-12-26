import type { ProjectKeyComparisonScope } from '../../../../shared/projectKeys';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

import { MACHINE_ALL, MACHINE_LOCAL, type MachineSelection } from '@/features/device-link/selectedMachineStore';
import type { Session } from '@/lib/ccAgent.types';

import {
  projectIdentityKeyForSession,
  projectKeyComparisonKey,
  type ProjectNode,
} from './projectGrouping';

type SidebarProjectSession = Pick<
  Session,
  'workingDir' | 'projectDir' | 'companion' | 'remoteHostId' | 'deviceLinkDeviceId' | 'workspaceKind'
>;

export function isProjectHidden(
  projectKey: string,
  hiddenProjectKeys: ReadonlySet<string>,
  localPlatform: ProjectKeyComparisonScope,
): boolean {
  const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
  if (comparisonKey == null) return false;
  for (const hiddenProjectKey of hiddenProjectKeys) {
    if (projectKeyComparisonKey(hiddenProjectKey, localPlatform) === comparisonKey) return true;
  }
  return false;
}

export function isSessionInHiddenProject(
  session: SidebarProjectSession,
  hiddenProjectKeys: ReadonlySet<string>,
  localPlatform: ProjectKeyComparisonScope,
): boolean {
  if (session.workspaceKind === 'dialogue' && !session.companion?.taskProjectDir) return false;
  const projectKey = projectIdentityKeyForSession(session);
  return projectKey != null && isProjectHidden(projectKey, hiddenProjectKeys, localPlatform);
}

export function buildProjectKeyComparisonSet(
  projectKeys: Iterable<string>,
  localPlatform: ProjectKeyComparisonScope,
): Set<string> {
  const comparisonKeys = new Set<string>();
  for (const projectKey of projectKeys) {
    const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
    if (comparisonKey != null) comparisonKeys.add(comparisonKey);
  }
  return comparisonKeys;
}

export function projectKeyComparisonSetHas(
  comparisonKeys: ReadonlySet<string>,
  projectKey: string | null | undefined,
  localPlatform: ProjectKeyComparisonScope,
): boolean {
  const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
  return comparisonKey != null && comparisonKeys.has(comparisonKey);
}

export function findProjectRepresentativeKey(
  projects: readonly Pick<ProjectNode, 'projectKey'>[],
  projectKey: string,
  localPlatform: ProjectKeyComparisonScope,
): string | null {
  const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
  if (comparisonKey == null) return null;
  return (
    projects.find(
      (project) => projectKeyComparisonKey(project.projectKey, localPlatform) === comparisonKey,
    )?.projectKey ?? null
  );
}

export function mergeSidebarFocusProjects<T extends Pick<ProjectNode, 'projectKey'>>(
  projects: readonly T[],
  pinnedProjects: readonly T[],
  localPlatform: ProjectKeyComparisonScope,
): T[] {
  if (pinnedProjects.length === 0) return Array.from(projects);
  const seenComparisonKeys = buildProjectKeyComparisonSet(
    projects.map((project) => project.projectKey),
    localPlatform,
  );
  const extraPinned: T[] = [];
  for (const project of pinnedProjects) {
    const comparisonKey = projectKeyComparisonKey(project.projectKey, localPlatform);
    if (comparisonKey != null && seenComparisonKeys.has(comparisonKey)) continue;
    if (comparisonKey != null) seenComparisonKeys.add(comparisonKey);
    extraPinned.push(project);
  }
  return extraPinned.length === 0 ? Array.from(projects) : [...projects, ...extraPinned];
}

export function isSessionInProjectComparisonSet(
  session: SidebarProjectSession,
  projectComparisonKeys: ReadonlySet<string>,
  localPlatform: ProjectKeyComparisonScope,
): boolean {
  if (session.workspaceKind === 'dialogue' && !session.companion?.taskProjectDir) return false;
  return projectKeyComparisonSetHas(
    projectComparisonKeys,
    projectIdentityKeyForSession(session),
    localPlatform,
  );
}

export function isSessionInProject(
  session: SidebarProjectSession,
  projectKey: string,
  localPlatform: ProjectKeyComparisonScope,
): boolean {
  if (session.workspaceKind === 'dialogue' && !session.companion?.taskProjectDir) return false;
  const sessionProjectKey = projectIdentityKeyForSession(session);
  const sessionComparisonKey = projectKeyComparisonKey(sessionProjectKey, localPlatform);
  const projectComparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
  return sessionComparisonKey != null && sessionComparisonKey === projectComparisonKey;
}

export function withoutTeammateProjectsElsewhere(
  projects: readonly ProjectNode[],
  demotedBotIds: readonly string[],
): ProjectNode[] {
  if (demotedBotIds.length === 0) return Array.from(projects);
  const folders = new Set(demotedBotIds.map(teammateFolderName));
  return projects.filter((project) => {
    if (project.remoteHostId || project.deviceLinkDeviceId) return true;
    const folder = teammateFolderOfProjectPath(project.workingDir);
    return !folder || !folders.has(folder);
  });
}

export function visibleSidebarProjects(
  projects: readonly ProjectNode[],
  hiddenProjectKeys: ReadonlySet<string>,
  localPlatform: ProjectKeyComparisonScope,
): ProjectNode[] {
  if (hiddenProjectKeys.size === 0) return Array.from(projects);
  const hiddenProjectComparisonKeys = buildProjectKeyComparisonSet(
    hiddenProjectKeys,
    localPlatform,
  );
  if (hiddenProjectComparisonKeys.size === 0) return Array.from(projects);
  return projects.filter(
    (project) =>
      !projectKeyComparisonSetHas(
        hiddenProjectComparisonKeys,
        project.projectKey,
        localPlatform,
      ),
  );
}

export function hiddenSidebarProjects(
  projects: readonly ProjectNode[],
  hiddenProjectKeys: ReadonlySet<string>,
  localPlatform: ProjectKeyComparisonScope,
  selection: MachineSelection,
): ProjectNode[] {
  if (hiddenProjectKeys.size === 0) return [];
  const hiddenProjectComparisonKeys = buildProjectKeyComparisonSet(
    hiddenProjectKeys,
    localPlatform,
  );
  if (hiddenProjectComparisonKeys.size === 0) return [];
  return projects.filter(
    (project) =>
      (selection === MACHINE_ALL || selection.includes(project.deviceLinkDeviceId ?? MACHINE_LOCAL)) &&
      projectKeyComparisonSetHas(
        hiddenProjectComparisonKeys,
        project.projectKey,
        localPlatform,
      ),
  );
}

export function sidebarSessionsWithHiddenProjectsAsDialogues(
  sessions: readonly Session[],
  hiddenProjectKeys: ReadonlySet<string>,
  localPlatform: ProjectKeyComparisonScope,
): Session[] {
  if (hiddenProjectKeys.size === 0) return Array.from(sessions);
  const hiddenProjectComparisonKeys = buildProjectKeyComparisonSet(
    hiddenProjectKeys,
    localPlatform,
  );
  if (hiddenProjectComparisonKeys.size === 0) return Array.from(sessions);
  const hiddenByIdentityKey = new Map<string, boolean>();
  return sessions.map((session) => {
    if (session.workspaceKind === 'dialogue' && !session.companion?.taskProjectDir) return session;
    const identityKey = projectIdentityKeyForSession(session);
    if (identityKey == null) return session;
    let isHidden = hiddenByIdentityKey.get(identityKey);
    if (isHidden === undefined) {
      isHidden = projectKeyComparisonSetHas(
        hiddenProjectComparisonKeys,
        identityKey,
        localPlatform,
      );
      hiddenByIdentityKey.set(identityKey, isHidden);
    }
    return isHidden
      ? {
          ...session,
          workspaceKind: 'dialogue',
          ...(session.companion ? { companion: { ...session.companion, taskProjectDir: undefined } } : {}),
        }
      : session;
  });
}
