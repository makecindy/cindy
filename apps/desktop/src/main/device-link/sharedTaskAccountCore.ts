import type { SharedTaskApi, SharedTaskCloseResult, SharedTaskGuestList, SharedTaskOwnedItem, SharedTaskSettings } from '@cindy/device-link';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';
import { parseSharedTaskCommand, rejectSharedTaskStandby, sharedTaskIdentifier } from './sharedTaskCommandsCore.js';
import type { SettingsFileInspection } from '../maker-host/settings-inspection.js';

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

function readSavedGuestDelegation(
  inspect: () => SettingsFileInspection<{ sharedTaskGuestDelegation?: boolean }>,
): SharedTaskSettings {
  const saved = inspect();
  if (saved.status !== 'ready') throwIpcError('PRECONDITION_FAILED', 'SharedTask settings unavailable');
  return { guestDelegation: saved.value.sharedTaskGuestDelegation === true };
}

export async function dispatchSharedTaskAccountCommand(raw: unknown, ports: {
  isStandby(): boolean;
  hasWriter?(): boolean;
  inspect(): SettingsFileInspection<{ sharedTaskGuestDelegation?: boolean }>;
  run<T>(work: () => Promise<T>): Promise<T>;
  settings: Parameters<typeof executeSharedTaskSettingsCommand>[1];
  waitForRelay(): Promise<void>;
  available(): boolean;
  forgetList(): void;
  execute(): Promise<unknown>;
}): Promise<unknown> {
  const isReadOnlySettings = () => isSharedTaskSettingsCommand(raw) && parseSharedTaskCommand(raw).guestDelegation === undefined;
  if (ports.isStandby()) {
    if (!isReadOnlySettings()) {
      rejectSharedTaskStandby();
    }
    return readSavedGuestDelegation(ports.inspect);
  }
  if (ports.hasWriter && !ports.hasWriter() && isReadOnlySettings()) {
    return readSavedGuestDelegation(ports.inspect);
  }
  return ports.run(async () => {
    if (isSharedTaskSettingsCommand(raw)) return executeSharedTaskSettingsCommand(raw, ports.settings);
    if ((raw as { action?: unknown } | null | undefined)?.action === 'retry') return ports.execute();
    await ports.waitForRelay();
    if (ports.isStandby()) rejectSharedTaskStandby();
    if (!ports.available()) throwIpcError('UNSUPPORTED_CAPABILITY', 'SharedTask mode requires updated clients and server');
    if (raw && typeof raw === 'object' && (raw as { fresh?: unknown }).fresh === true) ports.forgetList();
    return ports.execute();
  });
}

export async function executeSharedTaskAccountCommand(raw: unknown, api: SharedTaskApi, accountId?: string, deps?: {
  hostedIds?(): string[];
  currentDeviceId?(): string | undefined;
  closeHosted?(sharedTaskId: string): Promise<void>;
  retryGuest?(sharedTaskId?: string): Promise<boolean>;
}): Promise<unknown> {
  const input = parseSharedTaskCommand(raw);
  if (input.action === 'retry') {
    const requested = input.sharedTaskId === undefined ? undefined : sharedTaskIdentifier(input.sharedTaskId);
    return { retried: await deps?.retryGuest?.(requested) ?? false };
  }
  if (input.action === 'list') {
    const listing = await api.list();
    const sharedTasks = listing.filter((item) => item.ownerAccountId !== accountId);
    if (input.includePendingGuests !== true) return sharedTasks;
    return { sharedTasks, pendingGuestPeers: [...listing.pendingGuestPeers ?? []] } satisfies SharedTaskGuestList;
  }
  if (input.action === 'owned') {
    if (!accountId) return [] satisfies SharedTaskOwnedItem[];
    const hosted = deps?.hostedIds?.() ?? [];
    const deviceId = deps?.currentDeviceId?.();
    return (await api.list())
      .filter((item) => item.ownerAccountId === accountId)
      .map((item) => ({
        ...item,
        local: hosted.includes(item.sharedTaskId) || (!!deviceId && item.hostDeviceId === deviceId),
      })) satisfies SharedTaskOwnedItem[];
  }
  if (input.action === 'close') {
    const result: SharedTaskCloseResult = { closed: [], failed: [] };
    const deviceId = deps?.currentDeviceId?.();
    const hosted = deps?.hostedIds?.() ?? [];
    const targets: { sharedTaskId: string; local: boolean }[] = input.all === true
      ? (await api.list())
        .filter((item) => item.ownerAccountId === accountId)
        .map((item) => ({
          sharedTaskId: item.sharedTaskId,
          local: hosted.includes(item.sharedTaskId) || (!!deviceId && item.hostDeviceId === deviceId),
        }))
      : (() => {
        const sharedTaskId = sharedTaskIdentifier(input.sharedTaskId);
        return [{ sharedTaskId, local: hosted.includes(sharedTaskId) }];
      })();
    for (const target of targets) {
      try {
        let local = target.local;
        if (!local && input.all !== true && deviceId && deps?.closeHosted) {
          local = (await api.list()).some((item) =>
            item.sharedTaskId === target.sharedTaskId
            && item.ownerAccountId === accountId
            && item.hostDeviceId === deviceId);
        }
        if (local && deps?.closeHosted) await deps.closeHosted(target.sharedTaskId);
        else await api.close(target.sharedTaskId);
        result.closed.push(target.sharedTaskId);
      } catch { result.failed.push({ sharedTaskId: target.sharedTaskId }); }
    }
    return result;
  }
  if (input.action === 'join') return api.join(requireString(input.invitation, 'invitation'), requireString(input.displayName, 'displayName'));
  const sharedTaskId = sharedTaskIdentifier(input.sharedTaskId);
  if (input.action === 'get') return api.get(sharedTaskId);
  if (input.action === 'leave') return api.leave(sharedTaskId);
  throwIpcError('INVALID_PARAMS', 'Unknown sharedTask account command');
}
