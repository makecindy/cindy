import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { createAccountMarketOwnerBridge } from './accountMarketOwnerBridge.js';

type Register = ReturnType<typeof createAccountMarketOwnerBridge>['registerShare'];
type Sharing = ReturnType<Register>;
type Request = HostIpcHandlerContext;
type Arguments<K extends keyof Sharing> =
  Parameters<Sharing[K]> extends [unknown, ...infer A] ? A : never;

export interface MarketShareSessionPorts {
  account: { registerShare: Register };
  sources: Parameters<Register>[0];
  scope(request: Request): (RequestDocumentScope & { assertBeforeCommit(): void }) | null;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original market sharing document unavailable');
}

export function createMarketShareSessions(ports: MarketShareSessionPorts) {
  const { account, sources } = ports;
  const sessions = new Map<DocumentRegistration, Session>();
  const draining = new Set<Promise<void>>();
  let nextCaller = 0;
  let stopped = false;
  let failure: unknown;

  type Session = {
    operations: Sharing;
    assertCurrent(): void;
    pending: Set<Promise<unknown>>;
    local: Map<string, number>;
    unsettled: Map<string, number>;
    releasing: Set<string>;
    retire(): void;
  };

  function open(registration: DocumentRegistration): Session {
    const { document, connection, signal, owner } = registration;
    const { dataOwnerId, ownerGeneration } = owner;
    const lifetime = new AbortController();
    function assertCurrent() {
      if (stopped || signal.aborted || lifetime.signal.aborted || registration.signal !== signal ||
          registration.document !== document || registration.connection !== connection ||
          registration.owner.dataOwnerId !== dataOwnerId || registration.owner.ownerGeneration !== ownerGeneration)
        unavailable();
    }
    assertCurrent();
    if (!Number.isSafeInteger(++nextCaller)) unavailable();
    const operations = account.registerShare(sources, {
      document, caller: nextCaller, signal: lifetime.signal, assertCurrent,
    });
    const pending = new Set<Promise<unknown>>();
    const local = new Map<string, number>();
    function retire() {
      if (lifetime.signal.aborted) return;
      signal.removeEventListener('abort', retire);
      sessions.delete(registration);
      lifetime.abort();
      local.clear();
      const done = Promise.allSettled([...pending]).then(() => operations.close());
      draining.add(done);
      void done.then(() => draining.delete(done), error => {
        failure ??= error;
        draining.delete(done);
      });
    }
    const session = { operations, assertCurrent, pending, local, unsettled: new Map<string, number>(), releasing: new Set<string>(), retire };
    sessions.set(registration, session);
    signal.addEventListener('abort', retire, { once: true });
    if (signal.aborted || stopped) retire();
    return session;
  }

  async function run<T>(request: Request, action: (session: Session, call: Request) => Promise<T>): Promise<T> {
    if (stopped || request.caller !== 'local' ||
        !request.assertCallerAuthorized || !request.registerReplyCheck) unavailable();
    const scope = ports.scope(request) ?? unavailable();
    const { registration } = scope;
    const { owner, document } = registration;
    if (!document || scope.signal.aborted || request.signal.aborted || !owner.dataOwnerId || registration.signal.aborted || !registration.connection ||
        request.callerDocument !== document || request.owner.dataOwnerId !== owner.dataOwnerId ||
        request.owner.ownerGeneration !== owner.ownerGeneration) unavailable();
    scope.assertBeforeCommit();
    const session = sessions.get(registration) ?? open(registration);
    function check() {
      session.assertCurrent();
      scope.assertCurrent();
      request.signal.throwIfAborted();
      scope.signal.throwIfAborted();
      request.assertCallerAuthorized!();
      if (scope.registration !== registration ||
          request.callerDocument !== document || request.owner.dataOwnerId !== owner.dataOwnerId ||
          request.owner.ownerGeneration !== owner.ownerGeneration) unavailable();
    }
    const call = { ...request, signal: AbortSignal.any([request.signal, scope.signal, registration.signal]),
      assertCallerAuthorized: check };
    request.registerReplyCheck(() => { try { check(); return true; } catch { return false; } });
    const work = Promise.resolve().then(() => {
      check();
      scope.assertBeforeCommit();
      return action(session, call);
    });
    session.pending.add(work);
    try {
      const result = await work;
      check();
      return result;
    } finally {
      session.pending.delete(work);
    }
  }

  return {
    'plugin-market:prepare-share': (req: Request, ...args: Arguments<'plugin-market:prepare-share'>) =>
      run(req, ({ operations }, call) => operations['plugin-market:prepare-share'](call, ...args)),
    'plugin-market:public-share-preview': (req: Request, ...args: Arguments<'plugin-market:public-share-preview'>) =>
      run(req, ({ operations }, call) => operations['plugin-market:public-share-preview'](call, ...args)),
    'plugin-market:local-share-detail': (req: Request, ...args: Arguments<'plugin-market:local-share-detail'>) =>
      run(req, ({ operations }, call) => operations['plugin-market:local-share-detail'](call, ...args)),
    'plugin-market:prepare-local-share': (req: Request, ...args: Arguments<'plugin-market:prepare-local-share'>) =>
      run(req, async ({ operations, local, unsettled, releasing }, call) => {
        const id = args[1];
        const now = Date.now();
        for (const [key, expires] of local) if (expires <= now) local.delete(key);
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(id)) unavailable();
        if (releasing.has(id)) unavailable();
        if (!local.has(id)) {
          if (args[4] || local.size >= 8) unavailable();
          local.set(id, now + 30 * 60_000);
          unsettled.set(id, unsettled.get(id) ?? 0);
        }
        const attempts = unsettled.get(id);
        if (attempts !== undefined) unsettled.set(id, attempts + 1);
        try {
          const result = await operations['plugin-market:prepare-local-share'](call, ...args);
          unsettled.delete(id);
          return result;
        } catch (error) {
          const left = unsettled.get(id);
          if (left === undefined) throw error;
          if (left > 1) {
            unsettled.set(id, left - 1);
            throw error;
          }
          unsettled.delete(id);
          releasing.add(id);
          try {
            await operations['plugin-market:release-local-share'](call, id).then(() => { local.delete(id); }, () => undefined);
          } finally { releasing.delete(id); }
          throw error;
        }
      }),
    'plugin-market:release-local-share': (req: Request, id: string) =>
      run(req, async ({ operations, local, releasing }, call) => {
        if (!local.has(id) || releasing.has(id)) unavailable();
        releasing.add(id);
        try {
          await operations['plugin-market:release-local-share'](call, id);
          local.delete(id);
        } finally { releasing.delete(id); }
      }),
    async close() {
      stopped = true;
      for (const session of sessions.values()) session.retire();
      await Promise.all([...draining]);
      if (failure) throw failure;
    },
  };
}
