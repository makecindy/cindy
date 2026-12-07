import type {
  PreRunHookRunResult,
  RunStatus,
  Schedule,
  ScheduleResidentConfig,
  ScheduleWebhookEvent,
  ScheduleRunTrigger,
} from '../types.js';

export class ScheduleQueueInterruptedError extends Error {}

export interface PreRunHookCompletionOutcome {
  quietFailure?: boolean;
}

export interface ChildRunInput {
  sessionId?: string;
  status: RunStatus;
  resultText?: string;
  errorMsg?: string;
}

export interface FireContext {
  runId: string;
  firedAt: number;
  timed?: boolean;
  assertFireContext?: () => void;
  resumeSessionId?: string;
  deferToCaller?: boolean;
  canDispatch?: () => boolean;
  confirmDispatch?: () => Promise<boolean>;
  webhook?: { events: ScheduleWebhookEvent[]; omitted: number };
  expectedPreRunWorkingDir?: string;
  trigger?: ScheduleRunTrigger;
  signal: AbortSignal;
  onSessionBound?: (sessionId: string) => Promise<void> | void;
  onTurnActive?: (sessionId: string) => void;
  createChildRun?: (input: ChildRunInput) => Promise<string>;
  onPreRunHookCompleted?: (
    result: PreRunHookRunResult,
  ) => Promise<PreRunHookCompletionOutcome | void> | PreRunHookCompletionOutcome | void;
  onQueueWaitStart?: () => void;
  endQueueWait?: (reclaimSlot: boolean) => boolean;
  onRunnerNotified?: (kind: 'success' | 'failure') => void;
  onProgress?: () => void;
}

export const TASK_MOVING_DEFER_REASON = 'task-moving';

export interface FireResult {
  sessionId: string;
  resultText?: string;
  deferred?: boolean;
  deferRetryMs?: number;
  deferReason?: string;
  skipped?: boolean;
  /**
   * true = 本轮是空转结局（spec「安静结局」）：事件处理完但无事可报。engine 据此：
   * 照常记录成功，但落库生而已读（readAt）且 completed 事件带 silenced——不亮红点、
   * 不外发成功通知。失败与人工停止不受影响（异常必须可见）。
   */
  quiet?: boolean;
}

/** 持续运行投递钩子的入参（spec「触发是投递」）。 */
export interface ResidentExecutorEnsureInput {
  schedule: Schedule;
  /** 生效阈值（默认值已补齐）。 */
  config: Required<ScheduleResidentConfig>;
  /** 中止信号：本轮被暂停/删除/应用停止中止时触发。 */
  signal: AbortSignal;
}

/** 放掉执行体钩子的入参。 */
export interface ResidentExecutorReleaseInput {
  schedule: Schedule;
  signal: AbortSignal;
}

export interface ScheduleRunner {
  fire(schedule: Schedule, ctx: FireContext): Promise<FireResult>;
  /**
   * 持续运行：保证执行体已就绪（不存在则启动，存在则校验健康）。钩子在事件硬上限
   * （config.eventHardCapMs）内未返回即视为失败，本轮以「执行体未就绪」收尾；
   * 中止信号直达钩子。持续运行的投递（runner.fire）与一次性运行同一入口。
   */
  ensureResidentExecutor?(input: ResidentExecutorEnsureInput): Promise<void>;
  /**
   * 持续运行：放掉执行体（暂停/删除/停用/修改命令或阈值/应用停止）。实现方必须
   * 幂等：执行体不存在时安静返回。
   */
  releaseResidentExecutor?(input: ResidentExecutorReleaseInput): Promise<void>;
}
