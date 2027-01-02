import type { ReserveGrantReceipt } from '../../shared/subscriptionAccounts.js';
import { hostSessionIdFor } from '../remote-agent/host/sessionIdentity.js';

const MAX_GRANTS = 1_000;
const GRANT_MS = 24 * 60 * 60_000;
const CONFIRMED_SEND_MS = 60_000;
const grants = new Map<string, { untilMs: number; confirmedSendUntilMs: number }>();

export function grantReserveForRequest(taskId: string, controllerDeviceId?: string): ReserveGrantReceipt {
  const untilMs = Date.now() + GRANT_MS;
  grantReserve(taskId, untilMs);
  if (controllerDeviceId) grantReserve(hostSessionIdFor(controllerDeviceId, taskId), untilMs);
  return { granted: true, untilMs };
}

export function grantReserve(taskId: string, untilMs: number): void {
  grants.delete(taskId);
  grants.set(taskId, { untilMs, confirmedSendUntilMs: Date.now() + CONFIRMED_SEND_MS });
  for (const oldest of grants.keys()) {
    if (grants.size <= MAX_GRANTS) break;
    grants.delete(oldest);
  }
}

export function isReserveGranted(taskId: string | null | undefined, now = Date.now()): boolean {
  if (!taskId) return false;
  const grant = grants.get(taskId);
  if (!grant) return false;
  if (grant.untilMs > now) return true;
  grants.delete(taskId);
  return false;
}

export async function withReserveGrant<T>(
  taskId: string | null | undefined, isReserveHold: (error: unknown) => boolean, attempt: (useReserve: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await attempt(false);
  } catch (error) {
    if (!isReserveHold(error) || !isReserveGranted(taskId)) throw error;
    return attempt(true);
  }
}

export function revokeReserveGrant(taskId: string | null | undefined): void {
  if (taskId) grants.delete(taskId);
}

export function revokeReserveGrantForAutomation(taskId: string | null | undefined, origin: { kind: string } | null | undefined): void {
  const grant = taskId ? grants.get(taskId) : undefined;
  if (!grant) return;
  const confirmedSend = grant.confirmedSendUntilMs > Date.now();
  grant.confirmedSendUntilMs = 0;
  if (!confirmedSend && origin && origin.kind !== 'user') revokeReserveGrant(taskId);
}
