/**
 * 把用户的原话变成可验收的工单，再交给派单策略选路线。
 *
 * 这里取代的是“让前台模型自己填工单”——实测它会传空能力列表、预算按 0 算，
 * 还会为了找工具多花一圈额度。任务类型、所需能力、预算都由宿主按事实生成，
 * 用户只在需要时覆盖。
 */
import {
  inferTaskType,
  selectRoute,
  type CatalogEfforts,
  type RouteCandidate,
  type RouteDecision,
  type RouteRequest,
  type RouteTaskType,
  type RouteTuple,
} from '@cindy/model-providers';

export { inferTaskType };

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

/**
 * 按原话里的动词与产物推断任务类型；两者都不像时按普通问答处理。
 * 分类只有一份实现（`@cindy/model-providers` 的 `inferTaskType`）：试算界面和
 * 后台工单必须给出同一个答案，否则同一句话在界面上和实际派单里会走不同榜。
 */
export function buildWorkOrder(input: WorkOrderInput): RouteRequest {
  const taskType = input.taskType ?? inferTaskType(input.request);
  const customAcceptance = input.acceptance?.trim();
  const usesDefaultAcceptance = !customAcceptance;
  const acceptance = customAcceptance || defaultAcceptance(taskType);
  return {
    frontDesk: input.frontDesk,
    taskType: taskType as RouteTaskType,
    originalRequest: input.request,
    acceptance,
    requiredCapabilities: [...(input.requiredCapabilities ?? defaultCapabilities(taskType))],
    budgetCents: input.budgetCents,
    qualityGap: input.qualityGap ?? 20,
    // 机器验收只对宿主自己生成的验收语成立；调用方给了自己的验收（常见是人工复核）
    // 时按人工算，别把人工验收的成本抹掉。
    acceptanceMachineCheckable: input.acceptanceMachineCheckable
      ?? (usesDefaultAcceptance && taskType === 'code'),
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
