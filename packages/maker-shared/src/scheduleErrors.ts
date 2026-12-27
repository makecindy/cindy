const FALLBACK_MESSAGES = {
  'agent-location': 'Scheduled tasks on this device cannot run an Agent on another device.',
  'desktop-notifications': 'Scheduled tasks on this device cannot use desktop notifications.',
  'bound-model-selection': 'This device cannot override the model, provider, or reasoning settings of a scheduled task linked to an existing task.',
} as const;

export type ScheduleUnsupportedReason = keyof typeof FALLBACK_MESSAGES;

const UNSUPPORTED_REASONS = Object.keys(FALLBACK_MESSAGES) as ScheduleUnsupportedReason[];

function unsupportedMarker(reason: string): string {
  return `[SCHEDULE_UNSUPPORTED:${reason}]`;
}

export function formatScheduleUnsupportedMessage(reason: ScheduleUnsupportedReason): string;
export function formatScheduleUnsupportedMessage(reason: string, detail: string): string;
export function formatScheduleUnsupportedMessage(reason: string, detail: string = FALLBACK_MESSAGES[reason as ScheduleUnsupportedReason]): string {
  return `${unsupportedMarker(reason)} ${detail}`;
}

export function scheduleUnsupportedDetail(message: string): string | undefined {
  return /^\[SCHEDULE_UNSUPPORTED:[a-z-]+\] ([\s\S]+)$/.exec(message)?.[1];
}

export function parseScheduleUnsupportedReason(message: string): ScheduleUnsupportedReason | undefined {
  return UNSUPPORTED_REASONS.find(reason => message.startsWith(unsupportedMarker(reason) + ' '));
}
