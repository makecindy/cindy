import { claudeModelFamily } from '@cindy/maker-shared/subscription-usage';

export const PROVIDER_GROUP_FAILURE_COOLDOWN_MS = 2 * 60_000;
export const PROVIDER_GROUP_COOLING_SCOPE_CAP = 64;
export type ProviderGroupCooling = number | Record<string, number>;
export type ProviderGroupPersistedCooling = Record<string, Record<string, ProviderGroupCooling>>;

export interface ProviderGroupCoolingRecovery {
  providerId: string;
  memberKey: string;
  scope: string;
  until: number;
}

export function coolingScope(model?: string): string {
  if (!model) return '';
  const family = claudeModelFamily(model);
  return family ? `claude:${family}` : `model:${model}`;
}

export function activePoolCooldowns(scopes: Record<string, number> | undefined, model: string, now: number) {
  if (!scopes) return [];
  const modelScope = coolingScope(model);
  return (modelScope ? ['', modelScope] : ['']).flatMap(scope => {
    const retryAt = scopes[scope];
    return typeof retryAt === 'number' && retryAt > now ? [{ scope, retryAt }] : [];
  });
}

export function currentCooling(value: ProviderGroupCooling | undefined, now: number): Record<string, number> {
  const scopes = typeof value === 'number'
    ? { '': Math.min(value, now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS) }
    : value ?? {};
  return Object.fromEntries(Object.entries(scopes).filter(([, until]) => until > now));
}
