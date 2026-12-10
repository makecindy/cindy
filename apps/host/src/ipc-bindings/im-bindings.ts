import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, sql } from 'drizzle-orm';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import type { IdentityKey } from '@cindy/im';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { selectBindingWinners } from '../../../desktop/src/main/im/bindingSnapshot.js';
import type { SqliteBindingStore } from '../../../desktop/src/main/im/binding.js';
import { captureImAccountGeneration, isImAccountGenerationCurrent } from '../../../desktop/src/main/im/accountBoundary.js';
import { getImOrchestrator, type ImOrchestrator } from '../../../desktop/src/main/im/shared/orchestrator.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { imBindings } from '../../../desktop/src/main/localDb/schema.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { IM_BINDING_CHANGED, IM_BINDING_LIST, IM_BINDING_RESOLVE, IM_BINDING_REVOKE, isHostImProvider } from '../../../desktop/src/shared/imClientControl.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

type Resolved = { attached: boolean; identity: IdentityKey | null; displayName: string | null };
type Listed = { sessionIds: string[] };
type Revoked = { ok: true; alreadyDetached: boolean };
type Adapter = ImOrchestrator['adapter'];
type NoticeAdapter = Pick<Adapter, 'getBotContextId'> & {
  im: Pick<Adapter['im'], 'getStatus' | 'sendText'>;
  ui: { slash: Pick<Adapter['ui']['slash'], 'detachedByRevoke'> };
};

export function createHostImBindingReads(ports: {
  readOwner(): HostIpcOwnerStamp | null;
  readDisplayName(): string | null;
  readDb?: typeof getCurrentDbClientSnapshot;
}) {
  const readDb = ports.readDb ?? getCurrentDbClientSnapshot;
  function captureScope() {
    const db = readDb();
    const owner = ports.readOwner();
    return { db, owner, isCurrent: () => {
      const current = ports.readOwner();
      return Boolean(owner && current && matchesHostIpcOwnerStamp(owner, current) && db === readDb());
    } };
  }
  function read<T>(ctx: HostIpcHandlerContext, select: (db: NonNullable<ReturnType<typeof readDb>>['client']['drizzle']) => T): T {
    const { db, owner, isCurrent } = captureScope();
    ctx.signal.throwIfAborted();
    if (!owner || !matchesHostIpcOwnerStamp(owner, ctx.owner)) throwIpcError('OWNER_CHANGED', 'Active account changed');
    if (!db) throwIpcError('PRECONDITION_FAILED', 'IM bindings are not ready');
    if (db.userId !== owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Active account changed');
    try {
      return select(db.client.drizzle);
    } finally {
      ctx.signal.throwIfAborted();
      if (!isCurrent()) throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
  }
  return {
    captureReplyScope: () => captureReplyIdentity(readDb, () => ports.readOwner()?.dataOwnerId,
      () => ports.readOwner()?.ownerGeneration),
    resolve(sessionId: string, ctx: HostIpcHandlerContext): Resolved {
      return read(ctx, db => {
        const rows = db.select().from(imBindings).where(eq(imBindings.targetSessionId, sessionId)).all();
        const identity = selectBindingWinners(rows).winnersByTarget.get(sessionId)?.identity ?? null;
        return { attached: identity !== null, identity, displayName: identity && ports.readDisplayName() };
      });
    },
    list(ctx: HostIpcHandlerContext): Listed {
      return read(ctx, db => ({
        sessionIds: db.selectDistinct({ sessionId: imBindings.targetSessionId }).from(imBindings).all()
          .map(row => row.sessionId),
      }));
    },
  };
}

function isSqliteLockError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    typeof error.code === 'string' && /^SQLITE_(BUSY|LOCKED)(?:_|$)/.test(error.code);
}

export function createHostImBindingWrites(ports: {
  store: SqliteBindingStore;
  owner: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
  isCurrent(): boolean;
  canWrite(): boolean;
  assertWritable(): void;
  holdGeneration(): number;
  warn(message: string): void;
  waitForReloadRetry?(delayMs: number, signal: AbortSignal): Promise<void>;
  getOrchestrator?(channel: string): { adapter: NoticeAdapter } | undefined;
}) {
  const { store } = ports;
  const db = ports.owner.client.drizzle;
  const getOrchestrator = ports.getOrchestrator ?? getImOrchestrator;
  const waitForReloadRetry = ports.waitForReloadRetry ??
    ((delayMs: number, signal: AbortSignal) => delay(delayMs, undefined, { signal, ref: false }));
  let opening: AbortController | undefined;
  let accepting = false;
  let ingressGeneration = 0;

  function assertScope(hold: number, ingress: number) {
    if (!ports.isCurrent()) throw new HostIpcOwnerScopeChangedError();
    ports.assertWritable();
    if (!ports.canWrite() || hold !== ports.holdGeneration() || ingress !== ingressGeneration) {
      throwIpcError('PRECONDITION_FAILED', 'IM is not ready for binding changes');
    }
  }

  return {
    async start(openIngress: () => void): Promise<void> {
      if (accepting || opening || !ports.isCurrent() || !ports.canWrite()) return;
      const controller = new AbortController();
      opening = controller;
      const hold = ports.holdGeneration();
      const ingress = ingressGeneration;
      const current = () => !controller.signal.aborted && ports.isCurrent() && ports.canWrite() &&
        hold === ports.holdGeneration() && ingress === ingressGeneration;
      const check = () => {
        controller.signal.throwIfAborted();
        assertScope(hold, ingress);
      };

      const reload = async () => {
        try {
          await store.reloadFromSnapshot(() => {
            check();
            const timeout = db.get<{ timeout: number }>(sql`PRAGMA busy_timeout`)?.timeout;
            if (timeout === undefined || !Number.isSafeInteger(timeout)) {
              throw new Error('Unable to read SQLite busy timeout');
            }
            db.run(sql`PRAGMA busy_timeout = 0`);
            try {
              const projection = selectBindingWinners(db.select().from(imBindings).all());
              if (projection.staleIdentities.length > 0) db.transaction(tx => {
                for (const id of projection.staleIdentities) {
                  const remove = tx.delete(imBindings).where(and(
                    eq(imBindings.channel, id.channel), eq(imBindings.botContextId, id.botContextId),
                    eq(imBindings.userId, id.userId), eq(imBindings.scopeKey, id.scopeKey ?? ''),
                  ));
                  check();
                  remove.run();
                }
                check();
              });
              check();
              return projection;
            } finally {
              db.run(sql.raw(`PRAGMA busy_timeout = ${timeout}`));
            }
          });
          check();
        } catch (error) {
          if (!current()) return false;
          if (isSqliteLockError(error)) return true;
          ports.warn('IM binding reload did not complete');
          return false;
        }
        accepting = true;
        openIngress();
        return false;
      };

      const firstAttempt = Promise.withResolvers<void>();
      const openWhenReady = async () => {
        try {
          for (let backoff = 100; current(); backoff = Math.min(backoff * 2, 5000)) {
            const locked = await reload();
            firstAttempt.resolve();
            if (!locked || !current()) return;
            if (backoff === 100) ports.warn('IM binding reload is waiting for a SQLite lock');
            await waitForReloadRetry(backoff, controller.signal);
          }
        } catch {
          if (current()) ports.warn('IM binding startup did not complete');
        } finally {
          if (opening === controller) opening = undefined;
          firstAttempt.resolve();
        }
      };
      void openWhenReady();
      await firstAttempt.promise;
    },

    stop(): void {
      accepting = false;
      ingressGeneration += 1;
      opening?.abort();
      opening = undefined;
    },

    async revoke(sessionId: string, { signal, owner }: HostIpcHandlerContext): Promise<Revoked> {
      const account = captureImAccountGeneration();
      const hold = ports.holdGeneration();
      const ingress = ingressGeneration;
      const check = () => {
        signal.throwIfAborted();
        if (owner.dataOwnerId !== ports.owner.userId) throw new HostIpcOwnerScopeChangedError();
        assertScope(hold, ingress);
        if (!accepting || account === null || !isImAccountGenerationCurrent(account)) {
          throwIpcError('PRECONDITION_FAILED', 'IM is not ready for binding changes');
        }
      };
      check();
      const identity = await store.revokeTarget(sessionId, () => {
        check();
        const rows = db.select().from(imBindings).where(eq(imBindings.targetSessionId, sessionId)).all();
        const target = selectBindingWinners(rows).winnersByTarget.get(sessionId)?.identity;
        check();
        if (!target) return null;
        if (!isHostImProvider(target.channel)) {
          throwIpcError('UNSUPPORTED_CAPABILITY', 'Revoke this binding in desktop mode');
        }
        const remove = db.delete(imBindings).where(eq(imBindings.targetSessionId, sessionId));
        check();
        if (!remove.run().changes) throwIpcError('PRECONDITION_FAILED', 'IM binding changed');
        return target;
      });
      if (!identity) {
        check();
        return { ok: true, alreadyDetached: true };
      }
      try {
        const adapter = getOrchestrator(identity.channel)?.adapter;
        const status = adapter?.im.getStatus();
        if (adapter && status?.kind === 'connected' &&
            (adapter.getBotContextId?.() ?? status.appId) === identity.botContextId) {
          const text = adapter.ui.slash.detachedByRevoke;
          check();
          await adapter.im.sendText(identity.userId, text, { threadTs: identity.scopeKey });
        } else {
          ports.warn('IM revoke notification channel unavailable');
        }
      } catch {
        ports.warn('IM revoke notification did not complete');
      }
      return { ok: true, alreadyDetached: false };
    },
  };
}

export function subscribeHostImBindingChanges(ports: {
  store: Pick<SqliteBindingStore, 'onChange'>;
  owner: HostIpcOwnerStamp;
  isCurrent(): boolean;
  publish(event: Record<string, unknown>): void;
  cleanup?(identity: IdentityKey, previous: string): void;
}) {
  let pending = false;
  let closed = false;
  const refresh = () => {
    if (closed || pending || !ports.isCurrent()) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      if (!closed && ports.isCurrent()) {
        ports.publish({ type: 'plugin_push', channel: IM_BINDING_CHANGED, ownerStamp: ports.owner });
      }
    });
  };
  const unsubscribe = ports.store.onChange(({ identity, prevValue, value }) => {
    if (closed || !ports.isCurrent()) return;
    try {
      if (prevValue && prevValue !== value) ports.cleanup?.(identity, prevValue);
    } finally {
      refresh();
    }
  });
  return { refresh, close() { closed = true; unsubscribe(); } };
}

export interface ImBindingsDeps {
  getImBindingReads?(): ReturnType<typeof createHostImBindingReads> | undefined;
  getImBindingWrites?(): Pick<ReturnType<typeof createHostImBindingWrites>, 'revoke'> | undefined;
}

export const IM_BINDINGS_RESULT_FIELDS = {
  [IM_BINDING_LIST]: { result: { sessionIds: 'required' } satisfies ResultFields<Listed> },
  [IM_BINDING_RESOLVE]: {
    result: { attached: 'required', identity: 'required', displayName: 'required' } satisfies ResultFields<Resolved>,
    'result.identity': { channel: 'required', botContextId: 'required', userId: 'required', scopeKey: 'optional' } satisfies ResultFields<IdentityKey>,
  },
  [IM_BINDING_REVOKE]: { result: { ok: 'required', alreadyDetached: 'required' } satisfies ResultFields<Revoked> },
} satisfies HostIpcResultFields;

export function imBindingsIpcBindings({ getImBindingReads, getImBindingWrites }: ImBindingsDeps): Record<string, HostIpcBinding> {
  const reads = () => getImBindingReads?.() ?? throwIpcError('PRECONDITION_FAILED', 'IM bindings are not ready');
  return {
    [IM_BINDING_LIST]: (_args, ctx) => reads().list(ctx),
    [IM_BINDING_RESOLVE]: ([sessionId], ctx) => {
      if (typeof sessionId !== 'string' || !sessionId.trim()) throwIpcError('INVALID_PARAMS', 'A session is required');
      return reads().resolve(sessionId, ctx);
    },
    [IM_BINDING_REVOKE]: ([sessionId], ctx) => {
      if (typeof sessionId !== 'string' || !sessionId.trim()) throwIpcError('INVALID_PARAMS', 'A session is required');
      const writes = getImBindingWrites?.() ?? throwIpcError('PRECONDITION_FAILED', 'IM bindings are not ready');
      return writes.revoke(sessionId, ctx);
    },
  };
}
