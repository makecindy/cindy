import { isProviderDisabled, nativeDefaultSourceId, type AgentKind, type ProviderView } from '@cindy/model-providers';
import { readModelDisableOverrides } from './model-disable-store.js';
import { staticNativeDefaults } from './model-route-guard-catalog.js';
import type { ModelRouteVerdict } from './model-route-guard.js';

const DEFAULT_ONESHOT_MODEL: Partial<Record<AgentKind, string>> = {
  'claude-code': 'claude-haiku-4-5',
  pi: 'claude-haiku-4-5',
};

export function createOneShotRouteGuard({ listRouteGuardProviders, verdictForModelRoute }: {
  listRouteGuardProviders(): Promise<ProviderView[]>;
  verdictForModelRoute(agent: AgentKind, model: string, providerId: string | null): Promise<ModelRouteVerdict>;
}) {
  return async function isAgentOneShotRouteDisabled(
    agent: AgentKind,
    model?: string,
  ): Promise<boolean> {
    if (model) {
      return (await verdictForModelRoute(agent, model, null)).kind !== 'pass';
    }
    const defaultModel = DEFAULT_ONESHOT_MODEL[agent];
    if (defaultModel && (await verdictForModelRoute(agent, defaultModel, null)).kind !== 'pass') {
      return true;
    }
    let views: ProviderView[];
    try {
      views = await listRouteGuardProviders();
    } catch {
      try {
        const overrides = readModelDisableOverrides();
        return staticNativeDefaults(agent).some((id) => isProviderDisabled(overrides, id));
      } catch {
        return false;
      }
    }
    const rail = views.filter((p) => p.connected && p.agents.includes(agent));
    const defaultId = nativeDefaultSourceId(rail, agent);
    if (!defaultId) return false;
    return rail.find((p) => p.id === defaultId)?.suspended === true;
  };
}
