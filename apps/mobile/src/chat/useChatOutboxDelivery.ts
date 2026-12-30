import { createOutboxWatchdog } from '@/session/outboxWatchdog';
import { useEffect } from 'react';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import { mobileDurableOutbox } from '@/session/mobileDurableOutbox';
import { beginOutboxBackgroundSend, hasOutboxBackgroundSend } from '@/session/outboxBackgroundSend';
import {
  finishNativeBackgroundUploadEvents,
  isNativeBackgroundUploadSupported,
  subscribeNativeBackgroundUploadComplete,
} from '@/session/nativeBackgroundUpload';
import { forgetRemoteResource } from '@/device-link/remoteResourceCache';
import { createChatOutboxDelivery, hasUnsavedChatReceipt, suspendChatOutbox } from './chatOutbox';
import { forgetChatMessages, subscribeChatInvalidation } from './chatMessageCache';
import { useChatClient } from './useChatServer';

export const CHAT_BACKGROUND_SEND_BUDGET_MS = 25_000;

export function useChatOutboxDelivery(accountId: string) {
  const api = useChatClient();
  useEffect(() => {
    if (!accountId || !api.enabled) return;
    const owner = getMobileAuthOwner();
    let active = true;
    const current = () => active && api.current() && isMobileAuthOwnerCurrent(owner)
      && owner.accountKey === accountId && owner.accountId === api.userId;
    let foreground = getEffectiveAppState() === 'active';
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDueAt = 0;
    let bgLease: {
      until: number;
      timer: ReturnType<typeof setTimeout>;
      grant?: Awaited<ReturnType<typeof beginBackgroundWork>>;
      end(abortIfBackground: boolean): void;
    } | null = null;
    const hasPendingChatWork = () => mobileDurableOutbox.getSnapshot().some(
      row => row.chat && row.accountId === accountId && !row.suspended
        && (row.state !== 'failed' || hasUnsavedChatReceipt(row)),
    );
    const hasPendingNativeUploads = () => isNativeBackgroundUploadSupported()
      && mobileDurableOutbox.getSnapshot().some(
        row => row.chat && row.accountId === accountId && !row.suspended && row.state !== 'failed'
          && row.uploads.some(upload => !row.item.attachmentSlots[upload.slot]),
      );
    const hasActiveBackgroundLease = () => bgLease !== null && bgLease.until > Date.now();
    const canDeliver = () => foreground || hasActiveBackgroundLease();
    const clearRetry = () => {
      if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined; }
      retryDueAt = 0;
    };
    const releaseBackgroundLease = () => {
      bgLease?.end(false);
    };
    const ensureBackgroundLease = (refresh = false) => {
      if (!current() || !hasPendingChatWork()) {
        releaseBackgroundLease();
        return;
      }
      if (!refresh && hasActiveBackgroundLease()) return;
      releaseBackgroundLease();
      const until = Date.now() + CHAT_BACKGROUND_SEND_BUDGET_MS;
      const lease = {
        until,
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        grant: undefined as Awaited<ReturnType<typeof beginBackgroundWork>> | undefined,
        end(abortIfBackground: boolean) {
          if (bgLease !== lease) return;
          bgLease = null;
          clearTimeout(lease.timer);
          lease.grant?.end();
          if (abortIfBackground && !foreground && !hasPendingNativeUploads()
            && !hasPendingChatWork()
            && !mobileDurableOutbox.getSnapshot().some(row => hasOutboxBackgroundSend(row))) {
            clearRetry();
            delivery.controller.abort();
          }
        },
      };
      lease.timer = setTimeout(() => lease.end(true), CHAT_BACKGROUND_SEND_BUDGET_MS);
      bgLease = lease;
      void beginBackgroundWork(CHAT_BACKGROUND_SEND_BUDGET_MS).then(work => {
        if (bgLease !== lease) return work.end();
        lease.grant = work;
        lease.until = Math.min(until, Date.now() + Math.max(0, work.budgetMs));
        clearTimeout(lease.timer);
        const remaining = lease.until - Date.now();
        if (remaining <= 0) lease.end(true);
        else lease.timer = setTimeout(() => lease.end(true), remaining);
      }).catch(() => lease.end(true));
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
      const canRun = (row?: DurableOutboxRecord) =>
        foreground || hasActiveBackgroundLease() || (row !== undefined && live() && hasOutboxBackgroundSend(row));
      const runner = createChatOutboxDelivery({ store: mobileDurableOutbox, client: api.client,
        current: live, canRun, signal: controller.signal,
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
    const run = () => {
      if (!current() || !canDeliver()) return;
      if (hasPendingChatWork()) ensureBackgroundLease(false);
      else releaseBackgroundLease();
      void delivery.runner.run().catch(() => undefined);
    };
    const resume = (refresh = false) => {
      if (!current() || !hasPendingChatWork()) return;
      ensureBackgroundLease(refresh);
      if (delivery.controller.signal.aborted) delivery = start();
      void delivery.runner.send(true).catch(() => undefined);
    };
    const snapshot = () => new Map(mobileDurableOutbox.getSnapshot()
      .filter(row => row.chat && row.accountId === accountId).map(row => [row.item, row] as const));
    const hasRestoredTransfer = (row: DurableOutboxRecord) =>
      !row.suspended && row.state !== 'failed' && !row.chat?.messageId
      && row.uploads.some(upload => upload.pendingTransfer?.kind === 'chat' && !row.item.attachmentSlots[upload.slot]);
    let previous = snapshot();
    const openBackgroundSend = (row: DurableOutboxRecord) => beginOutboxBackgroundSend(row, () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (!foreground && !hasPendingNativeUploads()
          && !mobileDurableOutbox.getSnapshot().some(other => hasOutboxBackgroundSend(other)))
          delivery.controller.abort();
      };
    }, beginBackgroundWork);
    const watchDelivery = createOutboxWatchdog(run, 5_000);
    watchDelivery(previous.size > 0);
    const off = mobileDurableOutbox.subscribe(() => {
      const before = previous;
      previous = snapshot();
      for (const [item, row] of previous) {
        if (before.has(item) || !row.chat || row.suspended) continue;
        if (row.state !== 'queued' && row.state !== 'confirming') continue;
        openBackgroundSend(row);
        if (!foreground && delivery.controller.signal.aborted) delivery = start();
      }
      if (!current()) return;
      let send = false, confirm = false;
      for (const [item, row] of before) {
        if (row.state === 'queued' && row.chat && !previous.has(item) && row.uploads.length
          && delivery.runner.releaseUploadRetry(row.chat.roomId, row.item.clientId)) send = true;
      }
      watchDelivery(previous.size > 0);
      if (hasPendingChatWork()) {
        if (foreground || hasActiveBackgroundLease()) ensureBackgroundLease(false);
      } else {
        const hadBgLease = hasActiveBackgroundLease();
        releaseBackgroundLease();
        if (!foreground) {
          clearRetry();
          delivery.controller.abort();
          if (hadBgLease) void finishNativeBackgroundUploadEvents().catch(() => undefined);
        }
        return;
      }
      if (!canDeliver()) {
        const restoredTransferAdded = isNativeBackgroundUploadSupported()
          && [...previous].some(([item, row]) => !before.has(item) && hasRestoredTransfer(row));
        if (restoredTransferAdded) resume();
        if (!restoredTransferAdded && ![...previous.values()].some(row => hasOutboxBackgroundSend(row))) return;
      }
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
    const app = subscribeAppForegroundState(state => {
      if (foreground === (state === 'active')) return;
      foreground = state === 'active';
      if (!foreground) {
        clearRetry();
        if (current() && hasPendingChatWork()) ensureBackgroundLease(false);
        else releaseBackgroundLease();
        if (!hasActiveBackgroundLease()
          && !mobileDurableOutbox.getSnapshot().some(row => hasOutboxBackgroundSend(row)))
          delivery.controller.abort();
        return;
      }
      if (current() && hasPendingChatWork()) {
        api.interruptDeliveryReads();
        ensureBackgroundLease(false);
        if (!hasPendingNativeUploads()) {
          delivery.controller.abort();
          delivery = start();
        } else if (delivery.controller.signal.aborted) {
          delivery = start();
        }
      } else {
        releaseBackgroundLease();
        if (delivery.controller.signal.aborted) {
          delivery = start();
        }
      }
      run();
    });
    if (!foreground && isNativeBackgroundUploadSupported() && [...previous.values()].some(hasRestoredTransfer)) resume();
    else run();
    return () => {
      active = false;
      releaseBackgroundLease();
      clearRetry();
      delivery.controller.abort();
      off();
      offInvalidation();
      offBgUploadComplete();
      watchDelivery(false);
      app.remove();
    };
  }, [accountId, api]);
}
