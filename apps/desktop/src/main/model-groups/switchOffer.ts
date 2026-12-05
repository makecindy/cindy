/**
 * 任务中间撞配额或来源不可用时的「换到下一个来源继续」提议与自动接替候选计算(model-groups.md §4、§6.1)。
 * 2026-11-27 升级：覆盖所有可绑定智能路由的任务形态(含 Orca、目标、伙伴、IM/Hook、插件任务、远程 Agent、
 * 宿主权下的共享任务、SSH)，并支持跨运行位置(本机 ↔ 分享 ↔ 另一台电脑)交接；仅排除 `review` 锁定任务，
 * SSH 任务强制锁定本机直传/SSH 原生源，不跨运行位置。
 * 纯函数，所有事实由调用方注入。
 */
import {
  modelGroupAutoSwitchFor,
  modelGroupCandidateAccountId,
  modelGroupCandidateBaseKey,
  type ModelGroupResolveRequest,
  modelGroupCandidateKey,
  type ModelGroupAgentKind,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSwitchOffer,
} from '../../shared/modelGroups.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { pickModelGroupCandidate, type ModelGroupCandidateFacts } from './pick.js';
import { modelGroupRouteFor } from './routeFor.js';
import type { ModelGroupSessionBinding } from './sessionBindings.js';

/** 会话行里判断任务归属、运行位置与当前来源所需的字段。 */
export interface ModelGroupSwitchOfferSessionRow {
  source?: string | null;
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
  orcaRole?: string | null;
}

export interface ModelGroupSwitchOfferDeps {
  readBinding(sessionId: string): ModelGroupSessionBinding | null;
  readSession(sessionId: string): Promise<ModelGroupSwitchOfferSessionRow | null>;
  /** 正在共享给别的账号。 */
  isShared(sessionId: string): boolean;
  /** 这个任务有目标。 */
  hasGoal(sessionId: string): Promise<boolean>;
  config(): ModelGroupsConfig;
  candidateFacts(
    route: ModelGroupRoute,
    context?: ModelGroupResolveRequest['context'],
    options?: { sshHostId?: string; cachedQuota?: boolean; freshQuota?: boolean },
  ): Promise<ModelGroupCandidateFacts[]>;
  now(): number;
}

function isModelGroupAgentKind(value: unknown): value is ModelGroupAgentKind {
  return value === 'cc' || value === 'codex' || value === 'pi' || value === 'acp';
}

/**
 * 哪些来源的任务参与智能路由持续托管与接替(2026-11-27 全面放开)：
 * 除复核(`review`，锁定源任务配置)外，所有落成任务的入口(desktop、scheduler、bot、IM、hook、plugin、orca 等)
 * 统一按绑定路由接替。
 */
export function isModelGroupRecoverySource(source: string | null | undefined): boolean {
  return source !== 'review';
}

export interface ModelGroupRecoveryRequest {
  scheduled?: boolean;
  visited: ReadonlySet<string>;
  coolingRoutes?: readonly string[];
  accountUnavailable: boolean;
  hasImages?: boolean;
  /**
   * 用户点了横幅「换到 X 继续」(§6.1)：按横幅提议的同一套顺序挑，并且不看路由的「出问题时自动换来源」开关
   * (那个开关只管自动接替，用户亲手点的提议照样要换过去)。
   */
  manual?: true;
  /** 见 {@link ModelGroupSwitchOfferHint.providerGroupExhausted}。 */
  providerGroupExhausted?: true;
  /** 跳过与当前模型同名(model ID 相同)的所有账号/电脑副本，例如模型安全策略拦截时优先换其他模型。 */
  excludeCurrentModel?: true;
  /** 明确要跳过的指定模型 ID（例如首跳安全拒答后，后续引导配额失败再跳时仍只排除原被拒模型，不误拦新候选的其他健康账号）。 */
  excludedModel?: string;
  /** 允许在已有独立覆盖选择(如伙伴 profile modelGroup)时无需 sessionBindings 直接解析。 */
  overrideSelection?: ModelGroupSessionBinding['selection'];
  recordUnavailable(candidate: ModelGroupRoute['candidates'][number]): void;
  current: {
    agentKind: ModelGroupAgentKind;
    providerId: string;
    model: string;
    agentDeviceId?: string | null;
    effort?: string | null;
    fastMode?: boolean | 'ultrafast' | null;
  };
}

/** 横幅提议的附加事实(旧主机忽略)。 */
export interface ModelGroupSwitchOfferHint {
  /**
   * 任务这次是被供应商组整组拒绝的(`REMOTE_AGENT_GROUP_USAGE_LIMIT`：组里这个模型能用的账号都到了上限)。
   * 组把自己账号下的各台电脑当成一个来源分配，换到同一个供应商在别的自有电脑上的候选，仍会被这个组接过去、再撞同一个上限
   * (2026-11-29 用户报告：横幅提议的「Fable 5.2 · Claude」点了换不过去)。所以同一个供应商在任何自有位置上的候选都跳过；
   * 分享来的同名供应商不是这份额度，保留。
   */
  providerGroupExhausted?: boolean;
  /** 模型安全策略拦截：跳过与当前模型同名(model ID 相同)的副本，但保留同连接下的其他模型。 */
  excludeCurrentModel?: boolean;
}

export async function computeModelGroupSwitchOffer(
  deps: ModelGroupSwitchOfferDeps,
  sessionId: string,
  recovery?: ModelGroupRecoveryRequest,
  hint?: ModelGroupSwitchOfferHint,
): Promise<(ModelGroupSwitchOffer & { effort?: string; fastMode?: true | 'ultrafast'; fromLabel?: string }) | null> {
  const storedBinding = deps.readBinding(sessionId);
  if (!storedBinding && !recovery?.overrideSelection) return null;
  const row = await deps.readSession(sessionId);
  if (!row || !isModelGroupRecoverySource(row.source)) return null;
  if (!isModelGroupAgentKind(row.agentKind) || !row.providerId || !row.model) return null;

  const rowLocation = row.agentDeviceId || undefined;
  const currentLocation = recovery?.current.agentDeviceId !== undefined
    ? (recovery.current.agentDeviceId || undefined)
    : rowLocation;
  const currentBase = recovery?.current
    ? { ...recovery.current, agentDeviceId: currentLocation }
    : { agentKind: row.agentKind, providerId: row.providerId, model: row.model, agentDeviceId: rowLocation };
  const currentBaseKey = modelGroupCandidateKey(currentBase);
  const storedBaseMatch = !!storedBinding && modelGroupCandidateBaseKey(storedBinding.pickedKey) === currentBaseKey;
  const currentAccountId = storedBaseMatch ? modelGroupCandidateAccountId(storedBinding.pickedKey) : undefined;
  const current = { ...currentBase, ...(currentAccountId ? { accountId: currentAccountId } : {}) };
  const currentKey = modelGroupCandidateKey(current);

  const bindingMatchesCurrent = !!storedBinding && (
    currentKey === storedBinding.pickedKey
    || storedBaseMatch
    || !!recovery?.visited.has(storedBinding.pickedKey)
    || !!recovery?.visited.has(modelGroupCandidateBaseKey(storedBinding.pickedKey))
  );
  const selection = bindingMatchesCurrent
    ? storedBinding.selection
    : recovery?.overrideSelection ?? null;
  if (!selection) {
    // 模型或来源此刻不是记下的这个(用户自己换了，或别处换了)：不提议。记录不删 —— 跨引擎的换模型
    // 可能只是登记了「下一条消息再换」，任务还在旧模型上跑；等真换过去时记录要照样有效。
    return null;
  }
  const lastPickedKey = bindingMatchesCurrent ? storedBinding.pickedKey : currentKey;

  const now = deps.now();
  const config = deps.config();
  if (recovery && !recovery.manual && !modelGroupAutoSwitchFor(config, selection)) return null;
  const target = modelGroupRouteFor(config, selection, now);
  if (target.outcome === 'missing') return null;
  const { route } = target;

  const sshHostId = row.remoteHostId || undefined;
  const excludedModel = recovery?.excludedModel
    ?? ((recovery?.excludeCurrentModel === true || hint?.excludeCurrentModel === true) ? current.model : undefined);
  const excludeCurrentModel = excludedModel !== undefined;
  const accountUnavailable = recovery?.accountUnavailable ?? !excludeCurrentModel;
  const groupExhausted = recovery?.providerGroupExhausted === true || hint?.providerGroupExhausted === true;
  // 同一运行位置上的同一个供应商连接是同一个账号、同一份配额：一并跳过，连同正在用的这个。
  // 不同电脑或不同分享上即使 providerId 同名，也不是同一份额度，保留为可用接替候选。
  // 模型安全策略拦截(excludeCurrentModel/excludedModel)时跳过被拒模型的所有账号/电脑副本，但保留同连接下的其他模型。
  // SSH 任务不能跨 agentDeviceId，仅允许本机直传/SSH 原生候选。
  const eligible: ModelGroupRoute = {
    ...route,
    candidates: route.candidates.map((candidate) => {
      const key = modelGroupCandidateKey(candidate);
      const sameLocation = (candidate.agentDeviceId || undefined) === currentLocation;
      const sameAccount = !currentAccountId || !candidate.accountId || candidate.accountId === currentAccountId;
      const sameGroup = groupExhausted && candidate.providerId === current.providerId
        && !isProviderShareAgentDeviceId(candidate.agentDeviceId) && !isProviderShareAgentDeviceId(currentLocation);
      const sameModel = excludedModel !== undefined && candidate.model === excludedModel;
      const failed = key === currentKey || sameGroup || sameModel
        || (accountUnavailable && sameLocation && candidate.providerId === current.providerId && sameAccount);
      if (failed) recovery?.recordUnavailable(candidate);
      const locationBlocked = (!!sshHostId || recovery?.scheduled === true) && !!candidate.agentDeviceId;
      return locationBlocked || failed || recovery?.visited.has(key)
        ? { ...candidate, off: true }
        : candidate;
    }),
  };
  if (!eligible.candidates.some((candidate) => !candidate.off)) return null;

  // 供应商路由下的任务：接替到另一个成员时沿用任务此刻的思考深度与 Fast(那个成员支持时)，不退回模型默认档。
  // 自定义路由手动覆盖过思考强度时：沿用记住的目标档位(taskEffortLevel)并在目标模型不支持时就近钳位。
  const wanted = recovery?.current;
  const preferredTaskEffort = storedBinding?.taskEffort
    ? (storedBinding.taskEffortLevel ?? wanted?.effort ?? undefined)
    : undefined;
  const effectiveEffort = preferredTaskEffort ?? wanted?.effort ?? undefined;
  const facts = await deps.candidateFacts(
    eligible,
    wanted || preferredTaskEffort ? {
      ...(recovery?.scheduled ? { scheduled: true } : {}),
      ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      ...(wanted?.fastMode ? { fastMode: wanted.fastMode } : {}),
      ...(preferredTaskEffort ? { taskEffort: true as const } : {}),
    } : undefined,
    sshHostId ? { sshHostId } : undefined,
  );

  const needsImage = recovery?.hasImages === true && (
    !!route.exceptions?.some((item) => item.when.type === 'image')
    || route.candidates.some((item, index) => !item.off && facts[index]?.acceptsImage === true)
  );
  // 「轮流」从正在用的这个往后数；不读也不改新任务用的轮流位置。
  const pickFrom = (candidates: ModelGroupRoute) => pickModelGroupCandidate(candidates, facts, {
    now,
    lastPickedKey,
    needsImage,
  });
  // 能用的都撞了上限时 pick 仍会选最早恢复的那个(带 limitedUntilMs)；换过去一样要等，不算选到。
  const usablePick = (pick: ReturnType<typeof pickFrom>) =>
    pick.index !== null && !('limitedUntilMs' in pick.trace[pick.index]) ? pick : null;
  const isSameEngine = (
    a: { agentKind: ModelGroupAgentKind; providerId: string },
    b: { agentKind: ModelGroupAgentKind; providerId: string },
  ) => a.agentKind === b.agentKind && (a.agentKind !== 'acp' || a.providerId === b.providerId);

  const filterRoute = (
    source: ModelGroupRoute,
    predicate: (candidate: ModelGroupRoute['candidates'][number], index: number) => boolean,
  ): ModelGroupRoute => ({
    ...source,
    candidates: source.candidates.map((candidate, index) =>
      candidate.off || predicate(candidate, index) ? candidate : { ...candidate, off: true }),
  });
  const tryBucket = (bucket: ModelGroupRoute) =>
    (bucket.candidates.some((candidate) => !candidate.off) ? usablePick(pickFrom(bucket)) : null);

  let picked: ReturnType<typeof pickFrom> | null = null;
  if (recovery && !recovery.manual) {
    // 自动接替梯度：
    // 1. 同引擎 + 同位置(零上下文损失、免交接；不同插件引擎 providerId 视为跨引擎)
    // 2. 同引擎 + 跨位置(自有电脑可原生迁移历史，分享走有界交接)
    // 3. 跨引擎 + 同位置
    // 4. 跨引擎 + 跨位置
    const pickAutomatic = (source: ModelGroupRoute) =>
      tryBucket(filterRoute(source, (c) => isSameEngine(c, current) && (c.agentDeviceId || undefined) === currentLocation))
      ?? tryBucket(filterRoute(source, (c) => isSameEngine(c, current)))
      ?? tryBucket(filterRoute(source, (c) => (c.agentDeviceId || undefined) === currentLocation))
      ?? tryBucket(source);

    const cooling = new Set(recovery.coolingRoutes?.map(key => key.replace(/^claude-code\u0000/, 'cc\u0000')));
    if (cooling.size && eligible.candidates.some((c) => !c.off && cooling.has(modelGroupCandidateKey(c)))) {
      const withoutCooldown = (source: ModelGroupRoute) =>
        filterRoute(source, (c) => !cooling.has(modelGroupCandidateKey(c)));
      if (needsImage) {
        // Check vision across the full eligible route before falling back to a text-only source.
        const vision = filterRoute(eligible, (_candidate, index) => facts[index]?.acceptsImage === true);
        picked = pickAutomatic(withoutCooldown(vision)) ?? pickAutomatic(vision);
      }
      picked ??= pickAutomatic(withoutCooldown(eligible));
    }
    picked ??= pickAutomatic(eligible);
  } else {
    // 手动横幅提议：按路由自身顺序优先本位置，没有才跨位置，由用户点击确认。
    picked =
      tryBucket(filterRoute(eligible, (c) => (c.agentDeviceId || undefined) === currentLocation))
      ?? usablePick(pickFrom(eligible));
  }
  if (!picked || picked.index === null) return null;
  const entry = picked.trace[picked.index];
  const candidate = route.candidates[picked.index];
  // 正在用的那个来源的名字(活动行「{from} …，已换到 {to} 继续」)，在 trace 里与其他候选一起算好了。
  const currentIndex = route.candidates.findIndex((item) => modelGroupCandidateKey(item) === currentKey);
  const fromEntry = currentIndex >= 0 ? picked.trace[currentIndex] : undefined;
  const crossLocation = (candidate.agentDeviceId || undefined) !== currentLocation;
  return {
    ...(fromEntry ? { fromLabel: `${fromEntry.modelName} · ${fromEntry.sourceName}` } : {}),
    groupName: target.groupName,
    selection,
    agentKind: candidate.agentKind,
    providerId: candidate.providerId,
    model: candidate.model,
    ...(candidate.agentDeviceId ? { agentDeviceId: candidate.agentDeviceId } : {}),
    ...(candidate.accountId ? { accountId: candidate.accountId } : {}),
    modelName: entry.modelName,
    sourceName: entry.sourceName,
    ...(recovery && facts[picked.index].effort ? { effort: facts[picked.index].effort } : {}),
    ...(recovery && facts[picked.index].fastMode ? { fastMode: facts[picked.index].fastMode } : {}),
    crossEngine: !isSameEngine(candidate, current),
    ...(crossLocation ? { crossLocation: true } : {}),
  };
}
