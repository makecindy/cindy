/**
 * 把活动目录摊成派单候选，再交给 `selectRoute` 决策。
 *
 * 这一层取代的是实验脚本里的手写候选：候选只来自本机真实可用的供应商 × 引擎 × 模型 ×
 * 推理档，成本用本机实测的每任务预算（默认 1 美分，可在调用处覆盖），分数由
 * `@cindy/model-providers` 按任务类型从 Arena 榜补。
 *
 * 不做 IO、不发请求；决策结果由调用方记录。
 */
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
}

export interface ProviderDirectoryEntry {
  id: string;
  connected?: boolean;
  models?: Readonly<Record<string, readonly ProviderModelEntry[] | undefined>>;
}

export interface CandidateOptions {
  /** 本机实测的每任务成本上限（美分）。默认 1 分，来自短任务的实测均值。 */
  costPerTaskCents?: number;
  /** 任务需要的能力；缺省按代码 / 其他两类给。 */
  capabilities?: readonly string[];
}

const DEFAULT_COST_PER_TASK_CENTS = 1;

export function capabilitiesForTask(taskType: RouteTaskType): readonly string[] {
  return taskType === 'code' ? ['text', 'terminal'] : ['text'];
}

/** 只保留已连接供应商的路线；未连接的模型不进候选，也不会被误派。 */
export function candidatesFromProviders(
  providers: readonly ProviderDirectoryEntry[],
  taskType: RouteTaskType,
  options: CandidateOptions = {},
): { candidates: RouteCandidate[]; catalog: CatalogEfforts } {
  const capabilities = options.capabilities ?? capabilitiesForTask(taskType);
  const cost = options.costPerTaskCents ?? DEFAULT_COST_PER_TASK_CENTS;
  const candidates: RouteCandidate[] = [];
  const efforts: Array<{ engine: RouteEngine; provider: string; model: string; efforts: readonly string[] }> = [];
  const seen = new Set<string>();

  for (const provider of providers) {
    if (provider.connected === false) continue;
    for (const [engine, models] of Object.entries(provider.models ?? {})) {
      for (const model of models ?? []) {
        const declared = [...(model.efforts ?? [])];
        // 目录没声明推理档的组合按“不限制档位”处理，路由时仍然要求一个具体档位。
        const applied = declared.length ? declared : ['medium'];
        for (const effort of applied) {
          const key = `${engine}|${provider.id}|${model.id}|${effort}`;
          if (seen.has(key)) continue;
          seen.add(key);
          candidates.push({
            engine: engine as RouteEngine,
            provider: provider.id,
            model: model.id,
            effort,
            available: true,
            capabilities,
            costCeilingCents: cost,
          });
        }
        efforts.push({ engine: engine as RouteEngine, provider: provider.id, model: model.id, efforts: applied });
      }
    }
  }
  return { candidates, catalog: catalogFrom(efforts) };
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
      acceptanceMachineCheckable: input.acceptanceMachineCheckable ?? input.taskType === 'code',
      ...(input.preferredRoute ? { preferredRoute: input.preferredRoute } : {}),
    },
    candidates,
    catalog,
  );
}
