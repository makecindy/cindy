import { useCallback, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import {
  hostProviderGroupsAllowed,
  hostRemoteTargetAllowed,
  hostRemoteTargetI18nKey,
  type HostRemoteTargetKind,
} from '../../shared/hostRemoteTargets';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare';
import { getReceivedProviderShare } from '../features/provider-share/providerShareStore';

const NO_CAPABILITIES: readonly string[] = [];
let capabilities: readonly string[] = NO_CAPABILITIES;
const listeners = new Set<() => void>();
let stopObserving: (() => void) | null = null;

function isClientMode(): boolean {
  return typeof window !== 'undefined' && window.electronAPI?.hostClientMode === true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stopObserving && isClientMode()) {
    stopObserving = window.electronAPI.hostConnection?.onStateChanged((state) => {
      const next = state.capabilities ?? NO_CAPABILITIES;
      if (next.length === capabilities.length && next.every((item, index) => item === capabilities[index])) return;
      capabilities = next;
      for (const notify of listeners) notify();
    }) ?? null;
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size || !stopObserving) return;
    stopObserving();
    stopObserving = null;
  };
}

function readCapabilities(): readonly string[] {
  return capabilities;
}

export function hostRemoteTargetKindOfAgentDevice(agentDeviceId: string): HostRemoteTargetKind {
  const shareId = providerShareIdOfAgentDeviceId(agentDeviceId);
  if (!shareId) return 'device';
  const region = getReceivedProviderShare(shareId)?.owner.region;
  return region && region !== CURRENT_CINDY_REGION ? 'share-cross-region' : 'share';
}

export interface HostClientTargets {
  clientMode: boolean;
  targetUnavailable: (kind: HostRemoteTargetKind) => string | null;
  agentDeviceUnavailable: (agentDeviceId: string | null | undefined) => string | null;
  providerGroupsUnavailable: string | null;
}

export function useHostClientTargets(): HostClientTargets {
  const { t } = useTranslation();
  const clientMode = isClientMode();
  const current = useSyncExternalStore(subscribe, readCapabilities, readCapabilities);
  const targetUnavailable = useCallback(
    (kind: HostRemoteTargetKind) => hostRemoteTargetAllowed(clientMode, current, kind) ? null : t(hostRemoteTargetI18nKey(kind)),
    [clientMode, current, t],
  );
  const agentDeviceUnavailable = useCallback(
    (agentDeviceId: string | null | undefined) =>
      agentDeviceId ? targetUnavailable(hostRemoteTargetKindOfAgentDevice(agentDeviceId)) : null,
    [targetUnavailable],
  );
  return {
    clientMode,
    targetUnavailable,
    agentDeviceUnavailable,
    providerGroupsUnavailable: hostProviderGroupsAllowed(clientMode, current) ? null : t('hostClient.providerGroup'),
  };
}

export function hostDraftTargetIssue(
  targets: HostClientTargets,
  draft: { deviceLinkDeviceId?: string | null; remoteHostId?: string | null; agentDeviceId?: string | null; providerGroupSelected?: boolean },
): string | null {
  if (draft.deviceLinkDeviceId) return null;
  if (draft.remoteHostId) return targets.targetUnavailable('ssh');
  if (draft.agentDeviceId) return targets.agentDeviceUnavailable(draft.agentDeviceId);
  return draft.providerGroupSelected ? targets.providerGroupsUnavailable : null;
}

export function resetHostClientTargetsForTests(): void {
  stopObserving?.();
  stopObserving = null;
  capabilities = NO_CAPABILITIES;
  listeners.clear();
}
