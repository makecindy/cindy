import type { AgentKind } from '@cindy/maker-core';
import { describeModelRouteRejection, type ModelRouteVerdict } from '../maker-host/model-route-guard.js';
import { assertSshCodexModel, readSshCodexModelList } from '../remote-ssh/codex-model-list.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface ModelRouteAdmissionPorts {
  listSshCodexProviders: typeof import('../maker-host/index.js').listSshCodexProviders;
  verdictForModelRoute: (agent: AgentKind, model: string, providerId: string | null) => Promise<ModelRouteVerdict>;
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
