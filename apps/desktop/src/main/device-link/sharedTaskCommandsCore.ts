import { parseSharedTaskOfflineRetention, type SharedTaskHostCommand, type SharedTaskHostState } from '@cindy/device-link';
import type { SharedTaskHost } from './sharedTaskHost.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';

export function parseSharedTaskCommand(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'SharedTask command is required');
  return raw as Record<string, unknown>;
}
export function sharedTaskIdentifier(value: unknown): string {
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

export function rejectSharedTaskStandby(): never {
  throwIpcError('DEVICE_LINK_STANDBY', 'Another instance owns the device link');
}

export async function dispatchSharedTaskHostCommand(raw: unknown, ports: {
  local: boolean;
  isStandby(): boolean;
  run<T>(work: () => Promise<T>): Promise<T>;
  waitForRelay(): Promise<void>;
  available(): boolean;
  host(): SharedTaskHost;
}): Promise<unknown> {
  if (ports.local && ports.isStandby()) rejectSharedTaskStandby();
  return ports.run(async () => {
    await ports.waitForRelay();
    if (ports.local && ports.isStandby()) rejectSharedTaskStandby();
    return executeSharedTaskHostCommand(raw, ports);
  });
}

export async function executeSharedTaskHostCommand(raw: unknown, deps: {
  available(): boolean; host(): SharedTaskHost;
}): Promise<unknown> {
  const input = parseSharedTaskCommand(raw);
  if (input.action === 'state') {
    const sessionId = sharedTaskIdentifier(input.sessionId);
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
  if (input.action === 'open') return { sharedTaskId: await host.open(sharedTaskIdentifier(input.sessionId)) };
  const sharedTaskId = sharedTaskIdentifier(input.sharedTaskId);
  if (input.action === 'offlineRetention') {
    const retention = parseSharedTaskOfflineRetention(input.retention);
    if (!retention) throwIpcError('INVALID_PARAMS', 'Invalid shared task retention');
    return host.setOfflineRetention(sharedTaskId, retention);
  }
  if (input.action === 'invite') return host.invite(sharedTaskId);
  if (input.action === 'close') { await host.close(sharedTaskId); return { ok: true }; }
  if (input.action === 'remove') { await host.remove(sharedTaskId, sharedTaskIdentifier(input.memberId)); return { ok: true }; }
  throwIpcError('INVALID_PARAMS', 'Unknown sharedTask command');
}
