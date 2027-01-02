import { randomUUID } from 'node:crypto';
import { parseHookMessage, type HookMessage } from '@cindy/slack-hook-protocol';
import { TaskInboxTransitionError, type InboxDeliveryReader, type InboxIngressRecord, type TaskInboxIngress } from '../localDb/taskInboxIngress.js';

type DispatchFrame = Extract<HookMessage, { type: 'task.dispatch' }>;
interface StoredHookInput {
  version: 1;
  frame: DispatchFrame;
  target?: { sessionId: string; isNew: boolean; inputClientId?: string };
  reservation?: { owner: string; token: string; sealed: boolean };
}

export interface HookInboxTicket {
  readonly phase: InboxIngressRecord['phase'];
  readonly expectedTarget?: StoredHookInput['target'];
  readonly inputClientId?: string;
  assertCurrent?(): void;
  sealClaim?(): Promise<boolean>;
  requeueUnstarted?(): Promise<boolean>;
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
  let sealedByTicket = false;
  return {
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
      const updated = await inbox.updatePayload(row, payload, assertAuthorized);
      if (updated) { row = { ...row, payload }; target = nextTarget; }
      return updated;
    },
    async claim() {
      const nextReservation = owner ? { owner, token: randomUUID(), sealed: false } : undefined;
      const payload = nextReservation && input ? JSON.stringify({ ...input, target, reservation: nextReservation }) : row.payload;
      let claimed: boolean;
      try {
        claimed = await inbox.claim(row, assertAuthorized, payload, target?.inputClientId ? { sessionId: target.sessionId, clientId: target.inputClientId } : undefined);
      } catch (error) {
        if (error instanceof TaskInboxTransitionError && error.committed) {
          row = { ...row, phase: 'claimed', payload };
          const { reservation: _reservation, ...pending } = input ?? {};
          const pendingPayload = input
            ? JSON.stringify({ ...pending, ...(target ? { target } : {}) })
            : row.payload;
          if (await inbox.requeueClaim(row, pendingPayload).catch(() => false)) {
            row = { ...row, phase: 'pending', payload: pendingPayload };
            reservation = undefined;
            sealedByTicket = false;
          } else if (nextReservation) {
            reservation = nextReservation;
          }
        }
        throw error;
      }
      if (claimed) { row = { ...row, phase: 'claimed', payload }; reservation = nextReservation; sealedByTicket = false; }
      return claimed;
    },
    async sealClaim() {
      if (!reservation || !input) return false;
      if (sealedByTicket) { assertAuthorized(); return true; }
      const nextReservation = { ...reservation, sealed: true };
      const payload = JSON.stringify({ ...input, target, reservation: nextReservation });
      let sealed: boolean;
      try {
        sealed = await inbox.updateClaim(row, payload, assertAuthorized);
      } catch (error) {
        if (error instanceof TaskInboxTransitionError && error.committed) {
          row = { ...row, payload };
          const { reservation: _reservation, ...pending } = input;
          const pendingPayload = JSON.stringify({ ...pending, ...(target ? { target } : {}) });
          if (await inbox.requeueClaim(row, pendingPayload).catch(() => false)) {
            row = { ...row, phase: 'pending', payload: pendingPayload };
          }
        }
        throw error;
      }
      if (sealed) { row = { ...row, payload }; reservation = nextReservation; sealedByTicket = true; }
      return sealed;
    },
    async requeueUnstarted() {
      if (!reservation || reservation.sealed || !input) return false;
      const { reservation: _reservation, ...pending } = input;
      const payload = JSON.stringify({ ...pending, ...(target ? { target } : {}) });
      const requeued = await inbox.requeueClaim(row, payload);
      if (requeued) { row = { ...row, phase: 'pending', payload }; reservation = undefined; }
      return requeued;
    },
    settle: () => inbox.settleRecord(row),
  };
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
