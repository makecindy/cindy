import { useEffect } from 'react';
import {
  forgetRemoteDraftDevicePresence,
  markRemoteDraftDeviceReconnected,
  observeRemoteDraftDevicePresence,
  onRemoteNewSessionDraftCleared,
  resumeLegacyComposerDrafts,
  setComposerDraftRemoteSessionResolver,
} from '@/lib/composerDraftStore';
import {
  clearDesktopRemoteOutboxRuntimeState,
  hydrateDesktopRemoteOutbox,
  notifyRemoteOutboxReconnect,
  registerDesktopRemoteOutboxHandlers,
} from '@/lib/desktopRemoteOutbox';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getCollaborationStartErrorMessage } from '@/features/cc-agent/collaborationErrors';
import {
  dispatchDeferredUiAssignment,
  type DeferredUiAssignment,
} from '@/features/cc-agent/deferredUiAssignment';
import { discardProvisionalDraftTask } from '@/features/cc-agent/provisionalDraftTask';
import { consumePendingRemoteCollab } from '@/features/cc-agent/remoteCollabHandoff';
import { resumePersistedRemoteCreation } from '@/features/cc-agent/remoteSessionHandoff';
import { i18n } from '@/i18n';
import {
  createRecoveredRemoteOptimisticFailureHandler,
  makerChatStore,
  type ChatMessage,
} from '@/lib/makerChatStore';
import { orcaWorkflowsForDevice } from '@/lib/makerTransport';
import { sessionsStore } from '@/lib/sessionsStore';
import { toast } from '@/lib/toast';
import { router } from '@/router';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import type { AttachedFile, MentionedResource } from '@/lib/fileTypes';
import type { DeviceLinkCreateArgs } from '@/features/cc-agent/deviceLinkCreateArgs';
import type { DesktopRemoteOutboxCreationRecord } from '../../main/maker-host/remoteOutboxStoreCore';

export async function dispatchRecoveredRemoteCreationFirstMessage(input: {
  deviceId: string;
  sessionId: string;
  workingDir: string;
  createArgs: DeviceLinkCreateArgs;
  firstMessage: DesktopRemoteOutboxCreationRecord['firstMessage'];
  files: AttachedFile[] | undefined;
  collabOptions?: Record<string, unknown>;
}): Promise<boolean | 'retry-persistence'> {
  const { deviceId, sessionId, workingDir, createArgs, firstMessage, files, collabOptions } = input;
  const ownerAtDispatch = getDataOwnerGeneration();
  let deferredUiAssignment: DeferredUiAssignment | undefined;
  if (collabOptions) {
    const existingWorkers = await orcaWorkflowsForDevice(deviceId)
      .listWorkersByLead(sessionId)
      .catch(() => undefined);
    if (!isDataOwnerGenerationCurrent(ownerAtDispatch)) return false;
    if (!existingWorkers || existingWorkers.length === 0) {
      const remoteCollab = await consumePendingRemoteCollab(
        {
          deviceId,
          options: collabOptions,
          pendingLeadInput: firstMessage.content,
        },
        {
          leadSessionId: sessionId,
          logTag: 'resumed remote outbox creation',
          onFailed: (err) =>
            toast.error(
              getCollaborationStartErrorMessage(err, i18n.t, {
                remoteDevice: true,
                continueAsSingleSession: true,
              }),
            ),
          onAssignmentUnconfirmed: () =>
            toast.error(i18n.t('newChat.collaboration.assignmentFailed')),
        },
      );
      if (!isDataOwnerGenerationCurrent(ownerAtDispatch)) return false;
      if (remoteCollab.ok) {
        deferredUiAssignment = remoteCollab.deferredUiAssignment;
        sessionsStore.refreshInBackground('active', 'resumed-remote-outbox-collab');
      }
    }
  }
  makerChatStore.setSessionRuntime(sessionId, {
    ...(createArgs.agentKind !== 'acp' ? { agentKind: createArgs.agentKind } : {}),
    fastMode: createArgs.fastMode,
    planModeEnabled: createArgs.planMode ?? false,
    sessionProviderId: createArgs.providerId ?? null,
  });
  let persistenceFailed = false;
  const accepted = await makerChatStore.sendMessage(
    sessionId,
    firstMessage.content,
    firstMessage.model ?? createArgs.model,
    (firstMessage.effort ?? createArgs.effort ?? '') as Effort,
    (firstMessage.permissionModeAtSend ?? createArgs.permissionMode) as PermissionMode,
    workingDir,
    files,
    firstMessage.mentions as MentionedResource[] | undefined,
    {
      ...(firstMessage.quotesEncoded ? { quotesEncoded: true } : {}),
      ...(firstMessage.agentReferences?.length
        ? {
            agentReferences:
              firstMessage.agentReferences as NonNullable<ChatMessage['agentReferences']>,
          }
        : {}),
      ...(firstMessage.pastedTextRanges?.length
        ? {
            pastedTextRanges:
              firstMessage.pastedTextRanges as NonNullable<ChatMessage['pastedTextRanges']>,
          }
        : {}),
      ...(firstMessage.slashCommandRanges !== undefined
        ? {
            slashCommandRanges:
              firstMessage.slashCommandRanges as ChatMessage['slashCommandRanges'],
          }
        : {}),
      firstMessageIdentity: {
        clientId: firstMessage.clientId,
        createdAt: firstMessage.createdAt,
      },
      onRemoteOutboxPersistenceFailed: () => { persistenceFailed = true; },
      onRemoteOptimisticFailure: createRecoveredRemoteOptimisticFailureHandler(
        sessionId,
        firstMessage.content,
        files,
        () => {
          remoteProjectsStore.clearPendingTitlePreview(sessionId);
          remoteProjectsStore.clearPendingFirstSend(sessionId);
        },
      ),
    },
  );
  if (!isDataOwnerGenerationCurrent(ownerAtDispatch)) return accepted;
  if (persistenceFailed) return 'retry-persistence';
  if (accepted && (deferredUiAssignment || collabOptions)) {
    void dispatchDeferredUiAssignment(sessionId, deferredUiAssignment).catch(() => {
      toast.error(i18n.t('newChat.collaboration.assignmentFailed'));
    });
  } else if (!accepted && deferredUiAssignment) {
    toast.error(i18n.t('newChat.collaboration.assignmentFailed'));
  }
  return accepted;
}

export function useComposerDraftHost(): void {
  useEffect(() => {
    setComposerDraftRemoteSessionResolver(
      (sessionId) => remoteProjectsStore.getSessionDeviceId(sessionId) ?? null,
      (sessionId) => Boolean(sessionsStore.findById(sessionId)),
    );
    const offRemoteDrafts = remoteProjectsStore.subscribe(resumeLegacyComposerDrafts);
    const offLocalDrafts = sessionsStore.subscribe(resumeLegacyComposerDrafts);
    registerDesktopRemoteOutboxHandlers({
      onCreationCompleted: (sessionId) => {
        makerChatStore.resumeRemoteOptimisticSends(sessionId);
      },
      onRehydrateCreation: (record) => {
        void resumePersistedRemoteCreation(
          record,
          dispatchRecoveredRemoteCreationFirstMessage,
          {
            onEditAfterFailureNavigate: (sessionId) => {
              void router.navigate('/cc-agent/new', {
                replace: true,
                state: { remoteCreationRecoveryId: sessionId },
              });
            },
          },
        );
      },
      onRehydrateMessage: (record) => {
        makerChatStore.rehydratePersistedRemoteOptimisticSend(record);
      },
    });

    const syncOwnerOutbox = () => {
      const owner = getDataOwnerGeneration();
      clearDesktopRemoteOutboxRuntimeState();
      void hydrateDesktopRemoteOutbox(owner.dataOwnerId);
    };
    syncOwnerOutbox();
    const offOwner = subscribeDataOwnerGeneration(syncOwnerOutbox);

    const offNewClear = onRemoteNewSessionDraftCleared(() => {
      void discardProvisionalDraftTask();
    });
    const deviceLink = window.electronAPI?.deviceLink;
    const offPresence = deviceLink?.onPresenceChanged?.((snap) => {
      if (!snap.deviceId) return;
      observeRemoteDraftDevicePresence({ ...snap, online: snap.online && snap.remoteControlEnabled !== false });
      if (snap.online) {
        notifyRemoteOutboxReconnect(snap.deviceId);
        makerChatStore.resumeRemoteOptimisticSends();
      }
    });
    const offReopened = deviceLink?.onPeerLinkReopened?.((payload) => {
      if (payload.deviceId) {
        void markRemoteDraftDeviceReconnected(payload.deviceId);
        notifyRemoteOutboxReconnect(payload.deviceId);
        makerChatStore.resumeRemoteOptimisticSends();
      }
    });
    const offStatus = deviceLink?.onStatusChanged?.((payload) => {
      if (payload.status !== 'online') {
        forgetRemoteDraftDevicePresence();
        return;
      }
      notifyRemoteOutboxReconnect();
      makerChatStore.resumeRemoteOptimisticSends();
    });
    const onBrowserOnline = () => {
      notifyRemoteOutboxReconnect();
      makerChatStore.resumeRemoteOptimisticSends();
    };
    window.addEventListener('online', onBrowserOnline);
    return () => {
      offRemoteDrafts();
      offLocalDrafts();
      setComposerDraftRemoteSessionResolver(undefined);
      offOwner();
      offNewClear();
      offPresence?.();
      offReopened?.();
      offStatus?.();
      window.removeEventListener('online', onBrowserOnline);
    };
  }, []);
}
