export interface DbTransport {
  /** A preSend guard stays in the caller and runs synchronously at dispatch. */
  send<R = unknown>(op: string, args?: unknown, transferList?: unknown[], preSend?: () => void): Promise<R>;

  on(event: 'log', cb: (payload: LogEvent) => void): void;
  on(event: 'vec-status', cb: (payload: VecStatusEvent) => void): void;

  onTerminated(cb: (info: DbTransportTerminationInfo) => void): void;

  close(): Promise<void>;
}

export const DB_TRANSPORT_NOT_SENT = 'DB_TRANSPORT_NOT_SENT' as const;
export const DB_TRANSPORT_OUTCOME_UNKNOWN = 'DB_TRANSPORT_OUTCOME_UNKNOWN' as const;

export const DB_RPC_CANCELLED = 'DB_RPC_CANCELLED' as const;

export type DbTransportErrorCode =
  typeof DB_TRANSPORT_NOT_SENT | typeof DB_TRANSPORT_OUTCOME_UNKNOWN | typeof DB_RPC_CANCELLED;

export function createDbTransportError(
  code: DbTransportErrorCode,
  message: string,
  cause?: unknown,
): Error & { code: DbTransportErrorCode; cause?: unknown } {
  return Object.assign(new Error(message), {
    code,
    ...(cause === undefined ? {} : { cause }),
  });
}

export function isDbTransportOutcomeUnknown(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === DB_TRANSPORT_OUTCOME_UNKNOWN
  );
}

export interface DbTransportTerminationInfo {
  code: number | null;
  signal: string | null;
  error?: Error;
}

// The worker and the caller on timeout both exchange the same shared word.
// Only the side that observes zero may start SQL or confirm its cancellation.
export function startDbRequest(state?: Int32Array): void {
  if (state && Atomics.exchange(state, 0, 1) !== 0) {
    throw new Error('db worker RPC cancelled before execution');
  }
}

export interface RpcRequest {
  startState?: Int32Array;
  collectTiming?: boolean;
  /** Local diagnostic spans need the same clock even when continuous collection is off. */
  monotonicTiming?: boolean;
  id: number;
  op: string;
  args?: unknown;
}

/** Epoch-aligned monotonic timestamps; never includes SQL or parameters. */
export interface RpcTiming {
  startedAt: number;
  finishedAt: number;
  /** Optional v2 clock: worker_threads share the host process monotonic clock.
   * Decimal strings avoid JSON/number precision loss; never a wall-clock join. */
  monotonic?: { pid: number; startedNs: string; finishedNs: string };
}

/** Local worker-thread endpoints only. Refuse legacy, foreign and reversed clocks;
 * result delivery includes serialization, enqueue and main-thread scheduling. */
export function localWorkerDurations(timing: RpcTiming | undefined, dispatchedNs: bigint, receivedNs: bigint) {
  const clock = timing?.monotonic;
  if (!clock || clock.pid !== process.pid || typeof clock.startedNs !== 'string'
    || typeof clock.finishedNs !== 'string' || !/^\d{1,24}$/.test(clock.startedNs)
    || !/^\d{1,24}$/.test(clock.finishedNs)) return null;
  const start = BigInt(clock.startedNs), finish = BigInt(clock.finishedNs);
  if (start < dispatchedNs || finish < start || receivedNs < finish) return null;
  const milliseconds = (ns: bigint) => Number(ns) / 1e6;
  const values = { workerWait: milliseconds(start - dispatchedNs),
    workerExecution: milliseconds(finish - start), delivery: milliseconds(receivedNs - finish) };
  return Object.values(values).every(Number.isFinite) ? values : null;
}

export type RpcResponse = (
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: string; message: string; stack?: string } }) & { timing?: RpcTiming };

export type WorkerEvent =
  { event: 'rpc-transfer'; payload: { id: number; durationMs: number; origin: number } } |
  { event: 'log'; payload: LogEvent } | { event: 'vec-status'; payload: VecStatusEvent };

export type WorkerMessage = RpcResponse | WorkerEvent;

export type LogEvent = {
  level: 'debug' | 'info' | 'warn' | 'error';
  scope: string;
  payload: unknown;
};

export type VecStatusEvent = {
  loaded: boolean;
  version?: string;
  error?: string;
  expectedPath?: string;
};
