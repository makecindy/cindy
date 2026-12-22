import { fetchProviderModels, type ProviderModelsFetchSpec } from './provider-model-fetch.js';
import { outboundFetch } from './outbound-fetch.desktop.js';
import { probeProviderDeployment } from './providerProbeCommandsCore.js';

export function detectProviderDeployment(spec: ProviderModelsFetchSpec, signal: AbortSignal,
  fetchImpl: typeof fetch = outboundFetch, timeoutSignal?: (ms: number) => AbortSignal) {
  return probeProviderDeployment(spec, signal, fetchImpl, fetchProviderModels, timeoutSignal);
}
