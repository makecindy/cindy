import { getCurrentUserId } from '../authManager.js';
import type { ActiveAppSession } from '../appSessionState.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function resolveDefaultInstallSubject(owner: ActiveAppSession): string | null {
  return (getCurrentUserId() ?? owner.dataOwnerId) || null;
}

export function defaultInstallSubject(owner: ActiveAppSession): string {
  const subject = resolveDefaultInstallSubject(owner);
  if (subject === null) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin market data owner is unavailable');
  }
  return subject;
}
