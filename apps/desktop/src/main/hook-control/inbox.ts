import { randomUUID } from 'node:crypto';
import { parseHookMessage, type HookMessage } from '@cindy/slack-hook-protocol';
import type { InboxDeliveryReader, InboxIngressRecord, TaskInboxIngress } from '../localDb/taskInboxIngress.js';

type DispatchFrame = Extract<HookMessage, { type: 'task.dispatch' }>;
interface StoredHookInput {
  version: 1;
  frame: DispatchFrame;
  target?: { sessionId: string; isNew: boolean; inputClientId?: string };
  reservation?: { owner: string; token: string; sealed: boolean };
}

export interface HookInboxTicket {
  readonly source?: string;
  readonly messageId?: string;
  readonly phase: InboxIngressRecord['phase'];
  readonly expectedTarget?: StoredHookInput['target'];
  readonly inputClientId?: string;
  assertCurrent?(): void;
  sealClaim?(): Promise<boolean>;
  readonly needsSeal?: boolean;
  bindTarget(sessionId: string, isNew: boolean): Promise<boolean>;
  claim(): Promise<boolean>;
  settle(): Promise<boolean>;
}

export function serializeHookInput(frame: DispatchFrame): string {
  return JSON.stringify({ version: 1, frame } satisfies StoredHookInput);
}

export function readHookInput(payload: string): StoredHookInput | undefined {
  try {
    const input = JSON.parse(payload) as Partial<StoredHookInput>;
    if (input.version !== 1) return;
    const parsed = parseHookMessage(input.frame);
    if (!parsed.ok || parsed.message.type !== 'task.dispatch') return;
    if (input.target !== undefined && (!input.target || typeof input.target.sessionId !== 'string'
      || !input.target.sessionId || typeof input.target.isNew !== 'boolean' || (input.target.inputClientId !== undefined
        && (typeof input.target.inputClientId !== 'string' || !input.target.inputClientId)))) return;
    if (input.reservation !== undefined && (!input.reservation || typeof input.reservation.owner !== 'string'
      || typeof input.reservation.token !== 'string' || typeof input.reservation.sealed !== 'boolean')) return;
    return { version: 1, frame: parsed.message, ...(input.target ? { target: input.target } : {}),
      ...(input.reservation ? { reservation: input.reservation } : {}) };
  } catch { return; }
}

export function hookInboxTicket(inbox: TaskInboxIngress, row: InboxIngressRecord, input: StoredHookInput | undefined,
  assertAuthorized: () => void, owner?: string): HookInboxTicket {
  let target = input?.target;
  let reservation = input?.reservation;
  const claimReservation = owner ? { owner, token: randomUUID(), sealed: false } : undefined;
  let sealedByTicket = false;
  const possibleRows: InboxIngressRecord[] = [row];
  function rememberPossible(phase: InboxIngressRecord['phase'], payload: string): void {
    possibleRows.push({ ...row, phase, payload });
  }
  async function matchesCurrentClaim(payload: string): Promise<boolean> {
    const current = await inbox.read(row.source, row.messageId);
    assertAuthorized();
    return current?.phase === 'claimed' && current.authority === row.authority && current.payload === payload;
  }
  return {
    source: row.source,
    messageId: row.messageId,
    phase: row.phase,
    expectedTarget: target,
    get inputClientId() { return target?.inputClientId; },
    get needsSeal() { return !!reservation && !reservation.sealed; },
    assertCurrent: assertAuthorized,
    async bindTarget(sessionId, isNew) {
      if (!input) return false;
      if (target && target.sessionId !== sessionId) return false;
      const nextTarget = { sessionId, isNew, inputClientId: target?.inputClientId ?? randomUUID() };
      const payload = JSON.stringify({ ...input, target: nextTarget });
      rememberPossible('pending', payload);
      const updated = await inbox.updatePayload(row, payload, assertAuthorized);
      if (updated) { row = { ...row, payload }; target = nextTarget; }
      return updated;
    },
    async claim() {
      assertAuthorized();
      if (row.phase !== 'pending') return row.phase === 'claimed' && !!claimReservation
        && reservation?.token === claimReservation.token && await matchesCurrentClaim(row.payload);
      const payload = claimReservation && input ? JSON.stringify({ ...input, target, reservation: claimReservation }) : row.payload;
      if (claimReservation && input) rememberPossible('claimed', payload);
      const claimed = await inbox.claim(row, assertAuthorized, payload, target?.inputClientId ? { sessionId: target.sessionId, clientId: target.inputClientId } : undefined)
        || (!!claimReservation && !!input && await matchesCurrentClaim(payload));
      if (claimed) { row = { ...row, phase: 'claimed', payload }; rememberPossible('claimed', payload); reservation = claimReservation; sealedByTicket = false; }
      return claimed;
    },
    async sealClaim() {
      if (!reservation || !input) return false;
      if (sealedByTicket) { assertAuthorized(); return true; }
      const nextReservation = { ...reservation, sealed: true };
      const payload = JSON.stringify({ ...input, target, reservation: nextReservation });
      rememberPossible('claimed', payload);
      const sealed = await inbox.updateClaim(row, payload, assertAuthorized) || await matchesCurrentClaim(payload);
      if (sealed) { row = { ...row, payload }; reservation = nextReservation; sealedByTicket = true; }
      return sealed;
    },
    async settle() {
      const current = await inbox.read(row.source, row.messageId);
      if (!current || current.authority !== row.authority) return false;
      if (current.phase === 'settled') return true;
      if (row.phase === 'claimed' && current.phase === 'pending') return false;
      if (!possibleRows.some(candidate => candidate.phase === current.phase && candidate.payload === current.payload)) return false;
      return inbox.settleRecord(current);
    },
  };
}

export async function reconcileHookCancellation(
  inbox: TaskInboxIngress, row: InboxIngressRecord,
  status: () => 'cancelled' | 'clear' | 'unavailable',
  isActive: () => boolean, assertAuthorized: () => void, canSettle: () => boolean = () => false,
): Promise<boolean> {
  const current = status();
  if (current === 'clear') return false;
  if (current === 'cancelled' && !isActive() && canSettle()) {
    await inbox.settleRecord(row, () => {
      assertAuthorized();
      if (status() !== 'cancelled' || isActive() || !canSettle()) throw new Error('Hook cancellation state changed');
    });
  }
  return true;
}

export async function reconcileClaimedHookInput(
  inbox: TaskInboxIngress, row: InboxIngressRecord,
  readReceipt: InboxDeliveryReader,
  assertAuthorized: () => void,
): Promise<boolean> {
  if (row.phase !== 'claimed') return false;
  const target = readHookInput(row.payload)?.target;
  if (!target?.inputClientId) return false;
  return inbox.settleIfDelivered(row, { sessionId: target.sessionId, clientId: target.inputClientId }, assertAuthorized, readReceipt);
}

export async function recoverUnstartedHookInput(inbox: TaskInboxIngress, row: InboxIngressRecord, owner: string,
  assertAuthorized: () => void): Promise<InboxIngressRecord | undefined> {
  if (row.phase !== 'claimed') return;
  const input = readHookInput(row.payload);
  if (!input?.reservation || input.reservation.owner === owner || input.reservation.sealed) return;
  const { reservation: _reservation, ...pending } = input;
  const payload = JSON.stringify(pending);
  if (await inbox.requeueClaim(row, payload, assertAuthorized)) return { ...row, phase: 'pending', payload };
}
