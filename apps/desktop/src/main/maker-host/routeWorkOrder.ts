/**
 * 把用户的原话变成可验收的工单，再交给派单策略选路线。
 *
 * 这里取代的是“让前台模型自己填工单”——实测它会传空能力列表、预算按 0 算，
 * 还会为了找工具多花一圈额度。任务类型、所需能力、预算都由宿主按事实生成，
 * 用户只在需要时覆盖。
 */
import {
  selectRoute,
  type CatalogEfforts,
  type RouteCandidate,
  type RouteDecision,
  type RouteRequest,
  type RouteTaskType,
  type RouteTuple,
} from '@cindy/model-providers';

export type WorkOrderTaskType = 'code' | 'document' | 'qa';

export interface WorkOrderInput {
  /** 用户原话，原样保留进工单。 */
  request: string;
  /** 用户这次最多愿意花多少（美分）。缺省时不允许自动派单到付费路线。 */
  budgetCents: number;
  frontDesk: RouteTuple;
  /** 用户或调用方显式指定的任务类型；省略时按原话推断。 */
  taskType?: WorkOrderTaskType;
  acceptance?: string;
  /** 验收能否由机器判定（决定派单后还要不要花一轮复核）。 */
  acceptanceMachineCheckable?: boolean;
  qualityGap?: number;
  requiredCapabilities?: readonly string[];
  preferredRoute?: RouteTuple;
  remainingSeconds?: number;
}

const CODE_HINTS = /(代码|函数|脚本|测试|编译|重构|修\s*bug|报错|异常|正则|SQL|接口|class|def |function )/i;
const DOC_HINTS = /(总结|整理|提取|归类|分组|待办|会议记录|公告|合同|邮件|表格|JSON|字段)/i;

/** 按原话里的动词与产物推断任务类型；两者都不像时按普通问答处理。 */
export function inferTaskType(text: string): WorkOrderTaskType {
  if (CODE_HINTS.test(text)) return 'code';
  if (DOC_HINTS.test(text)) return 'document';
  return 'qa';
}

export function buildWorkOrder(input: WorkOrderInput): RouteRequest {
  const taskType = input.taskType ?? inferTaskType(input.request);
  const acceptance = input.acceptance?.trim() || defaultAcceptance(taskType);
  return {
    frontDesk: input.frontDesk,
    taskType: taskType as RouteTaskType,
    originalRequest: input.request,
    acceptance,
    requiredCapabilities: [...(input.requiredCapabilities ?? defaultCapabilities(taskType))],
    budgetCents: input.budgetCents,
    qualityGap: input.qualityGap ?? 20,
    acceptanceMachineCheckable: input.acceptanceMachineCheckable ?? taskType === 'code',
    ...(input.preferredRoute ? { preferredRoute: input.preferredRoute } : {}),
    ...(input.remainingSeconds !== undefined ? { remainingSeconds: input.remainingSeconds } : {}),
  };
}

function defaultCapabilities(taskType: WorkOrderTaskType): string[] {
  return taskType === 'code' ? ['text', 'terminal'] : ['text'];
}

function defaultAcceptance(taskType: WorkOrderTaskType): string {
  return taskType === 'code' ? '代码可运行且通过验收断言' : '内容覆盖请求里的全部事实';
}

/** 选路线；工单不合法时抛出 RoutePolicyError，由调用方转成可读错误。 */
export function planRoute(
  input: WorkOrderInput,
  candidates: readonly RouteCandidate[],
  catalog: CatalogEfforts,
): RouteDecision {
  return selectRoute(buildWorkOrder(input), candidates, catalog);
}
