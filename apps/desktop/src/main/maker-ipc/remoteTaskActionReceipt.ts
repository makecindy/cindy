import { randomUUID } from 'node:crypto';
import { DeviceLinkError, type InvokeResultPayload } from '@cindy/device-link';
import { captureTaskActionDeliveryGuard } from './taskActionAuthorization.js';
import { TASK_ACTION_LEASE_ACTION, TASK_ACTION_LEASE_MAX_IDS, TASK_ACTION_LEASE_RENEW_INTERVAL_MS } from './taskActionLease.js';

export class RemoteTaskActionSourceControlDisabled extends Error {}

export async function verifyTaskActionReceiptRemotely(
  invoke: () => Promise<InvokeResultPayload>,
  release: boolean | undefined,
  explainSourceControlDisabled = false,
): Promise<boolean> {
  let response: InvokeResultPayload;
  try {
    response = await invoke();
  } catch (error) {
    if (explainSourceControlDisabled && error instanceof DeviceLinkError && error.code === 'REMOTE_DISABLED') {
      throw new RemoteTaskActionSourceControlDisabled();
    }
    throw error;
  }
  if (!response.ok) {
    if (explainSourceControlDisabled && response.error.code === 'REMOTE_DISABLED') {
      throw new RemoteTaskActionSourceControlDisabled();
    }
    return false;
  }
  const result = response.result as { valid?: unknown; released?: unknown } | null;
  return result?.valid === true && (!release || result.released === true);
}

interface Receipt {
  deviceId: string;
  sessionId: string;
  senderSessionId?: string;
  senderPluginId?: string;
  message: string;
  operation?: string;
  expiresAt: number;
  assertCurrent(): Promise<void>;
  lease?: { inFlight: boolean; revoked: boolean };
}

export type TaskActionLeaseTransport = (deviceId: string, request: Record<string, unknown>) => Promise<InvokeResultPayload>;

const receipts = new Map<string, Receipt>();
const RECEIPT_LIFETIME_MS = 60 * 60_000;
const LEASE_LOCAL_CHECK_MS = 3_000;

let leaseTransport: TaskActionLeaseTransport | null = null;
let leaseTimer: ReturnType<typeof setTimeout> | null = null;
let leaseTickRunning = false;
const lastLeaseSentAt = new Map<string, number>();

export function setTaskActionLeaseTransport(transport: TaskActionLeaseTransport | null): void {
  leaseTransport = transport;
  if (transport) scheduleLeaseTick();
}

export function issueRemoteTaskActionReceipt(
  input: { deviceId: string; sessionId: string; message: string; operation?: string } &
    ({ senderSessionId: string; senderPluginId?: never } | { senderPluginId: string; senderSessionId?: never }),
  assertAccount: () => void,
  options: { lease?: boolean } = {},
): string {
  for (const [id, receipt] of receipts) if (receipt.expiresAt <= Date.now()) receipts.delete(id);
  if (receipts.size >= 256) throw new Error('Too many pending remote task actions');
  const guard = captureTaskActionDeliveryGuard();
  const id = randomUUID();
  receipts.set(id, {
    ...input,
    expiresAt: Date.now() + RECEIPT_LIFETIME_MS,
    assertCurrent: async () => {
      assertAccount();
      await guard?.();
      assertAccount();
    },
    ...(options.lease ? { lease: { inFlight: true, revoked: false } } : {}),
  });
  if (options.lease) scheduleLeaseTick();
  return id;
}

export async function assertRemoteTaskActionReceiptCurrent(id: string): Promise<void> {
  const receipt = receipts.get(id);
  if (!receipt || receipt.expiresAt <= Date.now()) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
  await receipt.assertCurrent();
  if (receipts.get(id) !== receipt) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
}

export function markRemoteTaskActionReceiptSent(id: string): void {
  const lease = receipts.get(id)?.lease;
  if (lease) lease.inFlight = false;
}

export async function validateRemoteTaskActionReceipt(
  deviceId: string,
  input: {
    receiptId: string;
    sessionId?: string;
    pluginId?: string;
    targetSessionId: string;
    message: string;
    release?: boolean;
    operation?: string;
  },
): Promise<boolean> {
  const receipt = receipts.get(input.receiptId);
  if (
    !receipt ||
    receipt.lease ||
    receipt.expiresAt <= Date.now() ||
    receipt.deviceId !== deviceId ||
    receipt.senderSessionId !== input.sessionId ||
    receipt.senderPluginId !== input.pluginId ||
    receipt.sessionId !== input.targetSessionId ||
    receipt.message !== input.message ||
    receipt.operation !== input.operation
  )
    return false;
  try {
    await receipt.assertCurrent();
  } catch {
    receipts.delete(input.receiptId);
    return false;
  }
  if (receipts.get(input.receiptId) !== receipt) return false;
  if (input.release) receipts.delete(input.receiptId);
  return true;
}

export function releaseRemoteTaskActionReceipt(id: string): void {
  receipts.delete(id);
}

function hasLeaseReceipts(): boolean {
  for (const receipt of receipts.values()) if (receipt.lease) return true;
  return false;
}

function scheduleLeaseTick(): void {
  if (leaseTimer || leaseTickRunning || !leaseTransport || !hasLeaseReceipts()) return;
  leaseTimer = setTimeout(() => {
    leaseTimer = null;
    void runLeaseTick();
  }, LEASE_LOCAL_CHECK_MS);
  (leaseTimer as { unref?: () => void }).unref?.();
}

async function runLeaseTick(): Promise<void> {
  leaseTickRunning = true;
  try {
    await renewTaskActionLeases();
  } finally {
    leaseTickRunning = false;
    scheduleLeaseTick();
  }
}

export async function renewTaskActionLeases(now: () => number = Date.now): Promise<void> {
  const transport = leaseTransport;
  if (!transport) return;
  const byDevice = new Map<string, Array<[string, Receipt]>>();
  for (const [id, receipt] of receipts) {
    if (!receipt.lease) continue;
    if (receipt.expiresAt <= now()) {
      receipts.delete(id);
      continue;
    }
    const list = byDevice.get(receipt.deviceId) ?? [];
    list.push([id, receipt]);
    byDevice.set(receipt.deviceId, list);
  }
  for (const deviceId of lastLeaseSentAt.keys()) if (!byDevice.has(deviceId)) lastLeaseSentAt.delete(deviceId);
  await Promise.all([...byDevice].map(async ([deviceId, entries]) => {
    const renew: string[] = [];
    const revoke: string[] = [];
    let newlyRevoked = false;
    for (const [id, receipt] of entries) {
      if (!receipt.lease!.revoked) {
        try {
          await receipt.assertCurrent();
        } catch {
          receipt.lease!.revoked = true;
          newlyRevoked = true;
        }
      }
      if (receipts.get(id) !== receipt) continue;
      (receipt.lease!.revoked ? revoke : renew).push(id);
    }
    if (!newlyRevoked && now() - (lastLeaseSentAt.get(deviceId) ?? -Infinity) < TASK_ACTION_LEASE_RENEW_INTERVAL_MS) return;
    if (renew.length === 0 && revoke.length === 0) return;
    lastLeaseSentAt.set(deviceId, now());
    for (let offset = 0; offset < Math.max(renew.length, revoke.length); offset += TASK_ACTION_LEASE_MAX_IDS) {
      const renewBatch = renew.slice(offset, offset + TASK_ACTION_LEASE_MAX_IDS);
      const revokeBatch = revoke.slice(offset, offset + TASK_ACTION_LEASE_MAX_IDS);
      let response: InvokeResultPayload;
      try {
        response = await transport(deviceId, { action: TASK_ACTION_LEASE_ACTION, renew: renewBatch, revoke: revokeBatch });
      } catch {
        continue;
      }
      if (!response.ok) continue;
      for (const id of revokeBatch) receipts.delete(id);
      const result = response.result as { settled?: unknown; unknown?: unknown } | null;
      const settled = Array.isArray(result?.settled) ? result.settled : [];
      const unknown = Array.isArray(result?.unknown) ? result.unknown : [];
      for (const id of settled) if (typeof id === 'string' && renewBatch.includes(id)) receipts.delete(id);
      for (const id of unknown) {
        if (typeof id !== 'string' || !renewBatch.includes(id)) continue;
        if (receipts.get(id)?.lease?.inFlight === false) receipts.delete(id);
      }
    }
  }));
}
