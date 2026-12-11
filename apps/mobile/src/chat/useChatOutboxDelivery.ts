import { useEffect } from 'react';
import { AppState } from 'react-native';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import { mobileDurableOutbox } from '@/session/mobileDurableOutbox';
import {
  finishNativeBackgroundUploadEvents,
  isNativeBackgroundUploadSupported,
  subscribeNativeBackgroundUploadComplete,
} from '@/session/nativeBackgroundUpload';
import { forgetRemoteResource } from '@/device-link/remoteResourceCache';
import { createChatOutboxDelivery, suspendChatOutbox } from './chatOutbox';
import { forgetChatMessages, subscribeChatInvalidation } from './chatMessageCache';
import { useChatClient } from './useChatServer';

const CHAT_BACKGROUND_DELIVERY_BUDGET_MS = 25_000;

export function useChatOutboxDelivery(accountId: string) {
  const api = useChatClient();
  useEffect(() => {
    if (!accountId || !api.enabled) return;
    const owner = getMobileAuthOwner();
    let active = true;
    const current = () => active && api.current() && isMobileAuthOwnerCurrent(owner)
      && owner.accountKey === accountId && owner.accountId === api.userId;
    let foreground = AppState.currentState === 'active';
    let backgroundActive = false;
    let backgroundLeaseEnd: (() => void) | null = null;
    let backgroundLeaseTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDueAt = 0;

    const needsSend = (row: DurableOutboxRecord) => row.chat && row.accountId === accountId
      && !row.suspended && row.state !== 'failed'
      && (!row.chat.messageId || row.chat.shareToMain?.state === 'pending');
    const hasPendingSendWork = () => mobileDurableOutbox.getSnapshot().some(needsSend);
    const hasPendingAttachmentSend = () => mobileDurableOutbox.getSnapshot().some(
      row => needsSend(row) && row.item.attachmentSlots.length > 0,
    );

    const hasPendingNativeUploads = () => isNativeBackgroundUploadSupported()
      && mobileDurableOutbox.getSnapshot().some(
        row => row.chat && row.accountId === accountId && !row.suspended && row.state !== 'failed'
          && row.uploads.some(upload => !row.item.attachmentSlots[upload.slot]),
      );

    const endBackgroundContinuation = (abortIfNoNativeUpload = false) => {
      backgroundActive = false;
      if (backgroundLeaseTimer !== null) {
        clearTimeout(backgroundLeaseTimer);
        backgroundLeaseTimer = null;
      }
      const end = backgroundLeaseEnd;
      backgroundLeaseEnd = null;
      end?.();
      if (abortIfNoNativeUpload && !foreground && !hasPendingNativeUploads()) {
        clearRetry();
        delivery.controller.abort();
      }
    };

    const beginBackgroundContinuation = (refresh = false) => {
      if (foreground || !current() || !hasPendingAttachmentSend()) return;
      if (backgroundActive) {
        if (!refresh) return;
        endBackgroundContinuation(false);
      }
      backgroundActive = true;
      let settled = false;
      let grantEnd: (() => void) | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        grantEnd?.();
        grantEnd = null;
      };
      backgroundLeaseEnd = finish;
      backgroundLeaseTimer = setTimeout(() => {
        endBackgroundContinuation(true);
      }, CHAT_BACKGROUND_DELIVERY_BUDGET_MS);
      void beginBackgroundWork(CHAT_BACKGROUND_DELIVERY_BUDGET_MS).then((work) => {
        if (settled || !backgroundActive || backgroundLeaseEnd !== finish) {
          work.end();
          return;
        }
        grantEnd = work.end;
        if (backgroundLeaseTimer !== null) clearTimeout(backgroundLeaseTimer);
        const budget = Math.max(0, work.budgetMs);
        if (budget === 0) {
          endBackgroundContinuation(true);
        } else {
          backgroundLeaseTimer = setTimeout(() => {
            endBackgroundContinuation(true);
          }, budget);
        }
      }).catch(() => undefined);
    };

    const canDeliver = () => foreground || backgroundActive;
    const clearRetry = () => {
      if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined; }
      retryDueAt = 0;
    };
    const scheduleRetry = (waitMs: number) => {
      if (!current() || !canDeliver()) return;
      const delay = Math.max(0, waitMs);
      const dueAt = Date.now() + delay;
      if (retryTimer !== undefined && retryDueAt <= dueAt) return;
      clearRetry();
      retryDueAt = dueAt;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        retryDueAt = 0;
        if (current() && canDeliver()) void delivery.runner.send(false).catch(() => undefined);
      }, delay);
    };
    const start = () => {
      clearRetry();
      const controller = new AbortController();
      const live = () => current() && !controller.signal.aborted;
      const runner = createChatOutboxDelivery({ store: mobileDurableOutbox, client: api.client,
        current: live, canRun: canDeliver, signal: controller.signal,
        upload: (roomId, upload, fileUri, signal, options) => api.upload(roomId, upload, fileUri, signal, options),
        onPosted: api.notifyPosted,
        rateLimitRemainingMs: api.rateLimitRemainingMs,
        respectBackoff: true,
        onRetryScheduled: scheduleRetry,
        accessLost: async roomId => {
          if (live()) await Promise.all([forgetChatMessages(roomId), forgetRemoteResource(api.userId, roomId)]);
        } });
      return { runner, controller };
    };
    let delivery = start();
    const run = () => { if (current() && canDeliver()) void delivery.runner.run().catch(() => undefined); };
    const resume = (refresh = false) => {
      if (!current() || !hasPendingSendWork()) return;
      beginBackgroundContinuation(refresh);
      if (delivery.controller.signal.aborted) delivery = start();
      void delivery.runner.send(true).catch(() => undefined);
    };
    const snapshot = () => new Map(mobileDurableOutbox.getSnapshot()
      .filter(row => row.chat && row.accountId === accountId).map(row => [row.item, row] as const));
    const hasRestoredTransfer = (row: DurableOutboxRecord) =>
      !row.suspended && row.state !== 'failed' && !row.chat?.messageId
      && row.uploads.some(upload => upload.pendingTransfer?.kind === 'chat' && !row.item.attachmentSlots[upload.slot]);
    let previous = snapshot();
    const off = mobileDurableOutbox.subscribe(() => {
      const before = previous;
      previous = snapshot();
      if (!current()) return;
      if (!foreground && backgroundActive && !hasPendingSendWork()) {
        endBackgroundContinuation(false);
        void finishNativeBackgroundUploadEvents().catch(() => undefined);
        return;
      }
      if (!canDeliver()) {
        if (isNativeBackgroundUploadSupported()
          && [...previous].some(([item, row]) => !before.has(item) && hasRestoredTransfer(row))) resume();
        return;
      }
      let send = false, confirm = false;
      for (const [item, row] of previous) {
        const old = before.get(item);
        if (row === old) continue;
        if (old?.state === 'failed' && row.state === 'queued') {
          delivery.runner.clearBackoff(row.chat!.roomId);
        }
        if (!old || old.state === 'failed' && row.state === 'queued'
          || old.chat?.shareToMain?.state !== row.chat!.shareToMain?.state
          || old.chat?.messageId !== row.chat!.messageId) {
          if (row.chat!.messageId && row.chat!.shareToMain?.state !== 'pending') confirm = true;
          else send = true;
        }
      }
      if (send || [...before].some(([item, row]) => row.state === 'failed' && !previous.has(item)))
        void delivery.runner.send(true).catch(() => undefined);
      if (confirm) void delivery.runner.confirm(true).catch(() => undefined);
    });
    const offInvalidation = subscribeChatInvalidation(roomId => {
      if (current()) void suspendChatOutbox(mobileDurableOutbox, roomId).catch(() => undefined);
    });
    const offBgUploadComplete = subscribeNativeBackgroundUploadComplete(() => resume(true));
    const timer = setInterval(run, 5_000);
    const app = AppState.addEventListener('change', state => {
      if (foreground === (state === 'active')) return;
      foreground = state === 'active';
      if (!foreground) {
        if (current() && hasPendingAttachmentSend()) {
          beginBackgroundContinuation();
          return;
        }
        clearRetry();
        delivery.controller.abort();
        return;
      }
      endBackgroundContinuation(false);
      if (current() && mobileDurableOutbox.getSnapshot().some(row => row.chat && !row.suspended))
        api.interruptDeliveryReads();
      if (delivery.controller.signal.aborted) {
        delivery = start();
      }
      run();
    });
    if (!foreground && isNativeBackgroundUploadSupported() && [...previous.values()].some(hasRestoredTransfer)) resume();
    else run();
    return () => {
      active = false;
      endBackgroundContinuation(false);
      clearRetry();
      delivery.controller.abort();
      off();
      offInvalidation();
      offBgUploadComplete();
      clearInterval(timer);
      app.remove();
    };
  }, [accountId, api]);
}
