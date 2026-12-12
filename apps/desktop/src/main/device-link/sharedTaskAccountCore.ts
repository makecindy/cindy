import type { SharedTaskApi, SharedTaskCloseResult, SharedTaskOwnedItem, SharedTaskSettings } from '@cindy/device-link';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';
import { parseSharedTaskCommand, sharedTaskIdentifier } from './sharedTaskCommandsCore.js';

export function isSharedTaskSettingsCommand(raw: unknown): boolean {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { action?: unknown }).action === 'settings';
}

export async function executeSharedTaskSettingsCommand(raw: unknown, store: {
  readGuestDelegation(): boolean;
  writeGuestDelegation(enabled: boolean): Promise<void>;
}): Promise<SharedTaskSettings> {
  const input = parseSharedTaskCommand(raw);
  if (input.action !== 'settings') throwIpcError('INVALID_PARAMS', 'Unknown sharedTask settings command');
  if (input.guestDelegation !== undefined) {
    if (typeof input.guestDelegation !== 'boolean') throwIpcError('INVALID_PARAMS', 'guestDelegation must be a boolean');
    await store.writeGuestDelegation(input.guestDelegation);
  }
  return { guestDelegation: store.readGuestDelegation() };
}

export async function executeSharedTaskAccountCommand(raw: unknown, api: SharedTaskApi, accountId?: string, deps?: {
  hostedIds?(): string[];
  closeHosted?(sharedTaskId: string): Promise<void>;
}): Promise<unknown> {
  const input = parseSharedTaskCommand(raw);
  if (input.action === 'list') return (await api.list()).filter((item) => item.ownerAccountId !== accountId);
  if (input.action === 'owned') {
    if (!accountId) return [] satisfies SharedTaskOwnedItem[];
    const hosted = deps?.hostedIds?.() ?? [];
    return (await api.list())
      .filter((item) => item.ownerAccountId === accountId)
      .map((item) => ({ ...item, local: hosted.includes(item.sharedTaskId) })) satisfies SharedTaskOwnedItem[];
  }
  if (input.action === 'close') {
    const result: SharedTaskCloseResult = { closed: [], failed: [] };
    const targets = input.all === true
      ? (await api.list()).filter((item) => item.ownerAccountId === accountId).map((item) => item.sharedTaskId)
      : [sharedTaskIdentifier(input.sharedTaskId)];
    for (const sharedTaskId of targets) {
      try {
        if (deps?.hostedIds?.().includes(sharedTaskId) && deps.closeHosted) await deps.closeHosted(sharedTaskId);
        else await api.close(sharedTaskId);
        result.closed.push(sharedTaskId);
      } catch { result.failed.push({ sharedTaskId }); }
    }
    return result;
  }
  if (input.action === 'join') return api.join(requireString(input.invitation, 'invitation'), requireString(input.displayName, 'displayName'));
  const sharedTaskId = sharedTaskIdentifier(input.sharedTaskId);
  if (input.action === 'get') return api.get(sharedTaskId);
  if (input.action === 'leave') return api.leave(sharedTaskId);
  throwIpcError('INVALID_PARAMS', 'Unknown sharedTask account command');
}
