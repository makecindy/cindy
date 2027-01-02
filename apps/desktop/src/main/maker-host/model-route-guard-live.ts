import {
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';

import { resolveNewTaskDefaultRoute } from '../../shared/draftModelCalibration.js';
import { checkDeviceRoute } from '../remote-agent/controller/deviceRouteCheck.js';
import { activeOwnerScopeKey, getActiveAppSession } from '../appSessionState.js';
import { resolveScheduledModelSelection, resolveScheduledModelSelectionWithRefresh, type ScheduledModelSelection } from '../maker-ipc/scheduledModelSelection';
import { visibleDiscoveryProviders } from '../maker-ipc/orcaProviderRoutingContext.js';
import { getDesktopProviderService } from './createDesktopProviderService.js';
import { refreshSubscriptionPoolCodexModels } from '../subscription-accounts/runtime.js';
import { getActiveCatalog } from './active-catalog.js';
import { createOneShotRouteGuard } from './oneShotRouteGuardCore.js';
import {
  pinExclusiveSessionProviderWithProviders,
  resolveLenientSessionRouteWithProviders,
  verdictForModelRouteWithProviders,
} from './model-route-guard-catalog.js';
import { getNewTaskDraftSelection } from './newMakerDefaultsCache.js';
import { getModelVisibilityMirrorSnapshot } from './model-visibility-mirror.js';
import { resolveDefaultScheduleRouteFromProviders, readScheduleRouteCopyCapabilities } from './schedulerModelRouteCore.js';
import type { ModelRouteVerdict } from './model-route-guard.js';

async function listRouteGuardProviders(
  catalog = getActiveCatalog(),
): Promise<ProviderView[]> {
  return getDesktopProviderService().listProviders({ catalog });
}

function listTrustedDefaultRouteProviders(): Promise<ProviderView[]> {
  return getDesktopProviderService().listProviders({
    allowSideEffects: true,
    waitForDiscovery: true,
    getCatalog: getActiveCatalog,
  });
}

export async function resolveDefaultScheduleRoute(
  agent: AgentKind,
  preferredProviderId?: string | null,
  modelId?: string,
): Promise<{ model: string; providerId: string | null; catalogKnown?: boolean } | null> {
  const views = await listTrustedDefaultRouteProviders();
  if (modelId?.trim()) {
    return resolveDefaultScheduleRouteFromProviders(views, () => null, agent, preferredProviderId, modelId);
  }
  const visibility = getModelVisibilityMirrorSnapshot(views, true);
  return resolveDefaultScheduleRouteFromProviders(
    visibleDiscoveryProviders(views, (kind, providerId, model) => visibility[`${kind}:${providerId}:${model}`]),
    () => getNewTaskDraftSelection(activeOwnerScopeKey(), agent),
    agent,
    preferredProviderId,
  );
}

export async function resolveNewTaskDefaultModelRoute(
  agent: AgentKind,
  requiredProviderId?: string | null,
): Promise<{ model: string; providerId: string } | null> {
  return resolveNewTaskDefaultRoute({
    providers: await listTrustedDefaultRouteProviders(),
    agent,
    draft: getNewTaskDraftSelection(activeOwnerScopeKey(), agent),
    requiredProviderId,
  });
}

export async function verdictForModelRoute(
  agent: AgentKind,
  model: string,
  providerId: string | null,
): Promise<ModelRouteVerdict> {
  return verdictForModelRouteWithProviders(listRouteGuardProviders, agent, model, providerId);
}

export async function pinExclusiveSessionProvider(
  agent: AgentKind,
  model: string,
  providerId: string | null,
): Promise<string | undefined> {
  return pinExclusiveSessionProviderWithProviders(listRouteGuardProviders, agent, model, providerId);
}

export { shouldApplyExclusiveProviderRerouteLive } from './model-route-guard-catalog.js';

export async function resolveLenientSessionRoute(
  agent: AgentKind,
  model: string | undefined,
  providerId: string | null,
  opts: { fallbackModel?: string; desiredEffort?: string; desiredFastMode?: boolean | 'ultrafast' } = {},
): Promise<{
  model?: string;
  providerId: string | null;
  degraded: boolean;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}> {
  return resolveLenientSessionRouteWithProviders(listRouteGuardProviders, agent, model, providerId, opts);
}

export async function resolveScheduledModelSelectionLive(
  selection: ScheduledModelSelection,
  readRemoteProviders?: (agentDeviceId: string) => Promise<ProviderView[]>,
): Promise<ScheduledModelSelection> {
  if (selection.agentKind === 'acp') {
    throw new Error('Plugin engines are not resolved through the built-in catalog');
  }
  const builtinSelection = { ...selection, agentKind: selection.agentKind };
  if (builtinSelection.agentDeviceId) {
    if (!readRemoteProviders) throw new Error('Scheduled remote model resolution is not available');
    let views: ProviderView[] = [];
    const rejection = await checkDeviceRoute(async () => {
      views = await readRemoteProviders(builtinSelection.agentDeviceId!);
      return views;
    }, builtinSelection.agentKind, builtinSelection.providerId, builtinSelection.model);
    if (rejection) throw new Error(`Scheduled remote model route unavailable: ${rejection}`);
    return resolveScheduledModelSelection(builtinSelection, views);
  }
  const generation = getActiveAppSession().generation;
  return resolveScheduledModelSelectionWithRefresh(builtinSelection, {
    readProviders: () => getDesktopProviderService().listProviders({
      allowSideEffects: false, getCatalog: getActiveCatalog,
    }),
    refreshProvider: providerId => refreshSubscriptionPoolCodexModels(true, providerId),
    assertCurrent: () => {
      if (getActiveAppSession().generation !== generation) throw new Error('Owner changed during model discovery');
    },
  });
}

export async function resolveRouteCopyCapabilities(
  agent: AgentKind,
  providerId: string,
  modelId: string,
): Promise<{
  efforts: readonly string[];
  defaultEffort: string | null;
  supportsFastMode: boolean;
  supportsUltrafastMode?: boolean;
} | null> {
  let views: ProviderView[];
  try {
    views = await listRouteGuardProviders();
  } catch {
    return null;
  }
  return readScheduleRouteCopyCapabilities(views, agent, providerId, modelId);
}

const oneShotRouteDisabled = createOneShotRouteGuard({ listRouteGuardProviders, verdictForModelRoute });

export function isAgentOneShotRouteDisabled(
  ...args: Parameters<typeof oneShotRouteDisabled>
): ReturnType<typeof oneShotRouteDisabled> {
  return oneShotRouteDisabled(...args);
}
