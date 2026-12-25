import {
  connectedProvidersForAgent,
  isModelSelectableForNewRoute,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';
import type { AgentKind } from '@/hooks/useAgentCapabilities';
import { pickConnectedModelForAgent } from '@/lib/draftModelCalibration';
import { isCloudDeviceId } from '@cindy/device-link';

export function pickCloudDraftModel(input: {
  catalogDeviceId: string | null | undefined;
  providers: readonly ProviderView[] | undefined;
  agentKind: AgentKind | undefined;
  providerId: string | null;
  wantedModel: string | undefined;
  explicit: boolean;
}): { model: CatalogModel; providerId: string } | null | undefined {
  const { catalogDeviceId, providers, agentKind, providerId, wantedModel, explicit } = input;
  if (!providers || !agentKind || !isCloudDeviceId(catalogDeviceId)) return undefined;
  const connected = connectedProvidersForAgent([...providers], agentKind)
    .filter((p) => !p.modelDiscoveryFailure)
    .map((p) => ({
      ...p,
      models: {
        ...p.models,
        [agentKind]: (p.models[agentKind] ?? []).filter((m) =>
          isModelSelectableForNewRoute(m, { userProvider: p.source === 'user' }),
        ),
      },
    }));
  const preferred = connected.find(
    (p) => p.id === providerId && (p.models[agentKind]?.length ?? 0) > 0,
  );
  const pool = preferred ? [preferred] : connected;
  const retained = explicit
    ? pool.find((p) => p.models[agentKind]?.some((m) => m.id === wantedModel))
    : undefined;
  const picked =
    retained && wantedModel
      ? { providerId: retained.id, model: wantedModel }
      : pickConnectedModelForAgent(pool, agentKind, explicit ? '' : (wantedModel ?? ''));
  const model = picked
    ? connected
        .find((p) => p.id === picked.providerId)
        ?.models[agentKind]?.find((m) => m.id === picked.model)
    : undefined;
  return picked && model ? { model, providerId: picked.providerId } : null;
}
