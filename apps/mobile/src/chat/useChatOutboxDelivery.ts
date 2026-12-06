import { useEffect } from 'react';
import { AppState } from 'react-native';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { mobileDurableOutbox } from '@/session/mobileDurableOutbox';
import { forgetRemoteResource } from '@/device-link/remoteResourceCache';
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
      const runner = createChatOutboxDelivery({ store: mobileDurableOutbox, client: api.client,
        current: live, canRun: () => foreground, signal: controller.signal,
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
    const off = mobileDurableOutbox.subscribe(() => {
      const before = previous;
      previous = snapshot();
      if (!current() || !foreground) return;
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
      if (!foreground) { clearRetry(); delivery.controller.abort(); return; }
      if (current() && mobileDurableOutbox.getSnapshot().some(row => row.chat && !row.suspended))
        api.interruptDeliveryReads();
      delivery = start();
      run();
    });
    run();
    return () => { active = false; clearRetry(); delivery.controller.abort(); off(); offInvalidation(); clearInterval(timer); app.remove(); };
  }, [accountId, api]);
}
