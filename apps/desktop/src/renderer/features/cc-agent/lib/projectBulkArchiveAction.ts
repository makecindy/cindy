import { isTaskListSession, type TaskListSessionIdentity } from '@cindy/maker-shared/session-identity';
import type { FilterStatus } from '../hooks/useSidebarFilter';
import type { OrcaRole } from '@/lib/ccAgent.types';

export type ProjectBulkArchiveAction = 'archive' | 'unarchive';

export interface ProjectBulkArchiveSession extends TaskListSessionIdentity {
  id: string;
  status: 'active' | 'archived' | 'deleted';
  pinnedAt: string | null;
  orcaRole?: OrcaRole | null;
}

export interface ProjectBulkArchiveCandidates<T extends ProjectBulkArchiveSession> {
  candidates: T[];
  skippedPinned: number;
  skippedRunning: number;
}

export function projectBulkArchiveActionForStatus(status: FilterStatus): ProjectBulkArchiveAction {
  return status === 'archived' ? 'unarchive' : 'archive';
}

export function selectProjectBulkArchiveCandidates<T extends ProjectBulkArchiveSession>(
  sessions: readonly T[],
  action: ProjectBulkArchiveAction,
  runningSessionIds: ReadonlySet<string>,
  belongsToProject: (session: T) => boolean,
): ProjectBulkArchiveCandidates<T> {
  const sourceStatus = action === 'archive' ? 'active' : 'archived';
  const inProject = sessions.filter(
    (session) => isTaskListSession(session) && belongsToProject(session) && session.status === sourceStatus,
  );

  if (action === 'unarchive') {
    return {
      candidates: inProject,
      skippedPinned: 0,
      skippedRunning: 0,
    };
  }

  return {
    candidates: inProject.filter(
      (session) => !runningSessionIds.has(session.id) && !session.pinnedAt,
    ),
    skippedPinned: inProject.filter((session) => Boolean(session.pinnedAt)).length,
    skippedRunning: inProject.filter(
      (session) => runningSessionIds.has(session.id) && !session.pinnedAt,
    ).length,
  };
}
