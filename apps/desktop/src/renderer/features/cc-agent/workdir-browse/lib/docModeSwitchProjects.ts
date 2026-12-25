import type { Session } from '@/lib/ccAgent.types';
import {
  compareSessionsBySortTimeDesc,
  extractDisplayName,
  normalizeWorkingDir,
  projectIdentityKeyForSession,
  projectKeyComparisonKey,
  type ProjectNode,
} from '../../lib/projectGrouping';
import type { ProjectKeyComparisonScope } from '../../../../../shared/projectKeys';

export interface DocModeSwitchProject {
  projectKey: string;
  displayName: string;
  sessionId: string;
  activeSessionCount: number;
}

export function buildDocModeSwitchProjects(
  sessions: readonly Session[],
  scope: ProjectKeyComparisonScope = '',
): DocModeSwitchProject[] {
  const groups = new Map<string, Session[]>();

  for (const session of sessions) {
    if (session.status !== 'active') continue;
    if (session.workspaceKind !== 'project') continue;
    if (session.remoteHostId) continue;
    const workingDir = normalizeWorkingDir(session.projectDir ?? session.workingDir);
    if (!workingDir) continue;
    const projectKey = projectIdentityKeyForSession(session);
    if (!projectKey) continue;
    const comparisonKey = projectKeyComparisonKey(projectKey, scope) ?? projectKey;
    const list = groups.get(comparisonKey);
    if (list) list.push(session);
    else groups.set(comparisonKey, [session]);
  }

  const entries = Array.from(groups.entries()).map(([comparisonKey, projectSessions]) => {
    const sortedSessions = projectSessions.slice().sort(compareSessionsBySortTimeDesc);
    const representative = sortedSessions[0]!;
    const workingDir = normalizeWorkingDir(representative.projectDir ?? representative.workingDir) ?? '';
    const projectKey = projectIdentityKeyForSession(representative) ?? comparisonKey;
    return { projectKey, sortedSessions, workingDir };
  });
  const allWorkingDirs = entries.map((entry) => entry.workingDir);
  return entries
    .map(({ projectKey, sortedSessions, workingDir }) => ({
      projectKey,
      displayName: extractDisplayName(workingDir, allWorkingDirs).name,
      sessionId: sortedSessions[0]?.id ?? '',
      activeSessionCount: sortedSessions.length,
    }))
    .filter((project) => project.sessionId !== '');
}

export function shouldIgnoreDocModeProjectSwitch(
  project: DocModeSwitchProject,
  currentProjectKey: string | null,
  currentSessionId: string,
  scope: ProjectKeyComparisonScope = '',
): boolean {
  if (project.projectKey === currentProjectKey || project.sessionId === currentSessionId) return true;
  const projectComparison = projectKeyComparisonKey(project.projectKey, scope);
  const currentComparison = projectKeyComparisonKey(currentProjectKey, scope);
  return projectComparison !== null && projectComparison === currentComparison;
}

export function hasSwitchableDocModeProject(
  projects: readonly DocModeSwitchProject[],
  currentProjectKey: string | null,
  currentSessionId: string,
  scope: ProjectKeyComparisonScope = '',
): boolean {
  return projects.some(
    (project) => !shouldIgnoreDocModeProjectSwitch(project, currentProjectKey, currentSessionId, scope),
  );
}

export function projectFilesRoute(
  project: Pick<ProjectNode, 'projectKey' | 'sessions'>,
  activeSessionId: string | undefined,
  sessions: readonly Session[],
  localPlatform: string = '',
): string | null {
  const projectIdentity = projectKeyComparisonKey(project.projectKey, localPlatform);
  if (!projectIdentity) return null;
  const inProject = (s: Session) =>
    !!s.workingDir && s.status !== 'deleted'
    && projectKeyComparisonKey(projectIdentityKeyForSession(s), localPlatform) === projectIdentity;
  const active = (s: Session) => s.id === activeSessionId && inProject(s);
  const target =
    sessions.find(active) ?? project.sessions.find(active) ??
    sessions.find(inProject) ?? project.sessions.find(inProject);
  if (!target) return null;
  const query = target.deviceLinkDeviceId ? `?device=${encodeURIComponent(target.deviceLinkDeviceId)}` : '';
  return `/cc-agent/files/${encodeURIComponent(target.id)}${query}`;
}

export function resolveDocModeFilesSession(
  sessions: readonly Session[],
  sessionId: string | undefined,
  remoteSessions: readonly Session[] = [],
  deviceId: string | null = null,
): Session | null {
  if (!sessionId) return null;
  if (deviceId) {
    return remoteSessions.find((s) => s.id === sessionId && s.deviceLinkDeviceId === deviceId) ?? null;
  }
  return sessions.find((s) => s.id === sessionId) ?? remoteSessions.find((s) => s.id === sessionId) ?? null;
}
