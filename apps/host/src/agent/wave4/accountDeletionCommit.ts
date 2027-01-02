import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { accountVaultKey, parseAccountDeletionReceiptRecord, parseAuthSessionRecord } from '@cindy/auth-client';
import { commitVolatileAppSession, getActiveAppSession, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { readAuthAccountVaultFromStore } from '../../../../desktop/src/main/authAccountVaultCore.js';
import {
  ACCOUNT_DELETION_RECEIPT_KEY, AUTH_ACCOUNT_VAULT_KEY, AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
  AUTH_SESSION_KEY, LEGACY_ACCOUNT_REFRESH_TOKEN_KEY, LEGACY_REFRESH_TOKEN_KEY, LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
} from '../../../../desktop/src/main/authCredentialKeys.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { parseDesktopAccountDeletionConfirmInput } from '../../../../desktop/src/shared/authIpc.js';
import { hostAccountVaultLock } from '../../auth/refresh.mjs';
import { clearUnreadableLoginBackups } from '../../auth/unreadable-login-recovery.ts';
import type { createCredentialStore } from '../../credentials/store.mjs';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { beginDeletionWrite } from './accountDeletionFlightCore.js';
import { createAccountRuntime, type AccountRuntimePorts } from './accountRuntime.js';

type Account = Parameters<NonNullable<AccountRuntimePorts['commitSignedOut']>>[0];
type Store = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'read' | 'write' | 'remove' | 'decrypt' | 'revision'>
  & Partial<Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'pruneRawBackups'>>;
type Request = HostIpcHandlerContext;
type Check = () => void;
type Receipt = { activate(request: Request): Check };
type Retirement = {
  drain(check: Check): Promise<void>;
  detach(): undefined;
  restore(): undefined;
};
type Inputs = Omit<AccountRuntimePorts, 'store' | 'commitSignedOut'> & {
  store: Store;
  suspend(account: Account): Retirement;
};

const removed = [LEGACY_RESOURCE_REFRESH_TOKEN_KEY, LEGACY_ACCOUNT_REFRESH_TOKEN_KEY, LEGACY_REFRESH_TOKEN_KEY, AUTH_SESSION_KEY];
const keys = [AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, AUTH_ACCOUNT_VAULT_KEY, ...removed];

function reject(): never {
  throwIpcError('PRECONDITION_FAILED', 'Account deletion context unavailable');
}

function same(a: ReturnType<Inputs['owner']>, b: Account) {
  return a.id === b.id && a.realm === b.realm && a.passportId === b.passportId && a.epoch === b.epoch;
}

function capture(ports: Inputs, request: Request, retired: AbortSignal) {
  const { callerDocument, nativeHostInstance, signal, assertCallerAuthorized, onReplyFinished } = request;
  const { store, profileDir } = ports;
  const lease = ports.admission() ?? reject();
  const doc = ports.registeredDocument(request) ?? reject();
  const { connection, signal: lifetime } = doc;
  const { id, passportId, realm, epoch } = ports.owner();
  if (!id || !passportId || !Number.isSafeInteger(epoch + 1) || epoch < 0 || !callerDocument ||
      !nativeHostInstance || !connection || !onReplyFinished || !assertCallerAuthorized || !request.registerReplyCheck) reject();
  const account = Object.freeze({ id, passportId, realm, epoch });
  const generation = ports.profileHoldGeneration();
  if (!Number.isSafeInteger(generation) || generation < 0) reject();
  const finished = new AbortController();
  request.onReplyFinished!(() => finished.abort());

  function original() {
    const session = getActiveAppSession();
    return session.mode === 'cloud' && session.dataOwnerId === id && session.generation === epoch && same(ports.owner(), account);
  }
  function profile() {
    if (ports.admission() !== lease || ports.store !== store || ports.profileDir !== profileDir ||
        realpathSync.native(profileDir) !== lease.profile || isAppSessionBoundaryPending()) reject();
  }
  function document() {
    if (retired.aborted || finished.signal.aborted || signal.aborted || lifetime.aborted || request.signal !== signal ||
        request.caller !== 'local' || request.nativeHostInstance !== nativeHostInstance ||
        ports.nativeInstance !== nativeHostInstance || request.callerDocument !== callerDocument ||
        !request.assertCallerAuthorized || request.assertCallerAuthorized !== assertCallerAuthorized || request.owner.dataOwnerId !== id ||
        request.owner.ownerGeneration !== epoch || ports.registeredDocument(request) !== doc ||
        doc.connection !== connection || doc.signal !== lifetime || doc.document !== callerDocument ||
        doc.owner.dataOwnerId !== id || doc.owner.ownerGeneration !== epoch) reject();
    request.assertCallerAuthorized();
  }
  function writer() {
    profile();
    ports.assertWritable();
    lease.assertCurrent();
    if (!original()) reject();
  }
  function write() {
    document();
    writer();
    if (ports.profileHoldGeneration() !== generation) reject();
  }
  function delivery() {
    document();
    profile();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
    const next = ports.owner();
    const session = getActiveAppSession();
    if (next.realm !== realm || next.id !== null || next.passportId !== null || next.epoch !== epoch + 1 ||
        session.mode !== 'signed-out' || session.dataOwnerId !== null || session.generation !== next.epoch) reject();
  }
  write();
  return { account, original, writer, write, delivery };
}

function settlement(ports: Inputs, request: Request, scope: ReturnType<typeof capture>) {
  const { account, write } = scope;
  const { store } = ports;
  const profile = ports.profileDir;
  const previous = new Map<string, string | null>();
  const staged = new Map<string, string | null>();
  const attempted = new Set<string>();
  const key = accountVaultKey(account.realm, account.id);
  let retirement: Retirement | undefined;
  let committed = false;
  let closed = false;
  let receipt: Receipt | undefined;

  function preflight() {
    write();
    const vault = readAuthAccountVaultFromStore(store);
    const resource = vault.resources[key];
    const session = parseAuthSessionRecord(store.read(AUTH_SESSION_KEY));
    const saved = parseAccountDeletionReceiptRecord(store.read(ACCOUNT_DELETION_RECEIPT_KEY));
    if (!session || session.realm !== account.realm || vault.activeAccountKey !== key ||
        resource?.realm !== account.realm || resource.metadata.membershipId !== account.id ||
        resource.metadata.passportId !== account.passportId || resource.refreshToken !== session.refreshToken ||
        saved?.version !== 2 || saved.realm !== account.realm || saved.authIdentity !== account.passportId) reject();
    for (const name of [...keys, ACCOUNT_DELETION_RECEIPT_KEY]) previous.set(name, store.read(name));
    write();
  }

  function unchanged() {
    write();
    for (const [name, value] of previous) if (store.read(name) !== value) reject();
    write();
  }

  function persist(name: string, value: string | null, check: Check) {
    check();
    if (value === null) store.remove(name, check);
    else store.write(name, value, check);
    if (store.read(name) !== value) reject();
  }

  function compensate() {
    if (committed || !attempted.size) return;
    scope.writer();
    for (const [name, value] of previous) {
      const actual = store.read(name);
      if (actual !== value && (!attempted.has(name) || actual !== staged.get(name))) reject();
    }
    for (const name of [...attempted].reverse()) {
      const value = previous.get(name)!;
      if (store.read(name) !== value) persist(name, value, scope.writer);
      attempted.delete(name);
    }
  }

  function commit(current: Account): Receipt {
    if (closed || !retirement || !same(current, account) || staged.size !== keys.length ||
        removed.some(name => staged.get(name) !== null)) reject();
    closed = true;
    unchanged();
    const next = readAuthAccountVaultFromStore({ read: name => staged.get(name) ?? null });
    if (next.activeAccountKey !== null || next.resources[key] || !next.loggedOutAccountKeys?.includes(key)) reject();
    try {
      for (const name of keys) {
        attempted.add(name);
        persist(name, staged.get(name)!, write);
      }
      write();
      if (retirement.detach() !== undefined) reject();
      write();
      const session = commitVolatileAppSession('signed-out', null, true);
      committed = true;
      if (session.generation !== account.epoch + 1 || session.mode !== 'signed-out') reject();
    } catch (error) {
      if (scope.original()) compensate();
      throw error;
    }
    clearUnreadableLoginBackups(store);
    let used = false;
    receipt = Object.freeze({
      activate(target: Request) {
        if (used || target !== request) reject();
        used = true;
        scope.delivery();
        return scope.delivery;
      },
    });
    return receipt;
  }

  return {
    preflight, commit,
    async prepare() {
      write();
      retirement = ports.suspend(account);
      await retirement.drain(write);
      unchanged();
    },
    stage(name: string, value: string | null) {
      if (!retirement || closed || !keys.includes(name)) reject();
      write();
      staged.set(name, value);
    },
    receipt() { return receipt; },
    async finish() {
      closed = true;
      if (!committed && attempted.size) {
        scope.writer();
        await hostAccountVaultLock(profile)(async () => compensate());
      }
      if (!committed && retirement && scope.original()) {
        if (retirement.restore() !== undefined) reject();
      }
      previous.clear();
      staged.clear();
    },
  };
}

export function createAccountDeletionCommit(ports: Inputs) {
  const { store } = ports;
  const profile = realpathSync.native(ports.profileDir);
  const local = new AsyncLocalStorage<ReturnType<typeof settlement>>();
  const used = new WeakSet<Request>();
  let recovery: { tx: ReturnType<typeof settlement>; release(): void } | undefined;
  const retired = new AbortController();
  const commitSignedOut = (account: Account) => (local.getStore() ?? reject()).commit(account);
  const runtime = createAccountRuntime({
    ...ports, commitSignedOut,
    store: {
      read: name => store.read(name), decrypt: value => store.decrypt(value), revision: name => store.revision(name),
      write(name, value) {
        if (name === ACCOUNT_DELETION_RECEIPT_KEY && !local.getStore()) return store.write(name, value);
        (local.getStore() ?? reject()).stage(name, value);
      },
      remove(name) { (local.getStore() ?? reject()).stage(name, null); },
    },
  });

  return {
    async requestChallenge(request: Request) {
      if (retired.signal.aborted || used.has(request) || ports.store !== store ||
          realpathSync.native(ports.profileDir) !== profile) reject();
      const release = beginDeletionWrite(profile);
      used.add(request);
      try { return await runtime.invoke('auth:account-deletion:request-challenge', [], request); }
      finally { release(); }
    },
    async confirm(request: Request, input: unknown) {
      if (retired.signal.aborted || used.has(request) || realpathSync.native(ports.profileDir) !== profile ||
          ports.store !== store) reject();
      const release = beginDeletionWrite(profile);
      used.add(request);
      let tx: ReturnType<typeof settlement> | undefined;
      try {
        const scope = capture(ports, request, retired.signal);
        const confirmation = parseDesktopAccountDeletionConfirmInput(input) ?? reject();
        const operation = settlement(ports, request, scope);
        tx = operation;
        await hostAccountVaultLock(profile)(async () => operation.preflight());
        await tx.prepare();
        const result = await local.run(tx, () => runtime.invoke('auth:account-deletion:confirm', [confirmation], request));
        const receipt = tx.receipt();
        if (result && typeof result === 'object' && 'success' in result && result.success === true) {
          if (!receipt) reject();
          scope.delivery();
        }
        return { result, receipt };
      } finally {
        if (tx) {
          try { await tx.finish(); }
          catch (error) { recovery = { tx, release }; throw error; }
        }
        release();
      }
    },
    async recover() {
      const { tx, release } = recovery ?? reject();
      recovery = undefined;
      try { await tx.finish(); }
      catch (error) { recovery = { tx, release }; throw error; }
      release();
    },
    close() { retired.abort(); runtime.close(); },
  };
}
