/**
 * 持续运行执行体的界面投影。
 *
 * 监督器（下载的正式实现、Agent 工具、手机远程资源）读出来的是内部生命周期
 * 状态；界面只认这里的一组可见状态。投影只做映射，不猜测：读不到就是 unknown。
 *
 * ready 与 busy 都是「运行中」——忙碌只表示正在处理一件事，对用户不是另一种
 * 状态。stopped 不单独显示（自动化已停用），由界面连芯片一起隐藏。
 */

/** 六个可见状态 + 停止中 / 未知；stopped 是内部终态，界面不渲染。 */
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
  /** 监督器的内部状态（ResidentLeaseState 或 'unknown'）。 */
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
  // 执行体已经退出、监督器还没决定下一次拉起：对用户就是没有响应。
  failed: 'unresponsive',
};

/** 把 supervisor/远程资源读到的原始状态投影成界面状态；缺失一律 unknown。 */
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
