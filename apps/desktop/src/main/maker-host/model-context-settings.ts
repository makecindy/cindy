import { getActiveCatalog } from './active-catalog.js';
import { readRemoteProviderRoute } from '../remote-agent/controller/deviceCatalog.desktop.js';
import { createModelContextProviderResolver } from './modelContextProvider.js';
import { isCodexGatewayWireModel, type AgentKind, type Catalog, type Effort } from '@cindy/model-providers';

import { desktopMakerLogger } from './logger-adapter.js';
import { readSessionContextWindowBudget } from './session-context-budget-store.js';
import {
  createSessionContextBudget,
  resolveProviderShareClientBudget,
  type SessionContextBudgetOpts,
} from './sessionContextBudgetCore.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { desktopCodexAuthAdapter, readClaudeApiKey } from './auth-adapters.js';
import { hasClaudeNativeLogin } from './claude-native-auth.js';
import { gatewayDefaultRouteDecision } from './provider-route.js';
import { resolveModelContextProviderId, resolveVerifiedContextWindow } from './catalog-to-descriptors.js';
import { readModelContextLimit } from './model-context-limit-store.js';
import { resolveRouteModelEfforts } from './routeModelEfforts.js';
import { resolveRouteContextWindowBounds } from '../../shared/sessionContextWindow.js';
import type { SessionContextWindowBounds } from '../../shared/sessionContextWindowBounds.js';
import { isSubscriptionAccountPoolProvider } from '../subscription-accounts/placement.js';

export const resolveDesktopModelContextProviderId = createModelContextProviderResolver({
  readGatewayKey: readClaudeApiKey, hasClaudeNativeLogin,
  hasCodexOAuthLogin: () => desktopCodexAuthAdapter.hasCodexOAuthLoginReadOnly(),
});

const desktopContextBudget = createSessionContextBudget({
  resolveContextProviderId: (catalog, agent, providerId, modelId) =>
    resolveDesktopModelContextProviderId(catalog, agent, providerId, modelId),
  readSessionContextWindowBudget: (sessionId) => readSessionContextWindowBudget(sessionId),
  isSubscriptionAccountPoolProvider,
  logger: { warn: (message, fields) => desktopMakerLogger.warn(message, fields) },
});

export async function readStoredSessionContextWindowBudget(sessionId: string): Promise<number | null> {
  return desktopContextBudget.readStoredSessionContextWindowBudget(sessionId);
}

export async function applySessionContextWindowBudgetToCreateOpts(
  sessionId: string,
  opts: SessionContextBudgetOpts,
  catalog: Pick<Catalog, 'providers'>,
): Promise<void> {
  return desktopContextBudget.applySessionContextWindowBudgetToCreateOpts(sessionId, opts, catalog);
}

export function resolveConfiguredContextWindow(
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
  sessionBudget?: number | null,
  verification?: 'required',
  options?: { ignoreHostModelLimit?: boolean },
): number | null {
  return desktopContextBudget.resolveConfiguredContextWindow(
    catalog, agent, providerId, modelId, sessionBudget, verification, options,
  );
}

export async function resolveDesktopHandoffWindow(
  sessionId: string,
  route: {
    agentKind: AgentKind | 'acp';
    model: string | null | undefined;
    providerId: string | null;
    agentDeviceId?: string | null;
    remoteHostId?: string | null;
    workingBudget?: number | null;
  },
): Promise<number | null> {
  const { agentKind, model, providerId, agentDeviceId, remoteHostId, workingBudget } = route;
  if (!model || remoteHostId || agentKind === 'acp') return null;
  if (!agentDeviceId) {
    return desktopContextBudget.resolveConfiguredContextWindow(
      getActiveCatalog(), agentKind, providerId, model, workingBudget ?? readSessionContextWindowBudget(sessionId), 'required',
    );
  }
  try {
    const remote = await readRemoteProviderRoute({ agentDeviceId, agentKind, model, providerId });
    if (isProviderShareAgentDeviceId(agentDeviceId)) {
      const shareBudget = resolveProviderShareClientBudget({
        agentDeviceId,
        agentKind,
        providerId: remote.provider.id,
        model,
        workingBudget,
        sessionBudget: readSessionContextWindowBudget(sessionId),
      });
      return remote.resolveHandoffWindow(shareBudget);
    }
    const verified = remote.verifiedContextWindow;
    return verified !== null && typeof workingBudget === 'number' && Number.isFinite(workingBudget) && workingBudget > 0
      ? Math.min(verified, workingBudget) : verified;
  } catch {
    return null;
  }
}

export function contextWindowBudgetChangesEffectiveWindow(input: {
  catalog: Pick<Catalog, 'providers'>;
  agent: AgentKind;
  providerId: string | null | undefined;
  modelId: string;
  previous: number | null;
  next: number | null;
  settledElsewhere?: boolean;
}): boolean {
  return desktopContextBudget.contextWindowBudgetChangesEffectiveWindow(input);
}

export function resolveSessionContextWindowBounds(input: {
  catalog: Pick<Catalog, 'providers'>;
  agent: AgentKind;
  providerId: string | null | undefined;
  modelId: string;
  budget?: number | null;
  budgetCustomized?: boolean;
}): SessionContextWindowBounds {
  return desktopContextBudget.resolveSessionContextWindowBounds(input);
}

export function resolveDesktopModelEfforts(
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
): readonly Effort[] | null {
  return resolveRouteModelEfforts(resolveDesktopModelContextProviderId, catalog, agent, providerId, modelId);
}
