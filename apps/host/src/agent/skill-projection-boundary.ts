import {
  isGhostSkillProjectionBoundaryStableForOwner,
  readGhostSkillProjectionBoundaryState,
} from '../../../desktop/src/main/authBoundaryQuarantine.ts';

export type SkillProjectionBoundaryStatus =
  | 'stable'
  | 'other-owner'
  | 'pending'
  | 'quarantined'
  | 'missing-or-invalid'
  | 'unreadable';

export function readSkillProjectionBoundaryStatus(ownerId: string): SkillProjectionBoundaryStatus {
  try {
    const state = readGhostSkillProjectionBoundaryState();
    if (isGhostSkillProjectionBoundaryStableForOwner(ownerId)) return 'stable';
    if (!state) return 'missing-or-invalid';
    if (state.phase === 'stable') return state.ownerId === ownerId.trim() ? 'quarantined' : 'other-owner';
    return state.phase;
  } catch {
    return 'unreadable';
  }
}

export interface SkillProjectionBoundaryLog {
  warn(message: string, fields: { boundary: SkillProjectionBoundaryStatus }): void;
}

export function createSkillProjectionBoundaryObserver(
  log: SkillProjectionBoundaryLog,
): (ownerId: string) => SkillProjectionBoundaryStatus {
  let lastLogged: SkillProjectionBoundaryStatus | null = null;
  return (ownerId) => {
    const boundary = readSkillProjectionBoundaryStatus(ownerId);
    if (boundary === 'stable') {
      lastLogged = null;
    } else if (boundary !== lastLogged) {
      lastLogged = boundary;
      log.warn('skill projection boundary is not stable for this Host owner', { boundary });
    }
    return boundary;
  };
}
