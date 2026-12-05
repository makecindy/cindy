/**
 * 把活动目录摊成派单候选，再交给 `selectRoute` 决策。
 *
 * 这一层取代的是实验脚本里的手写候选：候选只来自本机真实可用的供应商 × 引擎 × 模型 ×
 * 推理档。三条硬规则：
 *   - 停用的供应商、停用的模型、被关闭的引擎路线一律不进候选（试算不能推荐用户关掉的东西）；
 *   - 目录没声明推理档的模型不进候选 —— 无法承诺一个档位，就不要凭空补一个；
 *   - 成本必须能说清口径：调用方给实测值，否则用 Arena 每任务中位成本；两者都没有就是未知，
 *     未知成本的路线会被 `selectRoute` 排除，而不是按统一常量假装便宜。
 *
 * 准入规则只有**一份实现**（`routableRoutes()`）：候选摊平与榜单目录都从它派生，
 * 任何新增的目录字段（停用、别名、付费、运行时开关……）只在这里加一次。供应商的
 * 连接态与停用态仍由 registry 决定，这里只做投影，不重新定义"供应商可用"。
 *
 * 不做 IO、不发请求；决策结果由调用方记录。
 */
import { isChatEligible } from './classification.js';
import { arenaCostCentsFor } from './modelLeaderboard.js';
import { selectRoute } from './routePolicy.js';
import type {
  CatalogEfforts,
  RouteCandidate,
  RouteDecision,
  RouteEngine,
  RouteTaskType,
  RouteTuple,
} from './routePolicy.js';

export interface ProviderModelEntry {
  id: string;
  efforts?: readonly string[];
  /** 该模型已被用户停用（ProviderView 摊平后的视图字段）。 */
  disabled?: boolean;
  /** 目录与发现元数据都没声明过档位：不补默认档，直接不进候选。 */
  effortsUnknown?: boolean;
  /** 需要另行付费开通的条目只用于只读展示，不能当作可执行路线。 */
  availability?: 'available' | 'requires_payment';
  /** 生命周期状态；`retired` 是客户端本地判定（远端已下架但 discovery 仍能发现）。 */
  status?: 'active' | 'alpha' | 'deprecated' | 'retired';
  /** 网关原生能力类型（'chat' / 'responses' / 'embedding' …）；判断走 `isChatEligible`。 */
  mode?: string;
  /** 厂商分组；`isChatEligible` 用它兜底判断是不是对话模型。 */
  group?: string;
}

export interface ProviderDirectoryEntry {
  id: string;
  connected?: boolean;
  /** 供应商被整体停用：一律不进候选。 */
  suspended?: boolean;
  /** 已并入别的供应商：只为旧路线解析保留，不是可派发的目标。 */
  subscriptionPoolAlias?: true;
  /** 已从目录移除：只用于重新添加连接。 */
  removed?: boolean;
  models?: Readonly<Record<string, readonly ProviderModelEntry[] | undefined>>;
  /** 引擎级开关；被关闭的路线不进候选。 */
  routing?: Readonly<Record<string, { disabled?: boolean } | undefined>>;
}

export interface CandidateOptions {
  /**
   * 本机实测的每任务成本上限（美分）。给了就是 `measured` 口径；
   * 不给则按每条路线自己的 Arena 每任务中位成本，口径记 `arena-median`。
   */
  costPerTaskCents?: number;
  /** 覆盖任务所需能力（缺省按任务类型推出）；这是**要求**，不会复制成候选自身能力。 */
  capabilities?: readonly string[];
}

/** 任务要求的能力：代码任务要能落地改动，其余只要有文本能力。 */
export function capabilitiesForTask(taskType: RouteTaskType): readonly string[] {
  return taskType === 'code' ? ['text', 'terminal'] : ['text'];
}

/**
 * 一条路线自身的能力。终端来自执行引擎（harness 提供 shell），不是模型属性：
 * 本地编码引擎都有终端；`acp` 走外部代理，能力由它自己声明，这里只认文本。
 */
export function capabilitiesForRoute(engine: RouteEngine): readonly string[] {
  return engine === 'acp' ? ['text'] : ['text', 'terminal'];
}

export interface RoutableRoute {
  engine: RouteEngine;
  provider: string;
  model: string;
  /** 目录为这条路线声明的推理档；一定非空（没声明的模型不出现）。 */
  efforts: readonly string[];
}

/**
 * 本机真正可路由的路线：唯一准入投影。
 *
 * 排除顺序（每条都对应一个真实事故）：未连接 / 停用供应商 → 合并别名 / 已移除 →
 * 路由表里没有这个运行时 / 运行时被关掉 → 停用模型 / 需付费开通 → 没声明推理档。
 * 调用方不要另写一份过滤：候选、榜单、工单都从这里取。
 */
const AGENT_ENGINES: ReadonlySet<string> = new Set(['claude-code', 'codex', 'pi', 'acp']);

export function routableRoutes(providers: readonly ProviderDirectoryEntry[]): RoutableRoute[] {
  const routes: RoutableRoute[] = [];
  for (const provider of providers) {
    if (provider.connected === false || provider.suspended === true) continue;
    // 合并别名与已移除的条目只为旧路线解析保留，不能当新派单的目标。
    if (provider.subscriptionPoolAlias === true || provider.removed === true) continue;
    for (const [engine, models] of Object.entries(provider.models ?? {})) {
      // 只认真实 agent 运行时（正向白名单）：目录里挂的图像/视频/语音等非对话条目
      // 不会因为多了一个字段就被当成可派发路线。
      if (!AGENT_ENGINES.has(engine)) continue;
      // 声明了路由表却没有这个运行时 → 这条路线跑不起来；完全没有路由表（旧数据/测试桩）
      // 时不据此判断，留给可用性字段说话。
      if (provider.routing !== undefined && provider.routing[engine] === undefined) continue;
      if (provider.routing?.[engine]?.disabled === true) continue;
      for (const model of models ?? []) {
        if (model.disabled === true || model.availability === 'requires_payment') continue;
        if (model.status === 'retired') continue;
        // 只有聊天模型能派单：判断复用 `classification.ts` 的 `isChatEligible`（含
        // `responses` 等对话模式与厂商分类兜底），不在这里另写一份 mode 白名单。
        if (!isChatEligible(model)) continue;
        const declared = [...new Set(model.efforts ?? [])];
        // 没有声明档位 → 没有可承诺的路线；留给调用方去补目录，不在这里编一个。
        if (model.effortsUnknown === true || declared.length === 0) continue;
        routes.push({ engine: engine as RouteEngine, provider: provider.id, model: model.id, efforts: declared });
      }
    }
  }
  return routes;
}

/** 只保留真正可路由的路线；未连接、停用、没有档位的都不进候选，也不会被误派。 */
export function candidatesFromProviders(
  providers: readonly ProviderDirectoryEntry[],
  taskType: RouteTaskType,
  options: CandidateOptions = {},
): { candidates: RouteCandidate[]; catalog: CatalogEfforts } {
  const measuredCost = options.costPerTaskCents;
  const candidates: RouteCandidate[] = [];
  const routes = routableRoutes(providers);
  for (const route of routes) {
    const capabilities = capabilitiesForRoute(route.engine);
    for (const effort of route.efforts) {
      const reference = arenaCostCentsFor(route.model, effort, taskType);
      const costCeilingCents = measuredCost ?? reference;
      candidates.push({
        engine: route.engine,
        provider: route.provider,
        model: route.model,
        effort,
        available: true,
        capabilities,
        ...(costCeilingCents === undefined ? {} : { costCeilingCents }),
        costSource: measuredCost === undefined ? 'arena-median' : 'measured',
      });
    }
  }
  return { candidates, catalog: catalogFrom(routes) };
}

function catalogFrom(
  entries: ReadonlyArray<{ engine: RouteEngine; provider: string; model: string; efforts: readonly string[] }>,
): CatalogEfforts {
  const map = new Map<string, string[]>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.engine, entry.provider, entry.model]);
    map.set(key, [...new Set([...(map.get(key) ?? []), ...entry.efforts])]);
  }
  return { get: (key) => map.get(key) };
}

/**
 * 任务类型由调用方决定，**不从原话猜**。
 *
 * 关键词分类器看起来便宜，实际是个无底洞：每条新说法都可能是漏判或误判，而判错会
 * 直接换榜、换能力要求、换验收成本。界面让用户选（三种：代码 / 文档 / 问答），
 * 宿主没有明确任务类型时按「问答」处理——要求最少、不会凭空要终端能力。
 */
export const DEFAULT_TASK_TYPE: RouteTaskType = 'qa';

export interface PlanTaskInput {
  /** 用户原话，原样进工单。 */
  request: string;
  taskType: RouteTaskType;
  acceptance: string;
  budgetCents: number;
  frontDesk: RouteTuple;
  providers: readonly ProviderDirectoryEntry[];
  qualityGap?: number;
  acceptanceMachineCheckable?: boolean;
  preferredRoute?: RouteTuple;
  costPerTaskCents?: number;
}

/** 一次完整的“摊候选 → 选路线”；返回的决策里已含理由、两侧开销与交接包。 */
export function planTask(input: PlanTaskInput): RouteDecision {
  const { candidates, catalog } = candidatesFromProviders(input.providers, input.taskType, {
    costPerTaskCents: input.costPerTaskCents,
  });
  return selectRoute(
    {
      frontDesk: input.frontDesk,
      taskType: input.taskType,
      originalRequest: input.request,
      acceptance: input.acceptance,
      requiredCapabilities: capabilitiesForTask(input.taskType),
      budgetCents: input.budgetCents,
      qualityGap: input.qualityGap ?? 20,
      // 只有调用方明确说“机器能验收”才免掉人工验收成本；试算界面的验收是一句话，
      // 不能因为任务恰好是代码就当成自动通过。
      acceptanceMachineCheckable: input.acceptanceMachineCheckable === true,
      ...(input.preferredRoute ? { preferredRoute: input.preferredRoute } : {}),
    },
    candidates,
    catalog,
  );
}
