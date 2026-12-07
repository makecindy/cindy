import { isCindyAutoModelId } from '@cindy/model-providers';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';

/** Saved Cindy Auto routes follow the provider catalog and cannot use the fixed-route shortcut. */
export function hasProviderDependentAutoRoute(routes: readonly BotModelRoute[] | null): boolean {
  return routes?.some(route => route.harness !== 'acp' && !route.agentDeviceId
    && route.model !== 'auto' && isCindyAutoModelId(route.model)) === true;
}
