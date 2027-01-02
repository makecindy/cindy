export interface DbTransport {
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

export class DbLateReply {
  private readonly unregister: () => void;
  private listener: (() => void) | undefined;
  private settled = false;

  constructor(unregister: () => void) {
    this.unregister = unregister;
  }

  settle(): void {
    const listener = this.listener;
    this.settled = true;
    this.listener = undefined;
    listener?.();
  }

  listen(listener: () => void): void {
    if (this.settled) listener();
    else this.listener = listener;
  }

  release(): void {
    this.listener = undefined;
    this.unregister();
  }
}

const lateReplies = new WeakMap<object, DbLateReply>();

export function linkDbTransportLateReply(error: Error, lateReply: DbLateReply): void {
  lateReplies.set(error, lateReply);
}

export function dbTransportLateReply(error: unknown): DbLateReply | undefined {
  return typeof error === 'object' && error !== null ? lateReplies.get(error) : undefined;
}

export function isDbTransportOutcomeUnknown(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === DB_TRANSPORT_OUTCOME_UNKNOWN
  );
}

export function isDbTransportFailure(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === DB_TRANSPORT_NOT_SENT || code === DB_TRANSPORT_OUTCOME_UNKNOWN || code === DB_RPC_CANCELLED;
}

export interface DbTransportTerminationInfo {
  code: number | null;
  signal: string | null;
  error?: Error;
}

export function startDbRequest(state?: Int32Array): void {
  if (state && Atomics.exchange(state, 0, 1) !== 0) {
    throw new Error('db worker RPC cancelled before execution');
  }
}

export function admitWorkerTransaction(state: Int32Array, requestAdmission: () => void) {
  Atomics.store(state, 0, 0);
  requestAdmission();
  Atomics.wait(state, 0, 0, 5000);
  if (Atomics.load(state, 0) !== 1) throw new Error('[PERMISSION_DENIED] Member transaction expired');
}

export interface RpcRequest {
  memberFence?: import('../../device-link/memberWriteFence.js').MemberFence;
  memberAdmission?: Int32Array;
  startState?: Int32Array;
  id: number;
  op: string;
  args?: unknown;
}

export interface SlowWriteTiming {
  cpuMs?: number;
  lockMs?: number;
  statementsMs?: number;
  commitMs?: number;
  contentChars?: number;
  walPages?: number;
  walCheckpointedPages?: number;
}

export interface RpcTiming { startedAt: number; finishedAt: number; slowWrite?: SlowWriteTiming }

export type RpcResponse = (
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: string; message: string; stack?: string } }) & { timing?: RpcTiming };

export type CorruptionEvent = {
  code: string;
  message: string;
  stack?: string;
};

export type WorkerEvent =
  | { event: 'log'; payload: LogEvent }
  | { event: 'vec-status'; payload: VecStatusEvent }
  | { event: 'corruption'; payload: CorruptionEvent };

export type WorkerMessage = RpcResponse | WorkerEvent | { memberAdmission: number; committing?: boolean };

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
