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
): Map<string, string> {
  const nameByKey = new Map(allKnownProjects.map((p) => [p.projectKey, p.displayName]));
  const map = new Map<string, string>();
  for (const s of sessions) {
    if (isCindyMakeFamilySource(s.source) && cindyMakeLabel) {
      map.set(s.id, cindyMakeLabel);
      continue;
    }
    if (s.workspaceKind === 'dialogue' && dialogueLabel) {
      map.set(s.id, dialogueLabel);
      continue;
    }
    if (s.workspaceKind === 'dialogue') continue;
    const key = projectIdentityKeyForSession(s);
    const name = key ? nameByKey.get(key) : undefined;
    if (name) {
      map.set(s.id, name);
      continue;
    }
    const wd = normalizeWorkingDir(sessionProjectDirectory(s));
    if (!wd) continue;
    const slash = Math.max(wd.lastIndexOf('/'), wd.lastIndexOf('\\'));
    const base = slash < 0 ? wd : wd.slice(slash + 1);
    if (base) map.set(s.id, base);
  }
  return map;
}
