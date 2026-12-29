import { realpathSync } from 'node:fs';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createRegionalOwnership, type RegionalEvidence, type RegionalReceipt } from '../../../../desktop/src/main/im/regionalOwnershipCore.js';
import type { admitHostProfile } from '../handover-admission.js';

type Admission = Awaited<ReturnType<typeof admitHostProfile>>['admission'];
interface RegionalHostPorts {
  admission(): Admission;
  realm(): string;
  instance(): string;
  holdGeneration(): number;
  evidence: RegionalEvidence;
  captureConnection(context: HostIpcHandlerContext): {
    peerInstance: string; connectionId: string; signal: AbortSignal; assertCurrent(): void;
  } | null;
}

function retired(): never { throw new Error('[PRECONDITION_FAILED] Regional IM Host or caller retired'); }

export function createImRegionalHandover(ports: RegionalHostPorts) {
  const db = getCurrentDbClientSnapshot(), owner = getActiveDataOwnerPushStamp();
  const lease = ports.admission(), realm = ports.realm(), instance = ports.instance();
  if (!lease || !db || !owner.dataOwnerId || db.userId !== owner.dataOwnerId) retired();
  const profile = lease.profile, hold = ports.holdGeneration();
  function same() {
    const now = getActiveDataOwnerPushStamp();
    if (isAppSessionBoundaryPending() || now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration ||
      getCurrentDbClientSnapshot() !== db || ports.admission() !== lease || ports.realm() !== realm || ports.instance() !== instance ||
      realpathSync.native(getUserDataDir()) !== profile) retired();
  }
  same();
  const ownership = createRegionalOwnership('host', { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration,
    realm, profile, instance }, {
    assertCurrent() { same(); lease.assertCurrent(); if (ports.holdGeneration() !== hold) retired(); },
    assertDeliveryCurrent() { same(); lease.assertDeliveryCurrent(); },
  }, ports.evidence);
  return {
    releaseRetired: ownership.releaseRetired,
    retireCleanly(previous?: Readonly<RegionalReceipt>) {
      if (ports.admission() !== lease || ports.realm() !== realm || ports.instance() !== instance
        || realpathSync.native(getUserDataDir()) !== profile) {
        ownership.releaseRetired();
        return null;
      }
      try {
        lease.assertDeliveryCurrent();
      } catch {
        ownership.releaseRetired();
        return null;
      }
      return ownership.retireCleanly(previous);
    },
    forRequest(ctx: HostIpcHandlerContext) {
      if (ctx.caller !== 'local' || ctx.nativeHostInstance !== instance || !ctx.assertCallerAuthorized ||
        !ctx.registerReplyCheck || ctx.owner.dataOwnerId !== owner.dataOwnerId || ctx.owner.ownerGeneration !== owner.ownerGeneration) retired();
      const connection = ports.captureConnection(ctx);
      if (!connection) retired();
      const authorized = ctx.assertCallerAuthorized;
      const checkConnection = () => { connection.signal.throwIfAborted(); connection.assertCurrent(); };
      const check = () => {
        same(); ctx.signal.throwIfAborted(); checkConnection();
        authorized();
      };
      check();
      ctx.registerReplyCheck(() => {
        try { check(); lease.assertDeliveryCurrent(); return true; } catch { return false; }
      });
      const control = { peerInstance: connection.peerInstance, connectionId: connection.connectionId,
        assertCurrent: check, assertDeliveryCurrent: check, assertConnectionCurrent: checkConnection };
      return {
        query: (id: string) => ownership.query(control, id),
        recover: (id: string, epoch: number) => ownership.recover(control, id, epoch),
        take: (id: string, epoch: number) => ownership.take(control, id, epoch),
        active: (id: string, epoch: number) => ownership.active(control, id, epoch),
        prepare: (id: string, epoch: number) => ownership.prepare(control, id, epoch),
        drained: (id: string, epoch: number) => ownership.drained(control, id, epoch),
        abort: (id: string, epoch: number) => ownership.abort(control, id, epoch),
      };
    },
  };
}
