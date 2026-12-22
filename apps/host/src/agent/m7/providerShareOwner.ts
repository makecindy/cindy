import type { ProviderShareReceived } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { receivedProviderCatalogs, setReceivedShareNote, type CatalogInvoke }
  from '../../../../desktop/src/main/device-link/providerShareCommandsCore.js';
import { providerShareReceivedNotes } from '../../../../desktop/src/main/device-link/providerShareMemberNotes.js';
import { captureProviderManagementScope } from '../../../../desktop/src/main/provider-group/managementScope.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isDataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import { createIpcError, isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureSessionControlLease, type SessionControlAdmission } from '../session-control-admission.js';

type DeliveryLease = NonNullable<ReturnType<SessionControlAdmission['current']>> & { readonly assertDeliveryCurrent?: () => void };

export interface ProviderShareGuestReads {
  list(): readonly ProviderShareReceived[];
  accessEpoch(shareId: string): number;
  state(): 'unavailable' | 'confirmed';
}

export interface ProviderShareOwnerSources {
  readonly sessionControl: SessionControlAdmission | undefined;
  readonly holdGeneration: () => number;
  readonly readOwner: () => HostIpcOwnerStamp | null;
  readonly authRealm: () => string;
  readonly guest?: ProviderShareGuestReads;
  readonly invokeShare?: CatalogInvoke | null;
  readonly notesChanged?: (owner: HostIpcOwnerStamp) => void;
}

export type ProviderShareCaller = Pick<HostIpcHandlerContext,
  'owner' | 'signal' | 'registerReplyCheck' | 'assertCallerAuthorized' | 'callerDocument'>;

interface Scope {
  readonly check: () => void;
  readonly deliverable: () => void;
}

function admitted<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (isIpcError(error)) throw error;
    return throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
  }
}

function deliveryLease(admission: SessionControlAdmission | undefined, lease: DeliveryLease | null | undefined): () => void {
  return () => {
    if (!admission || !lease || lease.profile !== admission.profile || lease !== admission.current()) {
      throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
    }
    (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
  };
}

function asReplyCheck(check: () => void): () => boolean {
  return () => {
    try {
      check();
      return true;
    } catch {
      return false;
    }
  };
}

function captureScope(sources: ProviderShareOwnerSources, caller: ProviderShareCaller): Scope {
  caller.signal.throwIfAborted();
  caller.assertCallerAuthorized?.();
  const owner = caller.owner;
  const assertOwner = () => {
    const current = sources.readOwner();
    if (!current || !matchesHostIpcOwnerStamp(owner, current)) throwIpcError('OWNER_CHANGED', 'Active account changed');
  };
  assertOwner();
  const management = captureProviderManagementScope(() => activeOwnerScopeKey() + ':' + sources.authRealm());
  const lease: DeliveryLease | null | undefined = sources.sessionControl?.current();
  const writable = admitted(() => captureSessionControlLease(sources.sessionControl, lease));
  const delivery = deliveryLease(sources.sessionControl, lease);
  const generation = sources.holdGeneration();
  const deliverable = () => {
    caller.signal.throwIfAborted();
    caller.assertCallerAuthorized?.();
    assertOwner();
    management();
    admitted(delivery);
  };
  const check = () => {
    deliverable();
    admitted(writable);
    if (sources.holdGeneration() !== generation) {
      throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed while the request was waiting');
    }
  };
  caller.registerReplyCheck?.(asReplyCheck(deliverable));
  return { check, deliverable };
}

function failure(error: unknown): never {
  if (isIpcError(error)) throw error;
  throw createIpcError('INTERNAL', 'Provider share operation failed');
}

function shareId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 128) throwIpcError('INVALID_PARAMS', 'shareId is required');
  return value.trim();
}

async function receivedCatalogs(current: ProviderShareOwnerSources, args: readonly unknown[], ctx: ProviderShareCaller) {
  const tunnel = getDeviceLinkInvokeContext();
  if (tunnel?.sharedTask) throwIpcError('PERMISSION_DENIED', 'Not available to shared tasks');
  if (!tunnel && !ctx.callerDocument) throwIpcError('PERMISSION_DENIED', 'Provider share document is unavailable');
  const scope = captureScope(current, ctx);
  const guest = current.guest;
  if (!guest) return { ready: false, shares: [] };
  let settled = false;
  const assertOwner = () => (settled ? scope.deliverable : scope.check)();
  try {
    const shares = guest.list();
    const listed = await receivedProviderCatalogs([...args], {
      running: true, ready: guest.state() === 'confirmed', shares, invoke: current.invokeShare ?? null,
      registerReplyCheck: check => ctx.registerReplyCheck?.(asReplyCheck(check)),
      assertOwner, epoch: id => guest.accessEpoch(id), find: id => guest.list().find(share => share.shareId === id),
    });
    scope.check();
    settled = true;
    return listed;
  } catch (error) {
    scope.deliverable();
    return failure(error);
  }
}

async function setReceivedNote(current: ProviderShareOwnerSources, args: readonly unknown[], ctx: ProviderShareCaller) {
  if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Received notes are local only');
  if (!ctx.callerDocument) throwIpcError('PERMISSION_DENIED', 'Provider share document is unavailable');
  const [stamp, id, raw] = args;
  if (!isDataOwnerPushStamp(stamp) || !stamp.dataOwnerId) throwIpcError('INVALID_PARAMS', 'Missing note owner');
  if (!matchesHostIpcOwnerStamp(stamp, ctx.owner)) throwIpcError('PRECONDITION_FAILED', 'The account changed');
  const scope = captureScope(current, ctx);
  const target = shareId(id);
  let committed = false;
  const guard = () => (committed ? scope.deliverable : scope.check)();
  const write = async (noteId: string, note: string) => {
    let writer: 'entry' | 'locked' | 'committed' = 'entry';
    const pending = providerShareReceivedNotes.set(noteId, note, () => {
      if (writer === 'committed') return scope.deliverable();
      scope.check();
      if (writer === 'locked') writer = 'committed';
    });
    writer = 'locked';
    await pending;
    committed = true;
  };
  const owner = { dataOwnerId: ctx.owner.dataOwnerId, ownerGeneration: ctx.owner.ownerGeneration };
  try {
    await setReceivedShareNote(target, raw, guard, write, () => current.notesChanged?.(owner));
  } catch (error) {
    if (!committed) scope.deliverable();
    return failure(error);
  }
}

export function bindProviderShareOwner(sources: () => ProviderShareOwnerSources) {
  return {
    'maker:provider-share:received-catalogs': (args: readonly unknown[], ctx: ProviderShareCaller) =>
      receivedCatalogs(sources(), args, ctx),
    'provider-share:set-received-note': (args: readonly unknown[], ctx: ProviderShareCaller) =>
      setReceivedNote(sources(), args, ctx),
  };
}
