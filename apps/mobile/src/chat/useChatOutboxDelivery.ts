import { createOutboxWatchdog } from '@/session/outboxWatchdog';
import { useEffect } from 'react';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import { mobileDurableOutbox } from '@/session/mobileDurableOutbox';
import {
  beginOutboxBackgroundSend,
  hasOutboxBackgroundSend,
  isPendingChatSend,
} from '@/session/outboxBackgroundSend';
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
    const chatRowKey = (row: DurableOutboxRecord) =>
      JSON.stringify([row.accountId, row.deviceId, row.item.sessionId, row.item.clientId]);
    const hasActiveChatBackgroundSend = () => mobileDurableOutbox.getSnapshot().some(
      row => row.chat && row.accountId === accountId && hasOutboxBackgroundSend(row),
    );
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
            && !hasActiveChatBackgroundSend()) {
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
      .filter(row => row.chat && row.accountId === accountId).map(row => [chatRowKey(row), row] as const));
    const hasRestoredTransfer = (row: DurableOutboxRecord) =>
      !row.suspended && row.state !== 'failed' && !row.chat?.messageId
      && row.uploads.some(upload => upload.pendingTransfer?.kind === 'chat' && !row.item.attachmentSlots[upload.slot]);
    let previous = snapshot();
    const backgroundSends = new Map<string, () => void>();
    let closingOwnedBackgroundSend = false;
    const closeBackgroundSend = (key: string): boolean => {
      const end = backgroundSends.get(key);
      if (!end) return false;
      backgroundSends.delete(key);
      closingOwnedBackgroundSend = true;
      try {
        end();
      } finally {
        closingOwnedBackgroundSend = false;
      }
      return true;
    };
    const isTerminalShareToMain = (row: DurableOutboxRecord) =>
      !!row.chat?.messageId && !!row.chat.shareToMain
      && (row.chat.shareToMain.state === 'failed' || row.chat.shareToMain.state === 'unavailable');
    const shouldKeepBackgroundSend = (row: DurableOutboxRecord) =>
      (isPendingChatSend(row) && !isTerminalShareToMain(row))
      || (!!row.chat && !row.suspended && hasUnsavedChatReceipt(row));
    const openBackgroundSend = (key: string, row: DurableOutboxRecord) => {
      if (backgroundSends.has(key)) return;
      let end: (() => void) | undefined;
      let released = false;
      end = beginOutboxBackgroundSend(row, () => () => {
        if (released) return;
        released = true;
        if (backgroundSends.get(key) === end) backgroundSends.delete(key);
        if (!closingOwnedBackgroundSend && active && !foreground && !hasActiveBackgroundLease()
          && !hasPendingNativeUploads() && !hasActiveChatBackgroundSend()) {
          clearRetry();
          delivery.controller.abort();
        }
      }, beginBackgroundWork);
      if (!released) backgroundSends.set(key, end);
    };
    const watchDelivery = createOutboxWatchdog(run, 5_000);
    watchDelivery(previous.size > 0);
    const off = mobileDurableOutbox.subscribe(() => {
      const before = previous;
      previous = snapshot();
      let closedOwned = false;
      let send = false, confirm = false;
      for (const [key, row] of before) {
        if (previous.has(key)) continue;
        if (closeBackgroundSend(key)) closedOwned = true;
        if (row.state === 'queued' && row.chat && row.uploads.length
          && delivery.runner.releaseUploadRetry(row.chat.roomId, row.item.clientId)) send = true;
      }
      if (!current()) {
        for (const key of [...backgroundSends.keys()]) closeBackgroundSend(key);
        return;
      }
      let newlySuspended = false;
      for (const [key, row] of previous) {
        const old = before.get(key);
        if (!shouldKeepBackgroundSend(row)) {
          if (row.suspended && !old?.suspended) newlySuspended = true;
          if (closeBackgroundSend(key)) closedOwned = true;
          continue;
        }
        const newlyQueued = !old && (row.state === 'queued' || (row.state === 'confirming' && row.chat!.shareToMain?.state === 'pending'));
        const retriedSend = old?.state === 'failed' && row.state === 'queued';
        const retriedShare = old?.chat?.shareToMain?.state === 'failed' && row.chat!.shareToMain?.state === 'pending';
        if (!newlyQueued && !retriedSend && !retriedShare) continue;
        openBackgroundSend(key, row);
        if (!foreground && delivery.controller.signal.aborted) delivery = start();
      }
      if (closedOwned && !newlySuspended && active && !foreground && !hasActiveBackgroundLease()
        && !hasPendingNativeUploads() && !hasActiveChatBackgroundSend()) {
        clearRetry();
        delivery.controller.abort();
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
          && [...previous].some(([key, row]) => !before.has(key) && hasRestoredTransfer(row));
        if (restoredTransferAdded) resume();
        if (!restoredTransferAdded && !hasActiveChatBackgroundSend()) return;
      }
      for (const [key, row] of previous) {
        const old = before.get(key);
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
      if (send || [...before].some(([key, row]) => row.state === 'failed' && !previous.has(key)))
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
          && !hasActiveChatBackgroundSend())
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
      for (const end of [...backgroundSends.values()]) end();
      backgroundSends.clear();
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
