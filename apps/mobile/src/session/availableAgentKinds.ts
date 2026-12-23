import { useEffect, useInsertionEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { MobileScheduleDraft } from '@cindy/maker-shared/schedule-form';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { getSelfHostedRelayRouteGeneration, subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { useStableCallback } from '@/hooks/useStableCallback';
import type { NewSessionAgentKind } from './newSessionTypes';

export const NEW_SESSION_AGENT_OPTIONS: readonly { kind: NewSessionAgentKind; label: string }[] = [
  { kind: 'claude-code', label: 'Claude' },
  { kind: 'codex', label: 'Codex' },
  { kind: 'pi', label: 'Pi' },
];

const ALL_BUILTIN_AGENT_KINDS: readonly NewSessionAgentKind[] = ['claude-code', 'codex', 'pi'];
const CLAUDE_FALLBACK_AGENT_KINDS: readonly NewSessionAgentKind[] = ['claude-code'];

export function availableNewSessionAgentOptions(
  available: ReadonlySet<NewSessionAgentKind> | null,
): readonly { kind: NewSessionAgentKind; label: string }[] {
  if (!available) return NEW_SESSION_AGENT_OPTIONS;
  const filtered = NEW_SESSION_AGENT_OPTIONS.filter((option) => available.has(option.kind));
  return filtered.length > 0 ? filtered : NEW_SESSION_AGENT_OPTIONS.filter((o) => o.kind === 'claude-code');
}

export function availableBuiltinAgentKinds(
  available: ReadonlySet<NewSessionAgentKind> | null,
): readonly NewSessionAgentKind[] {
  if (!available) return ALL_BUILTIN_AGENT_KINDS;
  const filtered = ALL_BUILTIN_AGENT_KINDS.filter((kind) => available.has(kind));
  return filtered.length > 0 ? filtered : CLAUDE_FALLBACK_AGENT_KINDS;
}

export const cachedAvailableAgentKindsByDevice = new Map<string, ReadonlySet<NewSessionAgentKind>>();
subscribeMobileAuthOwner(() => cachedAvailableAgentKindsByDevice.clear());
subscribeSelfHostedRelayRoute(() => cachedAvailableAgentKindsByDevice.clear());

export function availableAgentsCacheKey(deviceId: string): string {
  return `${getMobileAuthOwner().accountKey}\u0000${getSelfHostedRelayRouteGeneration()}\u0000${deviceId}`;
}

export interface AvailableAgentsLink {
  invoke?: <T = unknown>(deviceId: string, channel: string, args?: unknown[]) => Promise<T>;
  openLink?: (deviceId: string) => Promise<unknown>;
  connectionEpoch?: number;
  onAgentsChanged?: (listener: (deviceId: string) => void) => () => void;
}

const authGen = () => getMobileAuthOwner().generation;

export function useDeviceAvailableAgentKinds(
  deviceId: string,
  enabled = true,
  link?: AvailableAgentsLink | null,
  listAgents?: () => Promise<readonly string[]>,
  externalNonce = 0,
): ReadonlySet<NewSessionAgentKind> | null {
  const linkRef = useRef<AvailableAgentsLink | null | undefined>(null);
  const listRef = useRef<(() => Promise<readonly string[]>) | undefined>(undefined);
  useInsertionEffect(() => {
    linkRef.current = link;
    listRef.current = listAgents;
    return () => {
      linkRef.current = null;
      listRef.current = undefined;
    };
  }, [link, listAgents]);
  const ownerGen = useSyncExternalStore(subscribeMobileAuthOwner, authGen, authGen);
  const relayGen = useSyncExternalStore(subscribeSelfHostedRelayRoute, getSelfHostedRelayRouteGeneration, getSelfHostedRelayRouteGeneration);
  const [nonce, setNonce] = useState(0);
  const cacheKey = deviceId ? availableAgentsCacheKey(deviceId) : '';
  const [state, setState] = useState<{ key: string; kinds: ReadonlySet<NewSessionAgentKind> | null }>(() => ({
    key: cacheKey,
    kinds: cacheKey ? (cachedAvailableAgentKindsByDevice.get(cacheKey) ?? null) : null,
  }));
  const prevEpochRef = useRef<{ deviceId: string; epoch: number } | null>(null);
  const epoch = link?.connectionEpoch ?? 0;
  const hasFetcher = Boolean(listAgents || link?.invoke);

  useEffect(() => {
    if (!deviceId || !enabled) {
      prevEpochRef.current = null;
      return;
    }
    const prev = prevEpochRef.current;
    prevEpochRef.current = { deviceId, epoch };
    if (prev && prev.deviceId === deviceId && prev.epoch !== epoch) {
      cachedAvailableAgentKindsByDevice.delete(availableAgentsCacheKey(deviceId));
      setNonce((n) => n + 1);
    }
    return link?.onAgentsChanged?.((id) => {
      if (id !== deviceId) return;
      cachedAvailableAgentKindsByDevice.delete(availableAgentsCacheKey(deviceId));
      setNonce((n) => n + 1);
    });
  }, [deviceId, enabled, epoch, link?.onAgentsChanged]);

  useEffect(() => {
    if (!deviceId || !enabled) {
      setState({ key: '', kinds: null });
      return;
    }
    const key = availableAgentsCacheKey(deviceId);
    const cached = cachedAvailableAgentKindsByDevice.get(key) ?? null;
    setState({ key, kinds: cached });
    if (!hasFetcher) return;
    const owner = getMobileAuthOwner();
    let cancelled = false;
    void withTransientRemoteRetry(async () => {
      if (linkRef.current?.openLink) await linkRef.current.openLink(deviceId);
      const run = listRef.current ?? (linkRef.current?.invoke ? () => linkRef.current!.invoke!<string[]>(deviceId, 'maker:list-available-agents', []) : null);
      return run ? run() : null;
    }).then((agents) => {
      if (cancelled || !Array.isArray(agents) || !isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGen) return;
      const parsed = new Set(agents.filter((a): a is NewSessionAgentKind => a === 'claude-code' || a === 'codex' || a === 'pi'));
      cachedAvailableAgentKindsByDevice.set(key, parsed);
      setState({ key, kinds: parsed });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [deviceId, enabled, hasFetcher, ownerGen, relayGen, nonce, externalNonce]);

  return state.key === cacheKey ? state.kinds : (cacheKey ? (cachedAvailableAgentKindsByDevice.get(cacheKey) ?? null) : null);
}

export function isAutomationDraftEngineUnavailable(
  draft: Pick<MobileScheduleDraft, 'agentKind' | 'executionMode' | 'modelAgentDeviceId' | 'modelGroup'>,
  available: ReadonlySet<NewSessionAgentKind> | null,
): boolean {
  return draft.executionMode !== 'script' && Boolean(available?.size) && draft.agentKind !== 'acp'
    && (!draft.modelAgentDeviceId || draft.agentKind === 'codex') && !draft.modelGroup && !available!.has(draft.agentKind);
}

export function useAutomationFormInstalledAgent(
  visible: boolean,
  mode: 'create' | 'edit',
  deviceId: string,
  draft: MobileScheduleDraft,
  setDraft: (updater: (prev: MobileScheduleDraft) => MobileScheduleDraft) => void,
  link?: AvailableAgentsLink | null,
  userTouchedModel = false,
  onDefaultAgentAdjusted?: (kind: NewSessionAgentKind) => void,
): boolean {
  const isScript = draft.executionMode === 'script';
  const available = useDeviceAvailableAgentKinds(deviceId, visible && !isScript, link);
  const notifyDefaultAdjusted = useStableCallback((kind: NewSessionAgentKind) => {
    onDefaultAgentAdjusted?.(kind);
  });
  useEffect(() => {
    if (!visible || mode !== 'create' || isScript || userTouchedModel || !available?.size) return;
    if (draft.agentKind === 'acp') return;
    if (draft.model.trim() || draft.modelGroup || draft.modelAgentKind || draft.modelAgentDeviceId || draft.targetSessionId.trim()) return;
    const fallback = availableNewSessionAgentOptions(available)[0];
    if (!fallback || fallback.kind === draft.agentKind) return;
    setDraft((prev) =>
      prev.agentKind === fallback.kind || prev.model.trim() || prev.modelGroup || prev.modelAgentKind || prev.modelAgentDeviceId || prev.targetSessionId.trim()
        ? prev
        : { ...prev, agentKind: fallback.kind },
    );
    notifyDefaultAdjusted(fallback.kind);
  }, [available, draft.agentKind, draft.model, draft.modelAgentDeviceId, draft.modelAgentKind, draft.modelGroup, draft.targetSessionId, isScript, mode, notifyDefaultAdjusted, setDraft, userTouchedModel, visible]);
  return isAutomationDraftEngineUnavailable(draft, available);
}
