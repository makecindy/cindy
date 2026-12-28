import type { HostFeishuNotificationPort, HostScheduleNotificationPorts } from '../agent/hostScheduleNotifierCore.js';
import type { HostAssemblyContext } from './context.js';

interface FeishuNotificationSource {
  feishuNotifications(check: () => void): HostFeishuNotificationPort | null;
  isIngressOpen?(): boolean;
}

export const hostScheduleNotifications = (
  ctx: Pick<HostAssemblyContext, 'publishWecomNotification'>,
  telegram: () => FeishuNotificationSource | null,
  feishuPendingStart?: () => boolean,
): HostScheduleNotificationPorts => ({
  feishu: check => telegram()?.feishuNotifications(check) ?? null,
  feishuPendingStart: () => {
    const source = telegram();
    if (source) return source.isIngressOpen?.() === false;
    return feishuPendingStart?.() === true;
  },
  publishWecom: (markdown, check, beforeSend) => ctx.publishWecomNotification(markdown, check, beforeSend),
});
