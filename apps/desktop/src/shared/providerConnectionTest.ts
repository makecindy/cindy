import type { AgentKind, PiModelApi, ProviderWireProtocol, ProviderProtocolCandidate } from '@cindy/model-providers';
import type { ProviderErrorCode } from './providerErrors';
import type { ProviderBillingCode } from '@cindy/maker-shared/error-redaction';

export interface ProviderConnectionProbeSpec {
  agent: AgentKind;
  baseUrl: string;
  modelId: string;
  authMethod?: 'apiKey' | 'oauth' | 'none';
  wireProtocol?: ProviderWireProtocol;
  api?: PiModelApi;
  catalogPresetId?: string;
  requestPath?: string;
  apiKey?: string | null;
  headers?: Record<string, string>;
}
export type ProviderConnectionTestInput = (
  | { kind: 'saved'; providerId: string; agent: AgentKind; modelId?: string; requireGeneration?: boolean }
  | { kind: 'adhoc'; spec: ProviderConnectionProbeSpec }
) & { requestId?: string; strategy?: 'auto' };
export type ProviderConnectionTestRequest = ProviderConnectionTestInput | { kind: 'cancel'; requestId: string };
export type ProtocolProbeDecision = 'success' | 'next' | 'blocked' | 'inconclusive' | 'cancelled';
export interface ProtocolProbeAttempt extends ProviderProtocolCandidate {
  code?: ProviderErrorCode;
  status?: number;
  decision: ProtocolProbeDecision;
}
export interface ProviderConnectionTestResult {
  ok: boolean;
  code?: ProviderErrorCode;
  billingCode?: ProviderBillingCode;
  retryAt?: number;
  status?: number;
  latencyMs: number;
  detail?: string;
  modelId?: string;
  decision?: ProtocolProbeDecision;
  selected?: ProviderProtocolCandidate;
  attempts?: ProtocolProbeAttempt[];
}
