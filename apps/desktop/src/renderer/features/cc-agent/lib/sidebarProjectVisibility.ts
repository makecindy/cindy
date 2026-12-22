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

function isSessionInHiddenProjectComparisonSet(
  session: SidebarProjectSession,
  hiddenProjectComparisonKeys: ReadonlySet<string>,
  localPlatform: ProjectKeyComparisonScope,
): boolean {
  return isSessionInProjectComparisonSet(session, hiddenProjectComparisonKeys, localPlatform);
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
  return sessions.map((session) =>
    isSessionInHiddenProjectComparisonSet(
      session,
      hiddenProjectComparisonKeys,
      localPlatform,
    )
      ? { ...session, workspaceKind: 'dialogue',
          ...(session.companion ? { companion: { ...session.companion, taskProjectDir: undefined } } : {}) }
      : session,
  );
}
