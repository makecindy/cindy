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
  | { kind: 'saved'; providerId: string; agent: AgentKind }
  | { kind: 'adhoc'; spec: ProviderConnectionProbeSpec; savedProviderId?: string; savedModelsUrl?: string }
) & { requestId?: string; strategy?: 'auto' };
export type ProviderConnectionTestRequest = ProviderConnectionTestInput | { kind: 'cancel'; requestId: string };

export function mergeStoredProbeHeaders(
  storedHeaders: Record<string, string> | null | undefined,
  explicitHeaders: Record<string, string> | undefined,
  options?: { retainCredentialHeaders?: boolean },
): Record<string, string> | undefined {
  if (!storedHeaders) return explicitHeaders;
  const retainCredentialHeaders = options?.retainCredentialHeaders === true;
  const explicitNames = new Set(
    Object.keys(explicitHeaders ?? {}).map((name) => name.toLowerCase()),
  );
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(storedHeaders)) {
    const lower = name.toLowerCase();
    if (
      !retainCredentialHeaders &&
      (lower === 'authorization' || lower === 'x-api-key' || lower === 'x-goog-api-key')
    ) {
      continue;
    }
    if (explicitNames.has(lower)) continue;
    merged[name] = value;
  }
  for (const [name, value] of Object.entries(explicitHeaders ?? {})) merged[name] = value;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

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
