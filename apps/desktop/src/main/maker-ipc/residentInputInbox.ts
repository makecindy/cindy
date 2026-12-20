import { createHash } from 'node:crypto';
import { sanitizeQueuedMessageForPersistence, type AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { isRestorableQueuedMessage } from '../localDb/agentInputQueueSnapshots.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getTaskInboxIngress, type InboxIngressRecord } from '../localDb/taskInboxIngress.js';
import type { ResidentCreationFence } from '../localDb/residentCreationFence.js';
import { captureSessionInputBoundary } from './sessionInputBoundary.js';

const source = 'resident-input';
type Delivery = { sessionId: string; clearedAt: number | null; item: AgentInputQueuedMessage };
type Enqueue = (delivery: Delivery, current: () => boolean) => Promise<void>;
const active = new Map<string, Promise<void>>();

function identity(sessionId: string, item: AgentInputQueuedMessage): string {
  return createHash('sha256').update(JSON.stringify([
    sessionId, item.clientId, item.origin?.kind === 'scheduler' ? item.origin.scheduleId : null,
    item.text, item.persistedContent, item.silent === true,
  ])).digest('hex');
}

async function deliver(row: InboxIngressRecord, enqueue: Enqueue, isCurrent: () => boolean): Promise<void> {
  if (row.phase === 'settled') return;
  const owner = getCurrentDbClientSnapshot();
  if (!owner || !isCurrent()) throw new Error('Resident input owner changed');
  const key = JSON.stringify([owner.clientEpoch, row.messageId]);
  const prior = active.get(key);
  if (prior) return prior;
  const input: Delivery = JSON.parse(row.payload);
  const { sessionId, item, clearedAt } = input;
  if (!sessionId || row.phase !== 'claimed' || !isRestorableQueuedMessage(item) ||
      item.clientId !== row.messageId || identity(sessionId, item) !== row.authority) {
    throw new Error('Invalid resident input record');
  }
  const boundary = captureSessionInputBoundary(sessionId);
  const check = () => {
    if (owner !== getCurrentDbClientSnapshot() || !isCurrent()) throw new Error('Resident input owner changed');
    boundary();
  };
  const inbox = getTaskInboxIngress();
  const job = (async () => {
    check();
    const current = await inbox.read(source, row.messageId);
    if (!current || current.phase === 'settled') return;
    if (current.authority !== row.authority || current.payload !== row.payload) throw new Error('Resident input changed');
    check();
    const target = await owner.client.queryOne<{ status: string; clearedAt: number | null }>(
      'SELECT status, cleared_at AS clearedAt FROM sessions WHERE id = ?', [sessionId]);
    check();
    if (!target || target.clearedAt !== clearedAt || target.status === 'deleted') {
      await inbox.settleRecord(row, check);
      return;
    }
    if (target.status !== 'active') throw new Error('Resident input target inactive');
    if (await inbox.settleIfDelivered(row, { sessionId, clientId: item.clientId }, check)) return;
    check();
    await enqueue(input, () => {
      try { check(); return true; } catch { return false; }
    });
  })();
  active.set(key, job);
  try { await job; } finally { active.delete(key); }
}

export async function admitResidentInput(input: Delivery, fence: ResidentCreationFence,
  current: () => boolean, enqueue: Enqueue): Promise<void> {
  const { sessionId, clearedAt, item } = input;
  if (!isRestorableQueuedMessage(item) || item.origin?.kind !== 'scheduler' ||
      item.origin.scheduleId !== fence.scheduleId || item.origin.runId) throw new Error('Invalid resident input');
  const boundary = captureSessionInputBoundary(sessionId);
  const check = () => {
    if (!current() || fence.signal?.aborted) throw new Error('Resident input cancelled');
    boundary();
  };
  check();
  const stored = sanitizeQueuedMessageForPersistence(item);
  const row = await getTaskInboxIngress().retainResident(source, item.clientId, identity(sessionId, stored),
    JSON.stringify({ sessionId, clearedAt, item: stored }), fence, { sessionId, clearedAt, clientId: item.clientId }, check);
  if (!current()) throw new Error('Resident input owner changed');
  await deliver(row, enqueue, current);
}

export async function resumeResidentInputs(isCurrent: () => boolean, enqueue: Enqueue,
  onError: (error: unknown) => void): Promise<void> {
  for (const row of await getTaskInboxIngress().pending(source, true)) {
    if (!isCurrent()) return;
    try { await deliver(row, enqueue, isCurrent); } catch (error) { onError(error); }
  }
}
