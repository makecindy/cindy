import { sharedTaskRecoveryReason } from './sharedTaskRecovery.js';

export interface RemoteAgentLimits {
  perDevice: number;
  total: number;
  ownerPerDevice?: number;
  ownerTotal?: number;
  idleMinutes?: number;
  guestHomeRetentionEnabled?: boolean;
  guestHomeRetentionDays?: number;
}

export const REMOTE_AGENT_LIMIT_MAX = 1000;
export const REMOTE_AGENT_IDLE_MINUTES_MAX = 1440;
export const REMOTE_AGENT_GUEST_RETENTION_DISABLED_DAYS = -1;
export const REMOTE_AGENT_GUEST_RETENTION_DAYS_MAX = 3650;
export const DEFAULT_REMOTE_AGENT_LIMITS: Readonly<RemoteAgentLimits> = {
  perDevice: 16,
  total: 64,
  idleMinutes: 30,
  guestHomeRetentionEnabled: false,
  guestHomeRetentionDays: REMOTE_AGENT_GUEST_RETENTION_DISABLED_DAYS,
};

function isIdleMinutes(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= REMOTE_AGENT_IDLE_MINUTES_MAX;
}

export function isGuestHomeRetentionDays(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= REMOTE_AGENT_GUEST_RETENTION_DAYS_MAX;
}

function isGuestHomeRetentionDaysSetting(value: unknown): value is number {
  return value === REMOTE_AGENT_GUEST_RETENTION_DISABLED_DAYS || isGuestHomeRetentionDays(value);
}

export function effectiveGuestHomeRetentionDays(
  limits: Pick<RemoteAgentLimits, 'guestHomeRetentionEnabled' | 'guestHomeRetentionDays'> | null | undefined,
): number | null {
  if (!limits || limits.guestHomeRetentionEnabled !== true) return null;
  return isGuestHomeRetentionDays(limits.guestHomeRetentionDays) ? limits.guestHomeRetentionDays : null;
}

export function isRemoteAgentLimits(value: unknown): value is RemoteAgentLimits {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as RemoteAgentLimits;
  if (v.ownerPerDevice !== undefined && (!Number.isInteger(v.ownerPerDevice) || v.ownerPerDevice < 1 || v.ownerPerDevice > REMOTE_AGENT_LIMIT_MAX)) return false;
  if (v.ownerTotal !== undefined && (!Number.isInteger(v.ownerTotal) || v.ownerTotal < 1 || v.ownerTotal > REMOTE_AGENT_LIMIT_MAX)) return false;
  if (v.ownerPerDevice !== undefined && v.ownerTotal !== undefined && v.ownerPerDevice > v.ownerTotal) return false;
  if (v.ownerPerDevice !== undefined && v.ownerTotal === undefined && v.ownerPerDevice > v.total) return false;
  if (v.guestHomeRetentionEnabled !== undefined && typeof v.guestHomeRetentionEnabled !== 'boolean') return false;
  if (v.guestHomeRetentionDays !== undefined && !isGuestHomeRetentionDaysSetting(v.guestHomeRetentionDays)) return false;
  if (v.guestHomeRetentionEnabled === true && !isGuestHomeRetentionDays(v.guestHomeRetentionDays)) return false;
  return Number.isInteger(v.perDevice) && Number.isInteger(v.total)
    && v.perDevice >= 1 && v.perDevice <= v.total && v.total <= REMOTE_AGENT_LIMIT_MAX
    && (v.idleMinutes === undefined || isIdleMinutes(v.idleMinutes));
}

export function isRemoteAgentLimitsPatch(value: unknown): value is Partial<RemoteAgentLimits> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([key, limit]) => {
    if (key === 'ownerPerDevice' || key === 'ownerTotal') return Number.isInteger(limit) && limit >= 1 && limit <= REMOTE_AGENT_LIMIT_MAX;
    if (key === 'idleMinutes') return isIdleMinutes(limit);
    if (key === 'guestHomeRetentionEnabled') return typeof limit === 'boolean';
    if (key === 'guestHomeRetentionDays') return isGuestHomeRetentionDaysSetting(limit);
    return (key === 'perDevice' || key === 'total') && Number.isInteger(limit) && limit >= 1 && limit <= REMOTE_AGENT_LIMIT_MAX;
  });
}

export interface RemoteAgentLimitUsage {
  total: number;
  devices: number;
  largestDevice: number;
}

export interface RemoteAgentLimitsView {
  value: RemoteAgentLimits;
  defaults: RemoteAgentLimits;
  isCustomized: boolean;
  customizedKeys: string[];
  usage: RemoteAgentLimitUsage;
}

export function remoteAgentBusyReason(error: unknown): 'DEVICE_LIMIT' | 'TOTAL_LIMIT' | 'MEMBER_RELAY_RATE' | 'BUSY' | null {
  const message = error instanceof Error ? error.message : typeof error === 'string'
    ? error : (error as { message?: unknown } | null)?.message;
  if (typeof message !== 'string') return null;
  if (sharedTaskRecoveryReason(message)) return null;
  const reason = /\[REMOTE_AGENT_BUSY\] \[(DEVICE_LIMIT|TOTAL_LIMIT|MEMBER_RELAY_RATE)\]/.exec(message)?.[1];
  if (reason === 'DEVICE_LIMIT' || reason === 'TOTAL_LIMIT' || reason === 'MEMBER_RELAY_RATE') return reason;
  return message.includes('[REMOTE_AGENT_BUSY]') ? 'BUSY' : null;
}

export function remoteAgentLimitErrorKey(error: unknown): string | null {
  const reason = remoteAgentBusyReason(error);
  return reason ? `chat.remoteError.REMOTE_AGENT_${reason}` : null;
}
