import { randomUUID } from 'node:crypto';
import type { BrowserWindow, IpcMain } from 'electron';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { parseSessionModelPreference, type SessionPreferenceAck, type SessionPreferenceReceipt } from '../../shared/sessionModelPreference.js';
import { admitBillingMainWindowFrame } from '../billing/admission.js';
import type { PreferenceWindowOperation } from '../maker-ipc/sessionModelPreferenceCore.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_PUSH, MAKER_SEND } from '../maker-ipc/channels.js';

export function createSessionPreferenceWindow(ipc: IpcMain, getWindow: () => BrowserWindow | null,
  owner: () => DataOwnerPushStamp | null) {
  let sequence = 0;
  const admit = admitBillingMainWindowFrame(getWindow);
  let acknowledge: ((receipt: SessionPreferenceReceipt, result: SessionPreferenceAck) => void) | undefined;
  ipc.on(MAKER_SEND.SYNC_SESSION_MODEL_PREF, (event, receipt: SessionPreferenceReceipt, result: SessionPreferenceAck) => {
    if (!acknowledge || !receipt) return;
    try { admit(event); } catch { return; }
    acknowledge(receipt, result);
  });

  function prepare(op: Extract<PreferenceWindowOperation, { pref: unknown }>) {
    const pref = parseSessionModelPreference(op.pref);
    if (!pref) throwIpcError('INVALID_PARAMS', 'Invalid session model preference');
    const window = getWindow();
    if (!window || !isTrustedAppRendererWindow(window)) throwIpcError('PRECONDITION_FAILED', 'Preference window unavailable');
    const frame = window.webContents.mainFrame;
    const receipt = { owner: op.owner, sequence: ++sequence, ticket: randomUUID(), expiresAt: Date.now() + 5_000 };
    return { receipt, async send(phase: 'prepare' | 'apply', signal: AbortSignal) {
      const check = () => {
        if (getWindow() !== window || !isTrustedAppRendererWindow(window) || window.webContents.mainFrame !== frame
          || !matchesHostIpcOwnerStamp(owner(), op.owner)) throwIpcError('OWNER_CHANGED', 'Preference window changed');
      };
      check();
      signal.throwIfAborted();
      const remaining = receipt.expiresAt - Date.now();
      if (remaining <= 0) throwIpcError('PRECONDITION_FAILED', 'Preference request expired');
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
      const answer = Promise.withResolvers<boolean>();
      const cancel = () => answer.reject(deadline.reason);
      acknowledge = (ack, result) => {
        if (ack.ticket !== receipt.ticket || ack.sequence !== receipt.sequence || !matchesHostIpcOwnerStamp(ack.owner, op.owner)) return;
        if (result === 'failed') answer.resolve(false);
        else if (result === (phase === 'prepare' ? 'ready' : 'saved')) answer.resolve(true);
      };
      deadline.addEventListener('abort', cancel, { once: true });
      try {
        frame.send(MAKER_PUSH.SESSION_PREF_APPLY, { ...pref, receipt, phase });
        if (!await answer.promise) throwIpcError('PRECONDITION_FAILED', 'Preference window rejected the write');
        check();
        return receipt.ticket;
      } finally {
        acknowledge = undefined;
        deadline.removeEventListener('abort', cancel);
      }
    } };
  }

  let pending: ReturnType<typeof prepare> | undefined;
  return async (op: PreferenceWindowOperation, signal: AbortSignal) => {
    if (acknowledge || !op.owner?.dataOwnerId || !matchesHostIpcOwnerStamp(owner(), op.owner))
      throwIpcError('PRECONDITION_FAILED', 'Preference window unavailable');
    if (op.method === 'preference.prepareSessionModel') {
      pending = undefined;
      const next = prepare(op);
      const ticket = await next.send('prepare', signal);
      pending = next;
      return ticket;
    }
    const previous = pending;
    if (!previous || op.ticket !== previous.receipt.ticket || !matchesHostIpcOwnerStamp(previous.receipt.owner, op.owner))
      throwIpcError('PRECONDITION_FAILED', 'Preference request expired');
    pending = undefined;
    return previous.send('apply', signal);
  };
}
