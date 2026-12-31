import { AsyncLocalStorage } from 'node:async_hooks';
import {
  accountVaultKey, AuthApiError, CindyAuthClient, encodeQrLoginUrl, parseAccountDeletionReceiptRecord,
  parseAuthSessionRecord, passportVaultKey, serializeAccountDeletionReceiptRecord,
  type AccountDeletionStatus, type AuthClientOptions, type AuthRegion, type ContactChangeTarget,
} from '@cindy/auth-client';
import {
  assertLifecycleWriteCurrent, captureLifecycleDocument, createLifecycleQrDecisions, lifecycleFailureCode,
  type AccountContactChangeDeps, type AccountLifecycleDocument, type ContactChangeSession,
} from '../../../../desktop/src/main/accountLifecycleMutationCore.js';
import {
  readAuthAccountVaultFromStore, replacePassportSessionInVault, writeAuthAccountVaultToStore, type AuthVaultStore,
} from '../../../../desktop/src/main/authAccountVaultCore.js';
import { removeLoggedOutVaultAccount } from '../../../../desktop/src/main/authAccountLogoutPolicy.js';
import {
  ACCOUNT_DELETION_RECEIPT_KEY, AUTH_SESSION_KEY, LEGACY_ACCOUNT_REFRESH_TOKEN_KEY,
  LEGACY_REFRESH_TOKEN_KEY, LEGACY_RESOURCE_REFRESH_TOKEN_KEY,
} from '../../../../desktop/src/main/authCredentialKeys.js';
import { parseDesktopQrHandoffId } from '../../../../desktop/src/shared/authIpc.js';
import { bindAccountLifecycleDocument } from '../../assembly/account-lifecycle-stage5.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { clearUnreadableLoginBackups, type RecoverableAuthStore } from '../../auth/unreadable-login-recovery.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';

type Owner = { id: string | null; epoch: number; realm: AuthRegion; passportId: string | null };
type Account = ContactChangeSession & { id: string };
type Document = AccountLifecycleDocument & { connection: object };
type Check = () => void;
type Bound = ReturnType<typeof bindAccountLifecycleDocument>;
const channels = [
  'auth:contact-change:get-availability', 'auth:contact-change:request-current-code',
  'auth:contact-change:verify-current-code', 'auth:contact-change:request-new-code',
  'auth:contact-change:confirm', 'auth:contact-change:cancel',
  'auth:qr-handoff:create', 'auth:qr-handoff:state', 'auth:qr-handoff:decide',
  'auth:account-deletion:request-challenge', 'auth:account-deletion:confirm',
] as const satisfies readonly (keyof Bound)[];
type Channel = typeof channels[number];

export interface LifecycleFlowPorts {
  profileDir: string;
  owner(): Owner;
  document(request: HostIpcHandlerContext): Document | null;
  admission(): DomainAdmissionLease | null;
  profileHoldGeneration(): number;
  assertWritable(): void;
  clientOptions(realm: AuthRegion): AuthClientOptions;
  qrBaseUrl(realm: AuthRegion): string;
  deviceName(): string;
  accessToken(account: Account): string;
  reloadProfile(account: Account, check: Check): Promise<void>;
  store: AuthVaultStore & Partial<Pick<RecoverableAuthStore, 'pruneRawBackups'>>;
  withVaultLock<T>(operation: () => Promise<T>): Promise<T>;
  commitSignOut(account: Account, clearCredentials: Check): void;
  consumeRestoredNotice(): boolean;
  logWarn(message: string): void;
}

function reject(code = 'AUTH_FLOW_SUPERSEDED'): never {
  throw new AuthApiError(code, 409, 'Account operation unavailable');
}

function current(check: Check) {
  try { check(); return true; } catch { return false; }
}

function ambiguous(error: unknown) {
  return error instanceof AuthApiError && ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'INVALID_RESPONSE'].includes(error.code);
}

function refused(error: unknown) {
  return error instanceof AuthApiError && !ambiguous(error) && error.statusCode >= 400 && error.statusCode < 500;
}

function sameAccount(a: Owner, b: Account) {
  return a.id === b.id && a.epoch === b.epoch && a.realm === b.realm && a.passportId === b.passportId;
}

function targetKey(target: ContactChangeTarget) {
  return target.type === 'phone' ? target.phone : target.email;
}

interface Operation {
  write(): void;
  deliver(signedOut?: boolean): void;
  signal: AbortSignal;
  contactGeneration: number;
  signedOut: boolean;
  profile: string;
}

const operations = new AsyncLocalStorage<Operation>();
function operation() {
  return operations.getStore() ?? reject();
}

function deliver() { operation().deliver(); }

function guardedStore(store: AuthVaultStore): AuthVaultStore {
  return {
    read: key => store.read(key),
    write(key, value) { assertLifecycleWriteCurrent(); store.write(key, value); },
    remove(key) { assertLifecycleWriteCurrent(); store.remove(key); },
  };
}

function activeVault(store: AuthVaultStore, account: Account) {
  const vault = readAuthAccountVaultFromStore(store);
  const key = accountVaultKey(account.realm, account.id);
  const resource = vault.resources[key];
  const session = parseAuthSessionRecord(store.read(AUTH_SESSION_KEY));
  if (vault.activeAccountKey !== key || resource?.metadata.membershipId !== account.id ||
      resource.metadata.passportId !== account.passportId || resource.realm !== account.realm ||
      session?.realm !== account.realm || session.refreshToken !== resource.refreshToken) reject();
  return vault;
}

function createDocumentFlows(ports: LifecycleFlowPorts, doc: Document, account: Account, reserved: Set<string>) {
  const { realm, passportId, epoch } = account;
  const store = guardedStore(ports.store);
  let contactGeneration = 0;
  let target: string | undefined;
  let challenge: {
    id: string; receipt: string; dispatched: boolean; cancelled?: boolean; confirmed?: AccountDeletionStatus;
  } | undefined;
  const decide = createLifecycleQrDecisions(deliver);
  const submitted = new Map<string, boolean>();

  function client(region: AuthRegion = realm) {
    const options = ports.clientOptions(region);
    if (options.region !== region) reject();
    return new CindyAuthClient({
      ...options,
      fetch(url, init) {
        const request = operation();
        const signals = [request.signal, doc.signal];
        if (init?.signal) signals.push(init.signal);
        const signal = AbortSignal.any(signals);
        assertLifecycleWriteCurrent();
        signal.throwIfAborted();
        return options.fetch(url, { ...init, signal });
      },
    });
  }

  function rotationClient() {
    const options = ports.clientOptions(realm);
    if (options.region !== realm) reject();
    return new CindyAuthClient({
      ...options,
      fetch(url, init) {
        assertLifecycleWriteCurrent();
        operation().signal.throwIfAborted();
        doc.signal.throwIfAborted();
        const timeout = AbortSignal.timeout(20_000);
        return options.fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
      },
    });
  }

  function token() {
    assertLifecycleWriteCurrent();
    return ports.accessToken(account) || reject('UNAUTHENTICATED');
  }

  function checkContact() {
    deliver();
    if (operation().contactGeneration !== contactGeneration) reject();
  }

  const contact: AccountContactChangeDeps = {
    getSession: () => ({ realm, passportId, epoch }),
    isSessionCurrent: session => session.realm === realm && session.passportId === passportId &&
      session.epoch === epoch && current(checkContact),
    async issueAccountToken() {
      return ports.withVaultLock(async () => {
        checkContact();
        assertLifecycleWriteCurrent();
        const key = passportVaultKey(realm, passportId);
        const passport = activeVault(store, account).passports[key];
        if (!passport || passport.realm !== realm || passport.passportId !== passportId) reject('ACCOUNT_REAUTH_REQUIRED');
        const previous = passport.accountRefreshToken;
        const pair = await rotationClient().refreshAccount(previous);
        const vault = readAuthAccountVaultFromStore(ports.store);
        if (replacePassportSessionInVault(vault, {
          realm, passportId, expectedAccountRefreshToken: previous, accountRefreshToken: pair.accountRefreshToken,
        }) !== 'stored') reject();
        writeAuthAccountVaultToStore(ports.store, vault);
        assertLifecycleWriteCurrent();
        activeVault(store, account);
        checkContact();
        return pair.accountToken;
      });
    },
    createClient(region) {
      if (region !== realm) reject();
      const auth = client();
      return {
        getAccountContacts: key => auth.getAccountContacts(key),
        requestCurrentContactChangeCode(key, id) {
          target = undefined;
          return auth.requestCurrentContactChangeCode(key, id);
        },
        verifyCurrentContactChange: (key, id, code) => auth.verifyCurrentContactChange(key, id, code),
        async requestNewContactChangeCode(key, ticket, destination) {
          assertLifecycleWriteCurrent();
          target = targetKey(destination);
          try {
            await auth.requestNewContactChangeCode(key, ticket, destination);
          } catch (error) {
            target = undefined;
            throw error;
          }
          checkContact();
        },
        async confirmContactChange(key, ticket, destination, code) {
          if (target !== targetKey(destination)) reject('INVALID_PARAMS');
          const result = await auth.confirmContactChange(key, ticket, destination, code);
          checkContact();
          target = undefined;
          return result;
        },
      };
    },
    runProtected: async (_session, run) => {
      checkContact();
      assertLifecycleWriteCurrent();
      return run();
    },
    async reloadProfile() {
      assertLifecycleWriteCurrent();
      await ports.reloadProfile(account, assertLifecycleWriteCurrent);
    },
    now: Date.now,
    logWarn: message => ports.logWarn(message),
  };

  function receiptFor(id: string) {
    const saved = parseAccountDeletionReceiptRecord(store.read(ACCOUNT_DELETION_RECEIPT_KEY));
    if (!challenge || challenge.id !== id || saved?.version !== 2 || saved.realm !== realm ||
        saved.authIdentity !== passportId || saved.receiptToken !== challenge.receipt) reject('ACCOUNT_DELETION_RECEIPT_MISSING');
    return challenge;
  }

  function release(item: { receipt: string; dispatched: boolean }) {
    item.dispatched = false;
    reserved.delete(item.receipt);
  }

  function reservedReceipt() {
    const saved = parseAccountDeletionReceiptRecord(store.read(ACCOUNT_DELETION_RECEIPT_KEY));
    return saved && reserved.has(saved.receiptToken) ? saved : undefined;
  }

  async function confirm(input: { challengeId: string; code: string }) {
    const item = receiptFor(input.challengeId);
    if (item.confirmed) return item.confirmed;
    if (item.cancelled) reject();
    const auth = client();
    let result: AccountDeletionStatus | undefined;
    if (!item.dispatched) {
      const access = token();
      assertLifecycleWriteCurrent();
      item.dispatched = true;
      reserved.add(item.receipt);
      try {
        result = await auth.confirmAccountDeletion(access, { ...input, acknowledged: true, receiptToken: item.receipt });
      } catch (error) {
        if (!ambiguous(error)) {
          if (refused(error)) release(item);
          throw error;
        }
      }
    }
    if (!result) {
      assertLifecycleWriteCurrent();
      result = await auth.getAccountDeletionStatus(item.receipt);
    }
    if (result.status === 'cancelled') {
      release(item);
      item.cancelled = true;
    }
    deliver();
    if (item.cancelled || receiptFor(input.challengeId) !== item) reject();
    item.confirmed = result;
    reserved.delete(item.receipt);
    return result;
  }

  async function clearLocalSession() {
    const item = challenge;
    if (!item?.confirmed) return false;
    return ports.withVaultLock(async () => {
      assertLifecycleWriteCurrent();
      if (receiptFor(item.id) !== item) reject();
      let cleared = false;
      try {
        ports.commitSignOut(account, () => {
          assertLifecycleWriteCurrent();
          if (cleared || receiptFor(item.id) !== item) reject();
          const vault = activeVault(store, account);
          removeLoggedOutVaultAccount(vault, { accountKey: accountVaultKey(realm, account.id), realm, passportId });
          vault.signedOutAt = Date.now();
          writeAuthAccountVaultToStore(store, vault);
          for (const key of [LEGACY_RESOURCE_REFRESH_TOKEN_KEY, LEGACY_ACCOUNT_REFRESH_TOKEN_KEY,
            LEGACY_REFRESH_TOKEN_KEY, AUTH_SESSION_KEY]) store.remove(key);
          cleared = true;
        });
      } catch (error) {
        if (!cleared || !current(() => operation().deliver(true))) throw error;
      }
      if (!cleared) return false;
      clearUnreadableLoginBackups(ports.store);
      operation().deliver(true);
      return true;
    });
  }

  async function state(id: string) {
    return client().qrHandoffState(token(), id, { signal: operation().signal });
  }

  const bound = bindAccountLifecycleDocument({
    profileDir: ports.profileDir,
    currentLease: () => ({ profile: operation().profile, assertCurrent: operation().write }),
    assertDelivery(signedOut) {
      const request = operation();
      request.deliver(signedOut);
      request.signedOut = signedOut;
    },
    owner: () => ports.owner(),
    document: () => doc,
    contact,
    qr: {
      async create() {
        try {
          const result = await client().createQrHandoff(token());
          if (result.region !== realm || !parseDesktopQrHandoffId(result.handoffId)) reject();
          const payload = encodeQrLoginUrl(ports.qrBaseUrl(realm), {
            kind: 'handoff', region: realm, id: result.handoffId, scanToken: result.scanToken,
            deviceName: ports.deviceName().trim().slice(0, 64), platform: process.platform,
          });
          return { success: true, handoffId: result.handoffId, payload, expiresAt: result.expiresAt };
        } catch (error) { return { success: false, code: lifecycleFailureCode(error) }; }
      },
      async state(id) {
        try { return { success: true, ...await state(id) }; }
        catch (error) {
          return { success: false, code: lifecycleFailureCode(error),
            ...(error instanceof AuthApiError && error.retryAt !== undefined ? { retryAt: error.retryAt } : {}) };
        }
      },
      async decide(id, approve) {
        try {
          if (submitted.has(id) && submitted.get(id) !== approve) reject('INVALID_PARAMS');
          await decide(epoch, id, approve, async () => {
            if (submitted.has(id)) {
              if ((await state(id)).status !== (approve ? 'approved' : 'denied')) reject('INVALID_RESPONSE');
              return;
            }
            const auth = client();
            const access = token();
            assertLifecycleWriteCurrent();
            submitted.set(id, approve);
            try {
              await auth.decideQrHandoff(access, id, approve);
            } catch (error) {
              if (refused(error)) submitted.delete(id);
              throw error;
            }
          }, () => state(id), () => current(deliver));
          return { success: true };
        } catch (error) { return { success: false, code: lifecycleFailureCode(error) }; }
      },
    },
    deletion: {
      async requestChallenge() {
        const held = reservedReceipt();
        if (held) {
          const observed = await client(held.realm).getAccountDeletionStatus(held.receiptToken).catch(() => null);
          if (observed?.status !== 'cancelled') reject('ACCOUNT_DELETION_PENDING');
          reserved.delete(held.receiptToken);
        }
        const issued = await client().requestAccountDeletionChallenge(token());
        return ports.withVaultLock(async () => {
          assertLifecycleWriteCurrent();
          if (reservedReceipt()) reject('ACCOUNT_DELETION_PENDING');
          activeVault(store, account);
          store.write(ACCOUNT_DELETION_RECEIPT_KEY, serializeAccountDeletionReceiptRecord(realm, issued.receiptToken, passportId));
          challenge = { id: issued.challengeId, receipt: issued.receiptToken, dispatched: false };
          const { challengeId, channel, maskedTarget, expiresAt } = issued;
          return { challengeId, channel, maskedTarget, expiresAt };
        });
      },
      confirm, clearLocalSession,
      isConfirmedLocalSessionCurrent: () => !!challenge?.confirmed && current(deliver),
      getAvailability: () => client().getAccountDeletionAvailability(token()),
      getStatus: async () => challenge ? client().getAccountDeletionStatus(receiptFor(challenge.id).receipt) : null,
      clearReceipt() {
        if (challenge && receiptFor(challenge.id)) store.remove(ACCOUNT_DELETION_RECEIPT_KEY);
      },
      consumeRestoredNotice: () => ports.consumeRestoredNotice(),
      logWarn: message => ports.logWarn(message),
    },
  });

  return {
    generation: () => contactGeneration,
    async invoke(channel: Channel, args: readonly unknown[]) {
      if (channel === 'auth:contact-change:cancel') {
        operation().write();
        ++contactGeneration;
        target = undefined;
      }
      return (bound[channel] as (...values: readonly unknown[]) => unknown)(...args);
    },
  };
}

interface Slot {
  document: Document;
  retired: AbortSignal;
  account: Account;
  flows: ReturnType<typeof createDocumentFlows>;
  retire(): void;
}

export function createAccountLifecycleFlows(ports: LifecycleFlowPorts) {
  const connections = new Map<object, Map<string, Slot>>();
  const reservedReceipts = new Set<string>();
  let closed = false;
  let deletion: { slot: Slot; channel: Channel; count: number } | undefined;

  function register(document: Document, name: string, account: Account) {
    const { connection, generation, signal } = document;
    const records = connections.get(connection) ?? new Map<string, Slot>();
    const previous = records.get(name);
    if (previous && previous.document.generation === generation && previous.document.signal === signal &&
        sameAccount(previous.account, account)) return previous;
    previous?.retire();
    const controller = new AbortController();
    const registered = {
      generation, connection, signal: controller.signal, currentGeneration: () => document.currentGeneration(),
    };
    function retire() {
      signal.removeEventListener('abort', retire);
      if (records.get(name) === slot) {
        records.delete(name);
        if (!records.size) connections.delete(connection);
      }
      controller.abort();
    }
    const slot: Slot = {
      document, retired: controller.signal, account, flows: createDocumentFlows(ports, registered, account, reservedReceipts), retire,
    };
    records.set(name, slot);
    connections.set(connection, records);
    signal.addEventListener('abort', retire, { once: true });
    if (signal.aborted) { retire(); reject(); }
    return slot;
  }

  async function invoke(channel: Channel, args: readonly unknown[], request: HostIpcHandlerContext) {
    const name = request.callerDocument;
    if (closed || !name || !request.nativeHostInstance || !channels.includes(channel)) reject('PERMISSION_DENIED');
    request.signal.throwIfAborted();
    request.assertCallerAuthorized?.();
    const original = ports.document(request);
    if (!original?.connection) reject();
    const checkDocument = captureLifecycleDocument(original);
    const { id, realm, epoch, passportId } = ports.owner();
    if (!id || !passportId || request.owner.dataOwnerId !== id || request.owner.ownerGeneration !== epoch) reject();
    const account = Object.freeze({ id, realm, epoch, passportId });
    const profile = ports.profileDir;
    const hold = ports.profileHoldGeneration();
    const admission = ports.admission();
    if (!admission) reject();
    const lease = captureDomainAdmission(profile, admission);
    const slot = register(original, name, account);
    const delivery = (signedOut = false) => {
      request.signal.throwIfAborted();
      request.assertCallerAuthorized?.();
      checkDocument();
      const now = ports.document(request);
      if (closed || profile !== ports.profileDir || slot.retired.aborted || original.connection !== now?.connection ||
          original.signal !== now.signal || slot.document.generation !== now.generation || request.callerDocument !== name) reject();
      const owner = ports.owner();
      if (signedOut ? owner.id !== null || owner.epoch !== epoch + 1 || owner.realm !== realm : !sameAccount(owner, account)) reject();
      lease();
    };
    const op: Operation = {
      profile: admission.profile, signal: request.signal, deliver: delivery, signedOut: false, contactGeneration: slot.flows.generation(),
      write() {
        delivery();
        ports.assertWritable();
        if (ports.profileHoldGeneration() !== hold) reject('PRECONDITION_FAILED');
      },
    };
    delivery();
    request.registerReplyCheck?.(() => current(() => delivery(op.signedOut)));
    const deleting = channel === 'auth:account-deletion:request-challenge' || channel === 'auth:account-deletion:confirm';
    if (deleting) {
      if (deletion && (deletion.slot !== slot || deletion.channel !== channel)) reject('ACCOUNT_DELETION_BUSY');
      deletion ??= { slot, channel, count: 0 };
      ++deletion.count;
    }
    try {
      const result = await operations.run(op, () => slot.flows.invoke(channel, args));
      delivery(op.signedOut);
      return result;
    } finally {
      if (deleting && deletion && --deletion.count === 0) deletion = undefined;
    }
  }

  function close() {
    closed = true;
    for (const slots of connections.values()) for (const slot of slots.values()) slot.retire();
  }
  return { invoke, close };
}
