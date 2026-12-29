import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { handleSshAccessRequest } from '../../../../desktop/src/main/remote-ssh/sshDirectoryActionsCore.js';
import { SshAccessTargetError } from '../../../../desktop/src/main/ssh-access/sshAccessTargetCore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { SSH_ACCESS_IPC_CHANNEL, type SshAccessLocalRequest } from '../../../../desktop/src/shared/sshAccess.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SshDeviceAuthority } from './credentialsSshBridge.js';
import type { SessionRequestPorts, SessionRequestScope } from './helpAskRuntime.js';

interface AccessPorts extends SessionRequestPorts {
  device(): Pick<SshDeviceAuthority, 'accessTarget'> | null;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original SSH access authority unavailable');
}

interface Journal {
  pending: Map<string, AbortSignal>;
  revision: number;
  running: number;
}

const journals = new WeakMap<object, Journal>();

function journalFor(target: object) {
  let journal = journals.get(target);
  if (!journal) {
    journal = { pending: new Map(), revision: 0, running: 0 };
    journals.set(target, journal);
  }
  return journal;
}

export function createSshAccessOwner(ports: AccessPorts) {
  return (channel: string, ctx: HostIpcHandlerContext, scope: SessionRequestScope) => {
    if (channel !== SSH_ACCESS_IPC_CHANNEL) return null;
    const device = ports.device();
    const target = device?.accessTarget;
    if (!device || !target) throwIpcError('UNSUPPORTED_CAPABILITY', 'SSH access target is not registered');
    const registration = scope.registration;
    const { assertCallerAuthorized } = ctx;
    const { connection, document, owner: { dataOwnerId, ownerGeneration } } = registration;
    const lifetime = getHostDocumentLifetime(ctx);
    const signal = AbortSignal.any([lifetime, ctx.signal, scope.signal, registration.signal]);
    const db = getCurrentDbClientSnapshot();
    const lease = ports.admission();
    const generation = ports.holdGeneration();
    const profile = getUserDataDir();
    if (!lease || !db || !dataOwnerId || db.userId !== dataOwnerId || !ctx.registerReplyCheck ||
        !assertCallerAuthorized || !ctx.onReplyFinished || !connection || !document) unavailable();

    let finished = false;
    let completed = false;
    const current = () => {
      const now = getActiveDataOwnerPushStamp();
      if (finished || signal.aborted || ctx.caller !== 'local' || getDeviceLinkInvokeContext() ||
          ctx.callerDocument !== document || getHostDocumentLifetime(ctx) !== lifetime ||
          scope.registration !== registration || registration.connection !== connection ||
          registration.document !== document || registration.owner.dataOwnerId !== dataOwnerId ||
          registration.owner.ownerGeneration !== ownerGeneration || isAppSessionBoundaryPending() ||
          now.dataOwnerId !== dataOwnerId || now.ownerGeneration !== ownerGeneration ||
          ctx.owner.dataOwnerId !== dataOwnerId || ctx.owner.ownerGeneration !== ownerGeneration ||
          getUserDataDir() !== profile || realpathSync.native(profile) !== lease.profile ||
          getCurrentDbClientSnapshot() !== db || ports.admission() !== lease ||
          ports.device() !== device || device.accessTarget !== target) unavailable();
      assertCallerAuthorized();
      scope.assertCurrent();
    };
    const strict = () => {
      current();
      scope.assertBeforeCommit();
      lease.assertCurrent();
      if (generation !== ports.holdGeneration()) unavailable();
    };
    const deliver = () => {
      if (!completed || typeof lease.assertDeliveryCurrent !== 'function') return strict();
      current();
      lease.assertDeliveryCurrent();
    };
    strict();
    const journal = journalFor(target);
    let readRevision: number | undefined;
    let validated = false;
    ctx.registerReplyCheck(() => {
      try { deliver(); validated = true; } catch { validated = false; }
      return validated;
    });
    ctx.onReplyFinished(() => {
      finished = true;
      if (validated && completed && readRevision === journal.revision) {
        for (const [digest, origin] of journal.pending) {
          if (origin === registration.signal || origin.aborted) journal.pending.delete(digest);
        }
      }
    });
    let used = false;
    return async (raw: unknown) => {
      if (used) unavailable();
      used = true;
      let settled = false;
      const write = () => {
        if (settled) unavailable();
        strict();
      };
      async function mutate<T>(action: SshAccessLocalRequest, run: () => Promise<T>) {
        write();
        const digest = createHash('sha256').update(JSON.stringify(action)).digest('hex');
        if (journal.pending.has(digest) || journal.pending.size >= 256)
          throw new SshAccessTargetError('SSH_ACCESS_UNAVAILABLE', 'Read SSH access state before repeating an action');
        journal.pending.set(digest, registration.signal);
        journal.revision++;
        journal.running++;
        try { return await run(); }
        finally { journal.running--; }
      }
      try {
        const result = await handleSshAccessRequest({
          ...target,
          readLocal() {
            write();
            if (!journal.running) readRevision = journal.revision;
            return target.readLocal(write);
          },
          setEnabled: enabled => mutate({ operation: 'set-enabled', enabled }, () => target.setEnabled(enabled, write, write)),
          addManualKey: (publicKey, label) => mutate({ operation: 'add-key', publicKey, label },
            () => target.addManualKey(publicKey, label, write, write)),
          removeManualKey: fingerprint => mutate({ operation: 'remove-key', fingerprint },
            () => target.removeManualKey(fingerprint, write, write)),
          removeDevice: deviceId => mutate({ operation: 'remove-device', deviceId },
            () => target.removeDevice(deviceId, write, write)),
          endAllSessions: () => mutate({ operation: 'end-sessions' }, () => target.endAllSessions(write)),
        }, raw, current, write);
        completed = true;
        deliver();
        return result;
      } finally {
        settled = true;
      }
    };
  };
}
