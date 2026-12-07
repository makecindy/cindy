import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { useDeviceLinkReconnectEpoch } from '@/features/device-link/useDeviceLinkReconnectEpoch';
import { extractIpcError } from '@/utils/ipcError';
import type { AgentCapabilities, AgentKind } from '@/hooks/useAgentCapabilities';
import type { ProviderView } from '@cindy/model-providers';
import {
  getCachedRemoteSelectedAgentKind,
  getRemoteDraftDefaults,
  getRemoteDraftEngineConfirmation,
  isUnpublishedRemoteDraftDefaults,
  rememberRemoteDraftDefaults,
} from './remoteDraftDefaultsCache';
import { isRemoteDraftEngineManuallySelected } from './remoteDraftEngineFollow';
import { resolveDeviceLinkDraftDefaults, shouldReseedDeviceLinkDraftDefaults, type RemoteDraftDefaults, type DeviceLinkDraftSelection } from './deviceLinkDraftDefaults';
import { isCloudDeviceId } from '@cindy/device-link';

export function useRemoteDraftDefaults({
  isDeviceLinkDraft, effectiveDeviceLinkDeviceId, capabilityAgentKind, wtPreferenceTransactionRef, dataOwnerId, dataOwnerGeneration
}: {
  isDeviceLinkDraft: boolean;
  effectiveDeviceLinkDeviceId: string | undefined;
  capabilityAgentKind: AgentKind;
  wtPreferenceTransactionRef: MutableRefObject<Parameters<typeof rememberRemoteDraftDefaults>[3]>;
  dataOwnerId: string | null;
  dataOwnerGeneration: number;
}) {
  const cachedInitialForActiveEngine = (deviceId: string | undefined): RemoteDraftDefaults | null | undefined => {
    if (!isDeviceLinkDraft || !deviceId) return undefined;
    const cached = getRemoteDraftDefaults(deviceId, capabilityAgentKind);
    if (cached === undefined) return undefined;
    const cachedSelectedEngine = getCachedRemoteSelectedAgentKind(deviceId);
    // Do not preview a non-active engine's cached defaults while automatic engine follow
    // is about to switch us to the host's active engine.
    if (
      cachedSelectedEngine &&
      cachedSelectedEngine !== capabilityAgentKind &&
      !isRemoteDraftEngineManuallySelected(dataOwnerId, deviceId)
    ) {
      return undefined;
    }
    return cached;
  };
  const [remoteDraftState, setRemoteDraftState] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error';
    value: RemoteDraftDefaults | null;
  }>(() => {
    const cached = cachedInitialForActiveEngine(effectiveDeviceLinkDeviceId);
    return cached !== undefined
      ? { status: 'ready', value: cached }
      : { status: 'idle', value: null };
  });
  // 本次请求确认的引擎，不能使用上一轮缓存结束自动跟随。
  type EngineConfirmation = ReturnType<typeof getRemoteDraftEngineConfirmation>;
  const confirmedEngineRef = useRef<EngineConfirmation | null>(null);
  const [confirmedEngine, setConfirmedEngine] = useState<EngineConfirmation | null>(null);
  const [remoteDraftRetryEpoch, setRemoteDraftRetryEpoch] = useState(0);
  const [dlSel, setDlSel] = useState<DeviceLinkDraftSelection | null>(null);
  const dlSeedKeyRef = useRef<string | null>(null);
  const dlSeedCapabilitiesRef = useRef<AgentCapabilities | null>(null);
  const dlSeedDefaultsRef = useRef<RemoteDraftDefaults | null>(null);
  /** 控制端是否编辑过当前设备 / Agent 的远程运行配置；能力刷新不得覆盖这类显式意图。 */
  const dlRuntimeTouchedRef = useRef(false);
  /**
   * 用户是否**明确选过模型或来源**。与 dlRuntimeTouchedRef 分开记:权限 / 思考档 / Fast
   * 只是「动过这份草稿」,不代表他选定了来源。把它们当成显式选择,自动播种的那家来源
   * 就被钉死 —— 那家一失效,首条消息就对着发不出去的来源发(Codex review #9369)。
   * 与本机草稿同口径:patchVendorPrefs 收到显式 model 时才打标,只改思考档 / Fast 不打标。
   */
  const dlExplicitChoiceRef = useRef(false);
  const skipDefaultsRefetchRef = useRef(false);
  const remoteDraftIdentityRef = useRef<string | null>(null);
  const remoteDraftRevisionRef = useRef(0);
  const remoteDraftRefreshEpoch = useDeviceLinkReconnectEpoch(
    isDeviceLinkDraft ? effectiveDeviceLinkDeviceId : undefined,
  );

  // 拉被控端当前草稿值。切 device/vendor 时清旧镜像；同一目标重连时后台重拉，
  // 但保留已知值直到新结果落下，避免一次瞬态失败把工作端拥有的 true 压成 false。
  useEffect(() => {
    if (!isDeviceLinkDraft || !effectiveDeviceLinkDeviceId) {
      confirmedEngineRef.current = null;
      setConfirmedEngine(null);
      remoteDraftIdentityRef.current = null;
      skipDefaultsRefetchRef.current = false;
      setRemoteDraftState({ status: 'idle', value: null });
      return;
    }
    const identity = `${effectiveDeviceLinkDeviceId}:${capabilityAgentKind}`;
    const sameIdentity = remoteDraftIdentityRef.current === identity;
    remoteDraftIdentityRef.current = identity;
    // handoff 路径已 inline 拉取并 set 了 remoteDraftState,跳过本次 effect 重拉。
    if (skipDefaultsRefetchRef.current) {
      skipDefaultsRefetchRef.current = false;
      return;
    }
    confirmedEngineRef.current = null;
    setConfirmedEngine(null);
    let cancelled = false;
    const owner = getDataOwnerGeneration();
    const requestRevision = remoteDraftRevisionRef.current;
    // A worktree write requires fresh host confirmation, never a cached acknowledgement.
    const transaction = wtPreferenceTransactionRef.current;
    const confirmingWrite = transaction?.deviceId === effectiveDeviceLinkDeviceId
      && transaction.status !== 'committed';
    const rawCached = confirmingWrite ? undefined
      : getRemoteDraftDefaults(effectiveDeviceLinkDeviceId, capabilityAgentKind);
    const cachedSelectedEngine = getCachedRemoteSelectedAgentKind(effectiveDeviceLinkDeviceId);
    const engineMismatchPending =
      !confirmingWrite &&
      Boolean(cachedSelectedEngine && cachedSelectedEngine !== capabilityAgentKind) &&
      !isRemoteDraftEngineManuallySelected(dataOwnerId, effectiveDeviceLinkDeviceId);
    const cached = engineMismatchPending ? undefined : rawCached;
    setRemoteDraftState((previous) => ({
      status: cached !== undefined ? 'ready' : 'loading',
      value: cached !== undefined ? cached : sameIdentity ? previous.value : null,
    }));
    window.electronAPI.deviceLink
      .invoke(effectiveDeviceLinkDeviceId, 'maker:get-new-maker-defaults', [capabilityAgentKind])
      .then((v) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        const received = (v as RemoteDraftDefaults | null) ?? null;
        const slotCurrent = remoteDraftRevisionRef.current === requestRevision;
        const engineCurrent = !confirmedEngineRef.current || confirmedEngineRef.current.unpublished;
        if (!slotCurrent && !engineCurrent) return;
        const remembered = rememberRemoteDraftDefaults(
          effectiveDeviceLinkDeviceId, capabilityAgentKind, received, wtPreferenceTransactionRef.current,
          slotCurrent ? (engineCurrent ? 'all' : 'slot') : 'engine',
        );
        const confirmed = getRemoteDraftEngineConfirmation(effectiveDeviceLinkDeviceId, received);
        if (engineCurrent && (remembered || confirmed.unpublished)) {
          confirmedEngineRef.current = confirmed;
          setConfirmedEngine(confirmed);
        }
        if (slotCurrent) {
          setRemoteDraftState({
            status: 'ready',
            value: confirmed.unpublished && rawCached !== undefined ? rawCached : received,
          });
        }
      })
      .catch((error) => {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        const unsupported = extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
        if (unsupported && (!confirmedEngineRef.current || confirmedEngineRef.current.unpublished)) {
          rememberRemoteDraftDefaults(effectiveDeviceLinkDeviceId, capabilityAgentKind, null, undefined, 'engine');
          const confirmed = getRemoteDraftEngineConfirmation(effectiveDeviceLinkDeviceId, null);
          confirmedEngineRef.current = confirmed;
          setConfirmedEngine(confirmed);
        }
        if (remoteDraftRevisionRef.current !== requestRevision) return;
        // A failed background refresh must not discard a previously usable default.
        // Without one (or while confirming a write), keep the original error gate.
        setRemoteDraftState((previous) => ({
          status: unsupported || cached !== undefined ? 'ready' : 'error',
          value: unsupported ? null : previous.value,
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [
    isDeviceLinkDraft,
    effectiveDeviceLinkDeviceId,
    capabilityAgentKind,
    remoteDraftRefreshEpoch,
    remoteDraftRetryEpoch,
    dataOwnerId,
    dataOwnerGeneration,
  ]);

  return {
    confirmedEngineRef,
    confirmedEngine,
    setConfirmedEngine,
    remoteDraftState,
    setRemoteDraftState,
    setRemoteDraftRetryEpoch,
    remoteDraftRefreshEpoch,
    dlSel,
    setDlSel,
    dlSeedKeyRef,
    dlSeedCapabilitiesRef,
    dlSeedDefaultsRef,
    dlRuntimeTouchedRef,
    dlExplicitChoiceRef,
    skipDefaultsRefetchRef,
    remoteDraftRevisionRef,
  };
}

export function useRemoteDraftSelection({
  remoteDefaults,
  usesDeviceCatalog,
  catalogDeviceId,
  capabilityAgentKind,
  agentCatalogProviders,
  capabilities,
  capabilitiesLoading,
  deviceProvidersLoading,
  deviceProvidersUnsupported,
  deviceDraftDefaultsReady,
  deviceDraftDefaults,
  isAgentDeviceDraft,
  deviceProvidersError,
}: {
  remoteDefaults: ReturnType<typeof useRemoteDraftDefaults>;
  usesDeviceCatalog: boolean;
  catalogDeviceId: string | undefined;
  capabilityAgentKind: AgentKind;
  agentCatalogProviders: ProviderView[];
  capabilities: AgentCapabilities | null;
  capabilitiesLoading: boolean;
  deviceProvidersLoading: boolean;
  deviceProvidersUnsupported: boolean;
  deviceDraftDefaultsReady: boolean;
  deviceDraftDefaults: RemoteDraftDefaults | null;
  isAgentDeviceDraft: boolean;
  deviceProvidersError: string | null;
}) {
  const {
    dlSeedKeyRef, dlSeedCapabilitiesRef, dlSeedDefaultsRef, dlRuntimeTouchedRef, dlExplicitChoiceRef, setDlSel,
  } = remoteDefaults;
  const dlSeedProvidersRef = useRef<ProviderView[] | null>(null);
  useEffect(() => {
    if (!usesDeviceCatalog || !catalogDeviceId) {
      dlSeedKeyRef.current = null;
      dlSeedCapabilitiesRef.current = null;
      dlSeedDefaultsRef.current = null;
      dlSeedProvidersRef.current = null;
      dlRuntimeTouchedRef.current = false;
      dlExplicitChoiceRef.current = false;
      setDlSel(null);
      return;
    }
    // provider revision 驱逐时 hook 会保留旧快照但标 loading；必须等新代际 ready，不能用 stale
    // capabilities 把 inline handoff 或用户当前选择校准回旧目录。
    // 现代被控端还要等 provider:list；否则 flat capabilities 先播种后不会因目录到达而重校准。
    // 明确不支持该 channel 的旧端继续使用 capabilities fallback。
    const deviceProviderCatalogReady = deviceProvidersUnsupported || !deviceProvidersLoading;
    // 托管云实例按已连接的供应商目录播种:目录读失败时等它恢复,目录变化与能力变化一样重新校准。
    const cloudCatalog = isCloudDeviceId(catalogDeviceId);
    if (
      !capabilities ||
      capabilitiesLoading ||
      !deviceDraftDefaultsReady ||
      !deviceProviderCatalogReady ||
      (cloudCatalog && !!deviceProvidersError && !deviceProvidersUnsupported)
    ) return;
    const key = `${catalogDeviceId}:${capabilityAgentKind}`;
    const newTarget = dlSeedKeyRef.current !== key;
    const capabilitiesChanged = dlSeedCapabilitiesRef.current !== capabilities || (cloudCatalog && dlSeedProvidersRef.current !== agentCatalogProviders && (!!dlSeedProvidersRef.current?.length || agentCatalogProviders.length > 0));
    if (
      !shouldReseedDeviceLinkDraftDefaults({
        currentSeedKey: dlSeedKeyRef.current,
        nextSeedKey: key,
        capabilitiesChanged,
        defaultsChanged: !isAgentDeviceDraft && dlSeedDefaultsRef.current !== deviceDraftDefaults,
        controllerTouched: dlRuntimeTouchedRef.current,
        remoteModelChosenByUser: deviceDraftDefaults?.modelChosenByUser,
      })
    ) {
      if (capabilitiesChanged) {
        dlSeedCapabilitiesRef.current = capabilities;
        dlSeedProvidersRef.current = agentCatalogProviders;
        // 显式意图只禁止“换成区域默认”，不能把已从新能力清单消失的 model / effort /
        // permission 留在草稿里。用当前控制端选择合成 active draft，只做合法性夹紧。
        setDlSel((current) =>
          current
            ? resolveDeviceLinkDraftDefaults(
                capabilities,
                {
                  model: current.model,
                  modelChosenByUser: true,
                  effort: current.effort,
                  fastMode: current.fastMode,
                  permissionMode: current.permissionMode,
                  providerId: current.providerId,
                },
                current.model,
                capabilityAgentKind,
                cloudCatalog && deviceProvidersUnsupported ? undefined : agentCatalogProviders,
                catalogDeviceId,
              )
            : current,
        );
      }
      return;
    }
    dlSeedKeyRef.current = key;
    dlSeedCapabilitiesRef.current = capabilities;
    dlSeedDefaultsRef.current = deviceDraftDefaults;
    dlSeedProvidersRef.current = agentCatalogProviders;
    if (newTarget) {
      dlRuntimeTouchedRef.current = false;
      // 恢复出来的明确选择（记忆 / 被控端快照标着 modelChosenByUser）继续当显式：一律清零
      // 会把用户以前选过的来源降级成「自动默认」，随后 remember effect 把 false 写回记忆，
      // 快照从此再也证明不了那是他选的 —— 断连 / 清单发现失败时静默换到另一家账号 / 计费
      // 路径（Greptile P1, #9369）。只有真正的自动播种（无标记或标着 false）才记 false。
      dlExplicitChoiceRef.current = deviceDraftDefaults?.modelChosenByUser === true;
    }
    setDlSel(
      resolveDeviceLinkDraftDefaults(
        capabilities,
        deviceDraftDefaults,
        undefined,
        capabilityAgentKind,
        cloudCatalog && deviceProvidersUnsupported ? undefined : agentCatalogProviders,
        catalogDeviceId,
      ),
    );
  }, [
    usesDeviceCatalog,
    catalogDeviceId,
    capabilityAgentKind,
    agentCatalogProviders,
    capabilities,
    capabilitiesLoading,
    deviceProvidersLoading,
    deviceProvidersUnsupported,
    deviceDraftDefaultsReady,
    deviceDraftDefaults,
    isAgentDeviceDraft,
    deviceProvidersError,
  ]);
}

export function useRemoteDraftPush({
  remoteDefaults, isDeviceLinkDraft, effectiveDeviceLinkDeviceId, effectiveAgentDeviceId, capabilityAgentKind, capabilities, agentCatalogProviders, wtPreferenceTransactionRef
}: {
  remoteDefaults: ReturnType<typeof useRemoteDraftDefaults>;
  isDeviceLinkDraft: boolean;
  effectiveDeviceLinkDeviceId: string | undefined;
  effectiveAgentDeviceId: string | undefined;
  capabilityAgentKind: AgentKind;
  capabilities: AgentCapabilities | null;
  agentCatalogProviders: ProviderView[];
  wtPreferenceTransactionRef: MutableRefObject<Parameters<typeof rememberRemoteDraftDefaults>[3]>;
}) {
  const { confirmedEngineRef, setConfirmedEngine, remoteDraftRevisionRef, setRemoteDraftState, setDlSel } = remoteDefaults;
  useEffect(() => {
    if (!isDeviceLinkDraft || !effectiveDeviceLinkDeviceId) return;
    const vendorSlot = capabilityAgentKind === 'claude-code' ? 'claudeCode' : capabilityAgentKind;
    return window.electronAPI.deviceLink.onRemotePush((push, localOwnerStamp) => {
      if (push.deviceId !== effectiveDeviceLinkDeviceId) return;
      if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
      if (push.channel !== 'maker:new-maker-draft:changed') return;
      const payload = push.payload as Record<string, RemoteDraftDefaults | null | undefined> | null;
      if (!payload) return;
      // Push carries all three vendor slots: warm the cache for all of them so subsequent
      // engine follows or vendor switches resolve immediately without waiting for another pull.
      const slots: ReadonlyArray<readonly [string, AgentKind]> = [
        ['claudeCode', 'claude-code'],
        ['codex', 'codex'],
        ['pi', 'pi'],
      ];
      const complete = slots.every(([slotKey]) => {
        const value = payload[slotKey];
        return value !== undefined && !isUnpublishedRemoteDraftDefaults(value);
      });
      const engineSlot = payload[vendorSlot]?.selectedAgentKind ? vendorSlot
        : slots.find(([slotKey]) => payload[slotKey]?.selectedAgentKind)?.[0] ?? (complete ? vendorSlot : undefined);
      for (const [slotKey, slotAgent] of slots) {
        const value = payload[slotKey];
        if (value === undefined) continue;
        const remembered = rememberRemoteDraftDefaults(
          effectiveDeviceLinkDeviceId, slotAgent, value, wtPreferenceTransactionRef.current,
          slotKey === engineSlot ? 'all' : 'slot',
        );
        if (slotKey === engineSlot && remembered) {
          const confirmed = getRemoteDraftEngineConfirmation(effectiveDeviceLinkDeviceId, value);
          confirmedEngineRef.current = confirmed;
          setConfirmedEngine(confirmed);
        }
      }
      const next = payload[vendorSlot];
      if (next === undefined || isUnpublishedRemoteDraftDefaults(next)) return;
      remoteDraftRevisionRef.current += 1;
      setRemoteDraftState({ status: 'ready', value: next });
      // 选中行(dlSel)的 effort/fast 也跟被控端走:按当前 dlSel.model 重解析,但保留控制端的
      // permission/source/model 选择(非按模型记 / 控制端 launch 意图)。被控端改选中模型 effort 即时反映。
      // Agent 在另一台电脑运行时选中的是那台目录里的模型,档位与被控端的记忆无关,不跟。
      if (capabilities && !effectiveAgentDeviceId) {
        setDlSel((prev) => {
          if (!prev) return prev;
          const re = resolveDeviceLinkDraftDefaults(
            capabilities,
            next,
            prev.model,
            capabilityAgentKind,
            agentCatalogProviders,
            effectiveDeviceLinkDeviceId,
          );
          return { ...prev, effort: re.effort, fastMode: re.fastMode };
        });
      }
    });
  }, [
    isDeviceLinkDraft,
    effectiveDeviceLinkDeviceId,
    effectiveAgentDeviceId,
    capabilityAgentKind,
    capabilities,
    agentCatalogProviders,
  ]);
}
