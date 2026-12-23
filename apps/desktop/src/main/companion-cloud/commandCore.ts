import type { CompanionCloudActionResult } from '../../shared/companionCloud.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { CompanionCloudRuntime } from './runtime.js';

export function companionBotId(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throwIpcError('INVALID_PARAMS', 'botId required');
  return value;
}

export function createCompanionCloudCommandCore(ensureHomes: () => void,
  runtime: () => Pick<CompanionCloudRuntime, 'setCloudSync'> | null | undefined) {
  const notEnabled: CompanionCloudActionResult = { ok: false, code: 'NOT_ENABLED' };
  async function setSync(botId: unknown, enabled: unknown, options: unknown) {
    const id = companionBotId(botId);
    if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled required');
    const clearCloud = !!options && typeof options === 'object' && (options as { clearCloud?: unknown }).clearCloud === true;
    ensureHomes();
    return (await runtime()?.setCloudSync(id, enabled, clearCloud ? { clearCloud } : {})) ?? notEnabled;
  }
  return { setSync };
}
