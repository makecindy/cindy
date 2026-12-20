import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { saveCancelledInputDelivery } from '../localDb/agentInputQueueSnapshots.js';
import type { HookRequestLedger } from './requestLedger.js';

let cachedEpoch: number | undefined;
const cachedTargets = new Map<string, { sessionId: string; clientId: string }>();
const targetKey = (source: string, requestId: string) => JSON.stringify([source, requestId]);
type QueueCancellationFence = { source: string; requestId: string; active: boolean; promise: Promise<void>; release: () => void };
const cancellationFences = new WeakMap<object, Map<string, QueueCancellationFence>>();

export function pendingHookQueueCancellations(): Array<Pick<QueueCancellationFence, 'source' | 'requestId' | 'active'>> {
  const owner = getCurrentDbClientSnapshot();
  return owner ? [...(cancellationFences.get(owner)?.values() ?? [])] : [];
}

export function fenceHookQueueCancellation(source: string, requestId: string, active = false): () => void {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return () => {};
  let fences = cancellationFences.get(owner);
  if (!fences) { fences = new Map(); cancellationFences.set(owner, fences); }
  const key = targetKey(source, requestId);
  let fence = fences.get(key);
  if (!fence) {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    fence = { source, requestId, active, promise, release };
    fences.set(key, fence);
  } else if (active) {
    fence.active = true;
  }
  const captured = fence;
  return () => {
    if (fences.get(key) !== captured) return;
    fences.delete(key);
    captured.release();
  };
}

async function awaitHookQueueCancellation(owner: object, source: string, requestId: string): Promise<void> {
  while (true) {
    const fence = cancellationFences.get(owner)?.get(targetKey(source, requestId));
    if (!fence) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([fence.promise, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Hook cancellation resolution pending')), 1_000);
        timer.unref?.();
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }
}

export function cachedHookQueueTarget(source: string, requestId: string): { sessionId: string; clientId: string } | undefined {
  const epoch = getCurrentDbClientSnapshot()?.clientEpoch;
  if (epoch !== cachedEpoch) { cachedTargets.clear(); cachedEpoch = epoch; }
  return cachedTargets.get(targetKey(source, requestId));
}

export async function cancelHookQueueDelivery(
  sessionId: string, clientId: string, assertCurrent: () => void,
  remove: () => void, awaitSnapshot: () => Promise<void>,
): Promise<void> {
  assertCurrent();
  const cancellation = saveCancelledInputDelivery(sessionId, clientId);
  remove();
  await cancellation;
  assertCurrent();
  await awaitSnapshot();
  assertCurrent();
}

export async function reconcileHookQueueCancellations(
  sessionId: string, clientIds: string[], ledger: HookRequestLedger, assertCurrent: () => void,
): Promise<void> {
  if (!clientIds.length) return;
  const owner = getCurrentDbClientSnapshot();
  if (!owner) throw new Error('Hook queue owner unavailable');
  const check = () => {
    assertCurrent();
    if (getCurrentDbClientSnapshot() !== owner) throw new Error('Hook queue owner changed');
  };
  check();
  const rows = await owner.client.query<{ source: string; messageId: string; clientId: string }>(
    `SELECT source, message_id AS messageId, target_client_id AS clientId FROM agent_input_queue_snapshots
     WHERE target_session_id = ? AND target_client_id IN (SELECT value FROM json_each(?))`,
    [sessionId, JSON.stringify(clientIds)],
  );
  check();
  cachedHookQueueTarget('', '');
  for (const row of rows) cachedTargets.set(targetKey(row.source, row.messageId), { sessionId, clientId: row.clientId });
  for (const row of rows) {
    await awaitHookQueueCancellation(owner, row.source, row.messageId);
    check();
    const status = ledger.cancellationStatus?.(row.source, row.messageId) ?? 'unavailable';
    if (status === 'unavailable') throw new Error('Hook cancellation ledger unavailable');
    if (status !== 'cancelled') continue;
    check();
    await saveCancelledInputDelivery(sessionId, row.clientId);
    check();
  }
}
