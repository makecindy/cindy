import type { Notifier, Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import type { FeishuIM } from '@cindy/im';
import { hasFeishuOutputAssociation } from '../../../desktop/src/main/im/feishu/notificationOrigin.js';
import { getSessionRowSnapshot } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { isSessionNotificationsMutedSync } from '../../../desktop/src/main/localDb/sessionFlagRegistry.js';
import { isSessionProjectMutedSync } from '../../../desktop/src/main/projectNotificationMuteStore.js';
import { ScheduleNotifier, type ScheduleNotifierDeps } from '../../../desktop/src/main/scheduler-host/notifier.js';
import {
  claimRunNotification,
  settleRunNotification,
  type RunNotificationChannel,
  type RunNotificationOutcome,
} from '../../../desktop/src/main/scheduler-host/runNotificationStoreCore.js';

export const HOST_SCHEDULE_NOTIFIER_NOTES = [
  'Text, mute rules and failure dedup are the desktop ScheduleNotifier; the Host adds the once-per-run claim and the stored outcome.',
  'The Host answers no Feishu reply request for automations, so only a task whose output already goes to Feishu skips the owner message.',
  'WeCom group messages are plain outbound posts, so they need no regional handover: a Host with no window attached still sends them.',
  'An unreadable ledger does not silence notifications: the in-process claim, taken before the ledger is asked, still limits a run to one message.',
] as const;

export interface HostFeishuNotificationPort {
  ownerOpenId(): string | null | undefined;
  sendToOwner(openId: string, markdown: string): Promise<unknown>;
  sendForSession(sessionId: string, markdown: string): Promise<unknown>;
}

export interface HostScheduleNotificationPorts {
  feishu(check: () => void): HostFeishuNotificationPort | null;
  publishWecom(markdown: string, check: () => void): Promise<void>;
}

const wecomOff = new Set([
  'WECOM_GROUP_NOTIFICATIONS_DISABLED', 'WECOM_GROUP_WEBHOOK_NOT_CONFIGURED', 'WECOM_GROUP_WEBHOOK_INVALID',
]);

class FeishuNotificationUnavailable extends Error {
  constructor(readonly outcome: 'NO_OWNER' | 'CONNECTION') { super(outcome); }
}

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

export function createHostScheduleNotifier(deps: {
  ports(): HostScheduleNotificationPorts | undefined;
  assertWritable(): void;
  hasUnrecoveredMatchingFailure: NonNullable<ScheduleNotifierDeps['hasUnrecoveredMatchingFailure']>;
  logger: ScheduleNotifierDeps['logger'];
}): Notifier {
  const claimed = new Set<string>();
  async function once(run: ScheduleRun, channel: RunNotificationChannel, send: () => Promise<unknown>) {
    deps.assertWritable();
    const key = `${channel}:${run.id}`;
    if (claimed.has(key)) return;
    claimed.add(key);
    let unrecorded = false;
    try {
      if (!await claimRunNotification(run.id, channel, deps.assertWritable)) return;
    } catch (error) {
      deps.assertWritable();
      unrecorded = true;
      deps.logger.warn?.('scheduled run notification could not be recorded', error);
    } finally {
      if (!unrecorded) claimed.delete(key);
    }
    let outcome: RunNotificationOutcome = 'sent';
    try {
      await send();
    } catch (error) {
      outcome = runNotificationOutcomeOf(error);
      throw error;
    } finally {
      await settleRunNotification(run.id, channel, outcome, deps.assertWritable).catch(error =>
        deps.logger.warn?.('scheduled run notification outcome was not saved', error));
    }
  }
  return {
    async notify(schedule: Schedule, run: ScheduleRun) {
      const ports = deps.ports();
      if (!ports || !(schedule.notify.feishu || schedule.notify.wecomGroup)) return;
      deps.assertWritable();
      const sendFeishu = (sessionId: string | undefined, text: string) => once(run, 'feishu', async () => {
        const feishu = ports.feishu(deps.assertWritable);
        const owner = feishu?.ownerOpenId();
        if (!feishu || !owner) throw new FeishuNotificationUnavailable(feishu ? 'NO_OWNER' : 'CONNECTION');
        await (sessionId ? feishu.sendForSession(sessionId, text) : feishu.sendToOwner(owner, text));
      });
      await new ScheduleNotifier({
        shouldSendFeishuOwnerNotification: async ({ targetSessionId }) =>
          !targetSessionId || !await hasFeishuOutputAssociation(targetSessionId),
        hasUnrecoveredMatchingFailure: deps.hasUnrecoveredMatchingFailure,
        feishuIm: {
          getOwnerOpenId: () => 'host-owner',
          sendMarkdownText: (_owner: string, text: string) => sendFeishu(undefined, text),
        } as unknown as FeishuIM,
        sendFeishuSessionNotification: sendFeishu,
        wecomGroupPublisher: {
          publishMarkdown: text => once(run, 'wecom', () => ports.publishWecom(text, deps.assertWritable)),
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
    },
  };
}
