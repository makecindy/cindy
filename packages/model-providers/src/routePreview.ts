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
 * 不做 IO、不发请求；决策结果由调用方记录。
 */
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
}

export interface ProviderDirectoryEntry {
  id: string;
  connected?: boolean;
  /** 供应商被整体停用：一律不进候选。 */
  suspended?: boolean;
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

/** 只保留真正可路由的路线；未连接、停用、没有档位的都不进候选，也不会被误派。 */
export function candidatesFromProviders(
  providers: readonly ProviderDirectoryEntry[],
  taskType: RouteTaskType,
  options: CandidateOptions = {},
): { candidates: RouteCandidate[]; catalog: CatalogEfforts } {
  const measuredCost = options.costPerTaskCents;
  const candidates: RouteCandidate[] = [];
  const efforts: Array<{ engine: RouteEngine; provider: string; model: string; efforts: readonly string[] }> = [];
  const seen = new Set<string>();

  for (const provider of providers) {
    if (provider.connected === false || provider.suspended === true) continue;
    for (const [engine, models] of Object.entries(provider.models ?? {})) {
      if (provider.routing?.[engine]?.disabled === true) continue;
      for (const model of models ?? []) {
        if (model.disabled === true || model.availability === 'requires_payment') continue;
        const declared = [...new Set(model.efforts ?? [])];
        // 没有声明档位 → 没有可承诺的路线；留给调用方去补目录，不在这里编一个。
        if (model.effortsUnknown === true || declared.length === 0) continue;
        const capabilities = capabilitiesForRoute(engine as RouteEngine);
        for (const effort of declared) {
          const key = `${engine}|${provider.id}|${model.id}|${effort}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const reference = arenaCostCentsFor(model.id, effort, taskType);
          const costCeilingCents = measuredCost ?? reference;
          candidates.push({
            engine: engine as RouteEngine,
            provider: provider.id,
            model: model.id,
            effort,
            available: true,
            capabilities,
            ...(costCeilingCents === undefined ? {} : { costCeilingCents }),
            costSource: measuredCost === undefined ? 'arena-median' : 'measured',
          });
        }
        efforts.push({ engine: engine as RouteEngine, provider: provider.id, model: model.id, efforts: declared });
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

// 英文关键词一律加词边界：`rust` 不能匹配 `trust`，`class` 不能匹配 `classical`。
const CODE_HINTS = /代码|函数|脚本|测试|报错|异常|编译|重构|正则|接口|修\s*bug|\bbug\b|\bdebug\b|\bpython\b|\bjavascript\b|\btypescript\b|\brust\b|\bgolang\b|\bjava\b|\bclass\b|\bdef\b|\bfunction\b/i;
const DOCUMENT_HINTS = /总结|整理|提取|归类|分组|待办|会议记录|摘要|纪要|文档|表格|报告|公告|合同|邮件|字段|summary|summarize|extract|group|document|todo|minutes|spreadsheet|report/i;

/**
 * 从用户原话猜任务类型（中文、英文都要认）。
 *
 * 猜错会让试算用错榜、错估验收成本；所以只认明确的词，其余按问答处理。
 * 界面多语言时，关键词表跟着界面语言走，而不是只看中文。
 */
export function inferTaskType(request: string): 'code' | 'document' | 'qa' {
  if (CODE_HINTS.test(request)) return 'code';
  if (DOCUMENT_HINTS.test(request)) return 'document';
  return 'qa';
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
      // 只有调用方明确说“机器能验收”才免掉人工验收成本；试算界面的验收是一句话，
      // 不能因为任务恰好是代码就当成自动通过。
      acceptanceMachineCheckable: input.acceptanceMachineCheckable === true,
      ...(input.preferredRoute ? { preferredRoute: input.preferredRoute } : {}),
    },
    candidates,
    catalog,
  );
}
