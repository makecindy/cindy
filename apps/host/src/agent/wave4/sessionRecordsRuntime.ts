import { AsyncLocalStorage } from 'node:async_hooks';
import { COMPOSER_DRAFT_LIST_CHANNEL, COMPOSER_DRAFT_MUTATE_CHANNEL } from '@cindy/device-link';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { captureDirectory } from '../../../../desktop/src/main/cindy-files/localFileActionsCore.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { bindComposerDraftsSingleWriter } from '../../assembly/composer-drafts-stage5.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { drainHostComposerDrafts, getHostProtectedDraftMediaUrlsSync } from '../composer-drafts.js';

export interface LocalRuntimePorts {
  profile: string;
  admission(): (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  captureDocument: ReturnType<typeof createRequestDocumentRegistry>['capture'];
  profileHoldGeneration(): number;
  assertWritable(): void;
}

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original account, document or profile writer is unavailable');
}

export function captureLocalRuntime(ports: LocalRuntimePorts) {
  const root = captureDirectory(ports.profile);
  const profile = root.physical;
  const lease = ports.admission() ?? expired();
  const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
  const owner = dataOwnerId || expired();
  const db = getCurrentDbClientSnapshot() ?? expired();
  const directory = ownerScopedUserDataPath();
  const pinned = captureDirectory(directory);
  let retired = false;
  function deliver() {
    const stamp = getActiveDataOwnerPushStamp();
    if (retired || isAppSessionBoundaryPending() || stamp.dataOwnerId !== owner || stamp.ownerGeneration !== ownerGeneration ||
        db !== getCurrentDbClientSnapshot() || db.userId !== owner || ports.admission() !== lease || lease.profile !== profile ||
        getUserDataDir() !== ports.profile || ownerScopedUserDataPath() !== directory ||
        pinned.physical !== ownerScopedPath(profile, owner)) expired();
    root.check();
    pinned.check();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  }
  deliver();

  function request(context: HostIpcHandlerContext, checkInstance?: () => void) {
    const generation = ports.profileHoldGeneration();
    const document = context.callerDocument;
    const recipient = () => {
      deliver();
      if (!document || context.callerDocument !== document) expired();
      checkInstance?.();
    };
    const scope = ports.captureDocument(context, getActiveDataOwnerPushStamp, { assertCurrent: recipient }) ?? expired();
    const check = () => {
      scope.assertCurrent();
      lease.assertCurrent();
      ports.assertWritable();
      if (ports.profileHoldGeneration() !== generation) expired();
    };
    return {
      registration: scope.registration, generation,
      assertCurrent: check, assertDelivery: scope.assertCurrent,
      async run<T>(operation: () => T | Promise<T>): Promise<T> {
        check();
        const result = await operation();
        scope.assertCurrent();
        return result;
      },
    };
  }
  return { profile, owner, ownerGeneration, request, deliver, retire() { retired = true; } };
}

export function createSessionRecordsRuntime(ports: LocalRuntimePorts) {
  const account = captureLocalRuntime(ports);
  const writer = new AsyncLocalStorage<() => void>();
  let draining: Promise<void> | undefined;
  const drafts = bindComposerDraftsSingleWriter({
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => ports.profileHoldGeneration(),
    assertWritable() { (writer.getStore() ?? expired())(); },
  }, account.profile);
  return {
    async list(context: HostIpcHandlerContext) {
      const scope = account.request(context);
      return scope.run(() => drafts[COMPOSER_DRAFT_LIST_CHANNEL]([], context));
    },
    async mutate(context: HostIpcHandlerContext, mutation: unknown) {
      const scope = account.request(context);
      return scope.run(() => writer.run(scope.assertCurrent, () =>
        drafts[COMPOSER_DRAFT_MUTATE_CHANNEL]([mutation], context)));
    },
    protectedMediaUrls() {
      account.deliver();
      return getHostProtectedDraftMediaUrlsSync(account.owner);
    },
    retire() {
      account.retire();
      return draining ??= drainHostComposerDrafts();
    },
  };
}
