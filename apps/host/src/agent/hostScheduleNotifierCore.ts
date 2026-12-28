import type { Notifier, Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import type { FeishuIM } from '@cindy/im';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { hasFeishuOutputAssociation } from '../../../desktop/src/main/im/feishu/notificationOrigin.js';
import { getSessionRowSnapshot } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { isSessionNotificationsMutedSync } from '../../../desktop/src/main/localDb/sessionFlagRegistry.js';
import { isSessionProjectMutedSync } from '../../../desktop/src/main/projectNotificationMuteStore.js';
import { ScheduleNotifier, type ScheduleNotifierDeps } from '../../../desktop/src/main/scheduler-host/notifier.js';
import {
  beginSendRunNotificationByKey, enqueuePendingRunNotifications, listPendingRunNotifications,
  runNotificationKey, settleRunNotificationByKey,
  type PendingRunNotification, type RunNotificationChannel, type RunNotificationOutcome,
} from '../../../desktop/src/main/scheduler-host/runNotificationStoreCore.js';

export const HOST_SCHEDULE_NOTIFIER_NOTES = [
  'Text, mute rules and failure dedup are the desktop ScheduleNotifier; the Host queues pending deliveries before dispatch and promotes each channel to "sending" right before it leaves.',
  'The Host answers no Feishu reply request for automations, so only a task whose output already goes to Feishu skips the owner message.',
  'WeCom group messages are plain outbound posts, so they need no regional handover: a Host with no window attached still sends them.',
  'An unreadable ledger does not silence notifications: the in-process claim, taken before the ledger is asked, still limits a run to one message.',
] as const;

export interface HostFeishuNotificationPort {
  ownerOpenId(): string | null | undefined;
  whenReady?(): Promise<void>;
  sendToOwner(openId: string, markdown: string, beforeSend?: () => Promise<void>): Promise<unknown>;
  sendForSession(sessionId: string, markdown: string, beforeSend?: () => Promise<void>): Promise<unknown>;
}

export interface HostScheduleNotificationPorts {
  feishu(check: () => void): HostFeishuNotificationPort | null;
  feishuPendingStart?(): boolean;
  publishWecom(markdown: string, check: () => void, beforeSend?: () => Promise<void>): Promise<void>;
}

export interface HostScheduleNotifier extends Notifier { flushPending(): Promise<void>; }

const maxDeferred = 24;
const wecomOff = new Set([
  'WECOM_GROUP_NOTIFICATIONS_DISABLED', 'WECOM_GROUP_WEBHOOK_NOT_CONFIGURED', 'WECOM_GROUP_WEBHOOK_INVALID',
]);

class FeishuNotificationUnavailable extends Error {
  constructor(readonly outcome: 'NO_OWNER' | 'CONNECTION') { super(outcome); }
}
class AlreadyHandledNotification extends Error {}
class PendingClaimDeferred extends Error {}

export function runNotificationOutcomeOf(error: unknown): RunNotificationOutcome {
  if (!(error instanceof Error)) return 'FAILED';
  if (error instanceof FeishuNotificationUnavailable) return error.outcome;
  const { message } = error;
  if (wecomOff.has(message)) return 'OFF';
  const code = /^WECOM_GROUP_SEND_FAILED:(-?\d{1,12})$/.exec(message)?.[1]
    ?? (error.name === 'FeishuApiError' ? (error as { code?: unknown }).code : undefined);
  if (code !== undefined && Number.isSafeInteger(Number(code))) return `CODE_${Number(code)}`;
  if (error instanceof TypeError || ['AbortError', 'TimeoutError', 'FeishuApiError'].includes(error.name)
    || message === 'WECOM_GROUP_RESPONSE_INVALID') return 'UNKNOWN';
  return /IM_|not ready|PRECONDITION_FAILED/.test(message) ? 'CONNECTION' : 'FAILED';
}

const isWriteStopped = (assertWritable: () => void) => { try { assertWritable(); return false; } catch { return true; } };

export function createHostScheduleNotifier(deps: {
  ports(): HostScheduleNotificationPorts | undefined;
  assertWritable(): void;
  holdGeneration?: () => number;
  hasUnrecoveredMatchingFailure: NonNullable<ScheduleNotifierDeps['hasUnrecoveredMatchingFailure']>;
  logger: ScheduleNotifierDeps['logger'];
}): HostScheduleNotifier {
  const ownerScope = activeOwnerScopeKey(), claimed = new Set<string>();
  const deferred = new Map<string, { schedule: Schedule; run: ScheduleRun }>();
  let flushing: Promise<void> | null = null, flushAgain = false, retryAgain = false;
  const rememberDeferred = (schedule: Schedule, run: ScheduleRun) => {
    if (activeOwnerScopeKey() !== ownerScope) return;
    deferred.delete(run.id);
    deferred.set(run.id, { schedule, run });
    if (deferred.size > maxDeferred) deferred.delete(deferred.keys().next().value!);
  };
  const guardCheck = () => {
    const startGen = deps.holdGeneration?.();
    let stopped = false;
    const changed = () => startGen !== undefined && deps.holdGeneration?.() !== startGen;
    const check = () => {
      if (changed()) { stopped = true; throw new Error('Profile hold changed'); }
      try { deps.assertWritable(); } catch (error) { stopped = true; throw error; }
    };
    return { check, isStopped: () => stopped || changed() || isWriteStopped(deps.assertWritable) };
  };
  const saveOutcome = (item: PendingRunNotification, outcome: RunNotificationOutcome) =>
    settleRunNotificationByKey(item.key, item.channel, outcome, deps.assertWritable).catch(error =>
      deps.logger.warn?.('scheduled run notification outcome was not saved', error));

  async function deliverPending(item: PendingRunNotification, persisted: boolean): Promise<'done' | 'held' | 'retry' | 'waiting'> {
    const ports = deps.ports(), lockKey = `${item.channel}:${item.key}`;
    if (!ports || claimed.has(lockKey)) return 'done';
    if (item.channel === 'feishu' && persisted && ports.feishuPendingStart?.()) return 'waiting';
    const guard = guardCheck();
    try { guard.check(); } catch { return 'held'; }
    claimed.add(lockKey);
    let unrecorded = false, beganSend = false;
    const beginSend = async () => {
      if (beganSend) return;
      guard.check();
      try {
        if (!await beginSendRunNotificationByKey(item.key, item.channel, guard.check)) throw new AlreadyHandledNotification();
      } catch (error) {
        if (error instanceof AlreadyHandledNotification || guard.isStopped()) throw error;
        if (persisted || (error as { code?: unknown } | null)?.code === 'BUSY') {
          deps.logger.warn?.('scheduled run notification claim deferred', error);
          throw new PendingClaimDeferred();
        }
        unrecorded = true;
        deps.logger.warn?.('scheduled run notification could not be recorded', error);
      }
      beganSend = true;
    };
    try {
      if (item.channel === 'feishu') {
        const feishu = ports.feishu(guard.check);
        if (!feishu) throw new FeishuNotificationUnavailable('CONNECTION');
        await feishu.whenReady?.();
        guard.check();
        const owner = feishu.ownerOpenId();
        if (!owner) throw new FeishuNotificationUnavailable('NO_OWNER');
        if ((item.sessionId ? feishu.sendForSession : feishu.sendToOwner).length < 3) await beginSend();
        await (item.sessionId ? feishu.sendForSession(item.sessionId, item.markdown, beginSend) : feishu.sendToOwner(owner, item.markdown, beginSend));
      } else {
        if (ports.publishWecom.length < 3) await beginSend();
        await ports.publishWecom(item.markdown, guard.check, beginSend);
      }
    } catch (error) {
      if (error instanceof AlreadyHandledNotification) return 'done';
      if (error instanceof PendingClaimDeferred) return isWriteStopped(deps.assertWritable) ? 'held' : 'retry';
      const stopped = guard.isStopped();
      if (!beganSend && stopped) return isWriteStopped(deps.assertWritable) ? 'held' : 'retry';
      if (!beganSend && item.channel === 'feishu' && persisted && ports.feishuPendingStart?.()) return 'waiting';
      await saveOutcome(item, stopped ? 'UNKNOWN' : runNotificationOutcomeOf(error));
      deps.logger.warn?.(`${item.channel} notify failed`, error);
      return 'done';
    } finally {
      if (!unrecorded) claimed.delete(lockKey);
    }
    await saveOutcome(item, 'sent');
    return 'done';
  }

  async function notifyInternal(schedule: Schedule, run: ScheduleRun, fromFlush: boolean): Promise<void> {
    const ports = deps.ports();
    if (!ports || !(schedule.notify.feishu || schedule.notify.wecomGroup)) return;
    const notifyGuard = guardCheck();
    try { notifyGuard.check(); } catch (error) { rememberDeferred(schedule, run); throw error; }
    const collected: PendingRunNotification[] = [], key = runNotificationKey(run.id);
    const collect = (channel: RunNotificationChannel, markdown: string, sessionId?: string) => {
      collected.push({ key, channel, markdown, ...(sessionId ? { sessionId } : {}) });
      return Promise.resolve();
    };
    await new ScheduleNotifier({
      shouldSendFeishuOwnerNotification: async ({ targetSessionId }) => {
        notifyGuard.check();
        const associated = targetSessionId ? await hasFeishuOutputAssociation(targetSessionId) : false;
        notifyGuard.check();
        return !associated;
      },
      hasUnrecoveredMatchingFailure: deps.hasUnrecoveredMatchingFailure,
      feishuIm: {
        getOwnerOpenId: () => 'host-owner',
        sendMarkdownText: (_owner: string, text: string) => collect('feishu', text),
      } as unknown as FeishuIM,
      sendFeishuSessionNotification: (sessionId, text) => collect('feishu', text, sessionId),
      wecomGroupPublisher: {
        publishMarkdown: text => collect('wecom', text),
      },
      logger: deps.logger,
      shouldNotifyDesktop: () => false,
      isRunAlertShownElsewhere: () => false,
    }, {
      getMobileNotifyGeneration: () => 0,
      isSessionNotificationsMutedSync,
      isRunProjectMuted: async ({ sessionId, workingDir }) =>
        isSessionProjectMutedSync(sessionId ? await getSessionRowSnapshot(sessionId) : { workingDir }),
      showSessionNotification() {},
      sendMobileSessionNotify() {},
    }).notify(schedule, run);
    if (notifyGuard.isStopped()) {
      rememberDeferred(schedule, run);
      if (!isWriteStopped(deps.assertWritable)) {
        if (fromFlush) retryAgain = true;
        else await notifier.flushPending();
        return;
      }
      notifyGuard.check();
      throw new Error('Profile hold changed');
    }
    let toDeliver = collected, persisted = true;
    if (collected.length) {
      const guard = guardCheck();
      try { toDeliver = await enqueuePendingRunNotifications(collected, guard.check); }
      catch (error) {
        if (guard.isStopped()) {
          rememberDeferred(schedule, run);
          if (!isWriteStopped(deps.assertWritable)) {
            if (fromFlush) retryAgain = true;
            else await notifier.flushPending();
            return;
          }
          throw error;
        }
        persisted = false;
        deps.logger.warn?.('scheduled run notification could not be recorded', error);
      }
    }
    deferred.delete(run.id);
    let retry = false;
    for (const item of toDeliver) {
      const status = await deliverPending(item, persisted);
      if (status === 'held') return;
      if (status === 'retry') retry = true;
    }
    if (retry && persisted && !isWriteStopped(deps.assertWritable)) {
      if (fromFlush) retryAgain = true;
      else await notifier.flushPending();
    }
  }

  const notifier: HostScheduleNotifier = {
    notify: (schedule, run) => notifyInternal(schedule, run, false),
    flushPending() {
      if (flushing) { flushAgain = true; return flushing; }
      flushing = (async () => {
        let transientRetries = 0;
        do {
          flushAgain = false;
          retryAgain = false;
          if (activeOwnerScopeKey() !== ownerScope) { deferred.clear(); return; }
          for (const [id, entry] of [...deferred]) {
            if (activeOwnerScopeKey() !== ownerScope || isWriteStopped(deps.assertWritable)) return;
            deferred.delete(id);
            await notifyInternal(entry.schedule, entry.run, true).catch(() => undefined);
          }
          for (const item of listPendingRunNotifications()) {
            if (activeOwnerScopeKey() !== ownerScope || isWriteStopped(deps.assertWritable)) return;
            const status = await deliverPending(item, true);
            if (status === 'held') return;
            if (status === 'retry') { retryAgain = true; break; }
          }
        } while ((flushAgain || (retryAgain && transientRetries++ < 1)) && !isWriteStopped(deps.assertWritable));
      })().finally(() => { flushing = null; });
      return flushing;
    },
  };
  return notifier;
}
