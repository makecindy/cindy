import type { RemoteAgentHostDeps } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import {
  createProviderShareExecutionCore, type ShareExecutionScope,
} from '../agent/wave4/providerShareExecutionCore.js';

export function createHostProviderShareExecution(live: () => ShareExecutionScope | null) {
  const { pruneReshares, ...guest } = createProviderShareExecutionCore(live);
  return {
    guest: guest satisfies Required<Pick<RemoteAgentHostDeps,
      'providerAccess' | 'bindGuestProviderRoute' | 'captureGuestExecution' | 'reshare'>>,
    membership: { pruneReshares },
  };
}
