import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../../desktop/src/main/appSessionState.js';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createDesktopLogins, type LoginMethod, type LoginOperation, type LoginPorts } from '../../../../desktop/src/main/host-window-adapters/m7CredentialBroker.js';
import { getCurrentDbClientSnapshot, onCurrentDbClientInstalled } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { createProviderAccountFlows, type ProviderAuthority, type ProviderCaller } from '../m7/providerAccountFlows.js';
import { sameProviderWindow } from '../../../../desktop/src/main/host-window-adapters/m7ProviderPartition.js';

type Family = 'claude' | 'xai';
type Ticket = { loginGeneration: string; loginKey: string; signal: AbortSignal; caller: ProviderCaller };
type Accounts = Parameters<typeof createProviderAccountFlows>[0];

export interface NativeOAuthPorts extends Pick<LoginPorts, 'claude' | 'xai'> {
  accounts: Pick<Accounts, 'quota' | 'vault'>;
  captureDocument(ctx: HostIpcHandlerContext): RequestDocumentScope | null;
  sender(registration: DocumentRegistration): number;
  current(sender: number): (ProviderAuthority & { signal: AbortSignal }) | null;
  open(registration: DocumentRegistration, url: string, scope: LoginOperation): Promise<void>;
  deviceCode(registration: DocumentRegistration, code: Parameters<LoginPorts['deviceCode']>[1]): boolean;
  authorized(scope: LoginOperation, family: Family): boolean;
  effect(scope: LoginOperation, ...args: Parameters<LoginPorts['effect']>): ReturnType<LoginPorts['effect']>;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original native login window required');
}

export function createNativeOAuthSessions(ports: NativeOAuthPorts) {
  const lifetime = new AbortController();
  const pending = new WeakMap<DocumentRegistration, Map<Family, Ticket>>();
  const settling = new Set<string>();
  const account = (owner: string, family: Family) => JSON.stringify([owner, family]);
  const flows = createProviderAccountFlows({
    ...ports.accounts, current: sender => ports.current(sender),
    async login(scope, family, id, action, method) {
      if (family === 'provider') deny();
      const registration = scope.document as DocumentRegistration;
      const key = account(scope.target.owner, family);
      let committed = false;
      const check = () => committed ? scope.assertDelivery() : scope.assertCurrent();
      const operation = Object.freeze({ ...scope, assertCurrent: check });
      const execute = createDesktopLogins({
        provider: deny,
        claude: original => ports.claude(original),
        authorized: p => { check(); return ports.authorized(operation, p); },
        async open(original, url) {
          scope.assertCurrent();
          await ports.open(registration, url, original);
          scope.assertCurrent();
        },
        deviceCode(_original, code) {
          scope.assertCurrent();
          if (!ports.deviceCode(registration, code)) deny();
        },
        xai(original) {
          const backend = ports.xai(original);
          return { ...backend, getProviderSecretStore() {
            const store = backend.getProviderSecretStore();
            return {
              get: key => store.get(key),
              set(name, value) {
                scope.assertCurrent();
                committed = store.set(name, value);
                if (committed) { settling.add(key); scope.assertDelivery(); }
                return committed;
              },
              remove(name) {
                scope.assertCurrent();
                const result = store.remove(name);
                if (!result.success) deny();
                committed = true;
                settling.add(key);
                return result;
              },
            };
          } };
        },
        async effect(provider, effect, context) {
          const mutation = effect === 'bind' || effect === 'unbind';
          if (mutation) {
            scope.assertCurrent();
            settling.add(key);
          }
          await ports.effect(operation, provider, effect, context);
          if (mutation) committed = true;
          check();
        },
      });
      try {
        const result = await execute(operation, family, id, action, method);
        scope.assertDelivery();
        if (!committed && (!('ok' in result) || result.ok)) deny();
        return result;
      } finally { settling.delete(key); }
    },
  });

  function capture(ctx: HostIpcHandlerContext, family: Family) {
    const document = ports.captureDocument(ctx) ?? deny();
    const { registration } = document;
    const sender = ports.sender(registration);
    const original = ports.current(sender);
    const db = getCurrentDbClientSnapshot();
    const life = getHostDocumentLifetime(ctx);
    if (!original || original.document !== registration || original.senderId !== sender ||
        !ctx.assertCallerAuthorized || !ctx.registerReplyCheck || !ctx.onReplyFinished ||
        !db || db.userId !== original.owner) deny();
    const { owner, ownerGeneration, signal: authority, lease, profile } = original;
    const invalid = new AbortController();
    const signal = AbortSignal.any([life, ctx.signal, document.signal, registration.signal, authority, invalid.signal, lifetime.signal]);
    const caller: ProviderCaller = {
      original: Object.freeze({ ...original }), signal, registerReplyCheck: ctx.registerReplyCheck,
      assertCallerAuthorized() {
        const now = getActiveDataOwnerPushStamp();
        const current = ports.current(sender);
        if (ctx.caller !== 'local' || isDeviceLinkInvoke() || signal.aborted || isAppSessionBoundaryPending() ||
            ctx.callerDocument !== registration.document || getHostDocumentLifetime(ctx) !== life ||
            current?.signal !== authority || current.lease !== lease || !sameProviderWindow(caller.original, current) ||
            db !== getCurrentDbClientSnapshot() || realpathSync.native(profile) !== realpathSync.native(getUserDataDir()) ||
            [now, registration.owner, ctx.owner].some(s => s.dataOwnerId !== owner || s.ownerGeneration !== ownerGeneration)) deny();
        ctx.assertCallerAuthorized!();
        document.assertCurrent();
      },
    };
    flows.capture(caller);
    const key = account(owner, family);
    const tickets = pending.get(registration) ?? new Map<Family, Ticket>();
    pending.set(registration, tickets);
    return { lease, invalid, caller, tickets, key };
  }

  async function login(ctx: HostIpcHandlerContext, family: Family, loginKey: string = randomUUID(), method?: LoginMethod) {
    if (method !== undefined && method !== 'browser' && method !== 'device') throwIpcError('INVALID_ARGUMENT', 'Invalid xAI login method');
    const { caller, tickets, key, lease, invalid } = capture(ctx, family);
    if (settling.has(key)) deny();
    const start = flows.handlers[family === 'claude' ? 'maker:claude-oauth:login' : 'maker:xai-oauth:login'];
    const { loginGeneration, done } = start(caller, { loginKey, method });
    const { signal } = caller;
    const ticket = { loginGeneration, loginKey, caller, signal };
    tickets.set(family, ticket);
    const revoke = () => invalid.abort();
    const offDb = onCurrentDbClientInstalled(revoke);
    const offSession = onAppSessionInvalidated(revoke);
    const timer = setInterval(() => {
      try { (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease); } catch { invalid.abort(); }
    }, 250);
    const clear = () => {
      clearInterval(timer);
      offDb(); offSession();
      if (tickets.get(family) === ticket) tickets.delete(family);
    };
    signal.addEventListener('abort', clear, { once: true });
    try { return await done; }
    finally { signal.removeEventListener('abort', clear); clear(); }
  }

  function cancel(ctx: HostIpcHandlerContext, family: Family, loginKey?: string) {
    const { caller, tickets, key } = capture(ctx, family);
    const ticket = tickets.get(family);
    if (!ticket || ticket.signal.aborted || settling.has(key) ||
        (loginKey !== undefined && loginKey !== ticket.loginKey) ||
        !sameProviderWindow(caller.original, ticket.caller.original)) return false;
    const stop = flows.handlers[family === 'claude' ? 'maker:claude-oauth:cancel' : 'maker:xai-oauth:cancel'];
    const stopped = stop(caller, { loginKey: ticket.loginKey, loginGeneration: ticket.loginGeneration });
    if (stopped && tickets.get(family) === ticket) tickets.delete(family);
    return stopped;
  }

  function logout(ctx: HostIpcHandlerContext, family: Family, owner?: string) {
    const { caller, key } = capture(ctx, family);
    if (settling.has(key) || (owner !== undefined && owner !== caller.original.owner)) deny();
    return flows.handlers[family === 'claude' ? 'maker:claude-oauth:logout' : 'maker:xai-oauth:logout'](caller);
  }

  return {
    claudeLogin: (caller: HostIpcHandlerContext, key?: string) => login(caller, 'claude', key),
    claudeCancel: (caller: HostIpcHandlerContext, key?: string) => cancel(caller, 'claude', key),
    claudeLogout: (caller: HostIpcHandlerContext, owner?: string) => logout(caller, 'claude', owner),
    xaiLogin: (caller: HostIpcHandlerContext, method?: LoginMethod) => login(caller, 'xai', undefined, method),
    xaiCancel: (caller: HostIpcHandlerContext) => cancel(caller, 'xai'),
    xaiLogout: (caller: HostIpcHandlerContext, owner?: string) => logout(caller, 'xai', owner),
    close: () => lifetime.abort(),
  };
}
