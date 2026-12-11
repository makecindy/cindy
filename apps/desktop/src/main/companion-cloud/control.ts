import {
  COMPANION_CLOUD_CAPS_CHANNEL, COMPANION_CLOUD_FLUSH_CHANNEL, COMPANION_CLOUD_HAND_OVER_CHANNEL,
  COMPANION_CLOUD_MERGE_CHANNEL, COMPANION_CLOUD_TARGETS_CHANNEL, type CompanionCloudCaps, type CompanionCloudRemoteActionResult,
} from '@cindy/device-link';
import type { CompanionSwitchOptions } from '../../shared/companionCloud.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { CompanionCloudRuntime } from './runtime.js';

interface Registry { handle(channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void }
export type CompanionCloudControl = Pick<CompanionCloudRuntime, 'transferTargets' | 'transfer' | 'flushHere'>
  & Partial<Pick<CompanionCloudRuntime, 'mergeCindyHere'>>;

export const COMPANION_FAILURE_CODES = new Set<import('../../shared/companionCloud.js').CompanionCloudFailureCode>([
  'HOME_CONFLICT', 'OFFLINE', 'NOT_ENABLED', 'FAILED', 'TARGET_UNAVAILABLE', 'BUSY', 'LOCAL_CINDY_CONFLICT',
  'HOME_OUTDATED', 'PAUSED', 'TARGET_OUTDATED', 'SKILL_TARGET_OUTDATED', 'PROFILE_SNAPSHOT_MISSING', 'REMOTE_RESULT_UNKNOWN',
  'MODEL_UNAVAILABLE',
]);

export function companionFailureCode(code: string): import('../../shared/companionCloud.js').CompanionCloudFailureCode {
  const candidate = code as import('../../shared/companionCloud.js').CompanionCloudFailureCode;
  return COMPANION_FAILURE_CODES.has(candidate) ? candidate : 'FAILED';
}

export function companionMergeIds(keepBotId: unknown, fromBotIds: unknown): { keep: string; from: string[] } {
  if (typeof keepBotId !== 'string' || !keepBotId || keepBotId.length > 200) throwIpcError('INVALID_PARAMS', 'keepBotId required');
  if (!Array.isArray(fromBotIds) || !fromBotIds.length || fromBotIds.length > 20
    || fromBotIds.some(id => typeof id !== 'string' || !id || id.length > 200)) throwIpcError('INVALID_PARAMS', 'fromBotIds required');
  return { keep: keepBotId, from: [...new Set(fromBotIds as string[])].filter(id => id !== keepBotId) };
}

export function companionSwitchOptions(value: unknown): CompanionSwitchOptions | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { whenBusy?: unknown; allowMissingProfile?: unknown };
  const whenBusy = record.whenBusy === 'wait' || record.whenBusy === 'stop' ? record.whenBusy : undefined;
  const allowMissingProfile = record.allowMissingProfile === true ? true : undefined;
  return whenBusy || allowMissingProfile ? { ...(whenBusy ? { whenBusy } : {}), ...(allowMissingProfile ? { allowMissingProfile } : {}) } : undefined;
}

export function registerCompanionCloudControl(registry: Registry, ports: {
  caps(): CompanionCloudCaps;
  control(): CompanionCloudControl | null | undefined;
  mergeSupported?: boolean;
  inactiveFailure?: Extract<CompanionCloudRemoteActionResult, { ok: false }>;
}) {
  const inactiveFailure = ports.inactiveFailure ?? { ok: false, code: 'NOT_ENABLED' };
  registry.handle(COMPANION_CLOUD_CAPS_CHANNEL, () => ports.caps());
  registry.handle(COMPANION_CLOUD_TARGETS_CHANNEL, (_event, botId) => {
    if (botId !== undefined && (typeof botId !== 'string' || !botId.trim() || botId.length > 200))
      throwIpcError('INVALID_PARAMS', 'Invalid buddy id');
    return ports.control()?.transferTargets(botId as string | undefined) ?? [];
  });
  registry.handle(COMPANION_CLOUD_MERGE_CHANNEL, (_event, keepBotId, fromBotIds) => {
    const keep = companionMergeIds(keepBotId, fromBotIds);
    if (ports.mergeSupported === false) return { ok: false, code: 'HOME_OUTDATED' };
    return ports.control()?.mergeCindyHere?.(keep.keep, keep.from) ?? { ok: false, code: 'NOT_ENABLED' };
  });
  registry.handle(COMPANION_CLOUD_FLUSH_CHANNEL, (_event, botId) => {
    if (typeof botId !== 'string' || !botId.trim() || botId.length > 200) throwIpcError('INVALID_PARAMS', 'botId required');
    return ports.control()?.flushHere(botId) ?? inactiveFailure;
  });
  registry.handle(COMPANION_CLOUD_HAND_OVER_CHANNEL, (_event, botId, targetDeviceId, options) => {
    if (typeof botId !== 'string' || !botId.trim() || botId.length > 200) throwIpcError('INVALID_PARAMS', 'botId required');
    if (typeof targetDeviceId !== 'string' || !targetDeviceId || targetDeviceId.length > 200) throwIpcError('INVALID_PARAMS', 'targetDeviceId required');
    return ports.control()?.transfer(botId, targetDeviceId, companionSwitchOptions(options)) ?? inactiveFailure;
  });
}
