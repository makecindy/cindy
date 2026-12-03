import {
  COMPANION_CLOUD_CAPS_CHANNEL, COMPANION_CLOUD_FLUSH_CHANNEL, COMPANION_CLOUD_HAND_OVER_CHANNEL,
  COMPANION_CLOUD_MERGE_CHANNEL, COMPANION_CLOUD_TARGETS_CHANNEL, type CompanionCloudCaps, type CompanionCloudRemoteActionResult,
  type CompanionProfileCorrection,
} from '@cindy/device-link';
import type { CompanionSwitchOptions } from '../../shared/companionCloud.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { CompanionCloudRuntime } from './runtime.js';

interface Registry { handle(channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void }
export type CompanionCloudControl = Pick<CompanionCloudRuntime, 'transferTargets' | 'transfer' | 'flushHere'>
  & Partial<Pick<CompanionCloudRuntime, 'mergeCindyHere'>>;

export function companionMergeIds(keepBotId: unknown, fromBotIds: unknown): { keep: string; from: string[] } {
  if (typeof keepBotId !== 'string' || !keepBotId || keepBotId.length > 200) throwIpcError('INVALID_PARAMS', 'keepBotId required');
  if (!Array.isArray(fromBotIds) || !fromBotIds.length || fromBotIds.length > 20
    || fromBotIds.some(id => typeof id !== 'string' || !id || id.length > 200)) throwIpcError('INVALID_PARAMS', 'fromBotIds required');
  return { keep: keepBotId, from: [...new Set(fromBotIds as string[])].filter(id => id !== keepBotId) };
}

function parseProfileCorrection(value: unknown): CompanionProfileCorrection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { actorId?: unknown; version?: unknown; values?: unknown };
  if (typeof record.actorId !== 'string' || !record.actorId.trim() || record.actorId.length > 200) return undefined;
  if (typeof record.version !== 'string' || !record.version.trim() || record.version.length > 200) return undefined;
  if (!record.values || typeof record.values !== 'object' || Array.isArray(record.values)) return undefined;
  const values: CompanionProfileCorrection['values'] = {};
  for (const [key, entry] of Object.entries(record.values as Record<string, unknown>)) {
    if (key !== 'identitySource' && key !== 'userContextSource') return undefined;
    if (typeof entry !== 'string' || entry.length > 12_000) return undefined;
    values[key] = entry;
  }
  if (!Object.keys(values).length) return undefined;
  return { actorId: record.actorId.trim(), version: record.version, values };
}

/** Invalid busy options use the existing default: return BUSY. */
export function companionSwitchOptions(value: unknown): CompanionSwitchOptions | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { whenBusy?: unknown; allowMissingProfile?: unknown };
  const whenBusy = record.whenBusy === 'wait' || record.whenBusy === 'stop' ? record.whenBusy : undefined;
  const allowMissingProfile = record.allowMissingProfile === true ? true : undefined;
  return whenBusy || allowMissingProfile ? { ...(whenBusy ? { whenBusy } : {}), ...(allowMissingProfile ? { allowMissingProfile } : {}) } : undefined;
}

/** Remote hand-over options: also parses optional owner-approved profile correction (v6+). */
export function companionRemoteHandOverOptions(value: unknown): CompanionSwitchOptions | undefined {
  const base = companionSwitchOptions(value);
  const correction = value && typeof value === 'object'
    ? parseProfileCorrection((value as { profileCorrection?: unknown }).profileCorrection)
    : undefined;
  return base || correction ? { ...base, ...(correction ? { profileCorrection: correction } : {}) } : undefined;
}

/** Shared wire validation and result vocabulary. Node and Desktop supply their own transport admission. */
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
    const hasProfileCorrection = !!options && typeof options === 'object'
      && (options as { profileCorrection?: unknown }).profileCorrection !== undefined;
    const parsedOptions = companionRemoteHandOverOptions(options);
    // Reject unbound or malformed profileCorrection payloads (e.g. missing actorId) rather than
    // silently falling through to a regular transfer against whatever actor currently holds botId.
    if (hasProfileCorrection && !parsedOptions?.profileCorrection) {
      return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
    }
    return ports.control()?.transfer(botId, targetDeviceId, parsedOptions) ?? inactiveFailure;
  });
}
