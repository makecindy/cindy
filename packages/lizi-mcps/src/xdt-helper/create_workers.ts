import { randomUUID } from 'node:crypto';

import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import { savedTeamCreationInput, type SavedTeamBatchMember } from '../orca/savedTeamCreation.js';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { okPayload, errorPayload, type ToolPayloadResult } from './_payload.js';
import {
  createWorkerSpecSchema,
  createdWorkerRosterMember,
  validateCreateWorkerModelGroup,
  workerCreationRoutePayload,
  workerHandoffPayload,
  toHostAgentDeviceId,
  toWorkerLimitPayload,
  type CreateWorkerControlResult,
  type CreateWorkerDeps,
  type CreateWorkerSpec,
  type InitialTaskState,
  type WorkerFileAccess,
  type WorkerLimitSnapshot,
  hardLimitSuggestions,
} from './create_worker.js';

const workersSchema = z
  .array(createWorkerSpecSchema)
  .min(2)
  .max(32)
  .superRefine((workers, ctx) => {
    const labels = new Set<string>();
    workers.forEach((worker, index) => {
      const canonical = worker.label.toLowerCase();
      if (labels.has(canonical)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'label'],
          message: `duplicate label in batch: ${worker.label}`,
        });
      }
      labels.add(canonical);
    });
  });

const DESCRIPTION = [
  '在当前 workflow 内批量创建 2-32 个 Orca worker session。',
  '用户一次要求创建多个 Worker 时必须使用本工具，不要并行或连续多次调用 create_worker。',
  '慢批次可返回 status=in_progress 和 batch_id，宿主继续按序创建；授权绑定当前回合时，调用保持至结算，期间仍可查询进度。调用超时或返回 in_progress 时，用 list_workers 的 creation_batches 查看每项创建和首单回执，切勿重新创建或派发。',
  '本工具按 workers 顺序创建并返回真实逐项终态；首次命中 WORKER_LIMIT_HARD_EXCEEDED 后立即停止，剩余项标记 skipped，不再调用 host。',
  '结果包含 request_count / attempted_count / success_count / failure_count / skipped_count / not_created_count、hard limit 快照、确定生成的 user_report，以及每个 label 对应的 worker/session 或失败原因。创建回执不明的项目单列 unknown_count，请勿重建。',
  '每个 initial_task 的正文要自包含：目标、背景、边界与交付要求写进正文，文件只作补充并给绝对路径。逐项结果的 file_access 说明该 Worker 能看到什么（lead_working_directory / own_worktree / explicit_directory / other_computer），initial_task_state 说明首条任务的真实状态（delivered 已送达 / queued 已排队 / unknown 送达未确认，请勿重派 / not_delivered 未送到 / none 未附任务）；创建成功不等于任务已完成。',
  'label 只需与团队里现有的 Worker 不同；已归档 Worker 的名字可以直接重新使用。Worker 只是出错时不必归档重建：它原样保留，可直接 send_to_worker 继续。',
  '工具返回后必须向用户逐字转告 user_report 并补充逐项结果；达到 hard limit 时同时转告 suggestions 中的调整设置、复用 Worker 或分批执行方案。',
  '每个 Worker 的 working_dir：可选，Worker 所在主机上已存在的绝对目录。省略时继承 Lead 任务记录的工作目录（启动时的目录），不会跟随之后 cd 进入的 worktree。希望共用你当前的 worktree（含 git worktree add 自建的）时，请显式传其绝对路径；需要独立的新 worktree 时用 new_worktree。显式 working_dir / new_worktree 按会话权限审批。指定 execution_device_id 时目录属于那台电脑，省略由那台分配；校验失败不回退。',
  '每个 Worker 可传 new_worktree: {} 新建自有 worktree，source_branch 可选，与 Lead 同一仓库时使用目标目录当前分支或提交，其他仓库默认先用仓库源分支记忆，失效退回当前分支，worktree_source 返回实际分支与原因；仅支持本机有提交的 Git 项目，不支持 SSH / execution_device_id。逐项成功结果的 working_dir 是实际启动目录，worktree 是归档时按普通任务规则回收的自有检出目录和新分支。',
  '每项 agent 可省略：使用用户在创建 Worker 面板手工提交过的组合；没选过需指定 agent。有适用的手工组合时，只传 model 可按目录推断 agent，歧义时须指定 agent；没有适用组合时需同时指定 agent。当用户按路由名/用途派活或未指定具体模型且存在匹配的自定义路由时，优先传 model_group（取 list_available_models 的 custom_routes[].id 或 merged_provider_routes[].id）由路由自动选路并持续托管该 Worker（支持搭配 execution_device_id / effort / fast，不能与 agent / model / provider_id / agent_device_id 同传）。记忆不可用且无法确定 agent 时该项返回 INVALID_PARAMS，指定 agent 后重试即可；其他项继续创建。返回实际 agent/model/provider/位置与 defaults 来源和回退原因。',
  'create_workers 建的是持久、UI 可见的 Orca workers，不是一次性 subagent。',
].join('\n');

const SAVED_TEAM_DESCRIPTION = DESCRIPTION
  .replace('在当前 workflow 内批量创建 2-32 个 Orca worker session。', '在当前协同中按顺序创建 Orca Worker：显式传入 workers 时为 2–32 人，使用常用团队模板时为 1–20 人。')
  .replace('本工具按 workers 顺序创建并返回真实逐项终态', '按传入列表或模板中的顺序创建并返回真实逐项终态')
  + '\n注: workers 和 saved_team_id 必须且只能传一个。传 saved_team_id 会把模板里的成员全部当作新成员追加，不与现有成员比对。用户要补齐时，先用 list_saved_teams 和 list_workers 对比，对比结果不明确时先问用户。显式参数能完整保留模板设置时，用 workers 只创建缺少的成员，只缺一位时用 create_worker。遇到无法保留的设置（如独立对话，或成员指定了固定权限模式），先向用户说明差别，得到确认后再创建。用常用团队时可同时传 expected_revision；找不到模板或版本冲突时不会创建成员。模型或目录失效、设备无权限等问题会逐项说明；已创建的成员会保留。模板只创建成员，不派发任务；成员建好后，有具体任务再派。本机创建仍会有 Worker 就绪的占位回合。模板里的 Full access 不代表用户已授权，仍须通过现有审批。';

interface CreatedWorkerResult {
  label: string;
  role: string;
  agent: CreateWorkerSpec['agent'];
  status: 'created';
  worker_id: string;
  worker_session_id: string;
  working_dir?: string;
  worktree?: { path: string; branch: string };
  dispatched?: boolean;
  dispatch_outcome?: unknown;
  queued_message_id?: string;
  initial_task_state: InitialTaskState;
  file_access: WorkerFileAccess;
  handoff_hint?: string;
  warning?: 'WORKER_LIMIT_SOFT_EXCEEDED';
}

interface FailedWorkerResult {
  label: string;
  role: string;
  agent: CreateWorkerSpec['agent'];
  status: 'failed' | 'skipped';
  error_code: string;
  hint: string;
}

type UnconfirmedWorkerResult = Omit<FailedWorkerResult, 'status'> & {
  status: 'unknown';
  initial_task_state: 'unknown' | 'none';
};
type BatchWorkerResult = CreatedWorkerResult | FailedWorkerResult | UnconfirmedWorkerResult;
type BatchStopReason = 'WORKER_LIMIT_HARD_EXCEEDED' | 'HOST_NOT_READY' | 'TEAM_ENDED_SKIPPED' | 'CONFLICT';

function baseResult(worker: CreateWorkerSpec) {
  return {
    label: worker.label,
    role: worker.role,
    agent: worker.agent,
  };
}

function hostNotReadySuggestions(): string[] {
  return [`等待 ${BRAND_NAME} 主进程协同服务就绪后，只重试未创建项。`];
}

function describeInitialTasks(states: readonly InitialTaskState[]): string {
  if (states.length === 0) return '';
  const count = (state: InitialTaskState) => states.filter((item) => item === state).length;
  const parts = [
    [count('delivered'), '已送达'],
    [count('queued'), '已排队、尚未开始'],
    [count('unknown'), '送达未确认，请勿重复派发'],
    [count('not_delivered'), '未送达'],
    [count('none'), '未附任务'],
  ].flatMap(([total, text]) => (total ? [`${total} 个${text}`] : []));
  const pending = count('delivered') + count('queued') > 0
    ? '任务送达不代表已完成，各 Worker 完成后会回报。'
    : '';
  return `已创建的 Worker 首条任务：${parts.join('，')}。${pending}`;
}

function buildUserReport(params: {
  requestCount: number;
  successCount: number;
  failureCount: number;
  skippedCount: number;
  stopReason: BatchStopReason | undefined;
  limit: WorkerLimitSnapshot | undefined;
  initialTaskStates: readonly InitialTaskState[];
  unknownCount: number;
}): string {
  const notCreatedCount = params.failureCount + params.skippedCount;
  const unconfirmed = params.unknownCount ? `，另有 ${params.unknownCount} 个创建结果未确认，请勿重复创建` : '';
  const base = `本批请求创建 ${params.requestCount} 个 Worker，实际创建成功 ${params.successCount} 个，创建失败 ${params.failureCount} 个，未尝试 ${params.skippedCount} 个，共 ${notCreatedCount} 个未创建${unconfirmed}`;
  const tasks = describeInitialTasks(params.initialTaskStates);
  if (params.stopReason === 'WORKER_LIMIT_HARD_EXCEEDED' && params.limit) {
    return `${base}；当前 hard limit 为 ${params.limit.workerHardLimit}，已占用 ${params.limit.occupiedSlots} 个槽位。可在协同设置中提高 hard limit、复用已有 Worker，或归档不再需要的 Worker 后分批执行剩余任务。${tasks}`;
  }
  if (params.stopReason === 'TEAM_ENDED_SKIPPED') return `${base}；协同已结束或更换，未再创建剩余成员。${tasks}`;
  if (params.stopReason === 'HOST_NOT_READY') {
    return `${base}；${BRAND_NAME} 主进程协同服务尚未就绪，请等待服务就绪后只重试未创建项。${tasks}`;
  }
  return `${base}。${tasks}`;
}

type BatchReceipt = { batch_id: string; status: string; results: object[]; user_report: string };
type StoredReceipt = BatchReceipt | { snapshot: () => BatchReceipt; settled: AbortSignal };
type BatchStore = Map<string, Map<string, StoredReceipt>>;
export function createWorkerBatchStore(currentOwner: () => object | null) {
  const owners = new WeakMap<object, BatchStore>();
  return () => {
    const owner = currentOwner();
    if (!owner) return undefined;
    let store = owners.get(owner);
    if (!store) {
      store = new Map();
      owners.set(owner, store);
    }
    return store;
  };
}

export const DEFAULT_BATCH_CONCURRENCY = 4;

export interface WorkerBatchContext {
  getWorkerBatchStore?: ReturnType<typeof createWorkerBatchStore>;
  requiresActiveBatchTurn?: () => boolean;
  batchConcurrency?: number;
}

function resolveBatchConcurrency(requested: number | undefined, count: number): number {
  const raw = typeof requested === 'number' && Number.isFinite(requested)
    ? Math.floor(requested)
    : DEFAULT_BATCH_CONCURRENCY;
  return Math.max(1, Math.min(raw, Math.max(1, count)));
}

function isBatchStopError(
  errorCode: string,
  hasTeamCheck: boolean,
): errorCode is Exclude<BatchStopReason, 'TEAM_ENDED_SKIPPED'> {
  return (
    errorCode === 'WORKER_LIMIT_HARD_EXCEEDED'
    || errorCode === 'HOST_NOT_READY'
    || (hasTeamCheck && errorCode === 'CONFLICT')
  );
}

function skipHintForStopReason(stopReason: BatchStopReason): string {
  if (stopReason === 'TEAM_ENDED_SKIPPED') return '本批绑定的协同已结束或更换，未尝试创建。';
  if (stopReason === 'WORKER_LIMIT_HARD_EXCEEDED') return '同批已达到 Worker hard limit，未再调用 host 创建。';
  if (stopReason === 'CONFLICT') return '常用团队已更新，未再创建剩余成员。';
  return `${BRAND_NAME} 主进程协同服务尚未就绪，未再调用 host 创建。`;
}

function pickLimitSnapshot(
  limitByIndex: readonly (WorkerLimitSnapshot | undefined)[],
  settledResults: readonly BatchWorkerResult[],
  stopReason: BatchStopReason | undefined,
): WorkerLimitSnapshot | undefined {
  if (stopReason === 'WORKER_LIMIT_HARD_EXCEEDED') {
    for (let index = 0; index < settledResults.length; index += 1) {
      const entry = settledResults[index];
      if (entry?.status === 'failed' && entry.error_code === 'WORKER_LIMIT_HARD_EXCEEDED' && limitByIndex[index]) {
        return limitByIndex[index];
      }
    }
  }
  let chosen: WorkerLimitSnapshot | undefined;
  for (const snapshot of limitByIndex) {
    if (!snapshot) continue;
    if (!chosen || snapshot.occupiedSlots >= chosen.occupiedSlots) {
      chosen = snapshot;
    }
  }
  return chosen;
}

export function readWorkerCreationBatches(store: BatchStore | undefined, lead: string) {
  return Array.from(store?.get(lead)?.values() ?? [], receipt => 'snapshot' in receipt ? receipt.snapshot() : receipt);
}

export async function waitForWorkerCreationBatch(store: BatchStore | undefined, lead: string, id: string) {
  const receipt = store?.get(lead)?.get(id);
  if (!receipt || !('settled' in receipt) || receipt.settled.aborted) return;
  await new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      receipt.settled.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, 25_000);
    receipt.settled.addEventListener('abort', finish, { once: true });
  });
}

async function runBatch(
  deps: CreateWorkerDeps,
  leadSessionId: string,
  workers: SavedTeamBatchMember[],
  results: Array<BatchWorkerResult | undefined>,
  inFlight: Set<number>,
  batchConcurrency: number | undefined,
  isTeamCurrent?: () => Promise<boolean>,
) {
  const concurrency = resolveBatchConcurrency(batchConcurrency, workers.length);
  const limitByIndex: Array<WorkerLimitSnapshot | undefined> = Array.from({ length: workers.length });
  const activePromises = new Set<Promise<void>>();
  let stopTrigger: { index: number; reason: BatchStopReason } | undefined;
  let hasFatalError = false;
  let fatalError: unknown;

  const recordStop = (index: number, reason: BatchStopReason) => {
    if (!stopTrigger || index < stopTrigger.index) {
      stopTrigger = { index, reason };
    }
  };

  const recordRejection = (error: unknown) => {
    if (!hasFatalError) {
      hasFatalError = true;
      fatalError = error;
    }
  };

  const startWorker = (index: number, worker: SavedTeamBatchMember) => {
    const modelGroupError = worker.templateError ?? validateCreateWorkerModelGroup(worker);
    if (modelGroupError) {
      results[index] = {
        ...baseResult(worker),
        status: 'failed',
        error_code: 'INVALID_PARAMS',
        hint: modelGroupError,
      };
      return;
    }

    inFlight.add(index);
    const handleResult = (result: CreateWorkerControlResult) => {
      inFlight.delete(index);
      if (isTeamCurrent && !result.ok && result.errorCode === 'TEAM_ENDED_SKIPPED') {
        results[index] = {
          ...baseResult(worker),
          status: 'skipped',
          error_code: 'TEAM_ENDED_SKIPPED',
          hint: skipHintForStopReason('TEAM_ENDED_SKIPPED'),
        };
        recordStop(index, 'TEAM_ENDED_SKIPPED');
        return;
      }
      if (!result.ok && result.errorCode === 'DELIVERY_UNKNOWN') {
        results[index] = {
          ...baseResult(worker),
          status: 'unknown',
          initial_task_state: worker.initial_task ? 'unknown' : 'none',
          error_code: result.errorCode,
          hint: result.message,
        };
        return;
      }
      if (result.limit) limitByIndex[index] = result.limit;

      if (result.ok) {
        results[index] = {
          ...baseResult(worker),
          ...workerCreationRoutePayload(result, worker.agent),
          ...workerHandoffPayload(worker, result),
          status: 'created',
          worker_id: result.workerId,
          worker_session_id: result.workerSessionId,
          ...(result.workingDir !== undefined ? { working_dir: result.workingDir } : {}),
          ...(result.worktree ? { worktree: result.worktree } : {}),
          ...(result.dispatched !== undefined ? { dispatched: result.dispatched } : {}),
          ...(result.dispatchOutcome ? { dispatch_outcome: result.dispatchOutcome } : {}),
          ...(result.queuedMessageId ? { queued_message_id: result.queuedMessageId } : {}),
          ...(result.softLimitExceeded ? { warning: 'WORKER_LIMIT_SOFT_EXCEEDED' as const } : {}),
        };
        return;
      }

      results[index] = {
        ...baseResult(worker),
        status: 'failed',
        error_code: result.errorCode,
        hint: result.message,
      };
      if (isBatchStopError(result.errorCode, Boolean(isTeamCurrent))) {
        recordStop(index, result.errorCode);
      }
    };

    let invocation: Promise<CreateWorkerControlResult>;
    try {
      invocation = Promise.resolve(deps.createWorker({
        leadSessionId,
        role: worker.role,
        ...(worker.bot_id !== undefined ? { botId: worker.bot_id } : {}),
        agent: worker.agent,
        model: worker.model,
        providerId: worker.provider_id,
        ...(worker.model_group !== undefined ? { modelGroup: worker.model_group } : {}),
        effort: worker.effort,
        fast: worker.fast,
        label: worker.label,
        ...(worker.working_dir !== undefined ? { workingDir: worker.working_dir } : {}),
        ...(worker.images ? { initialTaskImages: worker.images } : {}),
        ...(worker.new_worktree !== undefined ? { worktree: worker.new_worktree.source_branch === undefined ? {} : { sourceBranch: worker.new_worktree.source_branch } } : {}),
        ...(worker.execution_device_id !== undefined ? { executionDeviceId: worker.execution_device_id } : {}),
        ...toHostAgentDeviceId(worker.agent_device_id),
        initialTask: worker.initial_task,
        ...(worker.initial_task ? { retryRejectedInitialTask: true } : {}),
        ...(worker.savedTeam ? { savedTeam: worker.savedTeam } : {}),
      }));
    } catch (error) {
      recordRejection(error);
      return;
    }

    const tracked: Promise<void> = invocation.then(
      (result) => {
        activePromises.delete(tracked);
        handleResult(result);
      },
      (error) => {
        activePromises.delete(tracked);
        recordRejection(error);
      },
    );
    activePromises.add(tracked);
  };

  try {
    for (let index = 0; index < workers.length; index += 1) {
      while (activePromises.size >= concurrency) {
        await Promise.race(activePromises);
      }
      if (hasFatalError || stopTrigger) break;
      if (isTeamCurrent && !(await isTeamCurrent())) {
        recordStop(index, 'TEAM_ENDED_SKIPPED');
        break;
      }
      if (hasFatalError || stopTrigger) break;
      startWorker(index, workers[index]!);
      if (index + 1 < workers.length && activePromises.size < concurrency) {
        await Promise.resolve();
      }
    }
  } catch (error) {
    recordRejection(error);
  }

  if (activePromises.size > 0) {
    await Promise.all(activePromises);
  }
  if (hasFatalError) throw fatalError;

  const stopReason = stopTrigger?.reason;
  if (stopReason) {
    const skipHint = skipHintForStopReason(stopReason);
    for (let index = 0; index < workers.length; index += 1) {
      if (results[index]) continue;
      results[index] = {
        ...baseResult(workers[index]!),
        status: 'skipped',
        error_code: stopReason,
        hint: skipHint,
      };
    }
  }

  const settledResults = results as BatchWorkerResult[];
  const successCount = settledResults.filter((item) => item.status === 'created').length;
  const failureCount = settledResults.filter((item) => item.status === 'failed').length;
  const unknownCount = settledResults.filter((item) => item.status === 'unknown').length;
  const skippedCount = settledResults.filter((item) => item.status === 'skipped').length;
  const attemptedCount = successCount + failureCount + unknownCount;
  const notCreatedCount = failureCount + skippedCount;
  const limit = pickLimitSnapshot(limitByIndex, settledResults, stopReason);
  const userReport = buildUserReport({
    requestCount: workers.length,
    successCount,
    failureCount,
    unknownCount,
    skippedCount,
    stopReason,
    limit,
    initialTaskStates: settledResults.flatMap((item) => (item.status === 'created' ? [item.initial_task_state] : [])),
  });
  const payload = {
    request_count: workers.length,
    attempted_count: attemptedCount,
    success_count: successCount,
    failure_count: failureCount,
    skipped_count: skippedCount,
    not_created_count: notCreatedCount,
    ...(unknownCount ? { unknown_count: unknownCount } : {}),
    stopped_early: stopReason !== undefined,
    ...(stopReason ? { stop_reason: stopReason } : {}),
    ...(limit ? { limit: toWorkerLimitPayload(limit) } : {}),
    user_report: userReport,
    results: settledResults,
    suggestions: stopReason === 'WORKER_LIMIT_HARD_EXCEEDED'
      ? hardLimitSuggestions()
      : stopReason === 'HOST_NOT_READY'
        ? hostNotReadySuggestions()
        : [],
  };
  return payload;
}

export async function runWorkerCreationBatch(
  deps: CreateWorkerDeps & WorkerBatchContext,
  lead: string,
  workers: SavedTeamBatchMember[],
  template?: { batchId: string; isTeamCurrent(): Promise<boolean>; teamReceipt?: Record<string, unknown> },
): Promise<ToolPayloadResult> {
  const receipt = await deps.captureRosterReceipt?.(lead);

  const slowBatches = deps.getWorkerBatchStore?.();
  const holdCall = deps.requiresActiveBatchTurn?.();
  const results: Array<BatchWorkerResult | undefined> = Array.from({ length: workers.length });
  const inFlight = new Set<number>();
  const createdMembers = () => results.flatMap(result => result?.status === 'created'
    ? [createdWorkerRosterMember(result.worker_id, result.label, result.role)] : []);
  const batchId = template?.batchId ?? randomUUID();
  const teamReceipt = template?.teamReceipt;
  const progress = (interrupted = false): BatchReceipt => ({
    ...teamReceipt,
    batch_id: batchId,
    status: interrupted ? 'interrupted' : 'in_progress',
    results: workers.map((worker, index) => {
      const settledResult = results[index];
      if (settledResult) return settledResult;
      const active = inFlight.has(index);
      const status = interrupted ? (active ? 'unknown' : 'skipped') : (active ? 'creating' : 'pending');
      let initialTask = 'none';
      if (worker.initial_task) initialTask = interrupted ? (active ? 'unknown' : 'not_delivered') : 'pending';
      return { ...baseResult(worker), status, initial_task_state: initialTask };
    }),
    user_report: interrupted
      ? '本批创建中断，最后尝试项的创建与首单结果未确认。请核对后再操作。'
      : '本批仍在按序创建。请在本轮用 list_workers 的 wait_for_batch 参数传入本 batch_id，取得终态后汇报，请勿重复创建或派发。',
  });
  let timer: ReturnType<typeof setTimeout>;
  let receipts: Map<string, StoredReceipt> | undefined;
  const settled = new AbortController();
  const recordProgress = () => {
    if (!slowBatches || receipts) return;
    receipts = slowBatches.get(lead) ?? new Map();
    slowBatches.set(lead, receipts);
    receipts.set(batchId, { snapshot: progress, settled: settled.signal });
  };
  if (template) recordProgress();
  const slow = new Promise<{ result: ToolPayloadResult; members: ReturnType<typeof createdMembers> }>(resolve => {
    timer = setTimeout(() => {
      if (!slowBatches) return;
      recordProgress();
      const snapshot = progress();
      if (!holdCall) resolve({ result: okPayload({ ...snapshot }), members: createdMembers() });
    }, 15_000);
  });
  const completion = runBatch(deps, lead, workers, results, inFlight, deps.batchConcurrency, template?.isTeamCurrent).then(payload => {
    const final = { ...teamReceipt, ...payload, batch_id: batchId, status: 'completed' };
    receipts?.set(batchId, final);
    const members = createdMembers();
    const reply = template ? final : payload;
    return payload.stop_reason === 'HOST_NOT_READY'
      ? { result: errorPayload('HOST_NOT_READY', `${BRAND_NAME} 主进程协同服务尚未就绪。`, reply), members }
      : payload.stop_reason === 'CONFLICT'
        ? { result: errorPayload('CONFLICT', '常用团队在确认期间发生变化，请重新读取并确认。', reply), members }
        : { result: okPayload(reply), members };
  }, () => {
    const snapshot = progress(true);
    receipts?.set(batchId, snapshot);
    return { result: errorPayload('INTERNAL', snapshot.user_report, { ...snapshot }), members: createdMembers() };
  }).finally(() => {
    settled.abort();
    clearTimeout(timer);
    if (receipts) {
      const retained = receipts;
      setTimeout(() => {
        retained.delete(batchId);
        if (!retained.size) slowBatches?.delete(lead);
      }, 60 * 60_000).unref();
    }
  });
  const { result, members } = await Promise.race([slow, completion]);
  if (members.length) receipt?.confirmMembers(members);
  return result;
}

export function registerCreateWorkersTool(
  registry: XdtHelperToolRegistry,
  deps: CreateWorkerDeps & WorkerBatchContext & { supportsSavedTeams?: boolean },
): void {
  const explicitWorkers = workersSchema.describe('按期望创建顺序排列的 Worker 定义；label 在本批内忽略大小写唯一');
  const handle = async (args: { workers?: CreateWorkerSpec[]; saved_team_id?: string; expected_revision?: number }) => {
    const ctx = deps.getSessionContext?.() ?? deps;
    if (!ctx.sessionId) return errorPayload('LEAD_NOT_SUPPORTED', '当前 session 类型不支持作为 Lead。');
    if (ctx.vendorOptions?.orcaRole === 'worker') {
      return errorPayload('WORKER_CANNOT_NEST',
        'create_workers 是 Orca Lead 批量创建 worker session 的入口，不是 subagent 入口；Worker session 不能嵌套创建 Orca Worker。');
    }
    if (args.saved_team_id !== undefined || args.expected_revision !== undefined || !args.workers) {
      return errorPayload('INVALID_PARAMS', 'workers 和 saved_team_id 必须且只能传一个；expected_revision 只能与 saved_team_id 一起传。');
    }
    return runWorkerCreationBatch(deps, ctx.sessionId, args.workers);
  };
  if (deps.supportsSavedTeams) {
    registry.register({
      name: 'create_workers', category: 'control', description: SAVED_TEAM_DESCRIPTION,
      inputShape: { workers: explicitWorkers.optional(), ...savedTeamCreationInput }, handler: handle,
    });
  } else {
    registry.register({
      name: 'create_workers', category: 'control', description: DESCRIPTION,
      inputShape: { workers: explicitWorkers }, handler: handle,
    });
  }
}
