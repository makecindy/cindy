import { sharedTaskRecoveryReason } from './sharedTaskRecovery.js';

/**
 * 提供方整台电脑的远程任务额度；包含空闲但尚未释放的运行实例。
 * idleMinutes：任务不忙且闲置满这么多分钟，提供方就结束它的 Agent 进程、还出名额(0 = 不收回)。
 * guestHomeRetentionEnabled / guestHomeRetentionDays：按天自动清理本机 remote-agent/guest-homes 下
 * 过期的受邀者运行数据；默认关闭且天数为 -1（双重保险，不淘汰），仅在本机生效、不在供应商组间传播。
 * 远程管理旧版电脑时读到的值不带新增项。
 */
export interface RemoteAgentLimits {
  perDevice: number;
  total: number;
  idleMinutes?: number;
  guestHomeRetentionEnabled?: boolean;
  guestHomeRetentionDays?: number;
}

// maxRuns 的旧版解析上限为 1000，保持 wire 兼容。
export const REMOTE_AGENT_LIMIT_MAX = 1000;
/** 与 caps.idleReclaimMinutes 的解析上限一致(`@cindy/device-link` REMOTE_AGENT_IDLE_RECLAIM_MAX_MINUTES)。 */
export const REMOTE_AGENT_IDLE_MINUTES_MAX = 1440;
/** 未启用按时间淘汰时的占位天数（负值兜底，避免误触发清理）。 */
export const REMOTE_AGENT_GUEST_RETENTION_DISABLED_DAYS = -1;
/** 按时间淘汰保留天数的上限（10 年）。 */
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

/** 仅在明确启用且保留天数为有效正整数时返回生效天数；否则返回 null（不淘汰）。 */
export function effectiveGuestHomeRetentionDays(
  limits: Pick<RemoteAgentLimits, 'guestHomeRetentionEnabled' | 'guestHomeRetentionDays'> | null | undefined,
): number | null {
  if (!limits || limits.guestHomeRetentionEnabled !== true) return null;
  return isGuestHomeRetentionDays(limits.guestHomeRetentionDays) ? limits.guestHomeRetentionDays : null;
}

export function isRemoteAgentLimits(value: unknown): value is RemoteAgentLimits {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as RemoteAgentLimits;
  if (v.guestHomeRetentionEnabled !== undefined && typeof v.guestHomeRetentionEnabled !== 'boolean') return false;
  if (v.guestHomeRetentionDays !== undefined && !isGuestHomeRetentionDaysSetting(v.guestHomeRetentionDays)) return false;
  if (v.guestHomeRetentionEnabled === true && !isGuestHomeRetentionDays(v.guestHomeRetentionDays)) return false;
  return Number.isInteger(v.perDevice) && Number.isInteger(v.total)
    && v.perDevice >= 1 && v.perDevice <= v.total && v.total <= REMOTE_AGENT_LIMIT_MAX
    && (v.idleMinutes === undefined || isIdleMinutes(v.idleMinutes));
}

/** 仅接收用户编辑过的字段；合并后的大小关系由写入端在锁内校验。 */
export function isRemoteAgentLimitsPatch(value: unknown): value is Partial<RemoteAgentLimits> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([key, limit]) => {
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

/** 继续使用旧版认识的 BUSY 错误码；原因标记经过 IPC / LAZY_CREATE_FAILED 包装后仍可识别。 */
export function remoteAgentLimitErrorKey(error: unknown): string | null {
  const message = error instanceof Error ? error.message : typeof error === 'string'
    ? error : (error as { message?: unknown } | null)?.message;
  if (typeof message !== 'string') return null;
  // Shared-task recovery failures wrap capacity/rate causes in [REMOTE_AGENT_BUSY]
  // for wire compatibility; never misclassify them as single-host task limits.
  if (sharedTaskRecoveryReason(message)) return null;
  const reason = /\[REMOTE_AGENT_BUSY\] \[(DEVICE_LIMIT|TOTAL_LIMIT)\]/.exec(message)?.[1];
  return reason ? `chat.remoteError.REMOTE_AGENT_${reason}`
    : message.includes('[REMOTE_AGENT_BUSY]') ? 'chat.remoteError.REMOTE_AGENT_BUSY' : null;
}
