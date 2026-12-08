import { useEffect } from 'react';
import {
  markRemoteDraftDeviceReconnected,
  onRemoteNewSessionDraftCleared,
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
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { discardProvisionalDraftTask } from '@/features/cc-agent/provisionalDraftTask';
import { resumePersistedRemoteCreation } from '@/features/cc-agent/remoteSessionHandoff';
import {
  createRecoveredRemoteOptimisticFailureHandler,
  makerChatStore,
  type ChatMessage,
} from '@/lib/makerChatStore';
import { router } from '@/router';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import type { MentionedResource } from '@/lib/fileTypes';

export function useComposerDraftHost(): void {
  useEffect(() => {
    setComposerDraftRemoteSessionResolver(
      (sessionId) => remoteProjectsStore.getSessionDeviceId(sessionId) ?? null,
    );
    registerDesktopRemoteOutboxHandlers({
      onCreationCompleted: (sessionId) => {
        makerChatStore.resumeRemoteOptimisticSends(sessionId);
      },
      onRehydrateCreation: (record) => {
        void resumePersistedRemoteCreation(
          record,
          async ({ sessionId, workingDir, createArgs, firstMessage, files }) => {
            makerChatStore.setSessionRuntime(sessionId, {
              ...(createArgs.agentKind !== 'acp' ? { agentKind: createArgs.agentKind } : {}),
              fastMode: createArgs.fastMode,
              planModeEnabled: createArgs.planMode ?? false,
              sessionProviderId: createArgs.providerId ?? null,
            });
            return makerChatStore.sendMessage(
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
                  ? { agentReferences: firstMessage.agentReferences as NonNullable<ChatMessage['agentReferences']> }
                  : {}),
                ...(firstMessage.pastedTextRanges?.length
                  ? { pastedTextRanges: firstMessage.pastedTextRanges as NonNullable<ChatMessage['pastedTextRanges']> }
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
          },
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
      if (snap.online && snap.deviceId) {
        markRemoteDraftDeviceReconnected(snap.deviceId);
        notifyRemoteOutboxReconnect(snap.deviceId);
        makerChatStore.resumeRemoteOptimisticSends();
      }
    });
    const offReopened = deviceLink?.onPeerLinkReopened?.((payload) => {
      if (payload.deviceId) {
        markRemoteDraftDeviceReconnected(payload.deviceId);
        notifyRemoteOutboxReconnect(payload.deviceId);
        makerChatStore.resumeRemoteOptimisticSends();
      }
    });
    const offStatus = deviceLink?.onStatusChanged?.((payload) => {
      if (payload.status === 'online') {
        notifyRemoteOutboxReconnect();
        makerChatStore.resumeRemoteOptimisticSends();
      }
    });
    const onBrowserOnline = () => {
      notifyRemoteOutboxReconnect();
      makerChatStore.resumeRemoteOptimisticSends();
    };
    window.addEventListener('online', onBrowserOnline);
    return () => {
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
