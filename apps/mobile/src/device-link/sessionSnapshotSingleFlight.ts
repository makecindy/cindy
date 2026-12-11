export type SessionSnapshotResource =
  'messages' | 'pending-interactions' | 'input-projection';

export interface SessionSnapshotRequestIdentity {
  deviceId: string;
  sessionId: string;
  connectionEpoch: number;
  subscriptionIdentity?: number | null;
  signal?: AbortSignal;
  resource: SessionSnapshotResource;
  variant: string;
}

export type SessionSnapshotScope = Pick<
  SessionSnapshotRequestIdentity,
  'deviceId' | 'sessionId' | 'connectionEpoch' | 'subscriptionIdentity' | 'signal'
>;

export type SessionMessageSnapshotFence =
  | { kind: 'detail'; generation: number }
  | { kind: 'unentered'; generation: number; resetEpoch: number };

export function sessionMessagesSnapshotVariant(
  limit: number,
  fence: SessionMessageSnapshotFence,
): string {
  return fence.kind === 'detail'
    ? `limit=${limit};authority=detail:${fence.generation}`
    : `limit=${limit};authority=unentered:${fence.generation}:${fence.resetEpoch}`;
}

export function sessionProjectionSnapshotVariant(
  authorityEpoch: number,
): string {
  return `authority=${authorityEpoch}`;
}

const snapshotReferenceIds = new WeakMap<object, number>();
let nextSnapshotReferenceId = 0;

export function sessionPendingInteractionsSnapshotVariant(
  snapshot: readonly unknown[],
): string {
  let id = snapshotReferenceIds.get(snapshot);
  if (id === undefined) {
    id = ++nextSnapshotReferenceId;
    snapshotReferenceIds.set(snapshot, id);
  }
  return `snapshot=${id}`;
}

interface SnapshotRead {
  promise: Promise<unknown>;
  cancel(): void;
}
export class SnapshotReadSupersededError extends Error {
  constructor() {
    super('Remote sync superseded');
    this.name = 'SnapshotReadSupersededError';
  }
}
const inFlightSessionSnapshotRequests = new Map<string, SnapshotRead>();

function requestKey(identity: SessionSnapshotRequestIdentity): string {
  return JSON.stringify([
    identity.deviceId,
    identity.sessionId,
    identity.connectionEpoch,
    identity.subscriptionIdentity ?? null,
    identity.resource,
    identity.variant,
  ]);
}

export function runSessionSnapshotSingleFlight<T>(
  identity: SessionSnapshotRequestIdentity,
  read: () => Promise<T>,
): Promise<T> {
  if (identity.signal?.aborted) return Promise.reject(new SnapshotReadSupersededError());
  const key = requestKey(identity);
  const current = inFlightSessionSnapshotRequests.get(key);
  if (current) {
    invalidateOnCancellation(key, current, identity.signal);
    return current.promise as Promise<T>;
  }

  let request: Promise<T>;
  try {
    request = read();
  } catch (error) {
    request = Promise.reject(error);
  }
  let cancel!: () => void;
  const shared = new Promise<T>((resolve, reject) => {
    cancel = () => reject(new SnapshotReadSupersededError());
    void request.then(resolve, reject);
  });
  const entry: SnapshotRead = { promise: shared, cancel };
  inFlightSessionSnapshotRequests.set(key, entry);
  invalidateOnCancellation(key, entry, identity.signal);
  const clear = () => {
    if (inFlightSessionSnapshotRequests.get(key) === entry) {
      inFlightSessionSnapshotRequests.delete(key);
    }
  };
  void shared.then(clear, clear);
  return shared;
}

function invalidateOnCancellation(key: string, entry: SnapshotRead, signal?: AbortSignal): void {
  if (!signal) return;
  const invalidate = () => {
    if (inFlightSessionSnapshotRequests.get(key) === entry) inFlightSessionSnapshotRequests.delete(key);
    entry.cancel();
  };
  signal.addEventListener('abort', invalidate, { once: true });
  const clear = () => signal.removeEventListener('abort', invalidate);
  void entry.promise.then(clear, clear);
}

export function runSessionMessagesSnapshotSingleFlight<T>(
  scope: SessionSnapshotScope,
  limit: number,
  fence: SessionMessageSnapshotFence,
  read: () => Promise<T>,
): Promise<T> {
  return runSessionSnapshotSingleFlight(
    {
      ...scope,
      resource: 'messages',
      variant: sessionMessagesSnapshotVariant(limit, fence),
    },
    read,
  );
}

export function runSessionPendingInteractionsSnapshotSingleFlight<T>(
  scope: SessionSnapshotScope,
  snapshot: readonly unknown[],
  read: () => Promise<T>,
): Promise<T> {
  return runSessionSnapshotSingleFlight(
    {
      ...scope,
      resource: 'pending-interactions',
      variant: sessionPendingInteractionsSnapshotVariant(snapshot),
    },
    read,
  );
}

export function runSessionProjectionSnapshotSingleFlight<T>(
  scope: SessionSnapshotScope,
  authorityEpoch: number,
  read: () => Promise<T>,
): Promise<T> {
  return runSessionSnapshotSingleFlight(
    {
      ...scope,
      resource: 'input-projection',
      variant: sessionProjectionSnapshotVariant(authorityEpoch),
    },
    read,
  );
}

type AsyncRead = () => Promise<unknown>;
type ReadResults<Reads extends readonly AsyncRead[]> = {
  [Index in keyof Reads]: Awaited<ReturnType<Reads[Index]>>;
};

export async function runConnectionScopedSessionMetadataRead<T>(
  read: () => Promise<T>,
  isCurrent: () => boolean,
  commit: (value: T) => void,
): Promise<T> {
  const value = await read();
  if (isCurrent()) commit(value);
  return value;
}

export async function readProgressiveMessageWindow<Metadata, History>(options: {
  readMetadata(): Promise<Metadata>;
  readMessages(): Promise<History>;
  eager: boolean;
  shouldReadMessages(metadata: Metadata): boolean;
  isCurrent(): boolean;
  commitMessages(history: History): void;
}): Promise<{ metadata: Metadata; history: History | null }> {
  const messages = () => runConnectionScopedSessionMetadataRead(
    options.readMessages, options.isCurrent, options.commitMessages,
  );
  const metadata = options.readMetadata();
  const history = options.eager
    ? messages()
    : metadata.then((value) => options.isCurrent() && options.shouldReadMessages(value) ? messages() : null);
  const [metadataValue, historyValue] = await waitForIndependentSnapshotReads([metadata, history] as const);
  return { metadata: metadataValue, history: historyValue };
}

export async function waitForIndependentSnapshotReads<T extends readonly unknown[]>(
  reads: { [K in keyof T]: Promise<T[K]> },
): Promise<T> {
  const results = await Promise.allSettled(reads);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
  return results.map((result) => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

export async function settleProgressiveSnapshot<T>(
  read: Promise<T>,
  commit: (value: T) => void,
): Promise<PromiseSettledResult<T>> {
  try {
    const value = await read;
    commit(value);
    return { status: 'fulfilled', value };
  } catch (reason) {
    return { status: 'rejected', reason };
  }
}

export function runIndependentSnapshotReads<Reads extends readonly AsyncRead[]>(
  reads: Reads,
  retry: <T>(read: () => Promise<T>) => Promise<T>,
): Promise<ReadResults<Reads>> {
  return Promise.all(reads.map((read) => retry(read))) as Promise<
    ReadResults<Reads>
  >;
}
