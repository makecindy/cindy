export type ProviderKeySyncEntryState = 'synced' | 'waiting' | 'remote-off' | 'own' | 'excluded';

export type ProviderKeySyncJoinFailure = 'no-computer' | 'declined' | 'unavailable' | 'remote-off' | 'outdated' | 'mismatch';

export type ProviderKeySyncJoin =
  | { phase: 'asking' }
  | { phase: 'code'; code: string; sourceDeviceId: string; confirmed: boolean; allowed: boolean }
  | { phase: 'failed'; reason: ProviderKeySyncJoinFailure };

export interface ProviderKeySyncView {
  known: boolean;
  enabled: boolean;
  secure: boolean;
  approved: boolean;
  members: string[];
  entries: Record<string, ProviderKeySyncEntryState>;
  join?: ProviderKeySyncJoin;
  asking?: { id: string; deviceId: string; code: string };
}

export type ProviderKeySyncAction =
  | { type: 'set-enabled'; enabled: boolean }
  | { type: 'join' }
  | { type: 'start-over' }
  | { type: 'join-answer'; same: boolean }
  | { type: 'answer'; id: string; allow: boolean }
  | { type: 'remove-member'; deviceId: string }
  | { type: 'set-excluded'; entryKey: string; excluded: boolean }
  | { type: 'use-synced'; entryKey: string };

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200;

export function parseProviderKeySyncAction(value: unknown): ProviderKeySyncAction | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  switch (input.type) {
    case 'set-enabled':
      return typeof input.enabled === 'boolean' ? { type: 'set-enabled', enabled: input.enabled } : null;
    case 'join':
      return { type: 'join' };
    case 'start-over':
      return { type: 'start-over' };
    case 'join-answer':
      return typeof input.same === 'boolean' ? { type: 'join-answer', same: input.same } : null;
    case 'answer':
      return isText(input.id) && typeof input.allow === 'boolean' ? { type: 'answer', id: input.id, allow: input.allow } : null;
    case 'remove-member':
      return isText(input.deviceId) ? { type: 'remove-member', deviceId: input.deviceId } : null;
    case 'set-excluded':
      return isText(input.entryKey) && typeof input.excluded === 'boolean'
        ? { type: 'set-excluded', entryKey: input.entryKey, excluded: input.excluded } : null;
    case 'use-synced':
      return isText(input.entryKey) ? { type: 'use-synced', entryKey: input.entryKey } : null;
    default:
      return null;
  }
}
