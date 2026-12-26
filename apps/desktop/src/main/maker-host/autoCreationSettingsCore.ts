import { DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS as limits } from '@cindy/mcps';
import type { QuotaDetails } from '../../shared/autoCreation.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile } from './override-settings-file.js';

export function validDaily(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

export const defaults = { daily: limits.callerDailyLimit, hostDaily: limits.hostDailyLimit };
export const autoCreationStore = createOverrideSettingsFile<Pick<QuotaDetails, 'daily' | 'hostDaily'>>({
  filePath: () => ownerScopedUserDataPath('auto-creation.json'),
  scopeKey: activeOwnerScopeKey,
  label: 'auto-creation', log: desktopMakerLogger.child('auto-creation'),
  defaults,
  normalize(raw) {
    const { daily, hostDaily } = (raw ?? {}) as Record<string, unknown>;
    return {
      daily: daily === null || validDaily(daily) ? daily : limits.callerDailyLimit,
      hostDaily: validDaily(hostDaily) ? hostDaily : limits.hostDailyLimit,
    };
  },
});
