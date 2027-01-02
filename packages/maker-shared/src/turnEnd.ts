import type { MessageSourceDevice } from './messageSource';

export const TURN_STOP_TRIGGERS = [
  'escape-key',
  'stop-button',
  'edit-message',
  'move-task',
  'chat-command',
  'group-chat',
  'agent-request',
  'direct-abort',
  'unspecified',
] as const;

export type TurnStopTrigger = (typeof TURN_STOP_TRIGGERS)[number];

export const TURN_END_REASONS = ['completed', 'stopped', 'error', 'interrupted', 'unconfirmed'] as const;

export type TurnEndReason = (typeof TURN_END_REASONS)[number];

export interface TurnEndRecord {
  reason: TurnEndReason;
  endedAt: number;
  trigger?: TurnStopTrigger;
  device?: MessageSourceDevice;
  requestId?: string;
  errorCode?: string;
}

const ERROR_CODE_RE = /^[a-z][a-z0-9_-]{1,63}$/i;
const REQUEST_ID_RE = /^[0-9a-f]{8}$/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readTurnEndErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && ERROR_CODE_RE.test(value) ? value : undefined;
}

export function readTurnStopRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && REQUEST_ID_RE.test(value) ? value : undefined;
}

export function readTurnStopTrigger(value: unknown): TurnStopTrigger {
  return TURN_STOP_TRIGGERS.find((trigger) => trigger === value) ?? 'unspecified';
}

function readDevice(value: unknown): MessageSourceDevice | undefined {
  const device = asRecord(value);
  if (!device || typeof device.deviceId !== 'string' || !device.deviceId) return undefined;
  if (device.platform !== 'mobile' && device.platform !== 'desktop') return undefined;
  return {
    deviceId: device.deviceId,
    platform: device.platform,
    ...(typeof device.name === 'string' && device.name ? { name: device.name } : {}),
  };
}

export function parseTurnEndRecord(value: unknown): TurnEndRecord | null {
  const record = asRecord(value);
  const reason = TURN_END_REASONS.find((candidate) => candidate === record?.reason);
  if (!record || !reason) return null;
  if (typeof record.endedAt !== 'number' || !Number.isFinite(record.endedAt)) return null;
  const device = readDevice(record.device);
  const requestId = readTurnStopRequestId(record.requestId);
  const errorCode = readTurnEndErrorCode(record.errorCode);
  return {
    reason,
    endedAt: record.endedAt,
    ...(reason === 'stopped' ? { trigger: readTurnStopTrigger(record.trigger) } : {}),
    ...(device ? { device } : {}),
    ...(requestId ? { requestId } : {}),
    ...(errorCode ? { errorCode } : {}),
  };
}
