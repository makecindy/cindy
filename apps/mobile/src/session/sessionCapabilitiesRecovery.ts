import { useEffect, useRef, useState } from 'react';
import type { MobileAgentCapabilities } from './agentCapabilities';
import {
  buildAgentCapabilitiesCacheKey,
  evictAgentCapabilitiesForDevice,
  getCachedAgentCapabilities,
  isAgentCapabilitiesFresh,
} from './agentCapabilitiesCache';

export const HOST_CAPABILITY_PROBE_AGENTS = ['claude-code', 'codex', 'pi'] as const;
export type HostCapabilityProbeAgentKind = (typeof HOST_CAPABILITY_PROBE_AGENTS)[number];

export interface CachedHostCapabilitiesMatch {
  agentKind: HostCapabilityProbeAgentKind;
  capabilities: MobileAgentCapabilities;
  fresh: boolean;
}

export interface LoadHostCapabilitiesResult {
  agentKind: HostCapabilityProbeAgentKind;
  capabilities: MobileAgentCapabilities;
  raw: unknown;
}

export interface LoadHostCapabilitiesOutcome {
  result: LoadHostCapabilitiesResult | null;
  lastError: unknown;
  unsupported: boolean;
}

export function resolveHostCapabilityProbeAgents(
  preferredAgentKind: HostCapabilityProbeAgentKind,
  pluginEngineTask: boolean,
): readonly HostCapabilityProbeAgentKind[] {
  if (!pluginEngineTask) return [preferredAgentKind];
  return [
    preferredAgentKind,
    ...HOST_CAPABILITY_PROBE_AGENTS.filter((agentKind) => agentKind !== preferredAgentKind),
  ];
}

export function getCachedHostCapabilitiesForDevice(
  deviceId: string,
  preferredAgentKind: HostCapabilityProbeAgentKind,
  pluginEngineTask: boolean,
): CachedHostCapabilitiesMatch | null {
  if (!deviceId) return null;
  const probeAgents = resolveHostCapabilityProbeAgents(preferredAgentKind, pluginEngineTask);
  let fallback: CachedHostCapabilitiesMatch | null = null;
  for (const agentKind of probeAgents) {
    const key = buildAgentCapabilitiesCacheKey(deviceId, agentKind);
    const capabilities = getCachedAgentCapabilities(key);
    if (!capabilities) continue;
    const match: CachedHostCapabilitiesMatch = {
      agentKind,
      capabilities,
      fresh: isAgentCapabilitiesFresh(key),
    };
    if (!pluginEngineTask || capabilities.supportsSessionAgentSwitch === true) {
      return match;
    }
    if (!fallback) fallback = match;
  }
  return fallback;
}

export async function loadHostCapabilitiesWithFallback(options: {
  preferredAgentKind: HostCapabilityProbeAgentKind;
  pluginEngineTask: boolean;
  fetchCapabilities: (agentKind: HostCapabilityProbeAgentKind) => Promise<unknown>;
  normalize: (raw: unknown) => MobileAgentCapabilities | null;
  isCancelled?: () => boolean;
  shouldStopOnError?: (error: unknown) => boolean;
}): Promise<LoadHostCapabilitiesOutcome> {
  const probeAgents = resolveHostCapabilityProbeAgents(
    options.preferredAgentKind,
    options.pluginEngineTask,
  );
  let lastError: unknown = null;
  let unsupported = false;
  for (const agentKind of probeAgents) {
    if (options.isCancelled?.()) {
      return { result: null, lastError: null, unsupported: false };
    }
    try {
      const raw = await options.fetchCapabilities(agentKind);
      if (options.isCancelled?.()) {
        return { result: null, lastError: null, unsupported: false };
      }
      const capabilities = options.normalize(raw);
      if (capabilities) {
        return {
          result: { agentKind, capabilities, raw },
          lastError: null,
          unsupported: false,
        };
      }
      unsupported = true;
    } catch (error) {
      lastError = error;
      if (options.shouldStopOnError?.(error)) break;
    }
  }
  return { result: null, lastError, unsupported };
}

export interface SessionCapabilitiesRecoverySnapshot {
  deviceId: string;
  connectionEpoch: number;
  devicePresenceEpoch: number;
  online: boolean;
  targetAvailable: boolean;
  pickerOpen: boolean;
  hasCapabilities: boolean;
  capabilitiesLoading: boolean;
}

export function shouldRefreshSessionCapabilities(
  previous: SessionCapabilitiesRecoverySnapshot | null,
  current: SessionCapabilitiesRecoverySnapshot,
): boolean {
  if (!current.deviceId || !previous || previous.deviceId !== current.deviceId) return false;
  if (!current.online || !current.targetAvailable) return false;
  if (
    previous.connectionEpoch !== current.connectionEpoch
    || previous.devicePresenceEpoch !== current.devicePresenceEpoch
    || !previous.online
    || !previous.targetAvailable
  ) {
    return true;
  }
  return !previous.pickerOpen && current.pickerOpen && !current.hasCapabilities && !current.capabilitiesLoading;
}

export interface UseSessionCapabilitiesRefreshNonceOptions extends SessionCapabilitiesRecoverySnapshot {
  secondaryDeviceId?: string | null;
  onAgentsChanged?: (listener: (deviceId: string) => void) => () => void;
}

export function useSessionCapabilitiesRefreshNonce({
  deviceId,
  secondaryDeviceId,
  connectionEpoch,
  devicePresenceEpoch,
  online,
  targetAvailable,
  pickerOpen,
  hasCapabilities,
  capabilitiesLoading,
  onAgentsChanged,
}: UseSessionCapabilitiesRefreshNonceOptions): number {
  const [nonce, setNonce] = useState(0);
  const previousRef = useRef<SessionCapabilitiesRecoverySnapshot | null>(null);

  useEffect(() => {
    if (!deviceId) {
      previousRef.current = null;
      return;
    }
    const current: SessionCapabilitiesRecoverySnapshot = {
      deviceId,
      connectionEpoch,
      devicePresenceEpoch,
      online,
      targetAvailable,
      pickerOpen,
      hasCapabilities,
      capabilitiesLoading,
    };
    const previous = previousRef.current;
    previousRef.current = current;
    if (shouldRefreshSessionCapabilities(previous, current)) {
      setNonce((value) => value + 1);
    }
  }, [
    capabilitiesLoading,
    connectionEpoch,
    deviceId,
    devicePresenceEpoch,
    hasCapabilities,
    online,
    pickerOpen,
    targetAvailable,
  ]);

  useEffect(() => {
    if (!deviceId || !onAgentsChanged) return;
    return onAgentsChanged((changedDeviceId) => {
      if (changedDeviceId !== deviceId && changedDeviceId !== secondaryDeviceId) return;
      evictAgentCapabilitiesForDevice(changedDeviceId);
      setNonce((value) => value + 1);
    });
  }, [deviceId, onAgentsChanged, secondaryDeviceId]);

  return nonce;
}
