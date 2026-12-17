import type { ActiveAppSession } from './appSessionState.js';

export function shouldTeardownColdStartRuntime(
  previousAppSession: Pick<ActiveAppSession, 'mode' | 'dataOwnerId' | 'generation'>,
  nextOwnerId: string,
): boolean {
  if (previousAppSession.generation === 0) return false;
  return (
    previousAppSession.mode !== 'cloud' || previousAppSession.dataOwnerId !== nextOwnerId
  );
}
