import { i18n } from '@/i18n';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { beginBackgroundWork } from './backgroundWork';
import Notifications from './nativeNotifications';
import { ACTION_RESULT_DATA_KEY } from './notificationActionIds';
import {
  notificationActionDeadline,
  parseNotificationAction,
  performNotificationAction,
  type NotificationActionOutcome,
  type NotificationActionRequest,
} from './notificationActions';

const ACTION_BUDGET_MS = 25_000;

export interface NotificationActionTransport {
  makerFor(deviceId: string, preSend: () => void): MobileMakerTransport;
  holdConnection(): () => void;
}

let transport: NotificationActionTransport | null = null;
const transportWaiters = new Set<() => void>();

export function setNotificationActionTransport(next: NotificationActionTransport | null): void {
  transport = next;
  if (next) for (const wake of [...transportWaiters]) wake();
}

function transportBy(until: number): Promise<NotificationActionTransport | null> {
  if (transport) return Promise.resolve(transport);
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); transportWaiters.delete(done); resolve(transport); };
    const timer = setTimeout(done, Math.max(0, until - Date.now()));
    transportWaiters.add(done);
  });
}

const claimedActions = new Set<string>();

function claimAction(key: string): boolean {
  if (claimedActions.has(key)) return false;
  claimedActions.add(key);
  return true;
}

async function reportUndelivered(request: NotificationActionRequest | null, outcome: Exclude<NotificationActionOutcome, 'sent'>): Promise<void> {
  const body = outcome === 'ended'
    ? i18n.t('settings.notifications.actionRequestEnded')
    : request?.kind === 'reply' || (request?.kind === 'question' && 'text' in request.answer)
      ? i18n.t('settings.notifications.actionReplyNotDelivered', {
        text: request.kind === 'reply' ? request.text : (request.answer as { text: string }).text,
      })
      : i18n.t('settings.notifications.actionNotDelivered');
  await Notifications.scheduleNotificationAsync({
    content: {
      title: request?.title || 'Cindy',
      body,
      data: { [ACTION_RESULT_DATA_KEY]: true, ...(request ? { deepLink: request.route } : {}) },
    },
    trigger: null,
  }).catch(() => undefined);
}

export function handleNotificationActionResponse(
  response: unknown,
  opts: { canRun?: boolean } = {},
): boolean {
  const request = parseNotificationAction(response);
  if (request === null) return false;
  const value = response as { actionIdentifier?: unknown; notification?: { date?: unknown; request?: { identifier?: unknown } } };
  const key = request === 'invalid'
    ? `invalid:${String(value.notification?.request?.identifier ?? '')}@${String(value.notification?.date ?? '')}:${String(value.actionIdentifier)}`
    : `${request.alertKey}:${request.kind === 'permission' ? `${request.decision}:${request.requestId}`
      : request.kind === 'question' ? `answer:${request.requestId}` : 'reply'}`;
  if (!claimAction(key)) return true;
  void Notifications.clearLastNotificationResponseAsync?.()?.catch(() => undefined);
  void (async () => {
    if (request === 'invalid') { await reportUndelivered(null, 'failed'); return; }
    if (opts.canRun === false) { await reportUndelivered(request, 'failed'); return; }
    const outcome = await runNotificationAction(request).catch((): NotificationActionOutcome => 'failed');
    if (outcome !== 'sent') await reportUndelivered(request, outcome);
  })().catch(() => undefined);
  return true;
}

async function runNotificationAction(request: NotificationActionRequest): Promise<NotificationActionOutcome> {
  const work = await beginBackgroundWork(ACTION_BUDGET_MS);
  const until = notificationActionDeadline(request, Date.now() + work.budgetMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const current = await transportBy(until);
    if (!current) return 'failed';
    const release = current.holdConnection();
    try {
      return await Promise.race([
        performNotificationAction(request, current.makerFor(request.deviceId, () => {
          if (transport !== current || Date.now() >= until) throw new Error('notification action deadline passed');
        }), { until }),
        new Promise<NotificationActionOutcome>(resolve => { timer = setTimeout(() => resolve('failed'), Math.max(0, until - Date.now())); }),
      ]);
    } finally {
      release();
    }
  } finally {
    clearTimeout(timer);
    work.end();
  }
}
