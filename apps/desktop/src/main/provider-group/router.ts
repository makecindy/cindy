/**
 * 供应商组的分配(docs/product-rules/provider-groups.md §5、§6)：新任务第一次运行时选一台组内电脑，
 * 之后固定在这台；那台出问题时由 failover 换到下一台。
 *
 * 分配结果写回任务记录(`sessions.agent_device_id` / `provider_id`)：选中别的电脑后，这个任务就是
 * 普通的远程 Agent 任务，复用现有的整条链路，不改协议。
 *
 * 组内电脑的状态以本机(组所在电脑)为准(2026-10-11 用户确认)：本机读到的在线、供应商、模型、负载，加上那台账号的问题
 * (用量上限、登录失效、服务繁忙)记下的冷却，同步给所有使用方，使用方按它筛选；使用方自己那边的问题(连不上、版本不配等)
 * 不记进组里。状态有延迟时使用方试过不行就换下一台，带着这一轮试过的来选时本机现读最新状态。
 *
 * 冷却按账号落盘(coolingStore.ts)，重启后照样避开；轮询游标与「这一轮已试过」只在本次运行内有效。
 */
import { findCatalogModel, isModelSelectableForNewRoute } from '@cindy/model-providers';
import type { AgentKind } from '@cindy/maker-core';
import type { RemoteAgentCaps } from '@cindy/device-link';
import type { SubscriptionPoolScheduling } from '../../shared/subscriptionAccounts.js';

import {
  effectiveConcurrencyLimit,
  type ProviderGroupConfig,
  type ProviderGroupMember,
  type ProviderGroupMemberQuota,
  type ProviderGroupDisplayRead,
  type ProviderGroupView,
  type ProviderGroupUsageLimit,
} from '../../shared/providerGroup.js';
import type { ProviderGroupBinding } from './bindings.desktop.js';
import type { ProviderGroupDirectory, ResolvedProviderGroupMember } from './directory.js';
import { applyRouteWeightStep, fiveHourTightFor, pickRouteMember, routeMembersFull, type SchedulableMember } from './scheduler.js';
import { createGuestSupportReader } from './sharedStatus.js';
import { providerGroupMemberUsageState, providerGroupRebalanceTarget, providerGroupUsageMatches, PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS, type ProviderGroupUsageInvalidation } from './usage.js';
import { coolingScope, currentCooling, PROVIDER_GROUP_COOLING_SCOPE_CAP, type ProviderGroupPersistedCooling } from './cooling.js';
export { PROVIDER_GROUP_FAILURE_COOLDOWN_MS, type ProviderGroupPersistedCooling } from './cooling.js';

/** Subscription image IDs may be scoped to the member connection. Only map the connection prefix. */
export function providerGroupImageModelId(
  view: NonNullable<ResolvedProviderGroupMember['view']>,
  providerId: string,
  model: string,
): string | undefined {
  // Independent pools expose their image model for local Art, not the shared image invocation.
  if (view.subscriptionPool === 'openai') return undefined;
  const sourcePrefix = `${providerId}/`;
  const memberModel = model.startsWith(sourcePrefix) ? `${view.id}/${model.slice(sourcePrefix.length)}` : model;
  return view.imageModels?.find(item => item.id === memberModel && !item.disabled
    && item.availability !== 'requires_payment'
    && (!view.remoteModelIds || view.remoteModelIds.includes(item.id))
    && (!view.availableMediaModelIds || view.availableMediaModelIds.includes(item.id))
    && (!item.modalities || (item.modalities.input.includes('text') && item.modalities.output.includes('image'))))?.id;
}

/** 撞到用量上限但拿不到重置时刻时，默认冷却多久。 */
export const PROVIDER_GROUP_DEFAULT_COOLDOWN_MS = 30 * 60_000;
/**
 * 「这一轮已试过」多久后作废：一轮里每台最多试一次；换过去之后正常跑了一阵再出错，算新的一轮。
 */
export const PROVIDER_GROUP_TURN_WINDOW_MS = 30 * 60_000;

/**
 * 选电脑时等组内电脑状态的时间：到点已经有一台能接的就不再等更慢的那几台(那几台这次按不能用算，读取照常在后台
 * 完成、留在缓存里)；一台能接的都还没有时照旧等全部读完，不会因为慢就误报都不能用。
 */
export const PROVIDER_GROUP_PICK_QUICK_MS = 3_000;

export interface ProviderGroupRouterDeps {
  directory: ProviderGroupDirectory;
  prepareGroup?(providerId: string): Promise<void>;
  /** 仅详情页按需读取；分配与普通状态查询不探测远端能力。 */
  readCaps?(member: ProviderGroupMember): Promise<RemoteAgentCaps>;
  /** Owner-only, model-specific confirmation from a configured multi-account pool. */
  /** ownComputer：选电脑请求来自自己的其他电脑，本机账号池里的旧 Codex 连接按同账号授权核对(与实际启动一致)。 */
  readPoolModelAvailability?(member: ProviderGroupMember, model: string, options: { remote: boolean; ownComputer?: boolean }): Promise<boolean | null>;
  /** Owner-only anonymous new-assignment facts. Old/unknown peers remain one physical member. */
  readPoolScheduling?(member: ProviderGroupMember, model: string, options: { remote: boolean; ownComputer?: boolean; capability?: 'image.generate' }): Promise<SubscriptionPoolScheduling | null>;
  readGroup(providerId: string): ProviderGroupConfig | null;
  listBindings(): Record<string, ProviderGroupBinding>;
  /** 这个任务现在是否正在运行一轮。 */
  isTurnRunning(sessionId: string): boolean;
  /**
   * 经本组分出去、但不在本机任务表里的运行中任务(同账号其他电脑报来的、刚选中还没报来的)。
   * 不提供 = 只算本机任务。
   */
  externalRunning?(providerId: string, memberKey: string): number;
  /** 同账号控制端／受邀者尚未到执行端的预选，已包含在 externalRunning 中。 */
  externalPending?(providerId: string, memberKey: string): number;
  /**
   * 成员上已感知的空闲驻留负载（如尚未释放的空闲受邀者中转会话数）。
   * 仅作 `expiring` 运行数平局时的次级排序参考，不计入 `running` 与并发上限。
   */
  externalResident?(providerId: string, memberKey: string): number;
  /** 冷却的落盘位置；不提供 = 只在本次运行内有效。 */
  coolingStore?: {
    read(): ProviderGroupPersistedCooling;
    write(value: ProviderGroupPersistedCooling): void;
  };
  now(): number;
}

export interface ProviderGroupPickInput {
  providerId: string;
  agentKind: AgentKind;
  model: string;
  capability?: 'image.generate';
  /**
   * 仅本机任务入口设置：本机任务与其他使用方走同一组策略(2026-10-15 用户裁决)，只是本机的「暂停对外分配」
   * 不拦本机自己的任务。远程请求与分享中转不传，也不从请求载荷读取，不能借它绕过暂停。
   */
  localTask?: true;
  /**
   * 仅同账号电脑的选电脑入口(remoteHandler 的 pick)设置：本机账号池的冷却恢复探测按同账号授权核对旧 Codex 连接，
   * 与实际启动时一致。受邀者中转不传，仍按严格授权。
   */
  ownComputer?: true;
  exclude?: ReadonlySet<string>;
  /** 现读组内电脑的最新状态，不用短时缓存(试过不行、带着这一轮试过的来选时)。 */
  fresh?: boolean;
  /** 用户确认的配额均衡，值为当前成员键；同一步重验目标未满载、配额可信、短窗口不紧张及换号收益。 */
  quotaRebalance?: string;
  /**
   * 选中后在同一步(读负载与选电脑之间没有等待)调用，用来立即记上占用：同时来的几个请求各自读到前一个的
   * 占用，不会全落到同一台。
   */
  onPicked?(memberKey: string): void;
  /**
   * 本机任务：选中的同一步给这个任务记上临时占用(PROVIDER_GROUP_LOCAL_PROVISIONAL_MS)，直到它开始运行一轮
   * (之后按运行中的绑定计)。本机同时开的几个任务不会读到同一份负载、全落到同一台。
   */
  reserveFor?: string;
  /**
   * 只预判下一台(外层智能路由按内层会用的那台看额度)：读取与正式派发完全相同，选法、轮流槽位、账号池摘要、模型准入、
   * 套餐用完后置都一样；但不探测冷却恢复、不推进轮流与比例、不记占用、不回调 onPicked。选中时带回这台此刻的选路依据。
   */
  preview?: true;
}

/** 只预判时复用账号池摘要的时长(外层智能路由按内层判断：同一组、同一模型一分钟问一次)。 */
export const PROVIDER_GROUP_PREVIEW_FACTS_MS = 60_000;

/** 本机任务选中后、开始运行一轮之前的临时占用时长(与同账号电脑选中后的临时占用相同)。 */
export const PROVIDER_GROUP_LOCAL_PROVISIONAL_MS = 30_000;

export type ProviderGroupPickResult =
  | { kind: 'none' }
  | { kind: 'member'; member: ProviderGroupMember; label: string; resolved: ResolvedProviderGroupMember[]; facts?: SchedulableMember }
  /** full：有能接的电脑但全部达到并发上限(2026-11-11 起满了不再分)，提示「已满载」而不是配额或不可用。 */
  | { kind: 'unavailable'; resolved: ResolvedProviderGroupMember[]; usageLimit?: ProviderGroupUsageLimit; full?: true };

export interface ProviderGroupRouter {
  pick(input: ProviderGroupPickInput): Promise<ProviderGroupPickResult>;
  /**
   * 任务进行中换号能换去的电脑(provider-groups.md §6.2「任务进行中换号」)：能接这个模型、未暂停、未满载、读得到配额、
   * 5 小时配额不紧张，不含 `exclude`。用调用方刚读到的组内电脑状态，不再读一次；不记占用、不动轮询游标。
   */
  rebalanceCandidates(
    input: Pick<ProviderGroupPickInput, 'providerId' | 'agentKind' | 'model' | 'localTask'> & { exclude: ReadonlySet<string> },
    resolved: readonly ResolvedProviderGroupMember[],
  ): { key: string; label: string; quota: ProviderGroupMemberQuota }[];
  view(providerId: string, options?: string | { model?: string; agentKind?: AgentKind; includeGuestSupport?: boolean; display?: ProviderGroupDisplayRead }): Promise<ProviderGroupView>;
  /** Capture configuration once; lazy member reads keep independent completion/freshness. Internal, not a wire endpoint. */
  memberViews(providerId: string): ReadonlyMap<string, () => Promise<ProviderGroupView>>;
  /** 经本组分到这台、正在运行的任务数。 */
  running(providerId: string, memberKey: string): number;
  /** 本组「轮流」「按比例」此刻的进度(只读副本)：派发推进了它，外层智能路由缓存的预判就作废。 */
  pickProgress?(providerId: string): { lastPicked: string | null; roundPicks?: number; weightCounters?: ReadonlyMap<string, number> };
  markCooling(providerId: string, memberKey: string, until: number, model?: string): void;
  coolingUntil(providerId: string, memberKey: string, model?: string): number | null;
  /** 记一次「这一轮试过这台」，返回这一轮已试过的全部。 */
  markTried(sessionId: string, memberKey: string): ReadonlySet<string>;
  triedThisTurn(sessionId: string): ReadonlySet<string>;
  /** 这一轮结束(有实质产出、用户接手、放弃换电脑)：下一轮重新从头试。 */
  resetTurn(sessionId: string): void;
}

function coolKey(providerId: string, memberKey: string): string {
  return `${providerId}\u0000${memberKey}`;
}

export function createProviderGroupRouter(deps: ProviderGroupRouterDeps): ProviderGroupRouter & {
  invalidatePreviewSchedules(scope?: ProviderGroupUsageInvalidation): void;
} {
  const guestSupportReader = deps.readCaps ? createGuestSupportReader(deps.readCaps) : null;
  const cooling = new Map<string, Record<string, number>>();
  let hasLegacyCooling = false;
  try {
    for (const [providerId, members] of Object.entries(deps.coolingStore?.read() ?? {})) {
      for (const [memberKey, value] of Object.entries(members)) {
        if (typeof value === 'number') hasLegacyCooling = true;
        cooling.set(coolKey(providerId, memberKey), currentCooling(value, deps.now()));
      }
    }
  } catch {
    // 读不到落盘的冷却：按没有冷却开始，之后撞上的照常记。
  }

  function persistCooling(): void {
    if (!deps.coolingStore) return;
    const now = deps.now();
    const value: ProviderGroupPersistedCooling = {};
    for (const [key, remembered] of cooling) {
      const scopes = currentCooling(remembered, now);
      if (Object.keys(scopes).length === 0) continue;
      const split = key.indexOf('\u0000');
      (value[key.slice(0, split)] ??= {})[key.slice(split + 1)] = scopes;
    }
    try {
      deps.coolingStore.write(value);
    } catch {
      // 落盘失败只影响重启后的记忆，本次运行照常避开。
    }
  }

  // 固定首次加载时截短的截止时间，重启或切回账号不能重新起算两分钟。
  if (hasLegacyCooling) persistCooling();

  const lastPicked = new Map<string, string>();
  const roundPicks = new Map<string, number>();
  /** 「按权重」的计数：供应商 → 组内电脑 → 计数。只在内存里，重启后重新开始。 */
  const weightCounters = new Map<string, Map<string, number>>();
  const tried = new Map<string, { at: number; keys: Set<string> }>();
  /** 本机任务刚选中、还没开始运行一轮的临时占用：任务 id → 那台。 */
  const provisional = new Map<string, { providerId: string; memberKey: string; until: number }>();
  /** apply = 读到「另一个账号能接」时解除冷却；只预判(preview)发起的读取不写，正式派发复用这次读取时再打开。 */
  const poolReads = new Map<string, { cooling: Record<string, number>; apply: boolean; result: Promise<boolean | null> }>();
  /**
   * 只预判时用的账号池摘要：一分钟内复用最近一次读到的(正式派发与预判读到的都记)，不为每次预判再问一次那台电脑
   * (model-groups.md：外层按内层判断时同一组、同一模型一分钟一次)。轮流进度与本机占用仍按此刻的算。
   */
  const previewSchedules = new Map<string, { at: number; summary: SubscriptionPoolScheduling }>();

  /**
   * 账号池里另有账号能接这个模型时解除这台的模型级冷却。确认能接时返回这次探测针对的那一版冷却记录(之后又记了
   * 新的冷却，这份证据就不再算数)，否则 null。preview 时只确认、不写冷却：写入留给正式派发(它复用同一次读取时
   * 把 apply 打开，晚到的确认也照写)。
   */
  async function recoverPoolCooling(providerId: string, member: ProviderGroupMember, model: string, remote: boolean,
    ownComputer: boolean, preview = false): Promise<Record<string, number> | null> {
    if (!deps.readPoolModelAvailability || member.kind === 'share') return null;
    const key = coolKey(providerId, member.key);
    const remembered = cooling.get(key);
    const scope = coolingScope(model);
    if (!scope || !remembered || !(remembered[scope] > deps.now())) return null;
    const clear = () => {
      // A newer failure or an expired/removed scope must not be undone.
      if (cooling.get(key) === remembered && remembered[scope] > deps.now()) {
        const next = { ...remembered };
        delete next[scope];
        cooling.set(key, next);
        persistCooling();
      }
    };
    // Local-only account grants cannot serve as proof for a remote route.
    const readKey = `${key}\u0000${model}\u0000${remote}\u0000${ownComputer}`;
    let read = poolReads.get(readKey);
    if (!read) {
      const entry: { cooling: Record<string, number>; apply: boolean; result: Promise<boolean | null> } = {
        cooling: remembered, apply: !preview, result: Promise.resolve(null),
      };
      entry.result = deps.readPoolModelAvailability(member, model,
        { remote, ...(remote && ownComputer ? { ownComputer: true } : {}) }).catch(() => null).then(available => {
        // Keep the caller's wait bounded, but use a late confirmation on the next pick.
        if (available === true && entry.apply) clear();
        return available;
      });
      read = entry;
      poolReads.set(readKey, read);
      void read.result.finally(() => { if (poolReads.get(readKey) === read) poolReads.delete(readKey); });
    } else if (!preview) read.apply = true;
    // Keep one request in flight, but never reuse its evidence for a later failure.
    if (read.cooling !== remembered) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const available = await Promise.race([read.result, new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS);
      })]);
      // 复用了预判发起、已经读完的那次：正式派发在这里补写。
      if (available === true && !preview) clear();
      // 回执到时冷却已换成新的一版(期间又失败了一次)：这份证据作废。
      return available === true && cooling.get(key) === remembered ? remembered : null;
    } finally {
      clearTimeout(timer);
    }
  }

  function currentTried(sessionId: string): Set<string> | null {
    const entry = tried.get(sessionId);
    if (!entry) return null;
    if (deps.now() - entry.at > PROVIDER_GROUP_TURN_WINDOW_MS) {
      tried.delete(sessionId);
      return null;
    }
    return entry.keys;
  }

  function coolingUntil(providerId: string, memberKey: string, model?: string, modelRecovered = false): number | null {
    const key = coolKey(providerId, memberKey);
    const scopes = currentCooling(cooling.get(key), deps.now());
    if (Object.keys(scopes).length === 0) {
      cooling.delete(key);
      return null;
    }
    // 预判时账号池已确认另有账号能接：模型级冷却按已解除算(不写回)，整台的冷却照旧。
    const until = Math.max(scopes[''] ?? 0, modelRecovered ? 0 : scopes[coolingScope(model)] ?? 0);
    return until || null;
  }

  function running(providerId: string, memberKey: string): number {
    let count = 0;
    for (const [sessionId, binding] of Object.entries(deps.listBindings())) {
      if (binding.providerId === providerId && binding.memberKey === memberKey && deps.isTurnRunning(sessionId)) {
        count++;
      }
    }
    const now = deps.now();
    for (const [sessionId, entry] of provisional) {
      // 已经开始运行一轮的按上面的绑定计，不重复计；过期的放掉(没能启动等)。
      if (entry.until <= now || deps.isTurnRunning(sessionId)) {
        provisional.delete(sessionId);
        continue;
      }
      if (entry.providerId === providerId && entry.memberKey === memberKey) count++;
    }
    return count + (deps.externalRunning?.(providerId, memberKey) ?? 0);
  }

  /**
   * 分配与设置页共用的运行数。那台实际跑着的数(本机现算、同账号电脑报来那台的总数、分享来的电脑报来本账号
   * 在那里的数，都含不经组直接用的)里已包含经组分过去的，取两者较大的：刚选中、还没开始跑的任务仍按经组的
   * 计数占着；那台较旧报不出时照旧只算经组的。
   */
  function memberRunning(providerId: string, resolved: ResolvedProviderGroupMember): number {
    return Math.max(running(providerId, resolved.member.key), resolved.reportedRunning ?? 0);
  }

  /** These picks are known not to have reached account admission yet. Other
   * busy accounts must not hide them by making the pool's total look larger. */
  function pendingLocalRunning(providerId: string, memberKey: string): number {
    let count = 0;
    for (const [sessionId, entry] of provisional) {
      if (entry.providerId === providerId && entry.memberKey === memberKey && entry.until > deps.now()
        && !deps.isTurnRunning(sessionId)) count++;
    }
    return count;
  }

  /** 那台能为新会话提供这个模型：停用、已退役、需要付费的都不算(与新建任务、切模型同一准入)。 */
  function offersModel(
    resolved: ResolvedProviderGroupMember,
    { agentKind, model, capability, providerId }: Pick<ProviderGroupPickInput, 'providerId' | 'agentKind' | 'model' | 'capability'>,
  ): boolean {
    if (resolved.state !== 'ok' || !resolved.view) return false;
    if (capability === 'image.generate') {
      return providerGroupImageModelId(resolved.view, providerId, model) !== undefined;
    }
    const found = findCatalogModel(resolved.view, model, agentKind);
    return found !== undefined
      && isModelSelectableForNewRoute(found, { userProvider: resolved.view.source === 'user' });
  }

  /** 能接这个模型的任务：提供模型、不在冷却、配额没用完，且目录预算尚未到期。 */
  function usableFor(input: Pick<ProviderGroupPickInput, 'providerId' | 'agentKind' | 'model' | 'capability'>,
    recovered?: (memberKey: string) => boolean) {
    return (r: ResolvedProviderGroupMember) =>
      (r.providerContinuity === undefined || r.providerContinuity.remainingMs > 0)
      && offersModel(r, input) && coolingUntil(input.providerId, r.member.key, input.model, recovered?.(r.member.key)) === null
      && !providerGroupMemberUsageState(r, input.model, deps.now(), input.agentKind).limited;
  }

  /** 「暂停对外分配」只拦本机以外的新任务；除此之外本机任务与其他使用方同一套组策略，不另设本机优先。 */
  function pausedFor(input: Pick<ProviderGroupPickInput, 'localTask'>) {
    return (r: ResolvedProviderGroupMember) => r.member.paused && !(input.localTask === true && r.member.kind === 'local');
  }

  /** Scope follows the final executor identity. A local owner's task on another
   * own computer is owner work; a guest plan never inherits that grant. */
  function poolReadOptions(input: ProviderGroupPickInput, member: ProviderGroupMember) {
    return {
      remote: member.kind !== 'local' || input.localTask !== true,
      ownComputer: input.ownComputer === true || (input.localTask === true && member.kind === 'device'),
    };
  }

  return {
    invalidatePreviewSchedules(scope) {
      for (const key of previewSchedules.keys()) {
        if (providerGroupUsageMatches(key, scope)) previewSchedules.delete(key);
      }
    },
    async pick(input) {
      await deps.prepareGroup?.(input.providerId);
      const config = deps.readGroup(input.providerId);
      if (!config) return { kind: 'none' };
      // An old private list can only be imported into the executing computer's
      // account pool. Never dispatch it as a second set of computer routes.
      if (config.localAccountIds?.length) return { kind: 'unavailable', resolved: [] };
      // Continuity snapshots keep new-task discovery available, but cannot
      // justify moving an existing task just to balance cached quota/load.
      // 只预判时：账号池确认另有账号能接、冷却本会被正式派发解除的那几台(不写回冷却)，记下证据对应的那一版冷却；
      // 用证据时冷却仍是那一版才算数，之后又记了新的冷却就照新的来。
      const recovered = new Map<string, Record<string, number>>();
      const recoveredNow = (memberKey: string) => {
        const evidence = recovered.get(memberKey);
        return evidence !== undefined && cooling.get(coolKey(input.providerId, memberKey)) === evidence;
      };
      const cooledUntil = (memberKey: string) => coolingUntil(input.providerId, memberKey, input.model, recoveredNow(memberKey));
      const offers = usableFor(input, recoveredNow);
      const usable = (r: ResolvedProviderGroupMember) => offers(r)
        && (!input.quotaRebalance || !r.providerContinuity?.stale);
      const paused = pausedFor(input);
      // Failed remote members must not start another catalog/usage read during
      // selection. Keep local metadata for activity labels, and the quota origin
      // for rebalance comparison; neither becomes eligible through this read.
      const selectionConfig = input.exclude?.size ? { ...config, members: config.members.filter((member) =>
        member.kind === 'local' || !input.exclude!.has(member.key) || member.key === input.quotaRebalance) } : config;
      const resolved = await deps.directory.resolveMembers(input.providerId, selectionConfig, {
        quickMs: PROVIDER_GROUP_PICK_QUICK_MS,
        // 已经有一台能用、未满载、可以分的电脑：不再等慢的那几台。
        enough: (r) => usable(r)
          && !paused(r)
          && !input.exclude?.has(r.member.key)
          && memberRunning(input.providerId, r) < effectiveConcurrencyLimit(r.member),
        ...(input.fresh ? { fresh: true } : {}),
      });
      await Promise.all(resolved.filter((r) => !r.pending && !r.providerContinuity?.stale
        && offersModel(r, input) && !paused(r) && !input.exclude?.has(r.member.key))
        .map(async (r) => {
          const options = poolReadOptions(input, r.member);
          const evidence = await recoverPoolCooling(input.providerId, r.member, input.model, options.remote, options.ownComputer, input.preview === true);
          if (evidence && input.preview) recovered.set(r.member.key, evidence);
        }));
      const schedules = new Map<string, SubscriptionPoolScheduling>();
      if (deps.readPoolScheduling && !input.quotaRebalance) await Promise.all(resolved
        .filter(r => !r.pending && !r.providerContinuity?.stale && r.member.kind !== 'share'
          && offersModel(r, input) && cooledUntil(r.member.key) === null
          && !paused(r) && !input.exclude?.has(r.member.key))
        .map(async r => {
          const model = input.capability === 'image.generate' && r.view
            ? providerGroupImageModelId(r.view, input.providerId, input.model) : input.model;
          if (!model) return;
          const options = poolReadOptions(input, r.member);
          const factsKey = JSON.stringify([r.member.agentDeviceId ?? '', r.member.providerId,
            input.providerId, r.member.key, model, options.remote, options.ownComputer, input.capability]);
          const known = previewSchedules.get(factsKey);
          if (input.preview && known && deps.now() - known.at < PROVIDER_GROUP_PREVIEW_FACTS_MS) {
            schedules.set(r.member.key, known.summary);
            return;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const summary = await Promise.race([
              deps.readPoolScheduling!(r.member, model, {
                ...options,
                ...(input.capability ? { capability: input.capability } : {}),
              }).catch(() => null),
              new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS); }),
            ]);
            if (summary) {
              schedules.set(r.member.key, summary);
              // Local admission can recover before a catalog notification. Remote
              // probes retain the per-peer TTL until its catalog/account changes.
              if (r.member.kind === 'local' && summary.accounts === 0 && !summary.full) {
                previewSchedules.delete(factsKey);
              } else {
                previewSchedules.set(factsKey, { at: deps.now(), summary });
              }
              if (previewSchedules.size > 256) for (const [entry, item] of previewSchedules) {
                if (deps.now() - item.at >= PROVIDER_GROUP_PREVIEW_FACTS_MS) previewSchedules.delete(entry);
              }
            }
          } finally { clearTimeout(timer); }
        }));
      const now = deps.now();
      const resolvedByKey = new Map(resolved.map((r) => [r.member.key, r]));
      // Reading fewer members must not remove the last-picked position from the
      // round-robin order. Unread members occupy their slot but cannot be selected.
      const schedulable: SchedulableMember[] = config.members.map((member) => {
        const r = resolvedByKey.get(member.key);
        if (!r) return { key: member.key, usable: false, paused: member.paused,
          running: 0, limit: 0, weight: member.weight };
        const quota = providerGroupMemberUsageState(r, input.model, now, input.agentKind);
        const schedule = schedules.get(r.member.key);
        const physicalRunning = memberRunning(input.providerId, r);
        const accountFull = schedule?.accounts === 0 && schedule.full;
        // A quota preview may intentionally describe a busy/cooling account.
        // New-assignment facts take precedence over that representative, while
        // physical continuity, model authorization and machine cooling still apply.
        const ready = schedule
          ? (r.providerContinuity === undefined || r.providerContinuity.remainingMs > 0)
            && offersModel(r, input)
            && cooledUntil(r.member.key) === null
          : usable(r);
        const residentLoad = deps.externalResident?.(input.providerId, r.member.key) ?? 0;
        return {
          key: r.member.key,
          // 分享的额度只代表分享者的一个账号、不按模型，只用于新任务排先后，不作为任务进行中换号的依据。
          usable: ready && (!schedule || schedule.accounts > 0 || accountFull) && (!input.quotaRebalance
            || (r.member.kind !== 'share' && memberRunning(input.providerId, r) < effectiveConcurrencyLimit(r.member)
              && !!quota.quota && !fiveHourTightFor({ ...quota, running: physicalRunning }))),
          paused: paused(r),
          running: physicalRunning,
          ...(residentLoad > 0 ? { residentLoad } : {}),
          limit: accountFull ? 0 : effectiveConcurrencyLimit(r.member),
          ...(schedule?.accounts ? {
            selectionRunning: schedule.running + Math.max(pendingLocalRunning(input.providerId, r.member.key)
              + (deps.externalPending?.(input.providerId, r.member.key) ?? 0),
              running(input.providerId, r.member.key) - schedule.totalRunning),
            roundSlots: schedule.accounts,
          } : {}),
          weight: r.member.weight,
          urgency: schedule ? schedule.urgency : quota.urgency,
          fiveHourTight: schedule ? schedule.fiveHourTight : quota.fiveHourTight,
          // 有几个账号的电脑报来的摘要已按它下一个会用的账号自己的运行数算好快满；单个连接按这台的运行数平摊。
          ...(schedule ? {} : { fiveHourLeft: quota.fiveHourLeft, ...('quotaSpent' in quota && quota.quotaSpent ? { quotaSpent: true } : {}) }),
          // 有几个账号的电脑用它自己下一个会用的账号的余量；旧版电脑的摘要不带，按读不到处理(排在读得到的后面)。
          headroom: schedule ? (schedule.headroom ?? null) : quota.headroom,
        };
      });
      const picked = pickRouteMember(schedulable, config.strategy, {
        exclude: input.exclude,
        lastPicked: lastPicked.get(input.providerId) ?? null,
        roundPicks: roundPicks.get(input.providerId),
        weightCounters: weightCounters.get(input.providerId),
        keepUnknownQuota: true,
        rotateTies: true,
      });
      const key = picked.key;
      if (!key) {
        if (!input.quotaRebalance && routeMembersFull(schedulable, { exclude: input.exclude })) {
          return { kind: 'unavailable', resolved, full: true };
        }
        // Only members that could take this model after a quota reset count. A paused,
        // offline or model-mismatched member must not supply a misleading reset time.
        const limited = resolved.filter((r) => !paused(r) && !input.exclude?.has(r.member.key)
          && offersModel(r, input))
          .map((r) => {
            const quota = providerGroupMemberUsageState(r, input.model, now, input.agentKind);
            // A reset is useful only once this member's existing cooldown also ends.
            // A cooldown alone is not evidence of when an unknown quota resets.
            return { ...quota, resetAtMs: quota.resetAtMs === null ? null
              : Math.max(quota.resetAtMs, cooledUntil(r.member.key) ?? 0) };
          })
          .filter((quota) => quota.limited);
        const resets = limited.flatMap((quota) => quota.resetAtMs === null ? [] : [quota.resetAtMs]);
        return {
          kind: 'unavailable', resolved,
          ...(limited.length > 0 ? { usageLimit: { resetAtMs: resets.length > 0 ? Math.min(...resets) : null } } : {}),
        };
      }
      if (input.quotaRebalance) {
        const current = resolved.find((r) => r.member.key === input.quotaRebalance);
        const chosen = resolved.find((r) => r.member.key === key)!;
        const currentQuota = current && !current.providerContinuity?.stale
          && providerGroupMemberUsageState(current, input.model, now, input.agentKind).quota;
        const targetQuota = providerGroupMemberUsageState(chosen, input.model, now, input.agentKind).quota;
        if (!currentQuota || !targetQuota || providerGroupRebalanceTarget(currentQuota, [{ key, quota: targetQuota }], now) !== key) {
          return { kind: 'unavailable', resolved };
        }
      }
      if (input.preview) {
        const chosen = resolved.find((r) => r.member.key === key)!;
        return { kind: 'member', member: chosen.member, label: chosen.label, resolved, facts: schedulable.find((row) => row.key === key) };
      }
      roundPicks.set(input.providerId, lastPicked.get(input.providerId) === key ? (roundPicks.get(input.providerId) ?? 0) + 1 : 1);
      lastPicked.set(input.providerId, key);
      if (picked.weightStep)
        weightCounters.set(input.providerId, applyRouteWeightStep(weightCounters.get(input.providerId), picked.weightStep));
      if (input.reserveFor) {
        provisional.set(input.reserveFor, {
          providerId: input.providerId,
          memberKey: key,
          until: deps.now() + PROVIDER_GROUP_LOCAL_PROVISIONAL_MS,
        });
      }
      input.onPicked?.(key);
      const chosen = resolved.find((r) => r.member.key === key)!;
      return { kind: 'member', member: chosen.member, label: chosen.label, resolved };
    },

    rebalanceCandidates(input, resolved) {
      const config = deps.readGroup(input.providerId);
      if (!config) return [];
      const now = deps.now();
      const usable = usableFor(input);
      const paused = pausedFor(input);
      return resolved.flatMap((r) => {
        if (r.member.kind === 'share' || input.exclude.has(r.member.key) || r.providerContinuity?.stale || !usable(r) || paused(r)) return [];
        const memberLoad = memberRunning(input.providerId, r);
        if (memberLoad >= effectiveConcurrencyLimit(r.member)) return [];
        const state = providerGroupMemberUsageState(r, input.model, now, input.agentKind);
        if (!state.quota || fiveHourTightFor({ ...state, running: memberLoad })) return [];
        // 同一台电脑上有几个账号时带上账号名，提示里看得出是哪个号。
        const sameComputer = config.members.filter((m) => m.kind === r.member.kind && m.agentDeviceId === r.member.agentDeviceId);
        const account = r.view?.name || r.member.providerName;
        const label = sameComputer.length > 1 && account ? `${r.label} · ${account}` : r.label;
        return [{ key: r.member.key, label, quota: state.quota }];
      });
    },

    async view(providerId, options) {
      return readView(providerId, deps.readGroup(providerId), options);
    },

    memberViews(providerId) {
      const config = deps.readGroup(providerId);
      return new Map(config?.members.filter(member => !member.paused).map(member => [member.key,
        () => readView(providerId, { ...config, members: [member] }, { display: { memberKey: member.key, details: true } }),
      ]));
    },

    running,
    pickProgress(providerId) {
      const counters = weightCounters.get(providerId);
      return {
        lastPicked: lastPicked.get(providerId) ?? null,
        roundPicks: roundPicks.get(providerId),
        ...(counters ? { weightCounters: new Map(counters) } : {}),
      };
    },

    markCooling(providerId, memberKey, until, model) {
      const key = coolKey(providerId, memberKey);
      const scopes = currentCooling(cooling.get(key), deps.now());
      const scope = coolingScope(model);
      // Always leave room for account-wide authentication/overload failures.
      if (scope && !(scope in scopes) && Object.keys(scopes).length >= PROVIDER_GROUP_COOLING_SCOPE_CAP - 1) return;
      scopes[scope] = Math.max(scopes[scope] ?? 0, until);
      cooling.set(key, scopes);
      persistCooling();
    },

    coolingUntil,

    markTried(sessionId, memberKey) {
      const keys = currentTried(sessionId) ?? new Set<string>();
      keys.add(memberKey);
      tried.set(sessionId, { at: deps.now(), keys });
      return keys;
    },

    triedThisTurn(sessionId) {
      return currentTried(sessionId) ?? new Set<string>();
    },

    resetTurn(sessionId) {
      tried.delete(sessionId);
    },
  };

  async function readView(providerId: string, config: ProviderGroupConfig | null,
    options?: Parameters<ProviderGroupRouter['view']>[1]): Promise<ProviderGroupView> {
    if (!config) return { providerId, config: null, members: [] };
    const viewOptions = typeof options === 'string' ? { model: options } : options;
    const display = viewOptions?.display;
    if (display === 'roster') return { providerId, config, members: [], rosterOnly: true };
    if (display) {
      const member = config.members.find(entry => entry.key === display.memberKey);
      if (!member) return { providerId, config: null, members: [] };
      config = { ...config, members: [member] };
    }
    const basic = display !== undefined && !display.details;
    const resolved = await deps.directory.resolveMembers(providerId, config, basic ? { skipUsage: true } : undefined);
    const model = viewOptions?.model;
    const readSupport = !basic && viewOptions?.includeGuestSupport ? guestSupportReader : null;
    const providerContinuity = (() => {
      const stamps = resolved.flatMap((entry) => entry.providerContinuity ? [entry.providerContinuity] : []);
      if (!stamps.length) return undefined;
      return { stale: stamps.some((stamp) => stamp.stale),
        remainingMs: Math.min(...stamps.map((stamp) => stamp.remainingMs)) };
    })();
    return {
      providerId,
      config,
      members: await Promise.all(resolved.map(async (r) => {
        const guestSupport = readSupport
          ? (r.member.kind === 'local' || r.state === 'ok' ? await readSupport(r.member) : 'unknown' as const)
          : undefined;
        const quota = providerGroupMemberUsageState(r, model, deps.now(), viewOptions?.agentKind);
        const remembered = coolingUntil(providerId, r.member.key, model);
        const until = quota.limited && quota.resetAtMs === null ? null
          : remembered === null ? quota.resetAtMs
          : quota.resetAtMs === null ? remembered : Math.max(remembered, quota.resetAtMs);
        const count = memberRunning(providerId, r);
        // 那台电脑上这个供应商现在的显示名，读不到时用加入时的快照：同一台电脑有几个账号时界面按它区分。
        const providerName = r.view?.name || r.member.providerName;
        const state = r.member.paused
          ? 'paused' as const
          : r.state !== 'ok'
            ? r.state
            : until !== null || quota.limited
              ? 'cooling' as const
              : count >= effectiveConcurrencyLimit(r.member)
                ? 'full' as const
                : 'available' as const;
        return {
          key: r.member.key,
          kind: r.member.kind,
          label: r.label,
          ...(providerName ? { providerName } : {}),
          ...(r.ownerName ? { ownerName: r.ownerName } : {}),
          ...(r.appVersion ? { appVersion: r.appVersion } : {}),
          ...(guestSupport ? { guestSupport } : {}),
          state,
          ...(r.reason ? { reason: r.reason } : {}),
          running: count,
          limit: r.member.limit,
          ...(r.member.limitSet ? { limitSet: true as const } : {}),
          weight: r.member.weight,
          paused: r.member.paused,
          ...(until !== null ? { coolingUntil: until } : {}),
          // 展示确认的配额原因，不把登录/繁忙等普通冷却说成配额耗尽；不改分配与持久冷却。
          ...(state === 'cooling' && quota.limited ? { usageLimit: { resetAtMs: quota.resetAtMs } } : {}),
          // 与选电脑排序用的同一个窗口，同账号电脑据此提议任务进行中换号(provider-groups.md §6.2)。分享来的电脑的额度
          // 只在组所在电脑内部排先后，不随组状态外传(旧版同账号电脑也会丢弃)。
          ...(quota.quota && r.member.kind !== 'share' ? { quota: quota.quota } : {}),
          ...(quota.quota && r.member.kind !== 'share' && fiveHourTightFor({ ...quota, running: count }) ? { fiveHourTight: true as const } : {}),
        };
      })),
      ...(providerContinuity ? { providerContinuity } : {}),
      ...(model ? { model } : {}),
    };
  }
}
