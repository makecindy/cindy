import { isModelDisabledWithUniqueLegacyBasename, isProviderDisabled } from '@cindy/model-providers';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import type { GhostModelProbeRequest, GhostModelProbeResult } from '@cindy/plugin-protocol';
import type { ProviderConnectionTestInput, ProviderConnectionTestResult } from '../../shared/providerConnectionTest.js';

export function assertModelProbeEnabled(query: GhostModelProbeRequest): void {
  const access = readModelDisableOverrides();
  const provider = getActiveCatalog().providers.find(item => item.id === query.providerId);
  const models = provider?.models[query.agent]?.map(model => model.id) ?? [];
  if (isProviderDisabled(access, query.providerId) || isModelDisabledWithUniqueLegacyBasename(access, query.providerId, query.modelId, models))
    throw new Error('PERMISSION_DENIED');
}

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
  signal?.throwIfAborted();
  deps.assertSessionActive?.();
  if (!deps.isCustomProvider(query.providerId)) {
    return { ok: false, supported: false, latencyMs: 0, code: 'UNSUPPORTED_PROVIDER' };
  }
  if (deps.isProviderMutating?.(query.providerId)) {
    throw new Error('PROVIDER_CONFIG_MUTATING');
  }
  const result = await deps.testConnection(
    { kind: 'saved', providerId: query.providerId, agent: query.agent, modelId: query.modelId, requireGeneration: true },
    signal,
  );
  signal?.throwIfAborted();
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
  };
}
