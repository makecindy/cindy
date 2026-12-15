export const PROVIDER_GROUP_REMOTE_CHANNEL = 'provider-group:remote';
export const PROVIDER_GROUP_CHANGED_CHANNEL = 'provider-group:changed';

export const PROVIDER_RUNNING_TURNS_FIELD = 'runningTurns';
const MAX_PROVIDER_RUNNING_TURNS = 4096;

export function readProviderRunningTurns(provider: unknown): number | null {
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return null;
  const value = (provider as Record<string, unknown>)[PROVIDER_RUNNING_TURNS_FIELD];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_PROVIDER_RUNNING_TURNS
    ? value
    : null;
}
