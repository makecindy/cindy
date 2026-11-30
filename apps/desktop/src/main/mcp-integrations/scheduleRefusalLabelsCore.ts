import type { ScheduleUnsupportedReason } from '@cindy/maker-shared/schedule-errors';

const SCHEDULE_REFUSAL_LABELS = {
  'agent-location': ['logic.errors.scheduleRemoteAgentLocationUnsupported', '这台设备暂不支持在其他设备上运行定时任务的 Agent'],
  'desktop-notifications': ['logic.errors.scheduleDesktopNotificationUnsupported', '这台设备暂不支持桌面通知'],
  'bound-model-selection': ['logic.errors.scheduleBoundModelSelectionUnsupported', '这台设备暂不支持覆盖绑定任务的模型、供应商或推理设置'],
} as const satisfies Record<ScheduleUnsupportedReason, readonly [string, string]>;

export function scheduleRefusalLabel(reason: ScheduleUnsupportedReason, translate?: (key: string) => string): string {
  const [key, fallback] = SCHEDULE_REFUSAL_LABELS[reason];
  return translate?.(key) ?? fallback;
}
