import { createProviderShareAvailabilityGate } from '../agent/wave4/providerShareAvailabilityGateCore.js';
import {
  createExecutorProof, type ExecutorProofInputs, type ExecutorSource,
} from '../agent/wave4/providerShareExecutorProofCore.js';
import { createShareProofDispatch, type ShareDispatchInputs } from '../agent/wave4/providerShareProofDispatchCore.js';
import type { ShareWriteAuthority } from '../agent/wave4/providerShareWriteAuthorityCore.js';

export interface HostShareExecutorProofInputs {
  authority: Pick<ShareWriteAuthority, 'capture'>;
  lifecycle: {
    runtimeKey(): string | null;
    listSource(shareId: string): ExecutorSource;
  };
  routes(): { allowsLegacy(): boolean; route(shareId: string): unknown } | null;
  executors: ExecutorProofInputs;
  deviceId: ShareDispatchInputs['deviceId'];
  complete: ShareDispatchInputs['complete'];
  pending: ShareDispatchInputs['pending'];
}

export function createHostShareExecutorProof(inputs: HostShareExecutorProofInputs) {
  const proof = createExecutorProof(inputs.executors);
  const dispatch = createShareProofDispatch({
    capture: () => inputs.authority.capture(),
    runtimeKey: () => inputs.lifecycle.runtimeKey(),
    deviceId: () => inputs.deviceId(),
    complete: () => inputs.complete(),
    pending: key => inputs.pending(key),
  }, {
    proof,
    legacy(shareId, execution) {
      const gate = createProviderShareAvailabilityGate({
        routes() {
          const store = inputs.routes();
          return store && {
            allowsLegacy: () => store.allowsLegacy() === true,
            route: id => store.route(id) === null ? null : { blocked: true },
          };
        },
        listSource: id => inputs.lifecycle.listSource(id),
        executorProof: id => id === execution.epoch.shareId && proof.current(execution) ? 'legacy' : 'unknown',
      });
      return gate.blocked(shareId) === null;
    },
  });
  function executorProof(shareId: string): ExecutorSource {
    const result = proof.inspect(shareId);
    if (result.source !== 'legacy') return result.source;
    try {
      const { epoch } = result.execution;
      return inputs.lifecycle.runtimeKey() === epoch.scope && inputs.deviceId() === epoch.deviceId &&
        proof.current(result.execution) ? 'legacy' : 'unknown';
    } catch {
      return 'unknown';
    }
  }
  return { evidence: { executorProof }, prepare: dispatch.prepare };
}
