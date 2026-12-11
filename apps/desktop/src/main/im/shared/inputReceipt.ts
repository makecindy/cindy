import { randomUUID } from 'node:crypto';
import { getTaskInboxIngress, type InboxIngressRecord, type TaskInboxIngress } from '../../localDb/taskInboxIngress.js';
import type { ImInputReceipt } from './types.js';

export async function prepareImInputReceipt(identity: { source: string; messageId: string; authority: string },
  sessionId: string, assertAuthorized: () => void): Promise<ImInputReceipt> {
  assertAuthorized();
  const inbox = getTaskInboxIngress();
  const { source, messageId, authority } = identity;
  const row = await inbox.retain(source, messageId, authority, JSON.stringify({ sessionId, clientId: randomUUID() }));
  return prepareStoredImInputReceipt(inbox, row, sessionId, assertAuthorized);
}

export async function prepareStoredImInputReceipt(inbox: TaskInboxIngress, initial: InboxIngressRecord,
  sessionId: string, assertAuthorized: () => void): Promise<ImInputReceipt> {
  let row = initial;
  assertAuthorized();
  if (row.phase === 'settled') return { kind: 'received' };
  const target = JSON.parse(row.payload) as { sessionId?: unknown; clientId?: unknown; [key: string]: unknown };
  if ((target.sessionId !== undefined && typeof target.sessionId !== 'string') || (target.clientId !== undefined && (typeof target.clientId !== 'string' || !target.clientId))) throw new Error('Invalid IM input receipt');
  const clientId = typeof target.clientId === 'string' ? target.clientId : randomUUID();
  if (row.phase === 'claimed') {
    if (typeof target.sessionId !== 'string' || typeof target.clientId !== 'string') return { kind: 'uncertain' };
    return { kind: await inbox.settleIfDelivered(row, { sessionId: target.sessionId, clientId }, assertAuthorized) ? 'received' : 'uncertain' };
  }
  // A pending input belongs to its first resolved task, not to the current IM binding.
  if (typeof target.sessionId === 'string' && target.sessionId !== sessionId) {
    return { kind: await inbox.settleRecord(row, assertAuthorized) ? 'received' : 'uncertain' };
  }
  if (target.sessionId !== sessionId || target.clientId !== clientId) {
    const payload = JSON.stringify({ ...target, sessionId, clientId });
    if (!await inbox.updatePayload(row, payload, assertAuthorized)) return { kind: 'uncertain' };
    row = { ...row, payload };
  }
  let started = false;
  return {
    kind: 'ready', clientId,
    async beforeProviderStart() {
      assertAuthorized();
      if (started) return;
      if (!await inbox.claim(row, assertAuthorized, row.payload, { sessionId, clientId })) throw new Error('IM input reservation no longer current');
      row = { ...row, phase: 'claimed' };
      started = true;
    },
    async notDispatched() {
      if (started && await inbox.requeueClaim(row, row.payload, assertAuthorized)) {
        row = { ...row, phase: 'pending' };
        started = false;
      }
    },
  };
}
