import { getActiveCatalog } from './active-catalog.js';
import { readRemoteProviderRoute } from '../remote-agent/controller/deviceCatalog.desktop.js';
import { createModelContextProviderResolver } from './modelContextProvider.js';
import { isCodexGatewayWireModel, type AgentKind, type Catalog, type Effort } from '@cindy/model-providers';

import { desktopMakerLogger } from './logger-adapter.js';
import { readBotContextWindowBudget } from './bot-context-budget.js';
import { readSessionContextWindowBudget } from './session-context-budget-store.js';
import { createSessionContextBudget, type SessionContextBudgetOpts } from './sessionContextBudgetCore.js';
import { desktopCodexAuthAdapter, readClaudeApiKey } from './auth-adapters.js';
import { hasClaudeNativeLogin } from './claude-native-auth.js';
import { gatewayDefaultRouteDecision } from './provider-route.js';
import { resolveModelContextProviderId, resolveVerifiedContextWindow } from './catalog-to-descriptors.js';
import { readModelContextLimit } from './model-context-limit-store.js';
import { resolveRouteModelEfforts } from './routeModelEfforts.js';
import { resolveRouteContextWindowBounds } from '../../shared/sessionContextWindow.js';
import type { SessionContextWindowBounds } from '../../shared/sessionContextWindowBounds.js';

/** Shared settings identity for startup, refresh and history protection of implicit routes. */
export const resolveDesktopModelContextProviderId = createModelContextProviderResolver({
  readGatewayKey: readClaudeApiKey, hasClaudeNativeLogin,
  hasCodexOAuthLogin: () => desktopCodexAuthAdapter.hasCodexOAuthLoginReadOnly(),
});

// Ports resolve at call time, not when this module loads.
const desktopContextBudget = createSessionContextBudget({
  resolveContextProviderId: (catalog, agent, providerId, modelId) =>
    resolveDesktopModelContextProviderId(catalog, agent, providerId, modelId),
  readSessionContextWindowBudget: (sessionId) => readSessionContextWindowBudget(sessionId),
  // 伙伴级默认预算：只在任务没有显式/已保存档位时才被查询，见 sessionContextBudgetCore.ts。
  readBotContextWindowBudget: (sessionId) => readBotContextWindowBudget(sessionId),
  logger: { warn: (message, fields) => desktopMakerLogger.warn(message, fields) },
});

/** 该任务已保存的**原始**预算值（tokens）；null = 未自定义。口径见 sessionContextBudgetCore.ts。 */
export async function readStoredSessionContextWindowBudget(sessionId: string): Promise<number | null> {
  return desktopContextBudget.readStoredSessionContextWindowBudget(sessionId);
}

/**
 * 运行时对账用的「当下生效的已保存预算」：任务级值优先，为空时才回落到伙伴级默认。
 * 口径与短路规则见 sessionContextBudgetCore.ts（任务级有值时不查伙伴库）。
 */
export async function readEffectiveStoredContextWindowBudget(sessionId: string): Promise<number | null> {
  return desktopContextBudget.readEffectiveStoredContextWindowBudget(sessionId);
}

/** 把本任务的工作上下文预算写进会话创建参数；每条启动入口都必须经过这里。口径见 sessionContextBudgetCore.ts。 */
export async function applySessionContextWindowBudgetToCreateOpts(
  sessionId: string,
  opts: SessionContextBudgetOpts,
  catalog: Pick<Catalog, 'providers'>,
): Promise<void> {
  return desktopContextBudget.applySessionContextWindowBudgetToCreateOpts(sessionId, opts, catalog);
}

/** Working budgets can tighten history protection, but never raise its verified ceiling. */
export function resolveConfiguredContextWindow(
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
  sessionBudget?: number | null,
  verification?: 'required',
): number | null {
  return desktopContextBudget.resolveConfiguredContextWindow(catalog, agent, providerId, modelId, sessionBudget, verification);
}

/**
 * Replay trusts only capacity verified for the execution route. A plugin engine has no catalog
 * window, so its replay is unbounded here, like a task running on another host.
 */
export async function resolveDesktopHandoffWindow(
  sessionId: string,
  route: {
    agentKind: AgentKind | 'acp';
    model: string | null | undefined;
    providerId: string | null;
    agentDeviceId?: string | null;
    remoteHostId?: string | null;
    workingBudget?: number | null;
  },
): Promise<number | null> {
  const { agentKind, model, providerId, agentDeviceId, remoteHostId, workingBudget } = route;
  if (!model || remoteHostId || agentKind === 'acp') return null;
  if (!agentDeviceId) {
    // 有效预算与启动口径一致（任务级 > 伙伴级）：交接内容不能按任务级上限生成，
    // 却交给一个实际按伙伴上限工作的新会话。
    return desktopContextBudget.resolveConfiguredContextWindow(
      getActiveCatalog(), agentKind, providerId, model,
      workingBudget ?? await readEffectiveStoredContextWindowBudget(sessionId), 'required',
    );
  }
  try {
    const remote = await readRemoteProviderRoute({ agentDeviceId, agentKind, model, providerId });
    const verified = remote.verifiedContextWindow;
    return verified !== null && typeof workingBudget === 'number' && Number.isFinite(workingBudget) && workingBudget > 0
      ? Math.min(verified, workingBudget) : verified;
  } catch {
    // The replay budget probe does not own route admission or retries.
    return null;
  }
}

/**
 * 预算变化是否真的改变**有效窗口**：不变时不必关掉活实例（模型级上限更紧、或重新选回
 * 当前档位造成的假变化都会落在 false）。收敛口径与运行时下发完全一致，否则会出现
 * 「判为无变化»不重建」但实际上引擎报文窗口不同的分叉。
 */
export function contextWindowBudgetChangesEffectiveWindow(input: {
  catalog: Pick<Catalog, 'providers'>;
  agent: AgentKind;
  providerId: string | null | undefined;
  modelId: string;
  previous: number | null;
  next: number | null;
  settledElsewhere?: boolean;
}): boolean {
  return desktopContextBudget.contextWindowBudgetChangesEffectiveWindow(input);
}

/**
 * 会话级窗口边界：路由默认、路由物理上限、该路由的模型级上限。
 *
 * 与运行期收敛**同源**（同一批事实：目录路由唯一候选 + 该路由的模型级上限），
 * device-link 只读查询把它交给控制端，控制端才可能在远程任务上给出「更大」的档位。
 * 解不出路由时三个值都为 null（调用方必须退回「只允许收紧」，不要用扁平表猜）。
 */
export function resolveSessionContextWindowBounds(input: {
  catalog: Pick<Catalog, 'providers'>;
  agent: AgentKind;
  providerId: string | null | undefined;
  modelId: string;
  /**
   * 该任务已保存的预算（偏好文件里的**原始**用户值）与「是否显式设过」。
   * 缺省 = 跟随默认：不带会话上下文的调用方（如纯路由探测）不必关心它。
   */
  budget?: number | null;
  budgetCustomized?: boolean;
}): SessionContextWindowBounds {
  return desktopContextBudget.resolveSessionContextWindowBounds(input);
}

/**
 * Efforts declared by the route this session actually uses. Same-ID models from different
 * providers can declare different efforts; null means the route is unknown or ambiguous.
 */
export function resolveDesktopModelEfforts(
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
): readonly Effort[] | null {
  return resolveRouteModelEfforts(resolveDesktopModelContextProviderId, catalog, agent, providerId, modelId);
}
