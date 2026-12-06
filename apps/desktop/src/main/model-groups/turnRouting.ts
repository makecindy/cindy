/**
 * 任务中间持续托管发前评估引擎(纯 Node，Desktop 与 Node Host 共用)。
 *
 * 每一轮发消息前在发送锁内调用：
 * 1. 发前预检(model-groups.md §4.4)：当前来源已停用、断开、不可用、SSH 不支持或已知配额用满 → 立刻换到可用来源；
 * 2. 带图自动换(model-groups.md §7.3)：当前消息带图片、当前来源不能看图且路由内有可用视觉来源 → 换到视觉来源并留在该来源上；
 * 3. 久置重选(model-groups.md §4.4)：非故障重试轮，原来源还能用时默认一直留着。只有任务放了很久(MODEL_GROUP_REVISIT_IDLE_MS)
 *    且上下文已占到当前模型窗口的 MODEL_GROUP_REVISIT_CONTEXT_SHARE 才按路由重看(此时才允许跨引擎、跨电脑)，正在用的和最好的
 *    不相上下仍留下；时段例外把路由改走时，过了提示缓存有效期只在同引擎、同电脑的来源里换。
 * 支持本机、分享来源(`share:<id>`)与另一台电脑之间无缝交接；SSH 任务自动限制在本机直传/SSH 原生来源。
 */
import {
  DEFAULT_PROMPT_CACHE_TTL_MS,
  MODEL_GROUP_REVISIT_CONTEXT_SHARE,
  MODEL_GROUP_REVISIT_IDLE_MS,
  modelGroupAutoSwitchFor,
  modelGroupCandidateAccountId,
  modelGroupCandidateBaseKey,
  modelGroupCandidateKey,
  promptCacheTtlMsForProvider,
  type ModelGroupAgentKind,
  type ModelGroupCandidate,
  type ModelGroupResolveRequest,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSelection,
} from '../../shared/modelGroups.js';
import { pickModelGroupCandidate, type ModelGroupCandidateFacts, type ModelGroupCandidateFactsOptions } from './pick.js';
import { modelGroupRouteFor } from './routeFor.js';
import type { ModelGroupSessionBinding } from './sessionBindings.js';
import { isModelGroupRecoverySource } from './switchOffer.js';

export type ModelGroupTurnSwitchCause =
  | 'preflight-unavailable'
  | 'image-input'
  | 'cache-expired';

export interface ModelGroupTurnCurrentRoute {
  source?: string | null;
  agentKind: ModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  remoteHostId?: string | null;
  /** 原生线程 ID；单有预热创建的 ID 不能证明这个来源已跑过。 */
  sdkSessionId?: string | null;
  /** 上一轮结束时间(Unix ms)；首轮尚未跑完时为 null/undefined，不触发缓存过期重选。 */
  lastTurnEndedAt?: number | null;
  /** 当前已知上下文 token 数；用于尽量避免切到装不下的小窗口模型。 */
  contextTokens?: number | null;
}

export interface ModelGroupTurnContext {
  hasImages?: boolean;
  autoResume?: boolean;
  /** 本轮由定时任务触发：传给候选解析以遵循定时账单暂停约束。 */
  scheduled?: boolean;
  /** 如伙伴 profile 里配了 modelGroup，可作为会话无显式绑定时的托管来源。 */
  overrideSelection?: ModelGroupSelection | null;
  /** 本次发前切源尝试中已经切换失败的候选 key，避免重复撞同一个不可用候选。 */
  excludedCandidateKeys?: ReadonlySet<string>;
  /** 调用方已确认当前路线准入失败（如远端设备离线），强制按不可用触发选源恢复。 */
  forceCurrentUnavailable?: boolean;
}

export interface ModelGroupTurnDecisionKeep {
  action: 'keep';
  reason: 'unbound' | 'excluded-source' | 'route-missing' | 'auto-switch-off' | 'cache-warm' | 'current-optimal' | 'no-alternative';
}

export interface ModelGroupTurnDecisionSwitch {
  action: 'switch';
  cause: ModelGroupTurnSwitchCause;
  selection: ModelGroupSelection;
  groupName: string;
  fromLabel: string;
  toLabel: string;
  target: {
    agentKind: ModelGroupAgentKind;
    providerId: string;
    model: string;
    agentDeviceId: string | null;
    accountId?: string;
    effort?: string;
    fastMode?: true | 'ultrafast';
  };
  crossEngine: boolean;
  crossLocation: boolean;
  /** 本机多账号拆平后在同供应商内切换到另一个账号槽位（需先绑定新账号再交接）。 */
  crossAccount?: boolean;
  /** 目标窗口装不下已知上下文时标记，提示执行方优先走有界交接而非阻塞确认弹窗。 */
  requiresHandoffForWindow?: boolean;
}

export type ModelGroupTurnDecision = ModelGroupTurnDecisionKeep | ModelGroupTurnDecisionSwitch;

export interface ModelGroupTurnRoutingDeps {
  readBinding(sessionId: string): Promise<ModelGroupSessionBinding | null> | ModelGroupSessionBinding | null;
  /** 任务在这个供应商账号池里实际绑定的账号；与选路记下的账号不一致(改绑被拒)时以它为准。 */
  readTaskAccount?(sessionId: string, providerId: string): string | undefined;
  config(): ModelGroupsConfig | Promise<ModelGroupsConfig>;
  candidateFacts(
    route: ModelGroupRoute,
    context?: ModelGroupResolveRequest['context'],
    options?: ModelGroupCandidateFactsOptions,
  ): Promise<ModelGroupCandidateFacts[]>;
  now(): number;
}

function isLimitedInTrace(traceEntry: { state: string; why: string; limitedUntilMs?: number | null } | undefined): boolean {
  if (!traceEntry) return false;
  return traceEntry.why === 'limited' || ('limitedUntilMs' in traceEntry && traceEntry.limitedUntilMs !== undefined);
}

/**
 * 评估当前任务在发下一轮消息前是否应由智能路由切换来源。
 * 不执行实际切换、不推进「轮流」游标；由调用方在真正切源落盘后更新 session binding。
 */
export async function evaluateModelGroupBeforeSend(
  deps: ModelGroupTurnRoutingDeps,
  sessionId: string,
  current: ModelGroupTurnCurrentRoute,
  turn: ModelGroupTurnContext = {},
): Promise<ModelGroupTurnDecision> {
  if (!isModelGroupRecoverySource(current.source)) {
    return { action: 'keep', reason: 'excluded-source' };
  }
  const currentLocation = current.agentDeviceId || undefined;
  const currentBaseKey = modelGroupCandidateKey({
    agentKind: current.agentKind,
    providerId: current.providerId,
    model: current.model,
    agentDeviceId: currentLocation,
  });

  const storedBinding = await deps.readBinding(sessionId);
  const bindingActive = !!storedBinding && modelGroupCandidateBaseKey(storedBinding.pickedKey) === currentBaseKey;
  const recordedAccountId = bindingActive ? modelGroupCandidateAccountId(storedBinding.pickedKey) : undefined;
  const currentAccountId = recordedAccountId && !currentLocation
    ? deps.readTaskAccount?.(sessionId, current.providerId) ?? recordedAccountId
    : recordedAccountId;
  const currentKey = bindingActive
    ? modelGroupCandidateKey({
      agentKind: current.agentKind,
      providerId: current.providerId,
      model: current.model,
      agentDeviceId: currentLocation,
      accountId: currentAccountId,
    })
    : currentBaseKey;
  const selection = bindingActive ? storedBinding.selection : (turn.overrideSelection ?? null);
  if (!selection) {
    return { action: 'keep', reason: 'unbound' };
  }

  const now = deps.now();
  const config = await deps.config();
  const target = modelGroupRouteFor(config, selection, now);
  if (target.outcome === 'missing') {
    return { action: 'keep', reason: 'route-missing' };
  }

  const autoSwitchOn = modelGroupAutoSwitchFor(config, selection);
  const sshHostId = current.remoteHostId || undefined;
  const route: ModelGroupRoute = sshHostId
    ? {
        ...target.route,
        candidates: target.route.candidates.map((c) => (c.agentDeviceId || c.agentKind === 'acp' ? { ...c, off: true } : c)),
      }
    : target.route;

  // 新任务也有选路记录，预热还可能已分配 SDK ID；只有实际跑过的当前线程才能保留旧入口。
  const hasRunNativeThread = !!current.sdkSessionId && Number.isFinite(current.lastTurnEndedAt)
    && (current.lastTurnEndedAt ?? 0) > 0;
  const continuingSourceKey = hasRunNativeThread ? currentKey : undefined;
  const preferredTaskEffort = bindingActive && storedBinding.taskEffort
    ? (storedBinding.taskEffortLevel ?? current.effort ?? undefined)
    : undefined;
  const effectiveContextEffort = preferredTaskEffort ?? current.effort ?? undefined;
  const facts = await deps.candidateFacts(
    route,
    {
      ...(turn.hasImages ? { hasImages: true } : {}),
      ...(turn.scheduled ? { scheduled: true } : {}),
      ...(effectiveContextEffort ? { effort: effectiveContextEffort } : {}),
      ...(current.fastMode ? { fastMode: current.fastMode } : {}),
      // 任务记着「按自己的推理强度」(新建或任务中手动调过)：换来源沿用记住的目标档位（不支持时就近钳位），不退回来源 / 路由的。
      ...(preferredTaskEffort ? { taskEffort: true as const } : {}),
    },
    { ...(sshHostId ? { sshHostId } : {}), cachedQuota: true, continuingSourceKey },
  );

  // 用全量候选先跑一次只读 trace，精确判定当前来源是否不可用或已满额。
  const fullPick = pickModelGroupCandidate(route, facts, {
    now,
    lastPickedKey: currentKey,
    needsImage: false,
  });

  const currentIdx = route.candidates.findIndex((c) => modelGroupCandidateKey(c) === currentKey);
  const currentCandidate = currentIdx >= 0 ? route.candidates[currentIdx] : undefined;
  const currentFact = currentIdx >= 0 ? facts[currentIdx] : undefined;
  const currentTrace = currentIdx >= 0 ? fullPick.trace[currentIdx] : undefined;

  // 若时段例外把原路由改走了，当前来源可能不在目标路由中：只在缓存过期时才按新时段切走；
  // 还在当前路由内时，检查是否被停用 / 不可用 / 配额用满。
  const hoursRedirected = target.via.some((e) => e.type === 'hours');
  const currentInRoute = currentIdx >= 0;
  const currentUnavailable = turn.forceCurrentUnavailable === true
    ? true
    : currentInRoute
      ? (currentCandidate?.off === true || currentFact?.available !== true || isLimitedInTrace(currentTrace))
      : !hoursRedirected;

  // 1) 不可用预检(仅当 autoSwitch 开启时自动换源)
  const triggerUnavailable = autoSwitchOn && currentUnavailable;

  // 2) 带图自动换：本轮带图，当前来源不能看图，且路由内存在可用且未满额的视觉来源
  const hasUsableVision = route.candidates.some((c, idx) =>
    !c.off
    && facts[idx]?.available === true
    && facts[idx]?.acceptsImage === true
    && !isLimitedInTrace(fullPick.trace[idx]),
  );
  const triggerImage = turn.hasImages === true
    && currentFact?.acceptsImage === false
    && hasUsableVision;

  // 3) 久置后按策略重选(非故障重试轮)：原来源还能用就一直留着，除非放了很久且上下文已经很长；
  //    时段例外把路由改走时，过了缓存有效期在同引擎、同电脑里换。
  const cacheTtlMs = promptCacheTtlMsForProvider({
    type: currentFact?.providerType ?? null,
    id: current.providerId,
    model: current.model,
  }) || DEFAULT_PROMPT_CACHE_TTL_MS;
  const leftByHours = hoursRedirected && !currentInRoute;
  const idleMs = !turn.autoResume
    && typeof current.lastTurnEndedAt === 'number'
    && Number.isFinite(current.lastTurnEndedAt)
    && current.lastTurnEndedAt > 0
    ? now - current.lastTurnEndedAt
    : null;
  const knownContextTokens = typeof current.contextTokens === 'number' && Number.isFinite(current.contextTokens)
    ? current.contextTokens
    : 0;
  const currentWindow = currentFact?.contextWindow ?? null;
  // 上下文或窗口读不到时按不长处理：宁可不换。
  const staleAndHeavy = idleMs !== null
    && idleMs >= Math.max(cacheTtlMs, MODEL_GROUP_REVISIT_IDLE_MS)
    && !!currentWindow && currentWindow > 0
    && knownContextTokens >= currentWindow * MODEL_GROUP_REVISIT_CONTEXT_SHARE;
  const cacheExpired = staleAndHeavy || (leftByHours && idleMs !== null && idleMs >= cacheTtlMs);

  if (!triggerUnavailable && !triggerImage && !cacheExpired) {
    return { action: 'keep', reason: !autoSwitchOn && currentUnavailable ? 'auto-switch-off' : 'cache-warm' };
  }

  const cause: ModelGroupTurnSwitchCause = triggerUnavailable
    ? 'preflight-unavailable'
    : triggerImage
      ? 'image-input'
      : 'cache-expired';

  const contextTokens = typeof current.contextTokens === 'number' && Number.isFinite(current.contextTokens) && current.contextTokens > 0
    ? current.contextTokens
    : 0;

  const usablePick = (pick: ReturnType<typeof pickModelGroupCandidate>) =>
    pick.index !== null && !('limitedUntilMs' in pick.trace[pick.index]) ? pick : null;

  const makeFilteredRoute = (predicate: (c: ModelGroupCandidate, index: number) => boolean): ModelGroupRoute => ({
    ...route,
    candidates: route.candidates.map((c, idx) => (predicate(c, idx) ? c : { ...c, off: true })),
  });

  const fitsContext = (idx: number): boolean => {
    if (contextTokens <= 0) return true;
    const win = facts[idx]?.contextWindow;
    // 未知窗口不误杀；已知窗口需留 10% 余量以免立刻触发缩容确认。
    return !win || win >= Math.ceil(contextTokens * 1.1);
  };

  const isSameEngine = (
    a: { agentKind: ModelGroupAgentKind; providerId: string },
    b: { agentKind: ModelGroupAgentKind; providerId: string },
  ) => a.agentKind === b.agentKind && (a.agentKind !== 'acp' || a.providerId === b.providerId);

  const excludedCandidateKeys = turn.excludedCandidateKeys;
  let picked: ReturnType<typeof pickModelGroupCandidate> | null = null;
  if (cause === 'preflight-unavailable') {
    const sameExhaustedSource = isLimitedInTrace(currentTrace)
      ? (c: ModelGroupCandidate) => c.providerId === current.providerId
        && (c.agentDeviceId || undefined) === currentLocation
        && (!currentAccountId || !c.accountId || c.accountId === currentAccountId)
      : () => false;
    const eligible = (c: ModelGroupCandidate) => {
      const key = modelGroupCandidateKey(c);
      return key !== currentKey && !excludedCandidateKeys?.has(key) && !sameExhaustedSource(c);
    };
    const tryBucket = (pred: (c: ModelGroupCandidate, idx: number) => boolean) => {
      const filtered = makeFilteredRoute((c, idx) => eligible(c) && pred(c, idx));
      if (!filtered.candidates.some((c) => !c.off)) return null;
      return usablePick(pickModelGroupCandidate(filtered, facts, {
        now,
        lastPickedKey: currentKey,
        needsImage: turn.hasImages === true && hasUsableVision,
      }));
    };
    // 先保上下文窗口 + 同引擎同位置 → 同引擎跨位置 → 跨引擎同位置 → 跨引擎跨位置，最后允许带 handoff 的小窗口
    picked =
      tryBucket((c, i) => fitsContext(i) && isSameEngine(c, current) && (c.agentDeviceId || undefined) === currentLocation)
      ?? tryBucket((c, i) => fitsContext(i) && isSameEngine(c, current))
      ?? tryBucket((c, i) => fitsContext(i) && (c.agentDeviceId || undefined) === currentLocation)
      ?? tryBucket((_c, i) => fitsContext(i))
      ?? tryBucket((c) => isSameEngine(c, current))
      ?? tryBucket(() => true);
  } else if (cause === 'image-input') {
    const visionOnly = (c: ModelGroupCandidate, idx: number) => {
      const key = modelGroupCandidateKey(c);
      return key !== currentKey && !excludedCandidateKeys?.has(key) && facts[idx]?.acceptsImage === true;
    };
    const tryBucket = (pred: (c: ModelGroupCandidate, idx: number) => boolean) => {
      const filtered = makeFilteredRoute((c, idx) => visionOnly(c, idx) && pred(c, idx));
      if (!filtered.candidates.some((c) => !c.off)) return null;
      return usablePick(pickModelGroupCandidate(filtered, facts, { now, lastPickedKey: currentKey, needsImage: true }));
    };
    picked =
      tryBucket((c, i) => fitsContext(i) && isSameEngine(c, current) && (c.agentDeviceId || undefined) === currentLocation)
      ?? tryBucket((c, i) => fitsContext(i) && isSameEngine(c, current))
      ?? tryBucket((_c, i) => fitsContext(i))
      ?? tryBucket(() => true);
  } else {
    // 久置重选：放了很久且上下文很长时在整条路由里重看(此时缓存早已失效、对话本来也快要压缩，跨引擎交接的代价最小)，
    // 正在用的和最好的不相上下就留下；只是时段例外把路由改走时，只换到同引擎、同电脑的来源，没有就留在原来源。
    const sameSeat = (c: ModelGroupCandidate) => isSameEngine(c, current)
      && (c.agentDeviceId || undefined) === currentLocation;
    // 预留窗口余量是给接手方的准入条件，当前来源继续原线程无需通过这项检查。
    const pool = makeFilteredRoute((c, i) => i === currentIdx || (fitsContext(i) && (staleAndHeavy || sameSeat(c))));
    if (!pool.candidates.some((c) => !c.off)) return { action: 'keep', reason: 'current-optimal' };
    picked = usablePick(pickModelGroupCandidate(pool, facts, {
      now,
      keepKey: currentInRoute ? currentKey : null,
      needsImage: turn.hasImages === true && hasUsableVision,
    }));
  }

  if (!picked || picked.index === null) {
    return { action: 'keep', reason: 'no-alternative' };
  }
  const chosen = route.candidates[picked.index];
  const chosenKey = modelGroupCandidateKey(chosen);
  if (chosenKey === currentKey) {
    return { action: 'keep', reason: 'current-optimal' };
  }

  const chosenFact = facts[picked.index];
  const chosenTrace = picked.trace[picked.index];
  const fromLabel = currentTrace
    ? `${currentTrace.modelName} · ${currentTrace.sourceName}`
    : `${current.model} · ${current.providerId}`;
  const toLabel = `${chosenTrace.modelName} · ${chosenTrace.sourceName}`;
  const crossEngine = !isSameEngine(chosen, current);
  const crossLocation = (chosen.agentDeviceId || undefined) !== currentLocation;
  const crossAccount = !crossLocation && chosen.providerId === current.providerId
    && (chosen.accountId ?? null) !== (currentAccountId ?? null)
    && Boolean(chosen.accountId || currentAccountId);
  const requiresHandoffForWindow = !fitsContext(picked.index);

  return {
    action: 'switch',
    cause,
    selection,
    groupName: target.groupName,
    fromLabel,
    toLabel,
    target: {
      agentKind: chosen.agentKind,
      providerId: chosen.providerId,
      model: chosen.model,
      agentDeviceId: chosen.agentDeviceId ?? null,
      ...(chosen.accountId ? { accountId: chosen.accountId } : {}),
      ...(chosenFact?.effort ? { effort: chosenFact.effort } : {}),
      ...(chosenFact?.fastMode ? { fastMode: chosenFact.fastMode } : {}),
    },
    crossEngine,
    crossLocation,
    ...(crossAccount ? { crossAccount: true } : {}),
    ...(requiresHandoffForWindow ? { requiresHandoffForWindow: true } : {}),
  };
}
