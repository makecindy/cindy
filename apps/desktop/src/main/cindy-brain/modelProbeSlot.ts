import type { GhostModelProbeRequest, GhostModelProbeResult } from '@cindy/plugin-protocol';
import type { ProviderConnectionTestInput, ProviderConnectionTestResult } from '../../shared/providerConnectionTest.js';

export interface ModelProbeSlotDeps {
  assertSessionActive?: () => void;
  isProviderMutating?: (providerId: string) => boolean;
  isCustomProvider(providerId: string): boolean;
  testConnection(input: ProviderConnectionTestInput, signal?: AbortSignal): Promise<ProviderConnectionTestResult>;
}

export async function runDesktopModelProbe(
  query: GhostModelProbeRequest,
  deps: ModelProbeSlotDeps,
  signal?: AbortSignal,
): Promise<GhostModelProbeResult> {
  deps.assertSessionActive?.();
  if (!deps.isCustomProvider(query.providerId)) {
    return { ok: false, supported: false, latencyMs: 0, code: 'UNSUPPORTED_PROVIDER' };
  }
  if (deps.isProviderMutating?.(query.providerId)) {
    throw new Error('PROVIDER_CONFIG_MUTATING');
  }
  const result = await deps.testConnection(
    { kind: 'saved', providerId: query.providerId, agent: query.agent, modelId: query.modelId },
    signal,
  );
  deps.assertSessionActive?.();
  if (deps.isProviderMutating?.(query.providerId)) {
    throw new Error('PROVIDER_CONFIG_MUTATING');
  }
  return {
    ok: result.ok,
    supported: true,
    latencyMs: Number.isFinite(result.latencyMs) && result.latencyMs >= 0 ? Math.round(result.latencyMs) : 0,
    ...(result.code ? { code: result.code } : {}),
    ...(result.status !== undefined ? { status: result.status } : {}),
    ...(result.detail ? { detail: result.detail } : {}),
    ...(result.billingCode ? { billingCode: result.billingCode } : {}),
    ...(result.retryAt !== undefined ? { retryAt: result.retryAt } : {}),
  };
}
