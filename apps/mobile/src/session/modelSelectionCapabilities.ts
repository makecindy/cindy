import { REMOTE_CATALOG_REFRESH_WAIT_MS, readProviderMetadataContinuity } from '@cindy/device-link';
import type { AgentKind } from '@cindy/model-providers/types';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { normalizeMobileAgentCapabilities, type MobileAgentCapabilities } from './agentCapabilities';
import {
  buildAgentCapabilitiesCacheKey,
  commitAgentCapabilities,
  getAgentCapabilitiesAccessRevision,
  getAgentCapabilitiesGeneration,
  getCachedAgentCapabilities,
  isAgentCapabilitiesFresh,
  isAgentCapabilitiesGenerationCurrent,
} from './agentCapabilitiesCache';
import { isRetryableAgentCapabilitiesError } from './loadMobileAgentCapabilities';
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';

export const MODEL_SELECTION_WAIT_MS = 8_000;
export const MODEL_SELECTION_RETRY_DELAY_MS = 300;

export type ReadModelCapabilities = (agent: AgentKind, catalogDeviceId: string | null) => Promise<unknown>;
export type ModelSelectionCapabilities = (
  agent: AgentKind,
  catalogDeviceId: string | null,
) => Promise<MobileAgentCapabilities | null>;

export class ModelComputerUnresponsiveError extends Error {
  constructor(readonly deviceId: string) {
    super('Model computer did not respond');
  }
}

export function modelSelectionCapabilityReader(
  hostDeviceId: string,
  read: ReadModelCapabilities,
  signal?: AbortSignal,
): ModelSelectionCapabilities {
  return async (agent, catalogDeviceId) => {
    if (signal?.aborted) return null;
    const share = isProviderShareAgentDeviceId(catalogDeviceId);
    const deviceId = catalogDeviceId && !share ? catalogDeviceId : hostDeviceId;
    const source = share ? 'share' : catalogDeviceId ? 'remote' : 'host';
    const key = buildAgentCapabilitiesCacheKey(deviceId, agent);
    const cached = isAgentCapabilitiesFresh(key) ? getCachedAgentCapabilities(key) : null;
    mobileDebugLog('info', 'device-link', 'model selection capabilities', { agent, source, cached: !!cached });
    if (cached) return cached;

    const started = Date.now();
    let settled = false;
    const readOnce = async () => {
      const generation = getAgentCapabilitiesGeneration(deviceId);
      const accessRevision = getAgentCapabilitiesAccessRevision(key);
      const raw = await read(agent, catalogDeviceId);
      if (signal?.aborted) return null;
      if (!isAgentCapabilitiesGenerationCurrent(deviceId, generation)
        || getAgentCapabilitiesAccessRevision(key) !== accessRevision) throw new Error('Capabilities read superseded');
      const value = normalizeMobileAgentCapabilities(raw);
      if (!value || !commitAgentCapabilities(deviceId, agent, generation, value, raw)
        || readProviderMetadataContinuity(raw)?.stale) throw new Error('Capabilities unavailable');
      return value;
    };
    const readWithRetry = async () => {
      try {
        return await readOnce();
      } catch (error) {
        if (settled || !isRetryableAgentCapabilitiesError(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, MODEL_SELECTION_RETRY_DELAY_MS));
        if (settled) throw error;
        return readOnce();
      }
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel!: () => void;
    const interrupted = new Promise<MobileAgentCapabilities | null>((resolve, reject) => {
      cancel = () => resolve(null);
      signal?.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => {
        const lastKnown = getCachedAgentCapabilities(key);
        if (lastKnown) resolve(lastKnown);
        else timer = setTimeout(
          () => reject(new ModelComputerUnresponsiveError(deviceId)),
          MODEL_SELECTION_WAIT_MS - REMOTE_CATALOG_REFRESH_WAIT_MS,
        );
      }, REMOTE_CATALOG_REFRESH_WAIT_MS);
    });
    try {
      return await Promise.race([readWithRetry(), interrupted]);
    } catch (error) {
      const retryable = isRetryableAgentCapabilitiesError(error);
      const lastKnown = retryable ? getCachedAgentCapabilities(key) : null;
      if (lastKnown) return lastKnown;
      mobileDebugLog('warn', 'device-link', 'model selection capabilities failed', {
        agent, source, elapsedMs: Date.now() - started,
      });
      throw retryable ? new ModelComputerUnresponsiveError(deviceId) : error;
    } finally {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  };
}
