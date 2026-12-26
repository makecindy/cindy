import {
  matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  resolvePluginWindowReply, type WindowReplyTarget,
} from '../../../../desktop/src/main/cindy-brain/pluginWindowRepliesCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';

type Channel = Parameters<typeof resolvePluginWindowReply>[0];
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };

interface ReplyWindow {
  readonly callerDocument: string;
  readonly owner: HostIpcOwnerStamp;
  readonly target: WindowReplyTarget;
  assertCurrent(): void;
}

interface ReplySources {
  profileDir: string;
  lease(): Lease | null;
  readOwnerStamp(): HostIpcOwnerStamp;
  isOwnerBoundaryPending(): boolean;
  profileHoldGeneration(): number;
  isHeldForDesktop(): boolean;
  windowForDocument(document: string): ReplyWindow | null;
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original plugin reply is no longer current');
}

export function createPluginWindowReplySource(sources: ReplySources) {
  return async (caller: HostIpcHandlerContext, channel: Channel, raw: unknown) => {
    const { callerDocument, signal, assertCallerAuthorized } = caller;
    if (channel !== 'ghosts:form:resolve' && channel !== 'ghosts:model-picker:resolve' &&
        channel !== 'forge-oidc-install:resolve-confirm') throwIpcError('INVALID_PARAMS', 'Unknown plugin reply');
    if (caller.caller !== 'local' || !callerDocument || !assertCallerAuthorized)
      throwIpcError('PERMISSION_DENIED', 'An authenticated plugin window is required');
    const owner = { ...caller.owner };
    const hold = sources.profileHoldGeneration();
    const lease = sources.lease() ?? expired();
    const checkCaller = () => {
      signal.throwIfAborted();
      assertCallerAuthorized();
      if (caller.callerDocument !== callerDocument || !owner.dataOwnerId ||
          !matchesHostIpcOwnerStamp(owner, caller.owner) || sources.isOwnerBoundaryPending() ||
          !matchesHostIpcOwnerStamp(owner, sources.readOwnerStamp())) expired();
      if (sources.lease() !== lease) expired();
    };
    checkCaller();
    const assertLease = captureDomainAdmission(sources.profileDir, lease);
    const original = sources.windowForDocument(callerDocument) ?? expired();
    const checkDocument = () => {
      checkCaller();
      if (original.callerDocument !== callerDocument || !matchesHostIpcOwnerStamp(original.owner, owner) ||
          sources.windowForDocument(callerDocument) !== original) expired();
      original.assertCurrent();
    };
    const admit = () => {
      checkDocument();
      assertLease();
      if (sources.isHeldForDesktop() || sources.profileHoldGeneration() !== hold) expired();
    };
    const deliver = () => {
      checkDocument();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    caller.registerReplyCheck?.(() => {
      try { deliver(); return true; } catch { return false; }
    });
    const result = await resolvePluginWindowReply(channel, raw, original.target, admit);
    deliver();
    return result;
  };
}
