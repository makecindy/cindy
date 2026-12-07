/**
 * The session working-context budget, shared by the desktop and the Node Host.
 *
 * Electron-free. The context-provider resolver, the stored-budget reader and
 * the logger are ports; model-context-settings.ts binds the desktop ones and
 * keeps its exported functions, so the desktop behaves exactly as before.
 * Bodies moved verbatim from model-context-settings.ts.
 */

import type { AgentKind, Catalog } from '@cindy/model-providers';

import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget.js';
import { findContextWindowModels, resolveRouteContextWindowBounds } from '../../shared/sessionContextWindow.js';
import type { SessionContextWindowBounds } from '../../shared/sessionContextWindowBounds.js';
import { resolveVerifiedContextWindow } from './catalog-to-descriptors.js';
import { readModelContextLimit } from './model-context-limit-store.js';
import type { ModelContextProviderResolver } from './routeModelEfforts.js';

export interface SessionContextBudgetOpts {
  contextWindowBudget?: number | null;
  /** 'acp' = plugin engine task: it reports its own window, so no Cindy budget applies. */
  agentKind: AgentKind | 'acp';
  providerId?: string | null;
  model?: string | null;
  /** The Agent runs on this computer of the same account (or a provider share); its routes live there. */
  agentDeviceId?: string | null;
  /** An SSH host: the engine still runs here, so the local catalog stays authoritative. */
  remoteHostId?: string | null;
}

/**
 * The engine runs on another Cindy computer, whose catalog owns the route. This computer may not
 * know the route at all (a subscription signed in only there), so it cannot settle the budget;
 * the executor settles it against its own catalog when it starts the engine.
 */
export function contextWindowBudgetSettledElsewhere(opts: {
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
}): boolean {
  return typeof opts.agentDeviceId === 'string' && opts.agentDeviceId.length > 0 && !opts.remoteHostId;
}

export interface SessionContextBudgetPorts {
  resolveContextProviderId: ModelContextProviderResolver;
  readSessionContextWindowBudget(sessionId: string): number | null;
  /**
   * 这个任务所属伙伴的默认预算（伙伴设置里的「上下文上限」）；null = 未设置／不是伙伴任务。
   *
   * 可选：Node Host 没有伙伴库，不绑定这个端口（缺席 = 视为 null）。返回值允许是
   * Promise —— 桌面的库在 worker/utility-process 传输后面，同步读不出来；优先级语义
   * （显式 > 任务 > 伙伴）与「前两项有值时不查伙伴」的判定不受影响。
   */
  readBotContextWindowBudget?(sessionId: string): number | null | Promise<number | null>;
  logger: { warn(message: string, fields?: Record<string, unknown>): void };
}

/** 取两个可选上限中更紧的那个（都缺省时返回 null = 跟随目录默认）。 */
function tighterBudget(
  sessionBudget: number | null | undefined,
  modelLimit: number | null,
): number | null {
  const session = typeof sessionBudget === 'number' && Number.isFinite(sessionBudget) && sessionBudget > 0
    ? Math.round(sessionBudget) : null;
  if (session === null) return modelLimit;
  if (modelLimit === null) return session;
  // 任务级预算可以比路由默认更省、也可以在上限内提高，但不得越过用户对这条路由
  // 设过的显式上限（那是一个更强的「别再多了」意图；两者冲突时取更紧者，
  // UI 用 buildContextWindowBudgetOptions 把上界体现在可选档位里）。
  return Math.min(session, modelLimit);
}

export function createSessionContextBudget(ports: SessionContextBudgetPorts) {
  /** 该任务已保存的**原始**预算值（tokens）；null = 未自定义。切模/校验需要按目标路由重新收敛时用它。 */
  async function readStoredSessionContextWindowBudget(sessionId: string): Promise<number | null> {
    try {
      return ports.readSessionContextWindowBudget(sessionId);
    } catch (error) {
      ports.logger.warn('stored session context window budget read failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** 该任务所属伙伴的默认预算；端口缺席（Node Host）与读取失败都按未设置处理。 */
  async function readStoredBotContextWindowBudget(sessionId: string): Promise<number | null> {
    if (!ports.readBotContextWindowBudget) return null;
    try {
      return normalizeContextWindowBudget(await ports.readBotContextWindowBudget(sessionId));
    } catch (error) {
      ports.logger.warn('bot context window budget read failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * 对账用的「当下生效的已保存预算」：任务级值优先，为空时才回落到伙伴级默认。
   *
   * 与 applySessionContextWindowBudgetToCreateOpts 同一优先级口径，但**保留短路**：任务级
   * 有值就不再查伙伴库（发送边界每次都会调用这里，热路径上多一次点查没有收益）。
   * 只给运行时对账用；会话创建/切模/回放仍按各自语义直接读任务级值。
   */
  async function readEffectiveStoredContextWindowBudget(sessionId: string): Promise<number | null> {
    const sessionBudget = await readStoredSessionContextWindowBudget(sessionId);
    if (sessionBudget !== null) return sessionBudget;
    return readStoredBotContextWindowBudget(sessionId);
  }

  /**
   * 把「本任务的工作上下文预算」写进会话创建参数（`opts.contextWindowBudget`）。
   *
   * 口径唯一：**显式带值（远程 / IM / 定时任务）> 任务级已保存档位 > 伙伴级默认 > 模型级上限
   * / 目录默认**。前两项都没有时才去查伙伴库（伙伴 profile 的读取出现在每一条启动路径上，
   * 能省就省）；三个来源都同样按目录物理上限与模型级上限重新收敛，伙伴级不得越过它们。
   * 按「未自定义」处理时不留下该字段，引擎回退
   * 到模型级上限 / 目录默认（旧行为零变化）；收敛不出值时**删掉**字段而不是透传未收敛的
   * 数字（引擎侧按「已收敛」信任，部分引擎甚至不做 >0 校验）。唯一例外是引擎在同账号另一台电脑上
   * （contextWindowBudgetSettledElsewhere）：路由只在那台的目录里，本机收敛不出值时把保存值交给
   * 执行端，由执行端按自己的线路收敛（remote-agent/host/hostedStartOptions.ts）。
   *
   * 为什么抽出来：会话启动有多个入口（createSession 的 prepareStartOptions 钩子、worker
   * 唤醒时的 resumeOrcaWorkerSessionIfMissing、goal 恢复…）。曾经只有钩子那一条注入预算，
   * worker 唤醒路径自己拼 opts 且不带预算 —— 预算就在「引擎进程重启」时静默丢失：档位卡仍
   * 显示 50%（宿主投影照算），而 Pi 的压缩阈值退回满窗（compaction.reserveTokens 写成无预算
   * 值），于是任务在预算窗口内跑到 100% 以上也不自动压缩（实测 reserveTokens=50000 ⇒
   * 阈值 950K，而预算窗口只有 500K）。每条入口都必须过这里，口径不许分叉。
   */
  async function applySessionContextWindowBudgetToCreateOpts(
    sessionId: string,
    opts: SessionContextBudgetOpts,
    catalog: Pick<Catalog, 'providers'>,
  ): Promise<void> {
    // Plugin engines (docs/plans/acp-plugin-bridge.md) are not catalog routes.
    if (opts.agentKind === 'acp') {
      delete opts.contextWindowBudget;
      return;
    }
    const explicitBudget = normalizeContextWindowBudget(opts.contextWindowBudget);
    const sessionBudget = explicitBudget === null
      ? await readStoredSessionContextWindowBudget(sessionId)
      : null;
    const requestedBudget = explicitBudget ?? sessionBudget
      ?? await readStoredBotContextWindowBudget(sessionId);
    if (requestedBudget === null) {
      delete opts.contextWindowBudget;
      return;
    }
    // 未定型路由（无 model）时不做收敛：宁可不带预算（引擎回退默认），也不把
    // 未收敛的值透传给引擎。
    if (typeof opts.model !== 'string' || opts.model.length === 0) {
      delete opts.contextWindowBudget;
      return;
    }
    const resolvedBudget = resolveConfiguredContextWindow(
      catalog, opts.agentKind, opts.providerId ?? null, opts.model, requestedBudget,
    );
    if (resolvedBudget !== null) opts.contextWindowBudget = resolvedBudget;
    // The route lives on the executing computer: hand it the saved value to settle there
    // (wire.ts carries it; the executor clamps it to its own route before starting).
    else if (contextWindowBudgetSettledElsewhere(opts)) opts.contextWindowBudget = requestedBudget;
    else delete opts.contextWindowBudget;
  }

  /** Working budgets can tighten history protection, but never raise its verified ceiling. */
  function resolveConfiguredContextWindow(
    catalog: Pick<Catalog, 'providers'>,
    agent: AgentKind,
    providerId: string | null | undefined,
    modelId: string,
    sessionBudget?: number | null,
    verification?: 'required',
  ): number | null {
    const source = ports.resolveContextProviderId(catalog, agent, providerId, modelId);
    const modelLimit = source ? readModelContextLimit(agent, source, modelId) : null;
    const rows = catalog.providers
      .filter(provider => provider.id === source && provider.routing[agent]?.disabled !== true)
      .flatMap(provider => findContextWindowModels(provider, agent, modelId));
    const declaredMax = rows.length === 1
      && typeof rows[0]!.contextWindowMax === 'number'
      && Number.isFinite(rows[0]!.contextWindowMax)
      && rows[0]!.contextWindowMax > 0
      ? Math.round(rows[0]!.contextWindowMax)
      : null;
    // 任务预算是用户可写的设置，对外承诺「不越过目录声明的物理上限」：即使路由**未核实**
    // （contextWindowVerified !== true）也要夹一次 —— 未核实但声明了 max_context_window
    // 的目录形态真实存在（发现流程只拿到 max 时就是 verified=false + contextWindowMax 有值）。
    // 模型级上限刻意不夹：它同时是「路由把窗口配错时用户强行解开」的逃生口
    // （见 model-context-limit-store 头注），两者作用域不同。
    const requested = typeof sessionBudget === 'number' && Number.isFinite(sessionBudget) && sessionBudget > 0
      ? Math.round(sessionBudget) : null;
    const clampedByCatalog = requested !== null && declaredMax !== null
      ? Math.min(requested, declaredMax) : requested;
    const budget = tighterBudget(clampedByCatalog, modelLimit);
    const budgetValue = typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? budget : null;
    const verified = resolveVerifiedContextWindow(catalog, agent, source, modelId, budget);
    if (verified !== null) return verified;
    if (verification === 'required') {
      // 用户在这一路由上显式声明的模型上限是人工核实过的事实：`modelLimit` 只由
      // `model-context-limit-store` 写入（模型详情里手填），上游不发布窗口的连接完全靠它。
      // 只认这条声明，不认任务预算（工作上限不是物理容量）；回传的仍是收敛后的 budget，
      // 与建 env 的值相同，重放窗口不会宽于运行时窗口。
      return rows.length === 1 && modelLimit !== null && budgetValue !== null ? budgetValue : null;
    }
    if (budgetValue === null) return null;
    // A saved budget configures the native runtime even if catalog capacity is
    // unknown. It is a working ceiling, not evidence of physical model capacity.
    return rows.length === 1 && rows[0]!.contextWindowVerified !== true ? budgetValue : null;
  }

  /**
   * 预算变化是否真的改变**有效窗口**：不变时不必关掉活实例（模型级上限更紧、或重新选回
   * 当前档位造成的假变化都会落在 false）。收敛口径与运行时下发完全一致，否则会出现
   * 「判为无变化»不重建」但实际上引擎报文窗口不同的分叉。
   */
  function contextWindowBudgetChangesEffectiveWindow(input: {
    catalog: Pick<Catalog, 'providers'>;
    agent: AgentKind;
    providerId: string | null | undefined;
    modelId: string;
    previous: number | null;
    next: number | null;
    /** contextWindowBudgetSettledElsewhere: an unresolved budget still reaches that engine. */
    settledElsewhere?: boolean;
  }): boolean {
    // Same value the start options carry (applySessionContextWindowBudgetToCreateOpts).
    const effective = (budget: number | null) => resolveConfiguredContextWindow(
      input.catalog, input.agent, input.providerId, input.modelId, budget,
    ) ?? (input.settledElsewhere === true ? normalizeContextWindowBudget(budget) : null);
    return effective(input.previous) !== effective(input.next);
  }

  function resolveSessionContextWindowBounds(input: {
    catalog: Pick<Catalog, 'providers'>;
    agent: AgentKind;
    providerId: string | null | undefined;
    modelId: string;
    budget?: number | null;
    budgetCustomized?: boolean;
  }): SessionContextWindowBounds {
    const source = ports.resolveContextProviderId(
      input.catalog, input.agent, input.providerId, input.modelId,
    );
    const bounds = resolveRouteContextWindowBounds(input.catalog, input.agent, source, input.modelId);
    const modelLimit = source ? readModelContextLimit(input.agent, source, input.modelId) : null;
    const budget = typeof input.budget === 'number' && Number.isFinite(input.budget) && input.budget > 0
      ? Math.round(input.budget) : null;
    return {
      providerId: source,
      defaultWindow: bounds?.defaultWindow ?? null,
      maxWindow: bounds?.maxWindow ?? null,
      defaultEffectiveWindow: resolveConfiguredContextWindow(
        input.catalog, input.agent, source, input.modelId, null,
      ),
      maxEffectiveWindow: resolveVerifiedContextWindow(
        input.catalog, input.agent, source, input.modelId, Number.MAX_SAFE_INTEGER,
      ),
      effectiveWindowsReported: true,
      modelLimit: typeof modelLimit === 'number' && Number.isFinite(modelLimit) && modelLimit > 0
        ? modelLimit : null,
      budget,
      budgetCustomized: input.budgetCustomized === true,
    };
  }

  return { readStoredSessionContextWindowBudget, readEffectiveStoredContextWindowBudget,
    applySessionContextWindowBudgetToCreateOpts, resolveConfiguredContextWindow,
    contextWindowBudgetChangesEffectiveWindow, resolveSessionContextWindowBounds };
}
