import { realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { syncHostProviderModelMemory } from '../remote-draft-preferences.js';

export interface ProviderAuthority {
  authority: HostTaskWriteAdmissionDeps;
  captureDocument(caller: HostIpcHandlerContext): { identity: object; assertCurrent(): void } | null;
  admission(): (AdmissionLease & { readonly assertDeliveryCurrent?: () => void }) | null;
}

export function captureProviderDocument(ports: ProviderAuthority, caller: HostIpcHandlerContext, assertOpen?: () => void) {
  const original = ports.captureDocument(caller);
  const lease = ports.admission();
  const { signal, assertCallerAuthorized } = caller;
  const owner = { ...caller.owner };
  const document = caller.callerDocument;
  if (!original || !lease || !owner.dataOwnerId || !document || !assertCallerAuthorized)
    throwIpcError('PERMISSION_DENIED', 'Authorized provider document required');
  const write = captureHostTaskWriteAdmission(ports.authority, { owner, signal });
  const current = () => {
    assertOpen?.();
    signal.throwIfAborted();
    assertCallerAuthorized();
    original.assertCurrent();
    assertHostTaskOwner(ports.authority, owner);
    if (ports.admission() !== lease || lease.profile !== realpathSync.native(getUserDataDir()))
      throwIpcError('PRECONDITION_FAILED', 'Provider profile changed');
  };
  const reply = () => {
    current();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  const admit = () => { current(); lease.assertCurrent(); write(); };
  admit();
  caller.registerReplyCheck?.(() => { try { reply(); return true; } catch { return false; } });
  return { document, identity: original.identity, lease, scope: { dataOwnerId: owner.dataOwnerId, generation: owner.ownerGeneration }, admit, reply };
}

export function createProviderDraftMemory(ports: ProviderAuthority & {
  publish(channel: typeof MAKER_PUSH.NEW_MAKER_DRAFT_CHANGED, defaults: Parameters<Parameters<typeof syncHostProviderModelMemory>[3]>[0]): void;
}) {
  return (caller: HostIpcHandlerContext, snapshot: unknown): Promise<void> => {
    const doc = captureProviderDocument(ports, caller);
    return syncHostProviderModelMemory(snapshot, doc.admit, doc.reply, defaults => {
      ports.publish(MAKER_PUSH.NEW_MAKER_DRAFT_CHANGED, defaults);
      doc.reply();
    });
  };
}
