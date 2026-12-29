import { isCindyMakeFamilySource } from '../../../../shared/cindyMakeMerge';
import type { Session } from '@/lib/ccAgent.types';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';

import {
  normalizeWorkingDir,
  projectIdentityKeyForSession,
  type ProjectNode,
} from './projectGrouping';

export function buildSessionSourceLabelMap(
  sessions: readonly Session[],
  allKnownProjects: readonly ProjectNode[],
  dialogueLabel = '',
  cindyMakeLabel?: string,
  sessionKey?: (session: Session) => string,
): Map<string, string> {
  const nameByKey = new Map(allKnownProjects.map((p) => [p.projectKey, p.displayName]));
  const nameBySession = new Map<Session, string>();
  if (sessionKey) {
    for (const project of allKnownProjects) {
      for (const session of project.sessions) nameBySession.set(session, project.displayName);
    }
  }
  const map = new Map<string, string>();
  for (const s of sessions) {
    const rowKey = sessionKey?.(s) ?? s.id;
    if (isCindyMakeFamilySource(s.source) && cindyMakeLabel) {
      map.set(rowKey, cindyMakeLabel);
      continue;
    }
    if (s.workspaceKind === 'dialogue' && dialogueLabel) {
      map.set(rowKey, dialogueLabel);
      continue;
    }
    if (s.workspaceKind === 'dialogue') continue;
    const key = projectIdentityKeyForSession(s);
    const name = nameBySession.get(s) ?? (key ? nameByKey.get(key) : undefined);
    if (name) {
      map.set(rowKey, name);
      continue;
    }
    const wd = normalizeWorkingDir(sessionProjectDirectory(s));
    if (!wd) continue;
    const slash = Math.max(wd.lastIndexOf('/'), wd.lastIndexOf('\\'));
    const base = slash < 0 ? wd : wd.slice(slash + 1);
    if (base) map.set(rowKey, base);
  }
  return map;
}
