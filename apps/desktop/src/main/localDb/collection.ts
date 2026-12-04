import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { captureCollectionScope, withCollectionScope, collectionEnabled, collectionFingerprint, metric, observeCollection } from '../performance-trace/collection-context';
type QueryContext = { logicalQuery: string; logicalOperationId: string; cursor: string | null; snapshotVersion: string | null };
const context = new AsyncLocalStorage<QueryContext>();
export const dbCollectionContext = () => context.getStore();
export function noteDbSnapshot(version: string): void { const current = context.getStore(); if (current) current.snapshotVersion = collectionFingerprint(version); }
export function withDbCollection<T>(name: 'messages.list' | 'messages.view' | 'messages.work-details' | 'messages.around' | 'messages.around-client-id' | 'collection-control.synthetic-page', opts: unknown, token: unknown, run: () => Promise<T>): Promise<T> {
  if (!collectionEnabled('D05','desktop.database')) return run();
  const before = opts && typeof opts === 'object' ? (opts as {before?:unknown;beforeTs?:unknown;after?:unknown}) : undefined;
  const cursor = before?.before ?? before?.beforeTs ?? before?.after;
  const scope: QueryContext = { logicalQuery: name,
    logicalOperationId: typeof token === 'string' && /^db:[0-9]{10,16}:[0-9]{1,12}$/.test(token) ? token : `db-main:${randomUUID()}`,
    cursor: typeof cursor === 'string' || typeof cursor === 'number' ? collectionFingerprint(String(cursor)) : null,
    snapshotVersion: null };
  return withCollectionScope(captureCollectionScope(), () => context.run(scope, async () => {
    const start = performance.now();
    observeCollection('db.logical.start', 'D05', [], { ...scope, cursorReason: scope.cursor ? null : 'first-page-or-no-cursor' }, { operationId: scope.logicalOperationId });
    let outcome = 'completed';
    try { return await run(); } catch (error) { outcome = 'failed'; throw error; }
    finally { observeCollection('db.logical.complete', 'D05', [metric('executionAndQueue', performance.now()-start, 'ms')],
      { ...scope, outcome, snapshotReason: scope.snapshotVersion ? null : 'existing-query-does-not-return-snapshot' }, { operationId: scope.logicalOperationId }); }
  }));
}
