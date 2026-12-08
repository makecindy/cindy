import type { AgentKind } from '@cindy/maker-core';
import { findCatalogModel, type ProviderView } from '@cindy/model-providers';

import { readProviderGroupSummary } from '../../../shared/providerGroup.js';

export function deviceOffersModel(
  views: readonly ProviderView[],
  agent: AgentKind,
  providerId: string | null,
  modelId: string,
): boolean {
  return classifyDeviceRoute(views, agent, providerId, modelId) === null;
}

function classifyDeviceRoute(
  views: readonly ProviderView[], agent: AgentKind, providerId: string | null, modelId: string,
): 'not-offered' | 'provider-disconnected' | null {
  let disconnected = false;
  for (const view of views) {
    if (view.removed || (providerId !== null && view.id !== providerId)) continue;
    const canSelect = view.connected || !!readProviderGroupSummary((view as { group?: unknown }).group, view.id);
    const model = findCatalogModel(view, modelId, agent, { exact: !canSelect });
    if (!model) continue;
    if (canSelect) return null;
    if (!view.suspended && !view.routing?.[agent]?.disabled && !model.disabled && model.status !== 'retired') {
      disconnected = true;
    }
  }
  return disconnected ? 'provider-disconnected' : 'not-offered';
}

export type ProviderShareRouteRejection =
  | 'REMOTE_AGENT_SHARE_PAUSED'
  | 'REMOTE_AGENT_SHARE_REMOVED'
  | 'REMOTE_AGENT_SHARE_UNAVAILABLE'
  | 'REMOTE_AGENT_SHARE_LEGACY_DISABLED';

export type DeviceRouteRejection = 'unreachable' | 'provider-disconnected' | 'not-offered' | ProviderShareRouteRejection;

const SHARE_REJECTION = /^\[(REMOTE_AGENT_SHARE_(?:PAUSED|REMOVED|UNAVAILABLE|LEGACY_DISABLED))\]/;

export async function checkDeviceRoute(
  readViews: () => Promise<ProviderView[]>,
  agent: AgentKind,
  providerId: string | null,
  modelId: string,
): Promise<DeviceRouteRejection | null> {
  let views: ProviderView[];
  try {
    views = await readViews();
  } catch (error) {
    const share = SHARE_REJECTION.exec(error instanceof Error ? error.message : '')?.[1];
    return share ? share as ProviderShareRouteRejection : 'unreachable';
  }
  return classifyDeviceRoute(views, agent, providerId, modelId);
}
