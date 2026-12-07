import { eq } from 'drizzle-orm';
import type { IdentityKey } from '@cindy/im';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { selectBindingWinners } from '../../../desktop/src/main/im/bindingSnapshot.js';
import type { SqliteBindingStore } from '../../../desktop/src/main/im/binding.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { imBindings } from '../../../desktop/src/main/localDb/schema.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { IM_BINDING_CHANGED, IM_BINDING_LIST, IM_BINDING_RESOLVE } from '../../../desktop/src/shared/imClientControl.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

type Resolved = { attached: boolean; identity: IdentityKey | null; displayName: string | null };
type Listed = { sessionIds: string[] };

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
    captureReplyScope: () => captureScope().isCurrent,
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

export function subscribeHostImBindingChanges(ports: {
  store: Pick<SqliteBindingStore, 'onChange'>;
  owner: HostIpcOwnerStamp;
  isCurrent(): boolean;
  publish(event: Record<string, unknown>): void;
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
  const unsubscribe = ports.store.onChange(refresh);
  return { refresh, close() { closed = true; unsubscribe(); } };
}

export interface ImBindingsDeps {
  getImBindingReads?(): ReturnType<typeof createHostImBindingReads> | undefined;
}

export const IM_BINDINGS_RESULT_FIELDS = {
  [IM_BINDING_LIST]: { result: { sessionIds: 'required' } satisfies ResultFields<Listed> },
  [IM_BINDING_RESOLVE]: {
    result: { attached: 'required', identity: 'required', displayName: 'required' } satisfies ResultFields<Resolved>,
    'result.identity': { channel: 'required', botContextId: 'required', userId: 'required', scopeKey: 'optional' } satisfies ResultFields<IdentityKey>,
  },
} satisfies HostIpcResultFields;

export function imBindingsIpcBindings({ getImBindingReads }: ImBindingsDeps): Record<string, HostIpcBinding> {
  const reads = () => getImBindingReads?.() ?? throwIpcError('PRECONDITION_FAILED', 'IM bindings are not ready');
  return {
    [IM_BINDING_LIST]: (_args, ctx) => reads().list(ctx),
    [IM_BINDING_RESOLVE]: ([sessionId], ctx) => {
      if (typeof sessionId !== 'string' || !sessionId.trim()) throwIpcError('INVALID_PARAMS', 'A session is required');
      return reads().resolve(sessionId, ctx);
    },
  };
}
