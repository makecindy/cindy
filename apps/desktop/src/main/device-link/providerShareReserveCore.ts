import type { ProviderView } from '@cindy/model-providers';
import { resolveProviderLogoKind } from '@cindy/model-providers/branding';
import {
  MODEL_GROUP_AUTO_PREFIX,
  MODEL_GROUP_LIMITS,
  sanitizeModelGroupReservePercent,
} from '../../shared/modelGroups.js';
import { pluginEngineKeyFromProviderId, type PluginEngineView } from '../../shared/pluginEngines.js';
import { isShareReservePercent } from '../../shared/remoteModelAccess.js';
import { isSubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { pluginEngineFamily, providerFamily } from '../model-groups/sourceRoutes.js';

const NOT_A_FAMILY = new Set(['xd', 'cindy']);
const FAMILY_OF: Record<string, string> = { 'openai-spectrum': 'openai' };

export function autoRouteIdForProviderReserve(
  providerId: string,
  provider?: Pick<ProviderView, 'id' | 'logoKind' | 'routing'>,
  pluginEngine?: Pick<PluginEngineView, 'providerId' | 'ghostId' | 'name'>,
): string | null {
  if (pluginEngineKeyFromProviderId(providerId)) {
    const family = pluginEngineFamily(pluginEngine ?? { providerId, ghostId: '', name: '' });
    return family ? `${MODEL_GROUP_AUTO_PREFIX}${family}`.slice(0, MODEL_GROUP_LIMITS.id) : null;
  }
  const family = provider
    ? providerFamily(provider as ProviderView)
    : (() => {
        const kind = resolveProviderLogoKind(providerId);
        if (!kind || NOT_A_FAMILY.has(kind)) return null;
        return FAMILY_OF[kind] ?? kind;
      })();
  return family ? `${MODEL_GROUP_AUTO_PREFIX}${family}`.slice(0, MODEL_GROUP_LIMITS.id) : null;
}

export function supportsShareReservePercent(
  providerId: string,
  provider?: Pick<ProviderView, 'id' | 'auth' | 'subscriptionPool' | 'subscriptionAccountPool' | 'subscriptionPoolAlias'>,
): boolean {
  if (pluginEngineKeyFromProviderId(providerId)) return true;
  if (!provider) return isSubscriptionProvider(providerId);
  if (provider.subscriptionPoolAlias) return false;
  return isSubscriptionProvider(provider.id)
    || Boolean(provider.subscriptionPool)
    || Boolean(provider.subscriptionAccountPool);
}

export function resolveEffectiveHostShareReserve(
  explicit: number | null | undefined,
  inherited: number | undefined,
): number {
  if (explicit === 0) return 0;
  if (isShareReservePercent(explicit) && explicit >= 1) return explicit;
  return sanitizeModelGroupReservePercent(inherited) ?? 0;
}

export const UNKNOWN_RESERVE_HOLD_PERCENT = 100;

export async function requireHostShareReserve(
  rule: { shareReservePercent?: number | null; shareReservePercentUnreadable?: true } | null | undefined,
  requireInherited: () => number | Promise<number>,
): Promise<number> {
  if (rule?.shareReservePercentUnreadable) throw new Error('[RESERVE_SETTING_UNREADABLE] Saved share reserve is unreadable');
  const explicit = rule?.shareReservePercent;
  return isShareReservePercent(explicit) ? explicit : resolveEffectiveHostShareReserve(null, await requireInherited());
}

export function resolveEffectiveHostedReservePercent(input: {
  hostReserve: number | undefined;
  controllerReserve?: number;
  guest: boolean;
}): number | undefined {
  const host = sanitizeModelGroupReservePercent(input.hostReserve) ?? 0;
  if (input.guest) return host > 0 ? host : undefined;
  const controller = sanitizeModelGroupReservePercent(input.controllerReserve) ?? 0;
  const effective = Math.max(host, controller);
  return effective > 0 ? effective : undefined;
}
