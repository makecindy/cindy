import { maintenanceTargetKey, type MaintenanceGeneration, type createMaintenanceEvidenceStore } from './maintenance-exit-proof.js';
import { randomUUID } from 'node:crypto';
import { createMaintenanceRestartCoordinator, type MaintenanceTarget } from './maintenance-restart.js';

type Coordinator = ReturnType<typeof createMaintenanceRestartCoordinator>;
type Attempt = NonNullable<ReturnType<Coordinator['prepareOnClick']>>;
type Check = Parameters<Attempt['acceptStop']>[1];

export interface MaintenanceControlView {
  target: MaintenanceTarget;
  check: Check;
  exitedRegistrar?: MaintenanceTarget['receipt']['registrar'];
}

export interface MaintenanceControlPorts {
  store: ReturnType<typeof createMaintenanceEvidenceStore>;
  withVerifiedReceipt<T>(receiptId: string, act: (
    stamp: MaintenanceGeneration, readCurrent: (pending?: boolean) => MaintenanceControlView,
    isPendingLive?: () => Promise<boolean>,
  ) => Promise<T>): Promise<T>;
  stopThisInstance(): void;
}

export function createFixedMaintenanceControl(ports: MaintenanceControlPorts, now = () => performance.now()) {
  const coordinator = createMaintenanceRestartCoordinator();
  let current: { ticket: string; expiresAt: number; targetKey: string; attempt: Attempt } | undefined;
  return async (
    body: unknown, pinnedInstance: string, response: { destroyed: boolean; once(event: 'close' | 'finish', cb: () => void): unknown }, currentOwner: () => boolean, replyAccepted: (onCommitted: () => void) => void,
    commitIfDrained: (accept: () => boolean) => boolean = accept => accept(),
  ) => {
    if (!body || typeof body !== 'object' || !('receiptId' in body) || typeof body.receiptId !== 'string'
      || !('action' in body)) return null;
    const receiptId = body.receiptId;
    if (!/^[0-9a-f-]{36}$/i.test(receiptId)) return null;
    return ports.withVerifiedReceipt(receiptId, async (stamp, readCurrent, isPendingLive) => {
      const before = readCurrent();
      if (before.target.receipt.receiptId !== receiptId || before.target.host.instanceId !== pinnedInstance) return null;
      const beforeKey = maintenanceTargetKey(before.target);
      await ports.store.requirePending(stamp, before.target);
      const view = readCurrent(isPendingLive && await isPendingLive());
      if (beforeKey !== maintenanceTargetKey(view.target)) return null;
      if (!currentOwner() || response.destroyed || view.target.host.instanceId !== pinnedInstance
        || view.target.receipt.receiptId !== receiptId || !view.check.writableControl) return null;
      if (current?.attempt.phase === 'draining' && now() >= current.expiresAt) current.attempt.defer();
      if (body.action === 'prepare') {
        const attempt = coordinator.prepareOnClick(view.target, view.check.phase, view.exitedRegistrar);
        if (!attempt) return null;
        if (current?.attempt !== attempt) current = { ticket: randomUUID(), expiresAt: now() + 15_000, targetKey: maintenanceTargetKey(view.target), attempt };
        return { status: 200, body: { ticket: current.ticket } };
      }
      if (!current || current.targetKey !== maintenanceTargetKey(view.target) || !('ticket' in body) || body.ticket !== current.ticket) return null;
      if (body.action === 'status') return { status: 200, body: { phase: current.attempt.phase } };
      if (body.action === 'cancel') {
        if (!current.attempt.defer()) return null;
        return { status: 200, body: { deferred: true } };
      }
      if (body.action !== 'commit') return null;
      const { attempt } = current;
      if (!commitIfDrained(() => attempt.acceptStop(view.target, view.check))) {
        attempt.defer();
        return null;
      }
      let consumed = false;
      const stop = () => {
        if (consumed) return;
        consumed = true;
        ports.stopThisInstance();
      };
      replyAccepted(() => {
        response.once('finish', stop);
        response.once('close', stop);
      });
      return { status: 202, body: { accepted: true } };
    });
  };
}
