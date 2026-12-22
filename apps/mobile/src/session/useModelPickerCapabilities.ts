import { useCallback, useLayoutEffect, useRef } from 'react';
import { MetadataSnapshotExpiry, REMOTE_CATALOG_REFRESH_WAIT_MS, readProviderMetadataContinuity } from '@cindy/device-link';
import type { AgentKind } from '@cindy/model-providers/types';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { normalizeMobileAgentCapabilities, type MobileAgentCapabilities } from './agentCapabilities';
import {
  agentCapabilitiesRequestedAt,
  getAgentCapabilitiesGeneration,
  buildAgentCapabilitiesCacheKey,
  getAgentCapabilitiesAccessRevision,
  getCachedAgentCapabilities,
  isAgentCapabilitiesFresh,
  isAgentCapabilitiesGenerationCurrent,
} from './agentCapabilitiesCache';
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';

type ReadCapabilities = (agent: AgentKind, catalogDeviceId: string | null) => Promise<unknown>;
export type ModelSelectionCapabilities = (
  agent: AgentKind,
  catalogDeviceId: string | null,
) => Promise<MobileAgentCapabilities | null>;

function capabilityDevice(host: string, catalog: string | null) {
  return catalog && !isProviderShareAgentDeviceId(catalog) ? catalog : host;
}

function requireCapabilities(raw: unknown) {
  const value = normalizeMobileAgentCapabilities(raw);
  if (!value) throw new Error('Capabilities unavailable');
  return value;
}

async function waitForCapabilities(request: Promise<MobileAgentCapabilities | null>, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel!: () => void;
  const interrupted = new Promise<null>((resolve, reject) => {
    cancel = () => resolve(null);
    signal.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => reject(new Error('Model capabilities timed out')), REMOTE_CATALOG_REFRESH_WAIT_MS);
  });
  try {
    return await Promise.race([request, interrupted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

export function useModelPickerCapabilities(
  visible: boolean,
  hostDeviceId: string,
  read: ReadCapabilities,
): ModelSelectionCapabilities {
  const opening = useRef<{
    signal: AbortSignal;
    snapshots: Map<string, { value: MobileAgentCapabilities; generation: number; accessRevision: number }>;
    expiry: MetadataSnapshotExpiry;
  } | null>(null);
  useLayoutEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const expiry = new MetadataSnapshotExpiry();
    opening.current = { signal: controller.signal, snapshots: new Map(), expiry };
    return () => {
      opening.current = null;
      expiry.clear();
      controller.abort();
    };
  }, [visible, hostDeviceId, read]);

  return useCallback<ModelSelectionCapabilities>(async (agent, catalogDeviceId) => {
    const current = opening.current;
    if (!current) return null;
    const deviceId = capabilityDevice(hostDeviceId, catalogDeviceId);
    const key = buildAgentCapabilitiesCacheKey(deviceId, agent);
    const generation = getAgentCapabilitiesGeneration(deviceId);
    const accessRevision = getAgentCapabilitiesAccessRevision(key);
    const snapshot = current.expiry.valid(key) ? current.snapshots.get(key) : undefined;
    const cached = isAgentCapabilitiesFresh(key) ? getCachedAgentCapabilities(key)
      : snapshot?.generation === generation && snapshot.accessRevision === accessRevision ? snapshot.value : null;
    const source = isProviderShareAgentDeviceId(catalogDeviceId) ? 'share' : catalogDeviceId ? 'remote' : 'host';
    mobileDebugLog('info', 'device-link', 'model selection capabilities', { agent, source, cached: !!cached });
    if (cached) return cached;

    const started = Date.now();
    try {
      const request = read(agent, catalogDeviceId).then(raw => {
        if (current.signal.aborted || !isAgentCapabilitiesGenerationCurrent(deviceId, generation)
          || getAgentCapabilitiesAccessRevision(key) !== accessRevision) return null;
        const value = requireCapabilities(raw);
        if (readProviderMetadataContinuity(raw)?.stale
          || !current.expiry.remember(key, raw, agentCapabilitiesRequestedAt(raw), () => current.snapshots.delete(key))) {
          throw new Error('Model capabilities expired');
        }
        current.snapshots.set(key, { generation, accessRevision, value });
        return value;
      });
      return await waitForCapabilities(request, current.signal);
    } catch (error) {
      mobileDebugLog('warn', 'device-link', 'model selection capabilities failed', {
        agent, source, elapsedMs: Date.now() - started,
      });
      throw error;
    }
  }, [hostDeviceId, read]);
}
