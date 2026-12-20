export type ResidentExecutorState =
  | 'starting'
  | 'running'
  | 'restarting'
  | 'unresponsive'
  | 'circuit_open'
  | 'ended'
  | 'stopping'
  | 'stopped'
  | 'unknown';

export interface ResidentExecutorStatusInput {
  state: string;
  startedAt?: number | null;
  restartCount?: number;
  memoryMb?: number | null;
  lastError?: string | null;
  pid?: number | null;
}

export interface ResidentExecutorStatus {
  state: ResidentExecutorState;
  startedAt: number | null;
  restartCount: number;
  memoryMb: number | null;
  lastError: string | null;
  pid: number | null;
}

export const UNKNOWN_RESIDENT_EXECUTOR: ResidentExecutorStatus = {
  state: 'unknown',
  startedAt: null,
  restartCount: 0,
  memoryMb: null,
  lastError: null,
  pid: null,
};

const VISIBLE_STATE: Record<string, ResidentExecutorState> = {
  starting: 'starting',
  ready: 'running',
  busy: 'running',
  backoff: 'restarting',
  circuit_open: 'circuit_open',
  stopping: 'stopping',
  stopped: 'stopped',
  completed: 'ended',
  failed: 'unresponsive',
  running: 'running',
  restarting: 'restarting',
  unresponsive: 'unresponsive',
  ended: 'ended',
  unknown: 'unknown',
};

export function projectResidentExecutorStatus(
  raw: ResidentExecutorStatusInput | null | undefined,
): ResidentExecutorStatus {
  if (!raw) return { ...UNKNOWN_RESIDENT_EXECUTOR };
  const state = VISIBLE_STATE[raw.state] ?? 'unknown';
  return {
    state,
    startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : null,
    restartCount: typeof raw.restartCount === 'number' && Number.isFinite(raw.restartCount)
      ? raw.restartCount
      : 0,
    memoryMb: typeof raw.memoryMb === 'number' ? raw.memoryMb : null,
    lastError: typeof raw.lastError === 'string' && raw.lastError ? raw.lastError : null,
    pid: typeof raw.pid === 'number' ? raw.pid : null,
  };
}
