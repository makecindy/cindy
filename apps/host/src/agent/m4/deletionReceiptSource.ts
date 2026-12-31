import { lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  AuthApiError, CindyAuthClient, type AccountDeletionReceiptRecord, type AuthClientOptions, type AuthRegion,
} from '@cindy/auth-client';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  captureLifecycleDocument, lifecycleFailureCode, type AccountLifecycleDocument,
} from '../../../../desktop/src/main/accountLifecycleMutationCore.js';
import { queryLifecycleDeletionStatus, readLifecycleDeletionReceipt } from '../../../../desktop/src/main/accountLifecycleReadCore.js';
import { ACCOUNT_DELETION_RECEIPT_KEY as key } from '../../../../desktop/src/main/authCredentialKeys.js';
import { AUTH_ACCOUNT_VAULT_LOCK_FILE } from '../../../../desktop/src/main/authRefreshCommit.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import type { DesktopAccountDeletionStatusResult } from '../../../../desktop/src/shared/authIpc.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { createCredentialStore } from '../../credentials/store.mjs';

type Store = Awaited<ReturnType<typeof createCredentialStore>>;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };

interface ReceiptPorts {
  profileDir: string;
  store: Pick<Store, 'read' | 'revision' | 'decrypt' | 'remove'>;
  legacyRealm: AuthRegion;
  currentLease(): Lease | null;
  profileHoldGeneration(): number;
  assertWritable(): void;
  owner(): { id: string | null; passportId: string | null; realm: AuthRegion; epoch: number };
  document(caller: HostIpcHandlerContext): (AccountLifecycleDocument & { connection: object }) | null;
  clientOptions(realm: AuthRegion): AuthClientOptions | Promise<AuthClientOptions>;
}

function reject(): never {
  throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Account deletion context changed');
}

function capture(ports: ReceiptPorts, caller: HostIpcHandlerContext) {
  const { signal, callerDocument, nativeHostInstance } = caller;
  if (caller.caller !== 'local' || !callerDocument || !nativeHostInstance || signal.aborted ||
      !caller.assertCallerAuthorized || !caller.registerReplyCheck) reject();
  caller.assertCallerAuthorized();
  const doc = ports.document(caller);
  if (!doc?.connection) reject();
  const { connection, generation, signal: documentSignal } = doc;
  const checkDocument = captureLifecycleDocument(doc);
  const owner = { ...ports.owner() };
  if (owner.id === null ? owner.passportId !== null : !owner.id) reject();
  if (!Number.isSafeInteger(owner.epoch) || owner.epoch < 0) reject();
  const identity = owner.passportId || owner.id;
  const lease = ports.currentLease();
  if (!lease) reject();
  const admitted = captureDomainAdmission(ports.profileDir, lease);
  const profile = lease.profile;
  const hold = ports.profileHoldGeneration();
  if (!Number.isSafeInteger(hold) || hold < 0) reject();
  const delivery = () => {
    caller.assertCallerAuthorized!();
    checkDocument();
    const live = ports.document(caller);
    const now = ports.owner();
    if (signal.aborted || documentSignal.aborted || caller.callerDocument !== callerDocument ||
        caller.nativeHostInstance !== nativeHostInstance || live?.connection !== connection ||
        live.generation !== generation || live.signal !== documentSignal || live.currentGeneration() !== generation ||
        caller.owner.dataOwnerId !== owner.id || caller.owner.ownerGeneration !== owner.epoch ||
        now.id !== owner.id || now.epoch !== owner.epoch || now.passportId !== owner.passportId || now.realm !== owner.realm ||
        ports.currentLease() !== lease || lease.profile !== profile || realpathSync.native(ports.profileDir) !== profile) reject();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  const write = () => {
    delivery();
    admitted();
    ports.assertWritable();
    if (ports.profileHoldGeneration() !== hold) reject();
  };
  write();
  caller.registerReplyCheck(() => {
    try { delivery(); return true; } catch { return false; }
  });
  return { identity, realm: owner.realm, profile, delivery, write, signal: AbortSignal.any([signal, documentSignal]) };
}

function revision(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) reject();
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function receiptVault(profile: string, { store, legacyRealm }: ReceiptPorts) {
  const directory = join(profile, 'safe-storage');
  const primary = join(directory, key + '.enc');
  const backup = primary + '.bak';
  function versions() {
    const dir = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (dir && !dir.isDirectory()) reject();
    const original = revision(primary);
    const previous = revision(backup);
    const expected = original ?? (previous ? `bak:${previous}` : null);
    if (expected !== store.revision(key)) reject();
    return { original, previous };
  }
  function verify(expected: ReturnType<typeof versions>) {
    const live = versions();
    if (live.original !== expected.original || live.previous !== expected.previous) reject();
  }
  function read() {
    const files = versions();
    const record = readLifecycleDeletionReceipt(() => {
      try {
        if (files.original) return store.read(key);
        return files.previous ? store.decrypt(readFileSync(backup, 'utf8')) : null;
      } catch { return null; }
    }, legacyRealm);
    verify(files);
    return { files, record };
  }
  function clear(expected: ReturnType<typeof read>, write: () => void) {
    const { files, record } = read();
    if (!record || !expected.record || !sameReceipt(record, expected.record) ||
        files.original !== expected.files.original || files.previous !== expected.files.previous) return;
    if (files.previous) {
      write();
      verify(files);
      unlinkSync(backup);
    }
    if (files.original) store.remove(key, () => {
      write();
      verify({ original: files.original, previous: null });
    });
  }
  return { read, clear, verify };
}

function sameReceipt(a: AccountDeletionReceiptRecord, b: AccountDeletionReceiptRecord) {
  return a.version === b.version && a.realm === b.realm && a.receiptToken === b.receiptToken &&
    (a.version === 1 || (b.version === 2 && a.authIdentity === b.authIdentity));
}

export function createDeletionReceiptSource(ports: ReceiptPorts) {
  return {
    async 'auth:account-deletion:get-status'(caller: HostIpcHandlerContext): Promise<DesktopAccountDeletionStatusResult> {
      const scope = capture(ports, caller);
      const vault = receiptVault(scope.profile, ports);
      let result: DesktopAccountDeletionStatusResult;
      try {
        const { files, record } = vault.read();
        const value = await queryLifecycleDeletionStatus({
          readReceipt: () => record,
          identity: scope.identity,
          realm: scope.realm,
          isCurrent() { scope.delivery(); vault.verify(files); return true; },
          async query(receipt) {
            scope.write();
            const options = await ports.clientOptions(receipt.realm);
            if (options.region !== receipt.realm) reject();
            const client = new CindyAuthClient({
              ...options,
              fetch(url, init) {
                const signal = init?.signal ? AbortSignal.any([scope.signal, init.signal]) : scope.signal;
                scope.write();
                vault.verify(files);
                return options.fetch(url, { ...init, signal });
              },
            });
            return client.getAccountDeletionStatus(receipt.receiptToken);
          },
        });
        result = { success: true, value };
      } catch (error) {
        result = { success: false, code: lifecycleFailureCode(error) };
      }
      scope.delivery();
      return result;
    },

    async 'auth:account-deletion:clear-receipt'(caller: HostIpcHandlerContext): Promise<void> {
      const scope = capture(ports, caller);
      const vault = receiptVault(scope.profile, ports);
      const expected = vault.read();
      const { record } = expected;
      if (record && (scope.identity === null || (record.version === 2 &&
          record.realm === scope.realm && record.authIdentity === scope.identity))) {
        await withCrossProcessLock(join(scope.profile, AUTH_ACCOUNT_VAULT_LOCK_FILE), {
          label: 'auth-account-vault', waitMs: 5000, beforeAttempt: scope.write,
        }, async lock => {
          if (!lock.held) throw new Error('Account vault busy');
          scope.write();
          vault.clear(expected, scope.write);
        }, scope.signal);
      }
      scope.delivery();
    },
  };
}
