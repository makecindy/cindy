import type { Session } from '@/lib/ccAgent.types';

import { projectKeyComparisonKey, type ProjectKeyComparisonScope } from '../../../../shared/projectKeys';
import { sessionActivityMs } from './dateSessionGrouping';
import {
  filterPersistentLocalProjectsByLastActivity,
  groupSessions,
  projectIdentityKeyForSession,
  type PersistentLocalProject,
} from './projectGrouping';
import { isProjectHidden } from './sidebarProjectVisibility';

type SidebarProjectRestoreHandler = (projectKey: string) => Promise<boolean>;

let sidebarProjectRestoreHandler: SidebarProjectRestoreHandler | null = null;

function findMatchingProjectKey(
  projectKey: string,
  candidates: ReadonlySet<string>,
  localPlatform: ProjectKeyComparisonScope,
): string | null {
  const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
  if (comparisonKey == null) return null;
  return (
    Array.from(candidates).find(
      (candidate) => projectKeyComparisonKey(candidate, localPlatform) === comparisonKey,
    ) ?? null
  );
}

export function registerSidebarProjectRestoreHandler(
  handler: SidebarProjectRestoreHandler,
): () => void {
  sidebarProjectRestoreHandler = handler;
  return () => {
    if (sidebarProjectRestoreHandler === handler) sidebarProjectRestoreHandler = null;
  };
}

export function requestSidebarProjectRestore(projectKey: string): Promise<boolean> {
  const handler = sidebarProjectRestoreHandler;
  return handler?.(projectKey) ?? Promise.resolve(false);
}

type RestoreVendorPredicate = (session: { agentKind?: string | null }) => boolean;

interface CollectRestorableProjectKeysOptions {
  sessions: readonly Session[];
  provisionalDraftTaskId?: string | null;
  persistentLocalProjects?: readonly PersistentLocalProject[];
  lastActivityCutoff: number | null;
  pinnedProjectKeys: ReadonlySet<string>;
  vendorPredicate: RestoreVendorPredicate | null;
  localPlatform?: string;
}

export function collectRestorableProjectKeys({
  sessions,
  provisionalDraftTaskId,
  persistentLocalProjects = [],
  lastActivityCutoff,
  pinnedProjectKeys,
  vendorPredicate,
  localPlatform = '',
}: CollectRestorableProjectKeysOptions): ReadonlySet<string> {
  const vendorSessions = vendorPredicate ? sessions.filter(vendorPredicate) : sessions;
  const vendorProjects = vendorPredicate
    ? persistentLocalProjects.filter(
        (project) =>
          project.knownAgentKinds.length === 0 ||
          project.knownAgentKinds.some((agentKind) => vendorPredicate({ agentKind })),
      )
    : persistentLocalProjects;
  const activitySessions =
    lastActivityCutoff === null
      ? vendorSessions
      : vendorSessions.filter((session) => sessionActivityMs(session) >= lastActivityCutoff);
  const activityProjects = filterPersistentLocalProjectsByLastActivity(
    vendorProjects,
    lastActivityCutoff,
  );
  const activityGroups = groupSessions(activitySessions, {
    provisionalDraftTaskId,
    includePinnedInProjects: true,
    persistentLocalProjects: activityProjects,
    localPlatform,
  });
  const allGroups = groupSessions(sessions, {
    provisionalDraftTaskId,
    includePinnedInProjects: true,
    persistentLocalProjects,
    localPlatform,
  });
  const projectKeys = new Set(activityGroups.projects.map((project) => project.projectKey));
  const pinnedComparisonKeys = new Set(
    Array.from(pinnedProjectKeys)
      .map((projectKey) => projectKeyComparisonKey(projectKey, localPlatform))
      .filter((projectKey): projectKey is string => projectKey != null),
  );

  for (const project of allGroups.projects) {
    const comparisonKey = projectKeyComparisonKey(project.projectKey, localPlatform);
    if (comparisonKey != null && pinnedComparisonKeys.has(comparisonKey)) {
      projectKeys.add(project.projectKey);
    }
  }
  for (const session of allGroups.pinned) {
    if (session.workspaceKind === 'dialogue') continue;
    const projectKey = projectIdentityKeyForSession(session);
    if (projectKey != null) projectKeys.add(projectKey);
  }

  return projectKeys;
}

interface RestoreHiddenProjectIfPresentOptions {
  projectKey: string;
  wasHiddenAtPickerOpen: boolean;
  setProjectHidden: (projectKey: string, hidden: boolean) => Promise<boolean>;
  getCurrentProjectKeys: () => ReadonlySet<string>;
  ensureProjectIncluded: (projectKey: string) => void;
  localPlatform: string;
}

export async function restoreHiddenProjectIfPresent({
  projectKey,
  wasHiddenAtPickerOpen,
  setProjectHidden,
  getCurrentProjectKeys,
  ensureProjectIncluded,
  localPlatform,
}: RestoreHiddenProjectIfPresentOptions): Promise<boolean> {
  const hiddenStateChanged = await setProjectHidden(projectKey, false);
  if (!hiddenStateChanged && !wasHiddenAtPickerOpen) {
    return false;
  }

  const currentProjectKey = findMatchingProjectKey(
    projectKey,
    getCurrentProjectKeys(),
    localPlatform,
  );
  if (currentProjectKey == null) return false;

  ensureProjectIncluded(currentProjectKey);
  return true;
}

interface RestoreHiddenProjectFromSidebarOptions {
  projectKey: string;
  hiddenProjectKeys: ReadonlySet<string>;
  setProjectHidden: (projectKey: string, hidden: boolean) => Promise<boolean>;
  ensureProjectIncluded: (projectKey: string) => void;
  expandProject: (projectKey: string) => void;
  localPlatform: ProjectKeyComparisonScope;
}

export async function restoreHiddenProjectFromSidebar({
  projectKey,
  hiddenProjectKeys,
  setProjectHidden,
  ensureProjectIncluded,
  expandProject,
  localPlatform,
}: RestoreHiddenProjectFromSidebarOptions): Promise<boolean> {
  const storedKey = findMatchingProjectKey(projectKey, hiddenProjectKeys, localPlatform);
  await setProjectHidden(storedKey ?? projectKey, false);
  ensureProjectIncluded(projectKey);
  expandProject(projectKey);
  return storedKey !== null;
}

interface RestoreSelectedHiddenProjectOptions {
  projectKey: string;
  hiddenProjectKeys: ReadonlySet<string>;
  setProjectHidden: (projectKey: string, hidden: boolean) => Promise<boolean>;
  getCurrentProjectKeys: () => ReadonlySet<string>;
  ensureProjectIncluded: (projectKey: string) => void;
  localPlatform: string;
}

export async function restoreSelectedHiddenProject({
  projectKey,
  hiddenProjectKeys,
  setProjectHidden,
  getCurrentProjectKeys,
  ensureProjectIncluded,
  localPlatform,
}: RestoreSelectedHiddenProjectOptions): Promise<boolean> {
  const wasHidden = isProjectHidden(projectKey, hiddenProjectKeys, localPlatform);
  if (wasHidden) await setProjectHidden(projectKey, false);

  ensureProjectIncluded(
    findMatchingProjectKey(projectKey, getCurrentProjectKeys(), localPlatform) ?? projectKey,
  );
  return wasHidden;
}
