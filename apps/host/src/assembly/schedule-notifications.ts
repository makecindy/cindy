import type { HostFeishuNotificationPort, HostScheduleNotificationPorts } from '../agent/hostScheduleNotifierCore.js';
import type { HostAssemblyContext } from './context.js';

interface FeishuNotificationSource {
  feishuNotifications(check: () => void): HostFeishuNotificationPort | null;
}

export const hostScheduleNotifications = (
  ctx: Pick<HostAssemblyContext, 'publishWecomNotification'>, telegram: () => FeishuNotificationSource | null,
): HostScheduleNotificationPorts => ({
  feishu: check => telegram()?.feishuNotifications(check) ?? null,
  publishWecom: (markdown, check, beforeSend) => ctx.publishWecomNotification(markdown, check, beforeSend),
});
