import { randomUUID } from 'node:crypto';
import type { IpcMainInvokeEvent } from 'electron';
import { parseSetupSnapshot } from '@cindy/device-link';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { SetupMigrationPlan } from '../../shared/setupMigration.js';
import type { SetupCheck } from './setupExecutionCore.js';
import type { SetupMigrationService } from './service.js';
import type { SetupActionScope } from './setupMigrationActionsCore.js';

type Window = {
  capture(sender: IpcMainInvokeEvent['sender']): SetupActionScope;
  owner(): string | null;
  service: Pick<SetupMigrationService, 'buildPreview' | 'looksNew' | 'legacyMigrated'>;
};
type Request = Record<string, unknown>;
const requests = new Map<string, (op: Request, signal: AbortSignal) => Promise<unknown>>();
let windowServices: Window | undefined;

export function installSetupWindow(input: Window) {
  windowServices = input;
}

function expired(): never {
  throw createIpcError('SETUP_PLAN_EXPIRED', 'Original migration window required');
}

export function answerSetupWindow(op: Request, signal: AbortSignal) {
  signal.throwIfAborted();
  if (typeof op.ticket !== 'string') expired();
  return (requests.get(op.ticket) ?? expired())(op, signal);
}

export async function invokeSetupWindow(event: IpcMainInvokeEvent, document: { id: string; signal: AbortSignal },
  channel: string, args: readonly unknown[], call: (intent: unknown) => Promise<unknown>) {
  const native = windowServices ?? expired();
  const owner = native.owner() ?? expired();
  const { sender, senderFrame: frame } = event;
  const caller = native.capture(sender);
  const verify = () => {
    if (windowServices !== native || owner !== native.owner() || document.signal.aborted || sender.isDestroyed() ||
        !frame || frame.parent || frame.detached || frame.isDestroyed() || sender.mainFrame !== frame) expired();
  };
  const scope = { ...caller, assertCurrent() { verify(); caller.assertCurrent(); },
    assertDelivery() { verify(); caller.assertCurrent(); } };
  scope.assertCurrent();
  const guide = channel === 'setup-migration:first-run-guide';
  const deviceId = args[0];
  if (guide ? args.length > 1 : channel !== 'setup-migration:preview' || args.length > 2 ||
      typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 200)
    throw createIpcError('INVALID_PARAMS', 'Invalid migration request');
  const options = args[guide ? 0 : 1] as Request | undefined;
  const ticket = randomUUID();
  let opened = false;
  let used = false;
  const proof = randomUUID();
  let delivered = false;
  let plan: SetupMigrationPlan | undefined;
  const authorize = async (planId: string): Promise<SetupCheck> => {
    scope.assertCurrent();
    if (!delivered || !plan || plan.planId !== planId) expired();
    delivered = false;
    const receipt = await call({ consume: planId, deviceId });
    scope.assertCurrent();
    if ((receipt as Request)?.planId !== planId) expired();
    return async (finish, phase) => {
      scope.assertCurrent();
      const challenge = randomUUID();
      let verified = false;
      let committed = false;
      requests.set(challenge, async (op, signal) => {
        signal.throwIfAborted();
        scope.assertCurrent();
        if (op.document !== document.id || op.channel !== channel || op.deviceId !== deviceId) expired();
        if (op.action === 'open' && !verified) {
          verified = true;
          return { verifyPlan: planId, proof, finish: phase === 'item' ? 'item' : !!finish };
        }
        if (!verified || !finish || committed || op.action !== 'settle' || op.proof !== proof ||
            op.planId !== planId) expired();
        finish();
        committed = true;
        return { planId };
      });
      try {
        const answer = await call({ ticket: challenge, deviceId });
        scope.assertCurrent();
        if (!verified || committed !== !!finish || (answer as Request)?.planId !== planId) expired();
      } finally {
        requests.delete(challenge);
      }
    };
  };
  requests.set(ticket, async (op, signal) => {
    scope.assertCurrent();
    if (op.document !== document.id || op.channel !== channel || op.deviceId !== (guide ? undefined : deviceId)) expired();
    if (op.action === 'open' && !opened) {
      opened = true;
      return { legacyMigrated: guide && native.service.legacyMigrated() };
    }
    if (!opened || used) expired();
    used = true;
    if (guide && op.action === 'inspect') {
      const looksNew = await native.service.looksNew();
      signal.throwIfAborted();
      scope.assertCurrent();
      return { looksNew };
    }
    if (guide || op.action !== 'plan' || typeof deviceId !== 'string' || typeof op.name !== 'string') expired();
    plan = await native.service.buildPreview({ deviceId, name: op.name }, parseSetupSnapshot(op.snapshot),
      owner, sender.id, scope, authorize);
    signal.throwIfAborted();
    scope.assertCurrent();
    return { planId: plan.planId, proof };
  });
  try {
    const reply = await call(guide
      ? { ticket, recheck: options?.recheck === true, pendingOnly: options?.pendingOnly === true }
      : { ticket, deviceId });
    if (!opened) expired();
    if (guide) {
      scope.assertDelivery();
      return reply;
    }
    scope.assertCurrent();
    if (!plan || (reply as Request)?.planId !== plan.planId) expired();
    delivered = true;
    return plan;
  } finally {
    requests.delete(ticket);
  }
}
