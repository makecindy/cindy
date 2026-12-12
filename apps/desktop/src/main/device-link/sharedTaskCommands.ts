import type { SharedTaskApi, SharedTaskCloseResult, SharedTaskHostCommand, SharedTaskHostState, SharedTaskOwnedItem, SharedTaskSettings } from '@cindy/device-link';
import type { SharedTaskHost } from './sharedTaskHost.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';

function command(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'SharedTask command is required');
  return raw as Record<string, unknown>;
}
function id(value: unknown): string {
  const text = requireString(value, 'identifier');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(text)) throwIpcError('INVALID_PARAMS', 'Invalid sharedTask identifier');
  return text;
}

export function captureSharedTaskAgentCommand(sessionId: string, assertCaller: () => void, deps: {
  ready(): Promise<void>; online(): boolean; available(): boolean; host(): SharedTaskHost | null;
  runScoped<T>(assertCurrent: () => void, work: () => Promise<T>): Promise<T>;
}): (command: SharedTaskHostCommand) => Promise<unknown> {
  assertCaller();
  const host = deps.host();
  const assertHost = host?.captureManagementScope(sessionId);
  const previousId = host?.activeSharedTaskIds().find(id => host.detail(id)?.sessionId === sessionId);
  let previousShareChanged = false;
  const assertCurrent = () => { assertCaller(); assertHost?.(); };
  return async command => {
    await deps.ready();
    assertCurrent();
    if (!deps.online()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Shared task relay is offline');
    if (deps.available() && !host) throwIpcError('PRECONDITION_FAILED', 'Shared task host changed; query again');
    return deps.runScoped(assertCurrent, async () => {
      assertCurrent();
      let result: unknown;
      if (command.action === 'state') {
        const available = !!host && deps.available();
        const detail = available ? await host!.readState(sessionId) : null;
        if (previousId && detail?.sharedTaskId !== previousId) previousShareChanged = true;
        result = { available, detail };
      } else {
        if (previousShareChanged) throw new Error('Shared task management changed');
        result = await executeSharedTaskHostCommand(command, { available: () => !!host && deps.available(), host: () => host! });
      }
      assertCurrent();
      return result;
    });
  };
}

export async function executeSharedTaskHostCommand(raw: unknown, deps: {
  available(): boolean; host(): SharedTaskHost;
}): Promise<unknown> {
  const input = command(raw);
  if (input.action === 'state') {
    const sessionId = id(input.sessionId);
    if (!deps.available()) return { available: false, detail: null } satisfies SharedTaskHostState;
    const host = deps.host();
    const sharedTaskId = host.activeSharedTaskIds().find((key) => host.detail(key)?.sessionId === sessionId);
    if (!sharedTaskId) return { available: true, detail: null } satisfies SharedTaskHostState;
    await host.refresh(sharedTaskId);
    const detail = host.detail(sharedTaskId);
    return { available: true, detail } satisfies SharedTaskHostState;
  }
  if (!deps.available()) throwIpcError('UNSUPPORTED_CAPABILITY', 'SharedTask mode requires updated clients and server');
  const host = deps.host();
  if (input.action === 'open') return { sharedTaskId: await host.open(id(input.sessionId)) };
  const sharedTaskId = id(input.sharedTaskId);
  if (input.action === 'invite') return host.invite(sharedTaskId);
  if (input.action === 'close') { await host.close(sharedTaskId); return { ok: true }; }
  if (input.action === 'remove') { await host.remove(sharedTaskId, id(input.memberId)); return { ok: true }; }
  throwIpcError('INVALID_PARAMS', 'Unknown sharedTask command');
}

export function isSharedTaskSettingsCommand(raw: unknown): boolean {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { action?: unknown }).action === 'settings';
}

export async function executeSharedTaskSettingsCommand(raw: unknown, store: {
  readGuestDelegation(): boolean;
  writeGuestDelegation(enabled: boolean): Promise<void>;
}): Promise<SharedTaskSettings> {
  const input = command(raw);
  if (input.action !== 'settings') throwIpcError('INVALID_PARAMS', 'Unknown sharedTask settings command');
  if (input.guestDelegation !== undefined) {
    if (typeof input.guestDelegation !== 'boolean') throwIpcError('INVALID_PARAMS', 'guestDelegation must be a boolean');
    await store.writeGuestDelegation(input.guestDelegation);
  }
  return { guestDelegation: store.readGuestDelegation() };
}

export async function executeSharedTaskAccountCommand(raw: unknown, api: SharedTaskApi, accountId?: string, deps?: {
  hostedIds?(): string[];
  currentDeviceId?(): string | undefined;
  closeHosted?(sharedTaskId: string): Promise<void>;
}): Promise<unknown> {
  const input = command(raw);
  if (input.action === 'list') return (await api.list()).filter((item) => item.ownerAccountId !== accountId);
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
        const sharedTaskId = id(input.sharedTaskId);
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
  const sharedTaskId = id(input.sharedTaskId);
  if (input.action === 'get') return api.get(sharedTaskId);
  if (input.action === 'leave') return api.leave(sharedTaskId);
  throwIpcError('INVALID_PARAMS', 'Unknown sharedTask account command');
}
