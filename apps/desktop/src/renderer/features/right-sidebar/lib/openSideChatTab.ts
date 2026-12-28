import { makerApiForDevice, makerApiForSticky } from '@/lib/makerTransport';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { sessionsStore } from '@/lib/sessionsStore';
import {
  appendQuoteToDraft,
  clearDraft,
  draftHasContent,
  flushDraft,
  getDraft,
  saveDraft,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { textToTiptapDoc } from '@/components/chat/useForkAtMessage';
import { setStatus } from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import i18n from '@/i18n';
import { extractIpcError } from '@/utils/ipcError';
import { createLogger } from '@/lib/logger';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { isSharedTaskPeer, remoteAgentErrorCode } from '@cindy/device-link';
import { isCodexResumeNotReadyProjectionError } from '@cindy/maker-shared/agent-input-projection';
import { sharedTaskRecoveryI18nKey } from '../../../../shared/sharedTaskRecovery';
import { remoteAgentLimitErrorKey } from '../../../../shared/remoteAgentLimits';
import { matchDbEngineKind, normalizeDbEngineKind } from '../../../../shared/agentKindConversion';
import { PLUGIN_ENGINE_PROVIDER_PREFIX } from '../../../../shared/pluginEngines';
import type { Session } from '@/lib/ccAgent.types';
import { readSessionBatch } from '@/lib/sessionBatchRead';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';
import type { NavigateFunction } from 'react-router-dom';
import { addTab, closeTab, ensureHydrated, getBucket, patchTabState, setActiveTab, subscribe } from '../store';
import { mergeSidebarWindowBack } from './mergeSidebarWindowBack';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { getActiveGlobalTabId, getActiveSidebarSessionId, isSidebarSessionActive, requestRevealSessionTab, setActiveGlobalTabId } from '../globalTabs';
import { DEFAULT_TAB_GROUP, getGroupActiveTabId, getTabGroup, setGroupActiveTabId, type TabGroupId } from '../tabGroups';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { hydrateSideChatState } from '../plugins/side-chat/state';
import {
  canOpenSideChat,
  sideChatRestoreUnavailableKey,
  sideChatUnavailableKey,
  type SideChatUnavailableKey,
} from './sideChatEligibility';
import {
  buildPreviewSideChatSession,
  cancelPendingSideChat,
  createPendingSideChatDraftKey,
  failPendingSideChat,
  getPendingSideChat,
  hasInFlightSideChatForParent,
  isChildClaimedByPendingSideChat,
  isSideChatTabBodyMounted,
  markPendingSideChatRetrying,
  registerPendingSideChat,
  removePendingSideChat,
  resolvePendingSideChat,
  takeSideChatInitialSubmit,
} from '../plugins/side-chat/pendingSideChat';

export interface SideChatTabPlacement {
  groupId?: TabGroupId;
  onOptimisticAdd?: (tabId: string) => void;
}

const log = createLogger('side-chat');
const restoring = new Map<string, { revision: number; schedule: ReturnType<typeof createCoalescedRefresh<void>> }>();
const deferredRestores = new Set<string>();

function supportsAutoSubmitPromptForSession(
  session: Pick<
    Session,
    | 'agentKind'
    | 'providerId'
    | 'deviceLinkDeviceId'
    | 'agentDeviceId'
    | 'remoteHostId'
    | 'runtimeEffective'
    | 'runtimePending'
  > | null | undefined,
  prompt: string | undefined,
  deviceId: string | null,
): boolean {
  if (!prompt || !prompt.startsWith('/')) return true;
  if (
    deviceId
    || session?.deviceLinkDeviceId
    || session?.agentDeviceId
    || session?.remoteHostId
    || session?.runtimeEffective?.agentDeviceId
    || session?.runtimePending?.profile?.agentDeviceId
  ) return false;
  if (!session) return true;
  if (session.providerId?.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)) return false;
  return matchDbEngineKind(normalizeDbEngineKind(session.agentKind), {
    cc: () => true,
    codex: () => true,
    pi: () => true,
    acp: () => false,
  });
}

function makerApiForSideChatOrigin(deviceId: string | null) {
  return deviceId ? makerApiForDevice(deviceId) : window.electronAPI.maker;
}

function resolveLocalParentSession(sessionId: string, deviceId: string | null): Session | null {
  if (deviceId) {
    return remoteProjectsStore.getDeviceSessions?.(deviceId)?.find(row => row.id === sessionId) ?? null;
  }
  return sessionsStore.findById?.(sessionId) ?? null;
}

function formatSideChatOpenError(error: unknown): string {
  const code = extractIpcError(error)?.code;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const recoveryKey = sharedTaskRecoveryI18nKey(rawMessage);
  const limitKey = remoteAgentLimitErrorKey(rawMessage);
  const remoteCode = remoteAgentErrorCode(rawMessage);
  log.warn('open failed', { code, remoteCode, hasSharedRecovery: Boolean(recoveryKey) });
  if (code === 'NO_PRIOR_ASSISTANT') return i18n.t('chat.sideChat.notReady');
  if (code === 'UNSUPPORTED_CAPABILITY') return i18n.t('chat.sideChat.unsupported');
  if (code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return i18n.t('chat.sideChat.updateHost');
  if (code === 'FORK_UNSUPPORTED_HISTORY') return i18n.t('chat.sideChat.historyUnavailable');
  if (code === 'CODEX_FORK_STATE_UNAVAILABLE') {
    return isCodexResumeNotReadyProjectionError(rawMessage)
      ? i18n.t('chat.errorBanner.codexResumeNotReady')
      : i18n.t('chat.sideChat.historyUnavailable');
  }
  if (recoveryKey) return i18n.t(recoveryKey, { defaultValue: i18n.t('chat.sideChat.failed') });
  if (limitKey) return i18n.t(limitKey, { defaultValue: i18n.t('chat.sideChat.failed') });
  return remoteCode
    ? i18n.t(`chat.remoteError.${remoteCode}`, { defaultValue: i18n.t('chat.sideChat.failed') })
    : i18n.t('chat.sideChat.failed');
}

async function deleteOrphanSideChat(
  childId: string,
  deviceId: string | null,
  owner: DataOwnerGeneration,
): Promise<void> {
  if (!isDataOwnerGenerationCurrent(owner)) return;
  await setStatus(childId, 'deleted', deviceId ? { kind: 'device-link', deviceId } : { kind: 'local' }, undefined, 'side-chat')
    .catch(err => log.warn('orphan side chat cleanup failed', { childId, err }));
  if (deviceId && isDataOwnerGenerationCurrent(owner)) {
    remoteProjectsStore.applyPatch(deviceId, childId, { status: 'deleted' });
  }
}

function flushDeferredRestore(parentSessionId: string, owner: DataOwnerGeneration): void {
  if (!deferredRestores.has(parentSessionId)) return;
  if (!isDataOwnerGenerationCurrent(owner) || hasInFlightSideChatForParent(parentSessionId)) return;
  deferredRestores.delete(parentSessionId);
  void restoreSideChatTabs(parentSessionId).catch(error => {
    if (isDataOwnerGenerationCurrent(owner)) {
      log.warn('deferred side chat recovery unavailable', { code: extractIpcError(error)?.code });
    }
  });
}

function settlePendingSideChatCreation(
  sessionId: string,
  tabId: string,
  draftKey: string,
  deviceId: string | null,
  owner: DataOwnerGeneration,
  creationPromise: Promise<Session>,
  onAutoCloseRestore?: () => void,
  customPlacement = false,
): void {
  void creationPromise.then(
    async (child) => {
      const tabAcceptsChild = () => {
        const pending = getPendingSideChat(tabId);
        return pending?.status === 'creating' && getBucket(sessionId).tabs.some(tab => tab.id === tabId);
      };
      const discardUnclaimedChild = async () => {
        removePendingSideChat(tabId);
        await deleteOrphanSideChat(child.id, deviceId, owner);
        flushDeferredRestore(sessionId, owner);
      };
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!tabAcceptsChild()) return discardUnclaimedChild();
      if (deviceId) {
        remoteProjectsStore.pinSessionOrigin(deviceId, child.id);
        remoteProjectsStore.mergeDeviceSessions(deviceId, remoteProjectsStore.getDeviceName(deviceId) ?? '', [child]);
      }
      const duplicate = getBucket(sessionId).tabs.find(tab => tab.id !== tabId && tab.kind === 'side-chat'
        && (tab.state as { sessionId?: string } | null)?.sessionId === child.id);
      if (duplicate) {
        await closeTab(sessionId, duplicate.id, { skipBeforeClose: true }).catch(() => undefined);
      }
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!tabAcceptsChild()) return discardUnclaimedChild();
      let bindFailure: { error: unknown } | undefined;
      try {
        await patchTabState(sessionId, tabId, () => ({ sessionId: child.id, deviceId }));
      } catch (error) {
        bindFailure = { error };
      }
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!tabAcceptsChild()) return discardUnclaimedChild();
      if (bindFailure) {
        const { error } = bindFailure;
        log.warn('side chat tab bind failed', { sessionId, tabId, childId: child.id, error });
        const message = formatSideChatOpenError(error);
        failPendingSideChat(tabId, message, child);
        toast.error(message);
      } else {
        const pendingBeforeResolve = getPendingSideChat(tabId);
        const keepInitialSubmit = isSidebarSessionActive(sessionId)
          && supportsAutoSubmitPromptForSession(child, pendingBeforeResolve?.initialSubmit?.text, deviceId)
          && (isSideChatTabBodyMounted(tabId)
            || customPlacement
            || getGroupActiveTabId(getTabGroup(tabId), sessionId) === tabId);
        resolvePendingSideChat(tabId, child, { keepInitialSubmit });
      }
      flushDeferredRestore(sessionId, owner);
    },
    async (error) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const pending = getPendingSideChat(tabId);
      const tabStillOpen = getBucket(sessionId).tabs.some(tab => tab.id === tabId);
      if (!pending || pending.status === 'cancelled' || !tabStillOpen) {
        removePendingSideChat(tabId);
        flushDeferredRestore(sessionId, owner);
        return;
      }
      const message = formatSideChatOpenError(error);
      toast.error(message);
      flushDraft(draftKey);
      const hasUserContent = draftHasContent(getDraft(draftKey)) || pending.hasQueuedSend;
      if (hasUserContent) {
        failPendingSideChat(tabId, message);
      } else {
        clearDraft(draftKey);
        removePendingSideChat(tabId);
        onAutoCloseRestore?.();
        await closeTab(sessionId, tabId, { skipBeforeClose: true }).catch(() => undefined);
      }
      flushDeferredRestore(sessionId, owner);
    },
  );
}

export function retryPendingSideChatCreation(parentSessionId: string, tabId: string): boolean {
  const pending = getPendingSideChat(tabId);
  if (!pending || pending.parentSessionId !== parentSessionId || pending.status !== 'failed') return false;
  const owner = getDataOwnerGeneration();
  markPendingSideChatRetrying(tabId);
  const creationPromise = pending.childSession
    ? Promise.resolve(pending.childSession)
    : makerApiForSideChatOrigin(pending.deviceId).createSideChat(parentSessionId);
  settlePendingSideChatCreation(parentSessionId, tabId, pending.draftKey, pending.deviceId, owner, creationPromise);
  return true;
}

export {
  canOpenSideChat,
  sideChatRestoreUnavailableKey,
  sideChatUnavailableKey,
  type SideChatUnavailableKey,
};

export function restoreSideChatTabs(sessionId: string, isActive: () => boolean = () => true): Promise<void> {
  const deviceId = getStickySessionDeviceId(sessionId) ?? null;
  if (isSharedTaskPeer(deviceId ?? '')) return Promise.resolve();
  const owner = getDataOwnerGeneration();
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, sessionId]);
  let entry = restoring.get(key);
  if (!entry) {
    entry = { revision: 0, schedule: createCoalescedRefresh<void>() };
    restoring.set(key, entry);
  }
  const current = entry;
  const revision = ++current.revision;
  const valid = () => isActive() && isDataOwnerGenerationCurrent(owner)
    && current.revision === revision && (getStickySessionDeviceId(sessionId) ?? null) === deviceId;
  return current.schedule(async () => {
    if (!valid()) return;
    if ((await window.electronAPI.rightSidebarWindow?.getState())?.detached) return;
    await ensureHydrated(sessionId);
    if (!valid()) return;
    const parent = resolveLocalParentSession(sessionId, deviceId);
    if (sideChatRestoreUnavailableKey(parent, deviceId) === 'chat.sideChat.mainTaskOnly') return;
    const previousTabs = getBucket(sessionId).tabs.filter(tab => tab.kind === 'side-chat');
    const children = await makerApiForSticky(sessionId).listSideChats(sessionId);
    if ((await window.electronAPI.rightSidebarWindow?.getState())?.detached) return;
    if (!valid()) return;
    const childIds = new Set(children.map(child => child.id));
    const orphanedPendingTabs: string[] = [];
    const unlisted = previousTabs.flatMap(tab => {
      const childId = (tab.state as { sessionId?: string } | null)?.sessionId;
      if (!childId) {
        if (!getPendingSideChat(tab.id)) orphanedPendingTabs.push(tab.id);
        return [];
      }
      return !childIds.has(childId) ? [{ tabId: tab.id, childId }] : [];
    });
    for (const tabId of orphanedPendingTabs) {
      if (!valid()) return;
      await closeTab(sessionId, tabId, { skipBeforeClose: true });
    }
    const details = new Map((await readSessionBatch(unlisted.map(tab => tab.childId), deviceId ?? undefined))
      .map(result => [result.sessionId, result]));
    for (const { tabId, childId } of unlisted) {
      if (!valid()) return;
      const result = details.get(childId);
      if (result?.value?.status === 'deleted'
        || (result?.value?.status === 'archived' && result.value.sideChatPromoted && result.value.orcaRole !== 'lead')
        || result?.errorCode === 'NOT_FOUND') {
        await closeTab(sessionId, tabId, { skipBeforeClose: true });
      }
    }
    if (hasInFlightSideChatForParent(sessionId)) {
      deferredRestores.add(sessionId);
      return;
    }
    for (const child of children) {
      if (!valid()) return;
      if (isChildClaimedByPendingSideChat(sessionId, child.id)) continue;
      if (getBucket(sessionId).tabs.some(tab => tab.kind === 'side-chat'
        && (tab.state as { sessionId?: string } | null)?.sessionId === child.id)) continue;
      if (deviceId) remoteProjectsStore.pinSessionOrigin(deviceId, child.id);
      await addTab(sessionId, 'side-chat', { sessionId: child.id, deviceId }, { activate: false });
    }
  }).finally(() => {
    if (restoring.get(key) === current && current.revision === revision) restoring.delete(key);
  });
}

export function watchSideChatTabs(sessionId: string): () => void {
  const deviceId = getStickySessionDeviceId(sessionId) ?? null;
  const owner = getDataOwnerGeneration();
  let disposed = false;
  const valid = () => !disposed && isDataOwnerGenerationCurrent(owner);
  const refresh = () => {
    if (!valid()) return;
    void restoreSideChatTabs(sessionId, valid).catch(error => {
      if (valid()) log.warn('side chat recovery unavailable', { code: extractIpcError(error)?.code });
    });
  };
  const changed = (patch?: Partial<Session>) => {
    if (!patch || patch.status !== undefined || (patch.sideChatPromoted !== true
      && (patch.parentSessionId !== undefined || patch.source !== undefined))) refresh();
  };
  const off = deviceId
    ? [window.electronAPI.deviceLink.onRemotePush((push, stamp) => {
      if (push.deviceId !== deviceId || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
      if (push.channel === 'local-db:sessions:created') changed();
      if (push.channel === 'local-db:sessions:patched') {
        const payload = push.payload as { patch?: Partial<Session> } | null;
        if (payload?.patch) changed(payload.patch);
      }
    })]
    : [
      window.electronAPI.localDb.sessionsPush.onCreated((_payload, stamp) => {
        if (isDataOwnerPushCurrent(stamp)) changed();
      }),
      window.electronAPI.localDb.sessionsPush.onPatched(({ patch }, stamp) => {
        if (isDataOwnerPushCurrent(stamp)) changed(patch);
      }),
    ];
  let hydrated = getBucket(sessionId).hydrated;
  off.push(subscribe(changedSessionId => {
    if (changedSessionId !== sessionId || !valid()) return;
    const next = getBucket(sessionId).hydrated;
    if (hydrated === next) return;
    hydrated = next;
    refresh();
  }));
  refresh();
  return () => { disposed = true; off.forEach(unsubscribe => unsubscribe()); };
}

export function findLinkedSideChatTab(parentId: string, childId: string, deviceId: string | null) {
  return getBucket(parentId).tabs.find(tab => {
    if (tab.kind !== 'side-chat') return false;
    const state = hydrateSideChatState(tab.state);
    return state.sessionId === childId && state.deviceId === deviceId;
  });
}

export async function reopenLinkedSideChat(
  parentId: string, childId: string, deviceId: string | null, navigate: NavigateFunction,
): Promise<void> {
  if (deviceId && isSharedTaskPeer(deviceId)) throw new Error('Side chat parent unavailable');
  const owner = getDataOwnerGeneration();
  const [parent, child] = await readSessionBatch([parentId, childId], deviceId ?? undefined);
  if (!isDataOwnerGenerationCurrent(owner)) return;
  if (parent?.value?.id !== parentId || parent.value.status === 'deleted' || parent.value.hiddenAt) {
    throw new Error('Side chat parent unavailable');
  }
  if (child?.value?.id !== childId || child.value.parentSessionId !== parentId
    || child.value.status !== 'active' || !child.value.sideChatPromoted) {
    throw new Error('Linked follow-up is no longer active');
  }
  if ((await window.electronAPI.rightSidebarWindow?.getState())?.detached) {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    await mergeSidebarWindowBack(parentId);
  }
  if (!isDataOwnerGenerationCurrent(owner)) return;
  if (deviceId) {
    remoteProjectsStore.pinSessionOrigin(deviceId, parentId);
    remoteProjectsStore.pinSessionOrigin(deviceId, childId);
  }
  await ensureHydrated(parentId);
  if (!isDataOwnerGenerationCurrent(owner)) return;
  const existing = findLinkedSideChatTab(parentId, childId, deviceId);
  let tabId: string;
  if (existing) {
    await setActiveTab(parentId, existing.id);
    tabId = existing.id;
  } else {
    tabId = (await addTab(parentId, 'side-chat', { sessionId: childId, deviceId })).id;
  }
  if (!isDataOwnerGenerationCurrent(owner)) return;
  if (!isTabPoppedOut(tabId)) {
    const groupId = getTabGroup(tabId);
    setGroupActiveTabId(groupId, parentId, tabId);
    const globalTabId = getActiveGlobalTabId();
    if (globalTabId && getTabGroup(globalTabId) === groupId && !isTabPoppedOut(globalTabId)) {
      setActiveGlobalTabId(null);
    }
    requestRevealSessionTab(parentId, tabId);
  }
  requestRightSidebarVisibility('open', { sessionId: parentId, userInitiated: false });
  navigate(standardSessionRoute(parentId, deviceId));
}

export async function openSideChatTab(
  sessionId: string,
  options: {
    prompt?: string;
    attachments?: AttachedFile[];
    quote?: string;
    placement?: SideChatTabPlacement;
    deviceId?: string | null;
    parentSession?: Session;
    activateTargetSession?: boolean;
  } = {},
): Promise<boolean> {
  const deviceId = options.deviceId !== undefined
    ? options.deviceId
    : (getStickySessionDeviceId(sessionId) ?? null);
  const owner = getDataOwnerGeneration();
  const globalTabAtRequest = getActiveGlobalTabId();
  if (isSharedTaskPeer(deviceId ?? '')) {
    toast.info(i18n.t('chat.sideChat.sharedTaskUnavailable'));
    return false;
  }
  if (deviceId && getStickySessionDeviceId(sessionId) === undefined) {
    try {
      await ensureHydrated(sessionId);
    } catch (error) {
      toast.error(formatSideChatOpenError(error));
      return false;
    }
    if (!isDataOwnerGenerationCurrent(owner)) return false;
  }
  const knownDeviceId = getStickySessionDeviceId(sessionId);
  if (options.deviceId !== undefined && knownDeviceId !== undefined && knownDeviceId !== deviceId) {
    toast.info(i18n.t('chat.sideChat.failed'));
    return false;
  }
  if (
    deviceId &&
    knownDeviceId === undefined &&
    (getActiveSidebarSessionId() === sessionId || getBucket(sessionId).tabs.length > 0)
  ) {
    toast.info(i18n.t('chat.sideChat.failed'));
    return false;
  }
  if (deviceId) {
    remoteProjectsStore.pinSessionOrigin(deviceId, sessionId);
  }
  const parentSession = options.parentSession?.id === sessionId
    && (options.parentSession.deviceLinkDeviceId ?? null) === deviceId
    ? options.parentSession
    : resolveLocalParentSession(sessionId, deviceId);
  if (parentSession) {
    const unavailableKey = sideChatUnavailableKey(parentSession, deviceId);
    if (unavailableKey) {
      toast.info(i18n.t(unavailableKey));
      return false;
    }
    if (parentSession.remoteHostId) {
      toast.error(i18n.t('chat.sideChat.unsupported'));
      return false;
    }
  }
  const draftKey = createPendingSideChatDraftKey();
  const hasTransferredAttachments = Boolean(options.attachments?.length);
  let registeredTabId: string | null = null;
  const pendingReveal: {
    tabId: string | null;
    previousGroupActive: { groupId: TabGroupId; tabId: string | null } | null;
    clearedGlobalTabId: string | null;
  } = {
    tabId: null,
    previousGroupActive: null,
    clearedGlobalTabId: null,
  };
  let creationPromise: Promise<Session> | null = null;
  const restorePreviousReveal = (restoreOptions?: { requireBucketActive?: boolean }) => {
    const previousGroupActive = pendingReveal.previousGroupActive;
    const revealedTabId = pendingReveal.tabId;
    if (!previousGroupActive || !revealedTabId) return;
    if (getGroupActiveTabId(previousGroupActive.groupId, sessionId) !== revealedTabId) return;
    if (restoreOptions?.requireBucketActive) {
      const bucketActive = getBucket(sessionId).activeTabId;
      if (
        bucketActive !== undefined &&
        bucketActive !== null &&
        bucketActive !== revealedTabId &&
        getTabGroup(bucketActive) === previousGroupActive.groupId
      ) return;
    }
    pendingReveal.previousGroupActive = null;
    const clearedGlobalTabId = pendingReveal.clearedGlobalTabId;
    pendingReveal.clearedGlobalTabId = null;
    setGroupActiveTabId(previousGroupActive.groupId, sessionId, previousGroupActive.tabId);
    if (
      clearedGlobalTabId &&
      isSidebarSessionActive(sessionId) &&
      getActiveGlobalTabId() === null &&
      getTabGroup(clearedGlobalTabId) === previousGroupActive.groupId &&
      !isTabPoppedOut(clearedGlobalTabId)
    ) {
      setActiveGlobalTabId(clearedGlobalTabId);
    }
  };
  try {
    if ((await window.electronAPI.rightSidebarWindow?.getState())?.detached) {
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      await mergeSidebarWindowBack(sessionId);
    }
    if (!isDataOwnerGenerationCurrent(owner)) return false;
    await ensureHydrated(sessionId);
    if (!isDataOwnerGenerationCurrent(owner)) return false;
    const previewSession = buildPreviewSideChatSession(sessionId, parentSession, draftKey, deviceId);
    const prompt = options.prompt?.trim();
    if (options.prompt || options.attachments?.length) {
      saveDraft(draftKey, {
        text: options.prompt ? textToTiptapDoc(options.prompt) : null,
        attachments: options.attachments ?? [],
        ...(prompt?.startsWith('/') && !options.quote ? { literalText: true } : {}),
      });
    }
    if (options.quote) appendQuoteToDraft(draftKey, { text: options.quote });
    creationPromise = makerApiForSideChatOrigin(deviceId).createSideChat(sessionId);
    void creationPromise.catch(() => undefined);
    const registerForTab = (tabId: string) => {
      registeredTabId = tabId;
      registerPendingSideChat({
        tabId,
        draftKey,
        parentSessionId: sessionId,
        deviceId,
        previewSession,
        status: 'creating',
        childSession: null,
        hasTransferredAttachments,
        initialSubmit: prompt && !options.quote && isSidebarSessionActive(sessionId)
          && supportsAutoSubmitPromptForSession(parentSession, prompt, deviceId) ? {
          storageKey: draftKey,
          text: prompt,
          attachmentIds: options.attachments?.map(file => file.id) ?? [],
          take: () => takeSideChatInitialSubmit(tabId, draftKey),
        } : undefined,
        onRetry: () => {
          retryPendingSideChatCreation(sessionId, tabId);
        },
      });
    };
    const initialGroupId = options.placement?.groupId ?? DEFAULT_TAB_GROUP;
    const initialGroupActiveTabId = getGroupActiveTabId(initialGroupId, sessionId);
    const revealForTab = (tabId: string) => {
      pendingReveal.tabId = tabId;
      if (options.placement?.onOptimisticAdd) return;
      const groupId = options.placement?.groupId ?? getTabGroup(tabId);
      pendingReveal.previousGroupActive = { groupId, tabId: getGroupActiveTabId(groupId, sessionId) };
      setGroupActiveTabId(groupId, sessionId, tabId);
      const globalTabId = getActiveGlobalTabId();
      if (
        (options.activateTargetSession ?? isSidebarSessionActive(sessionId)) &&
        globalTabId &&
        globalTabId === globalTabAtRequest &&
        getTabGroup(globalTabId) === groupId &&
        !isTabPoppedOut(globalTabId)
      ) {
        pendingReveal.clearedGlobalTabId = globalTabId;
        setActiveGlobalTabId(null);
      }
      requestRevealSessionTab(sessionId, tabId);
    };
    const tab = await addTab(sessionId, 'side-chat', { sessionId: null, deviceId }, {
      ...options.placement,
      onOptimisticAdd: (tabId) => {
        registerForTab(tabId);
        revealForTab(tabId);
        options.placement?.onOptimisticAdd?.(tabId);
      },
    });
    if (!registeredTabId) registerForTab(tab.id);
    if (!pendingReveal.tabId) {
      const groupId = options.placement?.groupId ?? getTabGroup(tab.id);
      if (
        getActiveGlobalTabId() === globalTabAtRequest &&
        getGroupActiveTabId(groupId, sessionId) === initialGroupActiveTabId
      ) {
        revealForTab(tab.id);
      }
    }
    if (!options.placement?.onOptimisticAdd && (!options.placement?.groupId || options.placement.groupId === 'right')) {
      requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
    }
    settlePendingSideChatCreation(
      sessionId,
      tab.id,
      draftKey,
      deviceId,
      owner,
      creationPromise,
      () => restorePreviousReveal({ requireBucketActive: true }),
      Boolean(options.placement?.onOptimisticAdd),
    );
    return true;
  } catch (error) {
    if (registeredTabId) {
      cancelPendingSideChat(registeredTabId);
      removePendingSideChat(registeredTabId);
    }
    restorePreviousReveal();
    clearDraft(draftKey);
    if (creationPromise) {
      void creationPromise.then(
        child => deleteOrphanSideChat(child.id, deviceId, owner),
        () => undefined,
      );
    }
    toast.error(formatSideChatOpenError(error));
    return false;
  }
}
