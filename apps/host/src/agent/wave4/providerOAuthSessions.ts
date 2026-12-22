import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createDesktopLogins, type LoginMethod, type LoginOperation, type LoginPorts } from '../../../../desktop/src/main/host-window-adapters/m7CredentialBroker.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { createProviderAccountFlows, type ProviderAuthority, type ProviderCaller } from '../m7/providerAccountFlows.js';

type Registration = DocumentRegistration;
type Accounts = Parameters<typeof createProviderAccountFlows>[0];
type Options = { ownerId?: string; method?: LoginMethod; loginKey?: string };
type Ticket = { providerId: string; loginGeneration: string; loginKey: string; ownerId?: string };
type Progress = Pick<Ticket, 'providerId' | 'ownerId'> & (
  { phase: 'browser-url'; url: string } | ({ phase: 'device-code' } & Parameters<LoginPorts['deviceCode']>[1]));
type Route = ReturnType<LoginPorts['provider']> & {
  assertCurrent(): void;
  busyCodexSessions(): readonly string[];
  prepare(scope: LoginOperation, approved?: readonly string[]): Promise<{ finalize(): Promise<void>; cancel(): void } | null>;
  clearModelSources(check: () => void): Promise<void>;
};

export interface ProviderOAuthPorts {
  accounts: Pick<Accounts, 'quota' | 'vault'>;
  native: Pick<LoginPorts, 'claude' | 'xai' | 'effect' | 'authorized'>;
  sender(registration: Registration): number;
  current(sender: number): (ProviderAuthority & { signal: AbortSignal }) | null;
  route(registration: Registration, id: string, method?: LoginMethod): Route;
  track(registration: Registration, ticket: Readonly<Ticket>): () => void;
  progress(registration: Registration, event: Progress): boolean;
  open(registration: Registration, url: string, scope: LoginOperation): Promise<void>;
  confirm(registration: Registration, request: { id: string; nonce: string; busyCount: number }, signal: AbortSignal):
    Promise<{ registration: Registration; nonce: string; confirmed: boolean } | null>;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original provider authorization required');
}

export function captureOAuthDocument(ctx: HostIpcHandlerContext, document: RequestDocumentScope) {
  const { registration } = document;
  const life = getHostDocumentLifetime(ctx);
  const db = getCurrentDbClientSnapshot();
  if (!db || !ctx.owner.dataOwnerId || db.userId !== ctx.owner.dataOwnerId ||
      !ctx.assertCallerAuthorized || !ctx.registerReplyCheck || !ctx.onReplyFinished) deny();
  const check = () => {
    if (ctx.caller !== 'local' || isDeviceLinkInvoke() || life.aborted || ctx.callerDocument !== registration.document ||
        registration.signal.aborted || db !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending() ||
        [getActiveDataOwnerPushStamp(), registration.owner].some(stamp => stamp.dataOwnerId !== ctx.owner.dataOwnerId ||
          stamp.ownerGeneration !== ctx.owner.ownerGeneration)) deny();
    document.assertCurrent();
  };
  check();
  return { registration, check, life };
}

function checkRoute(route: Route) {
  route.assertCurrent();
  if (route.managed) throwIpcError('PERMISSION_DENIED', 'Organization-managed provider');
}

function busy(route: Route) {
  return [...route.busyCodexSessions()].sort();
}

export function createProviderOAuthSessions(ports: ProviderOAuthPorts) {
  type Run = { registration: Registration; route: Route; abort: AbortController };
  type Login = Run & { ticket: Readonly<Ticket>; committed?: boolean; done: Promise<unknown> };
  const active = new Map<string, Login>();
  const owners = new Map<string, Login>();
  const changes = new Map<string, Run & { approved: string[] }>();
  const lifetime = new AbortController();
  const key = (owner: string, provider: string) => JSON.stringify([owner, provider]);

  const flows = createProviderAccountFlows({
    ...ports.accounts, current: sender => ports.current(sender),
    async login(scope, family, id, action, method) {
      const account = key(scope.target.owner, id);
      const entry = active.get(account);
      const change = changes.get(account);
      const run = action === 'logout' ? change : entry;
      if (!run || family !== 'provider' || scope.document !== run.registration ||
          (action === 'login' && entry?.ticket.loginGeneration !== scope.loginGeneration)) deny();
      const { registration, route } = run;
      const check = () => { scope.assertCurrent(); checkRoute(route); };
      const operation = Object.freeze({ ...scope, assertCurrent: check });
      const progress = (event: Progress) => {
        try {
          check();
          if (!ports.progress(registration, event)) deny();
        } catch (error) { run.abort.abort(); throw error; }
      };
      const ownerId = entry?.ticket.ownerId;
      const execute = createDesktopLogins({
        ...ports.native, provider: () => route,
        async open(original, url) {
          progress({ providerId: id, ownerId, phase: 'browser-url', url });
          check();
          await ports.open(registration, url, original);
        },
        deviceCode(_original, code) { progress({ providerId: id, ownerId, phase: 'device-code', ...code }); },
      });
      check();
      if (action === 'logout' && JSON.stringify(busy(route)) !== JSON.stringify(change?.approved)) deny();
      const preparation = await route.prepare(operation, action === 'logout' ? change?.approved : undefined);
      let finalized = false;
      try {
        check();
        const result = await execute(operation, family, id, action, method);
        if (!('ok' in result) || !result.ok) return { ok: false };
        if (action === 'login' && entry) entry.committed = true;
        scope.assertDelivery();
        try { await route.clearModelSources(scope.assertDelivery); }
        finally { scope.assertDelivery(); await preparation?.finalize(); finalized = true; }
        scope.assertDelivery();
        return { ok: true };
      } finally {
        if (!finalized) preparation?.cancel();
      }
    },
  });

  function forCall(ctx: HostIpcHandlerContext, document: RequestDocumentScope) {
    const originalScope = captureOAuthDocument(ctx, document);
    const { registration } = originalScope;
    const sender = ports.sender(registration);
    const original = ports.current(sender);
    const db = getCurrentDbClientSnapshot();
    const life = getHostDocumentLifetime(ctx);
    const abort = new AbortController();
    if (!original || original.senderId !== sender || original.document !== registration ||
        !ctx.assertCallerAuthorized || !ctx.registerReplyCheck || !ctx.onReplyFinished ||
        !db || db.userId !== original.owner || original.profile !== realpathSync.native(getUserDataDir())) deny();
    const { owner, ownerGeneration, signal: authority, lease } = original;
    const signal = AbortSignal.any([life, ctx.signal, document.signal, registration.signal, authority, abort.signal, lifetime.signal]);
    const caller: ProviderCaller = {
      original: Object.freeze({ ...original }), signal, registerReplyCheck: ctx.registerReplyCheck,
      assertCallerAuthorized() {
        const now = getActiveDataOwnerPushStamp();
        const current = ports.current(sender);
        if (ctx.caller !== 'local' || isDeviceLinkInvoke() || signal.aborted || isAppSessionBoundaryPending() ||
            ctx.callerDocument !== registration.document || document.registration !== registration ||
            getHostDocumentLifetime(ctx) !== life || current?.signal !== authority || current.lease !== lease ||
            db !== getCurrentDbClientSnapshot() || original.profile !== realpathSync.native(getUserDataDir()) ||
            [now, registration.owner, ctx.owner].some(s => s.dataOwnerId !== owner || s.ownerGeneration !== ownerGeneration)) deny();
        ctx.assertCallerAuthorized!();
        originalScope.check();
      },
    };
    const captured = flows.capture(caller);
    let used = false;
    function begin(id: string) {
      if (used || typeof id !== 'string' || !id || id.length > 256) deny();
      used = true;
      captured.assertCurrent();
      return key(owner, id);
    }
    return {
      async login(id: string, { ownerId, method, loginKey = randomUUID() }: Options = {}) {
        const account = begin(id);
        if ((method === 'device' && !ownerId) || (method !== undefined && method !== 'browser' && method !== 'device') ||
            (ownerId !== undefined && (typeof ownerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(ownerId) || owners.has(ownerId)))) deny();
        if (changes.has(account) || active.get(account)?.committed) return { ok: false, reason: 'provider_update_in_progress' };
        const route = ports.route(registration, id, method);
        checkRoute(route);
        const { loginGeneration, done } = flows.handlers['maker:provider:oauth:login'](caller, id, { method, loginKey });
        const ticket = Object.freeze({ providerId: id, ownerId, loginGeneration, loginKey });
        const entry = { registration, abort, ticket, done, route };
        active.set(account, entry);
        if (ownerId) owners.set(ownerId, entry);
        let release: (() => void) | undefined;
        try {
          try { release = ports.track(registration, ticket); }
          catch { abort.abort(); }
          return await done;
        } finally {
          if (active.get(account) === entry) active.delete(account);
          if (ownerId && owners.get(ownerId) === entry) owners.delete(ownerId);
          release?.();
        }
      },
      async cancel(id: string, request: Ticket & { releaseOwner?: boolean }) {
        const entry = active.get(begin(id));
        if (!entry || entry.committed || (request.releaseOwner !== undefined && typeof request.releaseOwner !== 'boolean') ||
            entry.registration !== registration || request.providerId !== id ||
            request.loginGeneration !== entry.ticket.loginGeneration || request.loginKey !== entry.ticket.loginKey ||
            entry.ticket.ownerId !== request.ownerId || (request.releaseOwner && !request.ownerId) ||
            (request.ownerId && owners.get(request.ownerId) !== entry)) return false;
        const cancelled = flows.handlers['maker:provider:oauth:cancel'](caller, id, request);
        if (cancelled) await entry.done.catch(() => undefined);
        captured.assertDelivery();
        return cancelled;
      },
      async logout(id: string, requested?: HostIpcHandlerContext['owner']) {
        const account = begin(id);
        if (requested && (requested.dataOwnerId !== owner || requested.ownerGeneration !== ownerGeneration)) deny();
        if (changes.has(account)) deny();
        const route = ports.route(registration, id);
        checkRoute(route);
        const approved = busy(route);
        changes.set(account, { registration, abort, route, approved });
        try {
          if (approved.length) {
            const nonce = randomUUID();
            const answer = await ports.confirm(registration, { id, nonce, busyCount: approved.length }, signal);
            if (answer?.registration !== registration || answer.nonce !== nonce || answer.confirmed !== true) deny();
          }
          const prior = active.get(account);
          if (prior?.committed) await prior.done;
          captured.assertCurrent();
          checkRoute(route);
          if (JSON.stringify(busy(route)) !== JSON.stringify(approved)) deny();
          return await flows.handlers['maker:provider:oauth:logout'](caller, id);
        } finally { changes.delete(account); }
      },
    };
  }
  return { forCall, close: () => lifetime.abort() };
}
