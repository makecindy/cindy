import type { AgentKind } from '@cindy/maker-core';
import { findCatalogModel, isModelSelectableForNewRoute, type ProviderView } from '@cindy/model-providers';
import { describeModelRouteRejection, type ModelRouteVerdict } from '../maker-host/model-route-guard.js';
import { assertSshCodexModel, readSshCodexModelList } from '../remote-ssh/codex-model-list.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface ModelRouteAdmissionPorts {
  listSshCodexProviders: typeof import('../maker-host/index.js').listSshCodexProviders;
  verdictForModelRoute: (agent: AgentKind, model: string, providerId: string | null) => Promise<ModelRouteVerdict>;
}

export function assertStoredLocalModelAvailable(
  providers: readonly ProviderView[],
  agent: AgentKind,
  model: string,
  providerId: string | null | undefined,
): void {
  const provider = providers.find(candidate => candidate.id === providerId);
  const copy = findCatalogModel(provider, model, agent, { exact: true });
  if (!provider?.connected || provider.suspended || !copy || copy.disabled ||
      !isModelSelectableForNewRoute(copy, { userProvider: provider.source === 'user' })) {
    throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected model is unavailable; select a model again before sending');
  }
}

export async function assertModelRouteUsableWith(
  ports: ModelRouteAdmissionPorts,

  agent: AgentKind,
  model: string,
  providerId: string | null,
  remoteHostId?: string | null,
  unavailableCode?: 'MODEL_SELECTION_UNAVAILABLE',
): Promise<string | undefined> {
  const { listSshCodexProviders, verdictForModelRoute } = ports;
  if (agent === 'codex' && remoteHostId) {
    assertSshCodexModel(await readSshCodexModelList({ id: remoteHostId }, listSshCodexProviders), model, providerId);
    return undefined;
  }
  const verdict = await verdictForModelRoute(agent, model, providerId);
  if (verdict.kind === 'reject') {
    throwIpcError(
      verdict.reason === 'payment-required' || verdict.reason === 'upstream-application-required'
        ? 'INVALID_PARAMS'
        : unavailableCode ?? 'INVALID_PARAMS',
      describeModelRouteRejection(verdict.reason, model, providerId),
    );
  }
  return verdict.kind === 'reroute' ? verdict.providerId : undefined;
}
