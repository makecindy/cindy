import { subscribeColdStart } from './mobileColdStartCache';
import { getSelfHostedRelayRouteGeneration } from '@/device-link/selfHostedRelayRouting';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import {
  NEW_SESSION_AGENT_OPTIONS,
  hostDraftModelGroupFromDefaults,
  hostDraftRuntimeFromDefaults,
  isExpandedModelGroupId,
  isHostDraftDefaultsReady,
  type NewSessionDraft,
  type NewSessionAgentKind,
  type NewSessionRuntime,
} from './newSession';
import {
  cacheNewSessionHostDefaults,
  getNewSessionHostDefaults,
  rememberNewSessionHostModelGroup,
  rememberNewSessionHostRuntime,
  subscribeNewSessionHostModelGroupPush,
  type NewSessionHostDefaults,
} from './newSessionHostDefaultsCache';

export interface HostLiveModelGroupState {
  deviceId: string;
  selection: { type: 'route'; id: string } | null;
  pushed?: true;
  locallyApplied?: true;
}

export function nextHostModelGroupSyncKey(
  currentKey: string | null,
  selectedDeviceId: string,
  update: HostLiveModelGroupState,
  userTouchedRuntime: boolean,
): string | null {
  if (update.deviceId !== selectedDeviceId) return currentKey;
  if (userTouchedRuntime && !update.pushed && !update.locallyApplied) return currentKey;
  return JSON.stringify([selectedDeviceId, update.selection?.id ?? null]);
}

export function useNewSessionHostDefaults({
  selectedDeviceId, deviceLinkStatus, maker, openLink, outboxOwner, remoteAgentChoice, draft
}: {
  selectedDeviceId: string;
  deviceLinkStatus: string;
  maker: Pick<MobileMakerTransport, 'getNewMakerDefaults' | 'applyNewMakerDraftPref'>;
  openLink: (deviceId: string) => Promise<unknown>;
  outboxOwner: MobileAuthOwnerGeneration;
  remoteAgentChoice: unknown;
  draft: NewSessionDraft;
}) {
  const selectedDeviceRef = useRef(selectedDeviceId);
  const deviceSelectionSeqRef = useRef(0);
  if (selectedDeviceRef.current !== selectedDeviceId) {
    selectedDeviceRef.current = selectedDeviceId;
    deviceSelectionSeqRef.current += 1;
  }
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [hostDraftDefaults, setHostDraftDefaults] = useState<NewSessionHostDefaults | null>(
    () => getNewSessionHostDefaults(selectedDeviceId),
  );
  const effectiveHostDraftDefaults = hostDraftDefaults?.deviceId === selectedDeviceId
    ? hostDraftDefaults
    : getNewSessionHostDefaults(selectedDeviceId);
  const hostDraftDefaultsRef = useRef(effectiveHostDraftDefaults);
  hostDraftDefaultsRef.current = effectiveHostDraftDefaults;
  const [hostLiveModelGroup, setHostLiveModelGroup] = useState<HostLiveModelGroupState | null>(null);
  const modelGroupUpdateSeqRef = useRef(0);
  useEffect(() => subscribeColdStart(() => {
    const next = getNewSessionHostDefaults(selectedDeviceId);
    hostDraftDefaultsRef.current = next;
    setHostDraftDefaults(next);
  }), [selectedDeviceId]);
  const hostDraftDefaultsLoadRef = useRef<{
    deviceId: string;
    byAgent: Partial<Record<NewSessionAgentKind, Promise<void>>>;
  } | null>(null);
  useEffect(() => {
    const deviceId = selectedDeviceId;
    const owner = getMobileAuthOwner();
    const relayGeneration = getSelfHostedRelayRouteGeneration();
    const modelGroupSeqAtStart = modelGroupUpdateSeqRef.current;
    const cached = getNewSessionHostDefaults(deviceId);
    hostDraftDefaultsRef.current = cached;
    setHostDraftDefaults(cached);
    setHostLiveModelGroup(null);
    if (!deviceId || deviceLinkStatus !== 'online' || !owner.accountKey) return undefined;
    let cancelled = false;
    const successfulAgents = new Set<NewSessionAgentKind>();
    const isCurrent = () => !cancelled && isMobileAuthOwnerCurrent(owner) && relayGeneration === getSelfHostedRelayRouteGeneration();
    const unsubscribe = subscribeNewSessionHostModelGroupPush((sourceDeviceId, selection) => {
      if (sourceDeviceId !== deviceId || !isCurrent()) return;
      modelGroupUpdateSeqRef.current += 1;
      rememberNewSessionHostModelGroup(deviceId, selection);
      const next = getNewSessionHostDefaults(deviceId);
      hostDraftDefaultsRef.current = next;
      setHostDraftDefaults(next);
      setHostLiveModelGroup({ deviceId, selection, pushed: true });
    });
    const readAgent = async (agentKind: NewSessionAgentKind): Promise<{
      runtime: NewSessionRuntime | null;
      selectedModelGroup?: { type: 'route'; id: string } | null;
    } | null> => {
      for (let attempt = 0; ; attempt += 1) {
        const defaults = await withTransientRemoteRetry(async () => {
          await openLink(deviceId);
          return maker.getNewMakerDefaults(agentKind);
        }, { maxAttempts: 2 }).catch(() => undefined);
        if (!isCurrent()) return null;
        if (defaults === undefined || isHostDraftDefaultsReady(defaults) || attempt >= 2) {
          if (!isHostDraftDefaultsReady(defaults)) {
            return { runtime: getNewSessionHostDefaults(deviceId)?.byAgent[agentKind] ?? null };
          }
          successfulAgents.add(agentKind);
          return {
            runtime: hostDraftRuntimeFromDefaults(defaults, agentKind),
            selectedModelGroup: hostDraftModelGroupFromDefaults(defaults),
          };
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 1_500));
        if (!isCurrent()) return null;
      }
    };
    const byAgent = Object.fromEntries(NEW_SESSION_AGENT_OPTIONS.map(({ kind }) => [kind, readAgent(kind).then((result) => {
      if (!isCurrent() || !result) return;
      const { runtime } = result;
      const liveModelGroup =
        modelGroupUpdateSeqRef.current === modelGroupSeqAtStart ? result.selectedModelGroup : undefined;
      const snapshot: NewSessionHostDefaults = {
        deviceId,
        byAgent: { ...hostDraftDefaultsRef.current?.byAgent, [kind]: runtime, ...hostChoiceOverridesRef.current.get(deviceId) },
        ...(liveModelGroup !== undefined
          ? { selectedModelGroup: liveModelGroup }
          : hostDraftDefaultsRef.current?.selectedModelGroup !== undefined
            ? { selectedModelGroup: hostDraftDefaultsRef.current.selectedModelGroup }
            : {}),
      };
      const cacheable: NewSessionHostDefaults = {
        deviceId,
        byAgent: {
          ...cached?.byAgent,
          [kind]: runtime,
          ...hostChoiceOverridesRef.current.get(deviceId),
        },
        ...(liveModelGroup !== undefined ? { selectedModelGroup: liveModelGroup } : {}),
      };
      const remembered = successfulAgents.has(kind) ? cacheNewSessionHostDefaults(cacheable, cached) : getNewSessionHostDefaults(deviceId);
      const next: NewSessionHostDefaults = {
        ...snapshot,
        byAgent: { ...snapshot.byAgent, ...remembered?.byAgent, ...hostChoiceOverridesRef.current.get(deviceId) },
        ...(remembered?.selectedModelGroup !== undefined ? { selectedModelGroup: remembered.selectedModelGroup } : {}),
      };
      hostDraftDefaultsRef.current = next;
      setHostDraftDefaults(next);
      if (liveModelGroup !== undefined) {
        setHostLiveModelGroup((prev) => (
          prev && prev.deviceId === deviceId && prev.selection?.id === liveModelGroup?.id
            && (prev.selection === null) === (liveModelGroup === null)
            ? prev
            : { deviceId, selection: liveModelGroup }
        ));
      }
    })]));
    hostDraftDefaultsLoadRef.current = { deviceId, byAgent };
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [deviceLinkStatus, maker, openLink, selectedDeviceId, outboxOwner]);
  const waitHostDraftDefaults = useCallback(async (deviceId: string, agentKind: NewSessionAgentKind) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (hostDraftDefaultsRef.current?.deviceId === deviceId
        && agentKind in hostDraftDefaultsRef.current.byAgent) return;
      const load = hostDraftDefaultsLoadRef.current;
      if (!load || load.deviceId !== deviceId) return;
      await load.byAgent[agentKind];
    }
  }, []);
  const hostDefaultsSettled = !!selectedDeviceId && effectiveHostDraftDefaults?.deviceId === selectedDeviceId
    && draft.agentKind in effectiveHostDraftDefaults.byAgent;
  const hostChoiceOverridesRef = useRef(new Map<string, Partial<Record<NewSessionAgentKind, NewSessionRuntime>>>());
  const hostChoiceOwnerRef = useRef(outboxOwner);
  if (hostChoiceOwnerRef.current !== outboxOwner) {
    hostChoiceOwnerRef.current = outboxOwner;
    hostChoiceOverridesRef.current.clear();
    modelGroupUpdateSeqRef.current += 1;
  }
  const hostRuntimeFor = useCallback(
    (agentKind: NewSessionAgentKind): NewSessionRuntime | null => {
      const deviceId = selectedDeviceRef.current;
      const chosen = hostChoiceOverridesRef.current.get(deviceId)?.[agentKind];
      if (chosen) return chosen;
      const current = hostDraftDefaultsRef.current;
      return current && current.deviceId === deviceId
        ? current.byAgent[agentKind] ?? null
        : null;
    },
    [],
  );
  const [hostChoiceRequest, setHostChoiceRequest] = useState<{
    seq: number;
    markModelChoice: boolean;
    modelGroupSeq: number;
  } | null>(null);
  const hostChoiceSentSeqRef = useRef(0);
  const requestHostChoiceWrite = useCallback((markModelChoice: boolean) => {
    if (markModelChoice) modelGroupUpdateSeqRef.current += 1;
    const modelGroupSeq = modelGroupUpdateSeqRef.current;
    setHostChoiceRequest((current) => ({ seq: (current?.seq ?? 0) + 1, markModelChoice, modelGroupSeq }));
  }, []);
  useEffect(() => {
    if (!hostChoiceRequest || hostChoiceRequest.seq === hostChoiceSentSeqRef.current) return;
    hostChoiceSentSeqRef.current = hostChoiceRequest.seq;
    if (!selectedDeviceId || remoteAgentChoice || !draft.model) return;
    const { agentKind, model, providerId, effort, fastMode } = draft;
    const modelGroupUpdatedAfterRequest = modelGroupUpdateSeqRef.current !== hostChoiceRequest.modelGroupSeq;
    const attachedSourceGroup = modelGroupUpdatedAfterRequest
      && hostDraftDefaultsRef.current?.deviceId === selectedDeviceId
      && hostDraftDefaultsRef.current.selectedModelGroup
      && isExpandedModelGroupId(hostDraftDefaultsRef.current.selectedModelGroup.id)
      ? hostDraftDefaultsRef.current.selectedModelGroup
      : null;
    const attachedModelGroupSeq = modelGroupUpdateSeqRef.current;
    const ownerAtWrite = outboxOwner;
    const deviceIdAtWrite = selectedDeviceId;
    const deviceSeqAtWrite = deviceSelectionSeqRef.current;
    const clearModelGroup = hostChoiceRequest.markModelChoice && !modelGroupUpdatedAfterRequest;
    void maker.applyNewMakerDraftPref({
      agent: agentKind,
      providerId: providerId ?? '',
      modelId: model,
      active: true,
      markModelChoice: hostChoiceRequest.markModelChoice,
      ...(effort ? { effort } : {}),
      fast: fastMode,
      ...(clearModelGroup ? { modelGroup: null } : {}),
    }).then(() => {
      if (
        !attachedSourceGroup
        || !mountedRef.current
        || modelGroupUpdateSeqRef.current !== attachedModelGroupSeq
        || hostChoiceOwnerRef.current !== ownerAtWrite
        || selectedDeviceRef.current !== deviceIdAtWrite
        || deviceSelectionSeqRef.current !== deviceSeqAtWrite
        || !isMobileAuthOwnerCurrent(ownerAtWrite)
      ) {
        return;
      }
      return maker.applyNewMakerDraftPref({
        active: true,
        modelGroup: attachedSourceGroup,
      });
    }).catch(() => undefined);
    const overrides = hostChoiceOverridesRef.current;
    overrides.set(selectedDeviceId, {
      ...overrides.get(selectedDeviceId),
      [agentKind]: { agentKind, model, effort, providerId },
    });
    rememberNewSessionHostRuntime(
      selectedDeviceId,
      { agentKind, model, effort, providerId },
      clearModelGroup ? { selectedModelGroup: null } : undefined,
    );
    if (clearModelGroup) {
      setHostLiveModelGroup({ deviceId: selectedDeviceId, selection: null, locallyApplied: true });
    }
  }, [draft, hostChoiceRequest, maker, remoteAgentChoice, selectedDeviceId]);
  const writeHostModelGroupChoice = useCallback((id: string | null) => {
    const deviceId = selectedDeviceRef.current;
    if (!deviceId) return;
    modelGroupUpdateSeqRef.current += 1;
    const selection = id ? { type: 'route' as const, id } : null;
    rememberNewSessionHostModelGroup(deviceId, selection);
    setHostDraftDefaults((current) => {
      const next = current && current.deviceId === deviceId
        ? { ...current, selectedModelGroup: selection }
        : getNewSessionHostDefaults(deviceId);
      hostDraftDefaultsRef.current = next;
      return next;
    });
    setHostLiveModelGroup({ deviceId, selection, locallyApplied: true });
    void maker.applyNewMakerDraftPref({
      active: true,
      modelGroup: selection,
    }).catch(() => undefined);
  }, [maker]);
  return {
    hostDraftDefaults: effectiveHostDraftDefaults,
    hostDefaultsSettled,
    hostLiveModelGroup,
    hostRuntimeFor,
    waitHostDraftDefaults,
    requestHostChoiceWrite,
    writeHostModelGroupChoice,
  };
}
