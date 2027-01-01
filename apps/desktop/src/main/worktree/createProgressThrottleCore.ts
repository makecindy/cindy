import type { WorktreeProvisioningProgress } from '../../shared/worktreeProvisioning.js';

export const WORKTREE_CREATE_PROGRESS_THROTTLE_MS = 500;

export function createWorktreeCreateProgressEmitter(
  emit: (progress: WorktreeProvisioningProgress) => void,
  now: () => number = Date.now,
): (progress: WorktreeProvisioningProgress) => void {
  let lastEmitAt = 0;
  let lastPhase: WorktreeProvisioningProgress['phase'] | undefined;
  let lastPercent: number | undefined;
  return (progress: WorktreeProvisioningProgress) => {
    const current = now();
    const phaseChanged = progress.phase !== lastPhase;
    const completed = progress.percent === 100 && lastPercent !== 100;
    if (!phaseChanged && !completed && current - lastEmitAt < WORKTREE_CREATE_PROGRESS_THROTTLE_MS) {
      return;
    }
    lastEmitAt = current;
    lastPhase = progress.phase;
    lastPercent = progress.percent;
    emit(progress);
  };
}
