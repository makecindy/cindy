import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface DocumentRegistration {
  readonly connection: symbol;
  readonly document: string;
  readonly owner: HostIpcOwnerStamp;
  readonly signal: AbortSignal;
}

export interface RequestDocumentScope {
  readonly registration: DocumentRegistration;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export function createRequestDocumentRegistry() {
  const requests = new WeakMap<HostIpcHandlerContext, DocumentRegistration>();
  const captured = new WeakSet<HostIpcHandlerContext>();
  return {
    bindAuthenticatedRequest(context: HostIpcHandlerContext, registration: DocumentRegistration) {
      if (requests.has(context)) throw new Error('Request already bound');
      requests.set(context, registration);
    },
    capture(context: HostIpcHandlerContext, readOwner: () => HostIpcOwnerStamp | null,
      lease: { assertCurrent(): void } | null): RequestDocumentScope | null {
      const registration = requests.get(context);
      if (captured.has(context) || !lease || !registration || !context.callerDocument || context.caller !== 'local' ||
          !context.assertCallerAuthorized || !context.registerReplyCheck ||
          !context.onReplyFinished || registration.document !== context.callerDocument) return null;
      const { dataOwnerId, ownerGeneration } = registration.owner;
      const finished = new AbortController();
      const signal = AbortSignal.any([context.signal, registration.signal, finished.signal]);
      const check = () => {
        const owner = readOwner();
        if (signal.aborted || !dataOwnerId || owner?.dataOwnerId !== dataOwnerId ||
            owner.ownerGeneration !== ownerGeneration || context.owner.dataOwnerId !== dataOwnerId ||
            context.owner.ownerGeneration !== ownerGeneration) {
          throwIpcError('PRECONDITION_FAILED', 'Request document retired');
        }
        context.assertCallerAuthorized!();
        lease.assertCurrent();
      };
      const valid = () => { try { check(); return true; } catch { return false; } };
      if (!valid()) return null;
      captured.add(context);
      context.registerReplyCheck(valid);
      context.onReplyFinished(() => finished.abort());
      return { registration, signal, assertCurrent: check };
    },
  };
}
