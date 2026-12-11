import type { CompanionCloudActionResult } from '../../shared/companionCloud.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { CompanionCloudRuntime } from './runtime.js';

export function companionMergeIds(keepBotId: unknown, fromBotIds: unknown): { keep: string; from: string[] } {
  if (typeof keepBotId !== 'string' || !keepBotId || keepBotId.length > 200) throwIpcError('INVALID_PARAMS', 'keepBotId required');
  if (!Array.isArray(fromBotIds) || !fromBotIds.length || fromBotIds.length > 20) throwIpcError('INVALID_PARAMS', 'fromBotIds required');
  for (const id of fromBotIds) {
    if (typeof id !== 'string' || !id || id.length > 200) throwIpcError('INVALID_PARAMS', 'fromBotIds required');
  }
  return { keep: keepBotId, from: [...new Set(fromBotIds as string[])].filter(id => id !== keepBotId) };
}

export function mergeCompanionHere(ports: {
  control(): Partial<Pick<CompanionCloudRuntime, 'mergeCindyHere'>> | null | undefined;
  mergeSupported?: boolean;
}, keepBotId: unknown, fromBotIds: unknown) {
  const keep = companionMergeIds(keepBotId, fromBotIds);
  if (ports.mergeSupported === false) return { ok: false, code: 'HOME_OUTDATED' };
  return ports.control()?.mergeCindyHere?.(keep.keep, keep.from) ?? { ok: false, code: 'NOT_ENABLED' };
}

export function companionBotId(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throwIpcError('INVALID_PARAMS', 'botId required');
  return value;
}

export function createCompanionCloudCommandCore(ensureHomes: () => void,
  runtime: () => Pick<CompanionCloudRuntime, 'mergeCindy' | 'setCloudSync'> | null | undefined) {
  const notEnabled: CompanionCloudActionResult = { ok: false, code: 'NOT_ENABLED' };
  async function mergeCindy(keepBotId: unknown, fromBotIds: unknown) {
    const ids = companionMergeIds(keepBotId, fromBotIds);
    ensureHomes();
    return (await runtime()?.mergeCindy(ids.keep, ids.from)) ?? notEnabled;
  }
  async function setSync(botId: unknown, enabled: unknown, options: unknown) {
    const id = companionBotId(botId);
    if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled required');
    const clearCloud = !!options && typeof options === 'object' && (options as { clearCloud?: unknown }).clearCloud === true;
    ensureHomes();
    return (await runtime()?.setCloudSync(id, enabled, clearCloud ? { clearCloud } : {})) ?? notEnabled;
  }
  return { mergeCindy, setSync };
}
