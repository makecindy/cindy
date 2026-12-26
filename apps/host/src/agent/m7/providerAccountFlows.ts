import { randomUUID } from 'node:crypto';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { createProviderPartition, sameProviderWindow, type PartitionPorts, type ProviderOperation,
  type ProviderWindow } from '../../../../desktop/src/main/host-window-adapters/m7ProviderPartition.js';
import type { createDesktopLogins, createDesktopVault, LoginMethod, LoginOperation } from '../../../../desktop/src/main/host-window-adapters/m7CredentialBroker.js';
import type { ProviderAccountUsageRequest } from '../../../../desktop/src/shared/providerAccountUsage.js';

export interface ProviderAuthority extends ProviderWindow {
  readonly lease: DomainAdmissionLease & { assertDeliveryCurrent?(): void };
  readonly holdGeneration: number;
  readonly held: boolean;
}
export interface ProviderCaller {
  readonly original: ProviderWindow;
  readonly signal: AbortSignal;
  assertCallerAuthorized(): void;
  registerReplyCheck(check: () => boolean): void;
}
type Ports = {
  current(senderId: number): ProviderAuthority | null;
  quota: PartitionPorts;
  vault: Pick<ReturnType<typeof createDesktopVault>, 'execute'>;
  login: ReturnType<typeof createDesktopLogins>;
};
type Family = 'provider' | 'claude' | 'xai';
type Login = { loginKey: string; method?: LoginMethod };
type Cancel = { loginGeneration: string; loginKey: string };
type Session = { scope: LoginOperation; controller: AbortController; done?: Promise<unknown> };
type Fence = { loginGeneration: string; controller: AbortController; done?: Promise<unknown> };
type Connection = Parameters<ReturnType<typeof createProviderPartition>['connection']>[2];

export function createProviderQuotaCapture(ports: Pick<Ports, 'current'>) {
  const partitions = new WeakMap<object, string>();

  function capture(caller: ProviderCaller): ProviderOperation {
    const { original, signal } = caller;
    const { senderId, document } = original;
    signal.throwIfAborted();
    caller.assertCallerAuthorized();
    const live = ports.current(senderId);
    if (!live?.owner || !document || !sameProviderWindow(original, live) || !live.partition ||
      ![live.ownerGeneration, live.bindingGeneration, live.holdGeneration].every(n => Number.isSafeInteger(n) && n >= 0))
      throw new Error('Original provider window required');
    const { profile, owner, ownerGeneration, bindingGeneration, partition, holdGeneration, lease } = live;
    const target = Object.freeze({ profile, owner, ownerGeneration, senderId, document, bindingGeneration, partition });
    const admitted = captureDomainAdmission(profile, lease);
    const stamp = JSON.stringify([profile, owner, ownerGeneration]);
    if (partitions.has(partition) && partitions.get(partition) !== stamp) throw new Error('Retired provider partition');
    partitions.set(partition, stamp);
    const recipient = () => {
      signal.throwIfAborted();
      caller.assertCallerAuthorized();
      const next = ports.current(senderId);
      if (!next || next.lease !== lease || !sameProviderWindow(target, next)) throw new Error('Provider recipient changed');
      if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
      else admitted();
      return next;
    };
    const assertCurrent = () => {
      const next = recipient();
      admitted();
      if (next.held || next.holdGeneration !== holdGeneration) throw new Error('Provider hold advanced');
    };
    assertCurrent();
    const assertDelivery = () => { recipient(); };
    caller.registerReplyCheck(() => { try { assertDelivery(); return true; } catch { return false; } });
    return Object.freeze({ target, caller: 'window', document, signal, admission: lease, holdGeneration,
      ownerScope: Object.freeze({ dataOwnerId: owner, ownerGeneration }), assertCurrent, assertDelivery });
  }

  return capture;
}

export function createProviderQuotaFlows(ports: Pick<Ports, 'current' | 'quota'>) {
  const quota = createProviderPartition(ports.quota);
  const capture = createProviderQuotaCapture(ports);
  const handlers = {
    'maker:provider:account-usage': (c: ProviderCaller, input: ProviderAccountUsageRequest) => quota.usage(capture(c), input),
    'maker:provider:bailian-quota-connection': (c: ProviderCaller, input: Connection) => quota.connection(capture(c), 'bailian', input),
    'maker:provider:qianfan-quota-connection': (c: ProviderCaller, input: Connection) => quota.connection(capture(c), 'qianfan', input),
  };
  return { capture, handlers };
}

export function createProviderAccountFlows(ports: Ports) {
  const { capture, handlers: quotaHandlers } = createProviderQuotaFlows(ports);
  const sessions = new WeakMap<object, Map<string, Session>>();
  const fences = new Map<string, Fence>();

  function sessionKey(family: Family, id: string) {
    if (typeof id !== 'string' || !id || id.length > 256) throw new Error('Invalid provider');
    return JSON.stringify([family, id]);
  }
  function accountKey(target: ProviderWindow, key: string) {
    return JSON.stringify([target.profile, target.owner, key]);
  }
  function start(caller: ProviderCaller, family: Family, id: string, input: Login | null) {
    const base = capture(caller);
    const key = sessionKey(family, id);
    const loginGeneration = randomUUID();
    const loginKey = input === null ? loginGeneration : input.loginKey;
    const method = input?.method;
    if (typeof loginKey !== 'string' || !loginKey || loginKey.length > 256 ||
      (method !== undefined && method !== 'browser' && method !== 'device')) throw new Error('Invalid login');
    const active = sessions.get(base.document) ?? new Map<string, Session>();
    sessions.set(base.document, active);
    const previous = active.get(key);
    const account = accountKey(base.target, key);
    const prior = fences.get(account);
    const controller = new AbortController();
    const signal = AbortSignal.any([base.signal, controller.signal]);
    const check = () => {
      signal.throwIfAborted();
      if (active.get(key)?.scope.loginGeneration !== loginGeneration ||
        fences.get(account)?.loginGeneration !== loginGeneration) throw new Error('Login superseded');
    };
    let finished = false;
    const scope = Object.freeze({ ...base, signal, loginGeneration, loginKey,
      assertCurrent() {
        check();
        if (finished) throw new Error('Login finished');
        base.assertCurrent();
      },
      assertDelivery() { check(); base.assertDelivery(); },
    });
    const entry: Session = { scope, controller };
    const fence: Fence = { loginGeneration, controller };
    active.set(key, entry);
    fences.set(account, fence);
    if (previous?.done) previous.controller.abort();
    if (prior?.done) prior.controller.abort();
    caller.registerReplyCheck(() => {
      try { scope.assertDelivery(); return true; } catch { return false; }
    });
    const done = (async () => {
      await Promise.all([previous?.done, prior?.done].map(pending => pending?.catch(() => undefined)));
      scope.assertCurrent();
      const result = await ports.login(scope, family, id, input ? 'login' : 'logout', method);
      if ('ok' in result && !result.ok) scope.assertCurrent();
      else scope.assertDelivery();
      return result;
    })().finally(() => { finished = true; entry.done = undefined; fence.done = undefined; });
    entry.done = fence.done = done;
    return { loginGeneration, done };
  }

  function cancel(caller: ProviderCaller, family: Family, id: string, request: Cancel) {
    const scope = capture(caller);
    const active = sessions.get(scope.document);
    const key = sessionKey(family, id);
    const entry = active?.get(key);
    if (!entry?.done || entry.scope.loginGeneration !== request.loginGeneration ||
      entry.scope.loginKey !== request.loginKey || !sameProviderWindow(scope.target, entry.scope.target) ||
      fences.get(accountKey(scope.target, key))?.loginGeneration !== request.loginGeneration) return false;
    entry.scope.assertCurrent();
    scope.assertCurrent();
    if (entry !== active?.get(key)) return false;
    entry.controller.abort();
    scope.assertDelivery();
    return true;
  }
  const handlers = {
    ...quotaHandlers,
    'maker:provider:oauth:login': (c: ProviderCaller, id: string, input: Login) => start(c, 'provider', id, { ...input }),
    'maker:provider:oauth:logout': (c: ProviderCaller, id: string) => start(c, 'provider', id, null).done,
    'maker:provider:oauth:cancel': (c: ProviderCaller, id: string, request: Cancel) => cancel(c, 'provider', id, request),
    'maker:claude-oauth:login': (c: ProviderCaller, input: Login) => start(c, 'claude', 'claude', { ...input }),
    'maker:claude-oauth:logout': (c: ProviderCaller) => start(c, 'claude', 'claude', null).done,
    'maker:claude-oauth:cancel': (c: ProviderCaller, request: Cancel) => cancel(c, 'claude', 'claude', request),
    'maker:xai-oauth:login': (c: ProviderCaller, input: Login) => start(c, 'xai', 'xai', { ...input }),
    'maker:xai-oauth:logout': (c: ProviderCaller) => start(c, 'xai', 'xai', null).done,
    'maker:xai-oauth:cancel': (c: ProviderCaller, request: Cancel) => cancel(c, 'xai', 'xai', request),
    'safe-storage-store': (c: ProviderCaller, id: string) => ports.vault.execute(capture(c), id, 'store'),
    'safe-storage-remove': (c: ProviderCaller, id: string) => ports.vault.execute(capture(c), id, 'remove'),
  };
  return { capture, handlers };
}
