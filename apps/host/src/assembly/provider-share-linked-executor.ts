import {
  createProviderShareLinkedExecutorCore, type LinkedExecutorScope,
} from '../agent/wave4/providerShareLinkedExecutorCore.js';

export function createHostProviderShareLinkedExecutor(live: () => LinkedExecutorScope | null) {
  return createProviderShareLinkedExecutorCore(live);
}
