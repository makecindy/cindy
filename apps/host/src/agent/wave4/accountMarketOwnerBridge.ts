import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { accountVaultKey, CindyAuthClient, parseAuthSessionRecord, type AuthRegion } from '@cindy/auth-client';
import { captureLifecycleDocument } from '../../../../desktop/src/main/accountLifecycleMutationCore.js';
import { readAuthAccountVaultFromStore } from '../../../../desktop/src/main/authAccountVaultCore.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { pluginMarketLedgerRevision } from '../../../../desktop/src/main/plugin-market/ledger.js';
import { AUTH_SESSION_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { runMarketOperation } from '../../../../desktop/src/main/plugin-market/stage5MarketCatalogCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { assembleMarketSharing } from '../../assembly/market-sharing-stage5.js';
import { hostAccountVaultLock, HostRefreshCommitError, refreshHostSession } from '../../auth/refresh.mjs';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { bindMarketReadSources } from '../m7/marketReadSources.js';
import { registerMarketShareOwner } from '../m7/marketShareOwner.js';
import { createAccountLifecycleFlows, type LifecycleFlowPorts } from '../m8/accountLifecycleFlows.js';

type Account = Parameters<LifecycleFlowPorts['accessToken']>[0];
type Check = () => void;
type OwnerMarket = Parameters<typeof assembleMarketSharing>[0]['ownerMarket'];
type Sharing = Parameters<typeof registerMarketShareOwner>;
type Lifecycle = ReturnType<typeof createAccountLifecycleFlows>;
type Lease = NonNullable<ReturnType<LifecycleFlowPorts['admission']>> & { assertDeliveryCurrent?(): void };

type Branch = 'reloadProfile' | 'commitSignOut' | 'qrBaseUrl' | 'deviceName';
export interface AccountMarketOwnerPorts extends Omit<LifecycleFlowPorts, 'admission' | 'withVaultLock' | 'consumeRestoredNotice' | Branch>,
  Partial<Pick<LifecycleFlowPorts, Branch>> {
  admission(): Lease | null;
  buildRegion: AuthRegion;
  withRefreshFlight?(
    account: Account,
    renew: (signals?: { signal?: AbortSignal; inFlightSignal?: AbortSignal }) => Promise<boolean>,
  ): Promise<boolean>;
  publishAccessToken?(account: Account, token: string): void;
  consumeRestoredNotice?(account: Account): boolean;
  market?(account: Account): {
    service: Partial<OwnerMarket>;
    revision: string;
    serverRoot: string;
  };
}

function unavailable(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Account service unavailable');
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Account or original operation changed');
}

function permitted(check: Check) {
  try { check(); return true; } catch { return false; }
}

export function createAccountMarketOwnerBridge(ports: AccountMarketOwnerPorts) {
  const { store } = ports;
  const profile = realpathSync.native(ports.profileDir);
  const vaultLock = hostAccountVaultLock(profile);
  const flights = new Map<string, { lease: Lease; waiters: Set<Scope>; result: Promise<boolean> }>();
  const lifetime = new AbortController();
  let marketTail = Promise.resolve();

  function capture(check: Check) {
    const { id, epoch, realm, passportId } = ports.owner();
    const lease = ports.admission();
    if (!id || !passportId || !Number.isSafeInteger(epoch) || !lease || lease.profile !== profile) changed();
    const account = Object.freeze({ id, epoch, realm, passportId });
    const hold = ports.profileHoldGeneration();
    const delivery = {
      profile,
      assertCurrent() {
        if (lifetime.signal.aborted || isAppSessionBoundaryPending() || ports.store !== store ||
            ports.admission() !== lease || realpathSync.native(ports.profileDir) !== profile) changed();
        (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
      },
    };
    const reply = () => {
      check();
      delivery.assertCurrent();
      const next = ports.owner();
      if (next.id !== id || next.epoch !== epoch || next.realm !== realm || next.passportId !== passportId) changed();
    };
    const writable = () => {
      reply();
      ports.assertWritable();
      lease.assertCurrent();
    };
    const write = () => {
      writable();
      if (ports.profileHoldGeneration() !== hold) changed();
    };
    reply();
    return { account, lease, delivery, reply, write, writable, sessionControl: { profile, current: () => delivery } };
  }

  function requestScope(ctx: HostIpcHandlerContext) {
    const { callerDocument, nativeHostInstance, assertCallerAuthorized, signal } = ctx;
    if (ctx.caller !== 'local' || !nativeHostInstance || !callerDocument || !assertCallerAuthorized) changed();
    signal.throwIfAborted();
    assertCallerAuthorized();
    const doc = ports.document(ctx) ?? changed();
    const { connection, generation, signal: life } = doc;
    const documentCheck = captureLifecycleDocument(doc);
    const { dataOwnerId, ownerGeneration } = ctx.owner;
    const scope = capture(() => {
      signal.throwIfAborted();
      life.throwIfAborted();
      assertCallerAuthorized();
      documentCheck();
      const now = ports.document(ctx);
      if (!connection || now?.connection !== connection || now.signal !== life || now.generation !== generation ||
          ctx.owner.dataOwnerId !== dataOwnerId || ctx.owner.ownerGeneration !== ownerGeneration ||
          ctx.callerDocument !== callerDocument || ctx.nativeHostInstance !== nativeHostInstance) changed();
    });
    if (ctx.owner.dataOwnerId !== scope.account.id || ctx.owner.ownerGeneration !== scope.account.epoch) changed();
    return scope;
  }

  type Scope = ReturnType<typeof capture>;
  const operations = new AsyncLocalStorage<Scope>();
  const original = () => operations.getStore() ?? changed();
  const flows = createAccountLifecycleFlows({
    ...ports,
    qrBaseUrl: realm => ports.qrBaseUrl?.(realm) ?? unavailable(),
    deviceName: () => ports.deviceName?.() ?? unavailable(),
    admission: () => original().delivery,
    assertWritable: () => original().write(),
    withVaultLock: task => vaultLock(async () => {
      original().write();
      return task();
    }),
    reloadProfile(account, check) {
      const scope = original();
      const beforePublish = () => { check(); scope.write(); };
      return vaultLock(async () => {
        beforePublish();
        await (ports.reloadProfile ?? unavailable())(account, beforePublish);
      });
    },
    commitSignOut(account, clear) {
      const scope = original();
      scope.write();
      let open = true;
      try {
        (ports.commitSignOut ?? unavailable())(account, () => {
          if (!open) changed();
          open = false;
          scope.write();
          clear();
        });
      } finally { open = false; }
    },
    consumeRestoredNotice: () => (ports.consumeRestoredNotice ?? unavailable())(original().account),
  });

  function saved(account: Account) {
    const vault = readAuthAccountVaultFromStore(store);
    const key = accountVaultKey(account.realm, account.id);
    const resource = vault.resources[key];
    const session = parseAuthSessionRecord(store.read(AUTH_SESSION_KEY));
    if (vault.activeAccountKey !== key || resource?.realm !== account.realm ||
        resource.metadata.membershipId !== account.id || resource.metadata.passportId !== account.passportId ||
        !session || session.realm !== account.realm || resource.refreshToken !== session.refreshToken) changed();
    return session.refreshToken;
  }

  async function renew(
    account: Account,
    write: Check,
    signals?: { signal?: AbortSignal; inFlightSignal?: AbortSignal },
  ) {
    const publish = ports.publishAccessToken ?? unavailable();
    const { realm } = account;
    const immediateSignal = signals?.signal ? AbortSignal.any([lifetime.signal, signals.signal]) : lifetime.signal;
    const inFlightSignal = (signals?.inFlightSignal ?? signals?.signal)
      ? AbortSignal.any([lifetime.signal, (signals?.inFlightSignal ?? signals?.signal)!])
      : lifetime.signal;
    return vaultLock(async () => {
      write();
      const previous = saved(account);
      const options = ports.clientOptions(realm);
      if (options.region !== realm) changed();
      const client = new CindyAuthClient({
        ...options,
        fetch(url, init) {
          write();
          const timeout = AbortSignal.timeout(20_000);
          return options.fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
        },
      });
      let expected = previous;
      const result = await refreshHostSession({
        buildRegion: ports.buildRegion,
        store,
        signal: immediateSignal,
        async refresh(token) {
          write();
          if (token !== previous || saved(account) !== previous) changed();
          const pair = await client.refresh(token, { signal: inFlightSignal });
          if (pair.membership.id !== account.id || pair.membership.passportId !== account.passportId) changed();
          expected = pair.refreshToken;
          return pair;
        },
        withVaultLock: async commit => commit(),
      }).catch((error: unknown) => {
        if (error instanceof HostRefreshCommitError) throw error;
        write();
        throw error;
      });
      write();
      if (result.realm !== realm || saved(account) !== expected) changed();
      write();
      publish(account, result.sessionToken);
      return true;
    });
  }

  async function refresh(scope: Scope) {
    scope.write();
    const { id, realm, epoch, passportId } = scope.account;
    const key = JSON.stringify([id, realm, epoch, passportId, ports.profileHoldGeneration()]);
    let pending = flights.get(key);
    if (pending && pending.lease !== scope.lease) changed();
    if (!pending) {
      const waiters = new Set([scope]);
      const write = () => {
        for (const waiter of waiters) if (permitted(waiter.write)) return;
        changed();
      };
      const run = (signals?: { signal?: AbortSignal; inFlightSignal?: AbortSignal }) => renew(scope.account, write, signals);
      const result = Promise.resolve().then(() => {
        write();
        return ports.withRefreshFlight ? ports.withRefreshFlight(scope.account, run) : run();
      }).finally(() => flights.delete(key));
      pending = { lease: scope.lease, waiters, result };
      flights.set(key, pending);
    }
    pending.waiters.add(scope);
    try {
      const refreshed = await pending.result;
      scope.reply();
      return refreshed;
    } finally { pending.waiters.delete(scope); }
  }

  function ownerMarket(request: HostIpcHandlerContext) {
    const scope = requestScope(request);
    const { account } = scope;
    const market = ports.market ?? unavailable();
    const { service, revision, serverRoot } = market(account);
    const ledger = pluginMarketLedgerRevision();
    if (!revision || !serverRoot) changed();
    const verify = () => {
      scope.reply();
      const now = market(account);
      if (now.service !== service || now.revision !== revision || now.serverRoot !== serverRoot ||
          pluginMarketLedgerRevision() !== ledger) changed();
    };
    const write = () => { verify(); scope.write(); };
    const authority = {
      scope: () => ({ owner: account.id, realm: account.realm, document: request.callerDocument!,
        serverRoot, revision, holdGeneration: ports.profileHoldGeneration() }),
      assertCurrent: write,
      assertReply: verify,
      refresh: (check: Check) => refresh(capture(check)),
    };
    request.registerReplyCheck?.(() => permitted(verify));
    function bind<K extends keyof OwnerMarket>(key: K) {
      return (...args: Parameters<OwnerMarket[K]>): Promise<Awaited<ReturnType<OwnerMarket[K]>>> => {
        const run = () => runMarketOperation(authority, () => {
          const method = service[key] ?? unavailable();
          write();
          return Reflect.apply(method, service, args);
        });
        if (key !== 'consumeRemovalNotice' && key !== 'putMyReview') return run();
        const task = marketTail.then(run);
        marketTail = task.then(() => {}, () => {});
        return task;
      };
    }
    const snapshot = bind('snapshot');
    return {
      consumeRemovalNotice: bind('consumeRemovalNotice'),
      snapshot: (options?: Parameters<OwnerMarket['snapshot']>[0]) => snapshot({ ...options, discoveryOnly: true }),
      query: bind('query'),
      groupPreviews: bind('groupPreviews'),
      recommendations: bind('recommendations'), lookup: bind('lookup'), detail: bind('detail'),
      reviewTarget: bind('reviewTarget'), reviews: bind('reviews'), myReview: bind('myReview'),
      putMyReview: bind('putMyReview'), localIcons: bind('localIcons'),
    };
  }

  const unresolvedContact = new WeakSet<object>();
  return {
    async invokeLifecycle(...args: Parameters<Lifecycle['invoke']>) {
      const scope = requestScope(args[2]);
      scope.write();
      if ((args[0].startsWith('auth:account-deletion:') && !ports.commitSignOut) ||
          (args[0] === 'auth:contact-change:confirm' && !ports.reloadProfile) ||
          (args[0] === 'auth:qr-handoff:create' && (!ports.qrBaseUrl || !ports.deviceName))) unavailable();
      if (args[0] === 'auth:qr-handoff:create') {
        ports.qrBaseUrl!(scope.account.realm);
        scope.write();
      }
      const doc = ports.document(args[2]) ?? changed();
      const confirming = args[0] === 'auth:contact-change:confirm';
      if (confirming && unresolvedContact.has(doc.signal)) {
        args[2].registerReplyCheck?.(() => permitted(scope.reply));
        return { success: false, code: 'CONTACT_CHANGE_TICKET_INVALID' };
      }
      if (confirming) unresolvedContact.add(doc.signal);
      return operations.run(scope, async () => {
        const result = await flows.invoke(...args);
        if (confirming && result && typeof result === 'object' && 'code' in result &&
            ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'INVALID_RESPONSE', 'AUTH_REQUEST_FAILED'].includes(String(result.code))) {
          try {
            scope.write();
            await flows.invoke('auth:contact-change:cancel', [], args[2]);
            await vaultLock(async () => {
              scope.write();
              await ports.reloadProfile!(scope.account, scope.write);
            });
          } catch { scope.reply(); }
          scope.reply();
        } else if (confirming || (args[0] === 'auth:contact-change:verify-current-code' &&
            result && typeof result === 'object' && 'success' in result && result.success === true)) {
          unresolvedContact.delete(doc.signal);
        }
        return result;
      });
    },
    async consumeRestoredNotice(request: HostIpcHandlerContext) {
      const scope = requestScope(request);
      request.registerReplyCheck?.(() => permitted(scope.reply));
      scope.write();
      const notice = await vaultLock(() => {
        scope.write();
        return (ports.consumeRestoredNotice ?? unavailable())(scope.account);
      });
      scope.reply();
      return notice;
    },
    async refreshAuthSession(request: HostIpcHandlerContext) {
      const scope = requestScope(request);
      request.registerReplyCheck?.(() => permitted(scope.reply));
      return refresh(scope);
    },
    ownerMarket,
    listSources(request: HostIpcHandlerContext) {
      const scope = requestScope(request);
      const read = bindMarketReadSources(() => ({
        sessionControl: scope.sessionControl, holdGeneration: () => ports.profileHoldGeneration(),
        marketDirectory: () => ownerScopedPath(profile, scope.account.id, 'plugin-market'),
        readOwner() {
          scope.reply();
          return { dataOwnerId: scope.account.id, ownerGeneration: scope.account.epoch };
        },
      }));
      return read['plugin-market:list-sources']([], request);
    },
    registerShare(input: Omit<Sharing[0], 'admission' | 'token' | 'refresh' | 'assertWritable' | 'profileHoldGeneration'>,
      registration: Sharing[1]) {
      const { document, caller, signal } = registration;
      const scope = capture(() => {
        signal.throwIfAborted();
        if (registration.document !== document || registration.caller !== caller || registration.signal !== signal) changed();
        registration.assertCurrent();
      });
      const stamp = getActiveDataOwnerPushStamp();
      if (input.endpoints().realm !== scope.account.realm || stamp.dataOwnerId !== scope.account.id ||
          stamp.ownerGeneration !== scope.account.epoch) changed();
      return registerMarketShareOwner({
        ...input, admission: scope.sessionControl,
        token() { scope.reply(); return ports.accessToken(scope.account); },
        refresh: check => refresh(capture(() => { scope.reply(); check(); })),
        profileHoldGeneration: () => ports.profileHoldGeneration(),
        assertWritable: scope.writable,
      }, {
        ...registration, signal: AbortSignal.any([lifetime.signal, registration.signal]),
        assertCurrent: scope.reply,
      });
    },
    close() { lifetime.abort(); flows.close(); },
  };
}
