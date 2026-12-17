import type { AgentInputCoordinator } from './agent-input-coordinator.js';

export type IdleReleaseInputCoordinator = Pick<
  AgentInputCoordinator,
  | 'ensureQueueRestored'
  | 'isQueueRestored'
  | 'hasPendingQueuedWork'
  | 'hasQueuedItemWhere'
  | 'isAutoResumePending'
  | 'hasQueuedAutoResume'
  | 'getAutoResumeAttemptToken'
>;

export async function hasPendingIdleReleaseInput(
  inputCoordinator: IdleReleaseInputCoordinator,
  sessionId: string,
): Promise<boolean> {
  await inputCoordinator.ensureQueueRestored(sessionId).catch(() => undefined);
  if (!inputCoordinator.isQueueRestored(sessionId)) return true;
  return (
    inputCoordinator.hasPendingQueuedWork(sessionId) ||
    inputCoordinator.hasQueuedItemWhere(sessionId, () => true, { includeRecovery: true })
  );
}

export function hasIdleReleaseQueuedWork(inputCoordinator: IdleReleaseInputCoordinator, id: string): boolean {
  return inputCoordinator.hasPendingQueuedWork(id)
      || inputCoordinator.hasQueuedItemWhere(id, () => true, { includeRecovery: true })
      || inputCoordinator.isAutoResumePending(id)
      || inputCoordinator.hasQueuedAutoResume(id)
      || inputCoordinator.getAutoResumeAttemptToken(id) !== null;
}

export function hasScheduledIdleReleaseAutoResume(
  coordinator: IdleReleaseInputCoordinator,
  sessionId: string,
): boolean {
  return (
    coordinator.isAutoResumePending(sessionId) ||
    coordinator.getAutoResumeAttemptToken(sessionId) !== null ||
    coordinator.hasQueuedAutoResume(sessionId)
  );
}

type ImLaneIdleReleaseProbe = (sessionId: string) => boolean;
const imLaneIdleReleaseProbes = new Set<ImLaneIdleReleaseProbe>();

export function registerImLaneIdleReleaseProbe(probe: ImLaneIdleReleaseProbe): () => void {
  imLaneIdleReleaseProbes.add(probe);
  return () => { imLaneIdleReleaseProbes.delete(probe); };
}

export function isImLaneBusyForIdleRelease(sessionId: string): boolean {
  for (const probe of imLaneIdleReleaseProbes) {
    try {
      if (probe(sessionId)) return true;
    } catch {
      return true;
    }
  }
  return false;
}
