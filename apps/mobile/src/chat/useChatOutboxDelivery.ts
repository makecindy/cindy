import { useEffect } from 'react';
import { AppState } from 'react-native';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { mobileDurableOutbox } from '@/session/mobileDurableOutbox';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import { beginOutboxBackgroundSend, hasOutboxBackgroundSend } from '@/session/outboxBackgroundSend';
import { forgetRemoteResource } from '@/device-link/remoteResourceCache';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import { createChatOutboxDelivery, suspendChatOutbox } from './chatOutbox';
import { forgetChatMessages, subscribeChatInvalidation } from './chatMessageCache';
import { useChatClient } from './useChatServer';

/** Mounted with MobileOutboxBridge so leaving a group does not stop its saved sends. */
export function useChatOutboxDelivery(accountId: string) {
  const api = useChatClient();
  useEffect(() => {
    if (!accountId || !api.enabled) return;
    const owner = getMobileAuthOwner();
    let active = true;
    const current = () => active && api.current() && isMobileAuthOwnerCurrent(owner)
      && owner.accountKey === accountId && owner.accountId === api.userId;
    let foreground = AppState.currentState === 'active';
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDueAt = 0;
    const clearRetry = () => {
      if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined; }
      retryDueAt = 0;
    };
    const scheduleRetry = (waitMs: number) => {
      if (!current() || !foreground) return;
      const delay = Math.max(0, waitMs);
      const dueAt = Date.now() + delay;
      if (retryTimer !== undefined && retryDueAt <= dueAt) return;
      clearRetry();
      retryDueAt = dueAt;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        retryDueAt = 0;
        if (current() && foreground) void delivery.runner.send(false).catch(() => undefined);
      }, delay);
    };
    const start = () => {
      clearRetry();
      const controller = new AbortController();
      const live = () => current() && !controller.signal.aborted;
      // Asking about one message: it may still start inside its own background window
      // (#11930's rule for a task message). A whole pass needs the foreground.
      const canRun = (row?: DurableOutboxRecord) =>
        foreground || (row !== undefined && live() && hasOutboxBackgroundSend(row));
      const runner = createChatOutboxDelivery({ store: mobileDurableOutbox, client: api.client,
        current: live, canRun, signal: controller.signal,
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
    const run = () => { if (current() && foreground) void delivery.runner.run().catch(() => undefined); };
    const snapshot = () => new Map(mobileDurableOutbox.getSnapshot()
      .filter(row => row.chat).map(row => [row.item, row] as const));
    let previous = snapshot();
    // The window that lets one just-submitted chat message leave the app with the user: it
    // starts here, at submit, and its own timer ends it. When it ends in the background the
    // runner stops, so a suspended app never retries (see the AppState listener below).
    const openBackgroundSend = (row: DurableOutboxRecord) => beginOutboxBackgroundSend(row, () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (!foreground && !mobileDurableOutbox.getSnapshot().some(other => hasOutboxBackgroundSend(other)))
          delivery.controller.abort();
      };
    }, beginBackgroundWork);
    const off = mobileDurableOutbox.subscribe(() => {
      const before = previous;
      previous = snapshot();
      for (const [item, row] of previous) {
        if (before.has(item) || !row.chat || row.suspended) continue;
        if (row.state !== 'queued' && row.state !== 'confirming') continue;
        openBackgroundSend(row);
        // Leaving the app already stopped the previous runner. This message has its own
        // window, so it gets a fresh one instead of waiting for the foreground.
        if (!foreground) delivery = start();
      }
      // A message that just entered its window may be sent from here even though the app is
      // already leaving; everything else still waits for the foreground.
      if (!current()) return;
      if (!foreground && ![...previous.values()].some(row => hasOutboxBackgroundSend(row))) return;
      // Updating the prepared body or recording a retryable error also emits.
      // Neither creates new work. One trailing pass covers all actual changes.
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
    const timer = setInterval(run, 5_000);
    const app = AppState.addEventListener('change', state => {
      if (foreground === (state === 'active')) return;
      foreground = state === 'active';
      if (!foreground) {
        clearRetry();
        // A message still inside its window may finish that one send; the window stops the
        // runner when it closes. Anything else ends here, exactly as before.
        if (!mobileDurableOutbox.getSnapshot().some(row => hasOutboxBackgroundSend(row)))
          delivery.controller.abort();
        return;
      }
      if (current() && mobileDurableOutbox.getSnapshot().some(row => row.chat && !row.suspended))
        api.interruptDeliveryReads();
      delivery = start();
      run();
    });
    run();
    return () => { active = false; clearRetry(); delivery.controller.abort(); off(); offInvalidation(); clearInterval(timer); app.remove(); };
  }, [accountId, api]);
}
