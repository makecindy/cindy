import type { FavoriteStore } from '@/state/useRemoteModelFavorites';
import { getProviderModelMemoryOwner } from '@/state/providerModelMemory';
/**
 * useUnifiedRowActions —— 统一模型选择器面板里**所有会改用户数据的动作**的单点集合
 * (model-selector-unified §1.4 / §1.5 / §1.6)。
 *
 * 集中在一个文件里的理由:这几条规则彼此纠缠,散在组件里就没法逐条对着规格审 ——
 *   - 引擎:模型行写 `modelEnginePrefs` override;收藏行改的是**那一条收藏**(选中的那条
 *     还要把新引擎真的应用到正在跑的那一份 —— 与深度 / Fast 同一条 applySelectedFavoriteEdit);
 *   - 深度 / Fast:**live 选中行**交给调用方的实时状态(绝不预写记忆 —— device-link
 *     写穿失败会污染被控端草稿),其余行写 `providerModelMemory` 既有槽;
 *   - 恢复推荐:删 override(随版本跟随新推荐)+ **删掉**深度 / Fast 记忆键(删 = 跟随目录
 *     默认;写一份「等于当前默认」的快照会把用户钉死在旧默认上);**live 选中行还要把推荐
 *     配置真的应用到正在跑的那一份**(live 状态不读记忆表,只清记忆等于只改了显示),
 *     跨引擎时复用与 applyEngine 同一条切换链路;
 *   - 收藏:☆ 是单向「存一份当前生效配置的副本」,收藏行的 ☆ 才是删除;
 *   - 最近使用:选中**真的应用成功**才记(定时任务 / 设置等非对话入口不开,见
 *     `recordRecentUsage`);
 *   - 选中:跨引擎的那一下**不走**普通 onSelect,交给调用方的切换事务。
 *
 * 本 hook 持有写入锁；点亮反馈的计时器留在组件里，经 `onFavoriteFlash` 回调触发。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { clampEffortToSupported, type UnifiedModelEntry } from '@cindy/model-providers';

import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { Effort } from '@/lib/userPreferences.types';
import { clearModelEngineOverride, setModelEngineOverride, editModelEngineOverrides, getModelEnginePrefsOwner, getModelEngineOverride } from '@/state/modelEnginePrefs';
import {
  addModelFavorite,
  getModelFavorite,
  removeModelFavorite,
  updateModelFavorite,
  type ModelFavoriteConfig,
  type ModelFavoriteItem,
} from '@/state/modelFavorites';
import { getRecentModelsOwner, recordRecentModel } from '@/state/recentModels';

import type { ModelMemoryAccessors } from './ModelSelector';
import type { ModelPickerPreferenceStore } from './modelPickerPreferences';
import type { UnifiedSelectedRow } from './UnifiedModelPanel';
import {
  agentKindOfEngine,
  anchorKey,
  engineOfAgentKind,
  enginePreferenceModelIds,
  wireModelIdOf,
  entryWireIds, entryModelIds,
  type UnifiedAnchor,
  type UnifiedEngine,
  type UnifiedRowConfig,
} from './unifiedModelSelection';

type ActionResult = void | boolean | Promise<void | boolean>;

export interface UnifiedRowActionsOptions {
  engineStore?: ModelPickerPreferenceStore['engines'];
  favoriteStore?: FavoriteStore;
  onFavoriteError?: () => void;
  interactionDisabled: boolean;
  /** 这一行是不是当前会话 / 草稿正在用的那一行(来源 + 模型 + 引擎都对上)。 */
  isLiveRow: (entry: UnifiedModelEntry, config: UnifiedRowConfig) => boolean;
  /**
   * 正在跑的那一份的**实时深度**(会话 = live effort;草稿 = 调用方派生的同一个值 ——
   * 与 `onEffortChangeLive` 写的是同一个格子)。
   *
   * 两处用它:① 回滚 —— 两笔实时写入(深度 + Fast)里第二笔失败时,拿它把第一笔写回原值
   * (见 applyDefaultsLive);② 收藏副本是否仍是正在跑的完整配置(与 liveFast 一起,
   * 见 favoriteCopyIsLive)。拿不到 = 没有可回滚的原值,那一路按注释里的说明处理。
   */
  liveEffort?: Effort | undefined;
  /**
   * 正在跑的那一份的**实时 Fast**(与 `onFastModeChangeLive` 写的同一个格子)。
   * 收藏 live 判定必须拿它和副本比:composer / 另一窗口只改了 Fast 时,uid 还在,
   * 但副本已经不是正在跑的配置。缺省按关(与行配置合成一致)。
   */
  liveFast?: boolean | 'ultrafast' | undefined;
  liveThinking?: boolean;
  onThinkingChangeLive?: (enabled: boolean) => ActionResult;
  modelMemory?: ModelMemoryAccessors | undefined;
  /**
   * live 选中行改深度。返回值 = **这次写入真的落下去了没有**(`false` / 抛错 = 没落;
   * 返回 void 的调用方视为落了 —— 与 `onCrossEngineSelect` 同一条约定)。
   * 「先应用、后清存储」的两个入口(恢复推荐 / 删除选中收藏)靠它决定要不要收尾。
   */
  onEffortChangeLive?: ((effort: Effort) => void | boolean | Promise<void | boolean>) | undefined;
  /** live 选中行改 Fast。返回值语义同 `onEffortChangeLive`。 */
  onFastModeChangeLive?:
    ((enabled: boolean | 'ultrafast') => void | boolean | Promise<void | boolean>) | undefined;
  onSelect: (
    providerId: string,
    modelId: string,
    effort: Effort | '',
    config: UnifiedSelectedRow,
  ) => ActionResult;
  /** 配置编辑直接应用完整配置，并保持配置菜单打开。 */
  onConfigure?: UnifiedRowActionsOptions['onSelect'];
  /**
   * 清掉「当前选中的收藏」锚点 —— 用户在**同模型的普通模型行**上改了实时深度 / Fast 时用
   * (2026-08-17 review 第五轮 M2)。入参形状与 `onSelect` 逐字相同(同一份 `favoriteUid: null`
   * 的整行配置),但语义**不是一次行选择**:模型 / 引擎一个字没变,只是正在跑的配置已经不再
   * 等于那份收藏副本了。调用方因此**不要**收起面板 —— 用户还在浮层里调档。
   * 不注入(flat 选择器 / 没有锚点概念的入口)= 不做清锚,行为与改动前一致。
   */
  onSelectedFavoriteAnchorClear?:
    | ((
        providerId: string,
        modelId: string,
        effort: Effort | '',
        config: UnifiedSelectedRow,
      ) => ActionResult)
    | undefined;
  /**
   * 选择真的应用成功后,把该模型记进「最近使用」(见 state/recentModels 的语义边界)。
   * 默认关:统一面板被对话之外的入口共用,那些选择是配置动作;只有对话侧两个入口开启。
   */
  recordRecentUsage?: boolean;
  /**
   * 把面板内的虚拟供应商身份(如合并供应商路由 `sroute:`)映射回要落盘到收藏 / 最近的真实成员身份。
   * 返回 null 或未提供时保持原身份。
   */
  resolveStoredIdentity?: (
    providerId: string,
    modelId: string,
  ) => { providerId: string; modelId: string } | null;
  sessionEngineFilter?:
    | {
        currentAgent: AgentKind;
        /** 任务正在跑的引擎;缺省 = currentAgent。跨引擎确认路由必须用这个,不能用意图目标。 */
        runtimeAgent?: AgentKind;
        /**
         * 已登记、下一条消息才落地的切换目标。有它时,点回真实引擎也要走切换事务
         * (same-engine-reselect 清意图);点同一个目标 Harness 的其它模型则更新意图、不再弹确认。
         */
        pendingTarget?: AgentKind;
        onCrossEngineConfigure?: NonNullable<UnifiedRowActionsOptions['sessionEngineFilter']>['onCrossEngineSelect'];
        onCrossEngineSelect: (args: {
          providerId: string;
          modelId: string;
          targetAgent: AgentKind;
          effort: Effort | '';
          /**
           * 目标 Fast(2026-08-17 review:行 / 收藏副本按**目标引擎**解析出来的那个值,
           * 已过能力门控)。缺省 = 交给切换事务按目标记忆重解析;显式给值(含 `false`!)
           * 时事务必须原样应用 —— 收藏副本的 Fast 与目标引擎记忆值不同、或恢复推荐要
           * 明确关 Fast 时,重解析会让界面配置与运行态分离。
           */
          fast?: boolean | 'ultrafast';
          /** 这次选中的收藏锚点(选普通模型行 / 非「选中一行」的动作为 null)。 */
          favoriteUid?: string | null;
        }) => void | boolean | Promise<void | boolean>;
      }
    | undefined;
  sessionAgent?: AgentKind | undefined;
  /**
   * 按「假设引擎 override = engine」解析该行的完整配置(目标引擎的 wire id / 深度记忆 /
   * Fast)。applyEngine 在**选中行**上需要它:草稿把新引擎整份配置落回草稿,会话把
   * 目标引擎的 wire id / 深度交给跨引擎切换事务。
   */
  resolveEngineConfig?:
    ((entry: UnifiedModelEntry, engine: UnifiedEngine) => UnifiedRowConfig) | undefined;
  /**
   * 按「这份收藏副本」解析该行的完整配置(与收藏行渲染同一条链路 ——
   * `resolveFavoriteRowConfig`)。**编辑选中收藏的引擎**时需要它:换引擎会连带换 wire id、
   * 换档位集合(旧档不被新引擎支持就得回落新引擎的目录默认)、换 Fast 能力,这三样必须与
   * 编辑完之后收藏行自己算出来的那一份逐字一致 —— 在这里另推一遍必然漂移成「行上显示 A、
   * 发给会话的是 B」。没注入(flat 选择器)时引擎编辑退回「只改副本」的老行为。
   */
  resolveFavoriteConfig?:
    ((entry: UnifiedModelEntry, favorite: ModelFavoriteConfig) => UnifiedRowConfig) | undefined;
  /**
   * 该行**在没有收藏语境时**的默认配置(引擎 = 推荐 ⊕ 用户 override ⊕ 会话 pinned,
   * 深度 = 目录默认,Fast = 关)。删除**当前选中的**收藏时要回落到它 —— 由调用方按
   * `resolveUnifiedRowConfig` 的既有合成给出,本 hook 不自己再推一遍(两处各推必然漂移)。
   */
  resolveDefaultRowConfig?: ((entry: UnifiedModelEntry) => UnifiedRowConfig) | undefined;
  /**
   * 当前选中的收藏锚点 uid(已由调用方核对收藏与实时配置一致)。删除收藏时用它判断
   * 「删的是不是正在用的那一份配置」——是的话必须先把默认配置真的应用出去。
   */
  selectedFavoriteUid?: string | null | undefined;
  /** ☆ 的 0.7s 点亮反馈(计时器在组件里)。 */
  onFavoriteFlash: (anchorKeyValue: string) => void;
  /** 删除收藏前的收尾(如收起绑在该锚点上的浮层)。 */
  onBeforeRemoveFavorite: (anchor: UnifiedAnchor) => void;
}

/** 在途写入的目标值:只覆盖发起那一行(按锚点)的深度或 Fast。 */
export interface UnifiedOptimisticConfig {
  anchorKey: string;
  effort?: Effort;
  fast?: boolean | 'ultrafast';
}

/**
 * 把在途目标值叠到该行的解析配置上(只作用于发起写入的那一行)。
 * 「已自定义」按与选中行 live 覆盖相同的口径补算,恢复推荐入口随之即时出现。
 */
export function withOptimisticConfig(
  anchor: UnifiedAnchor,
  config: UnifiedRowConfig,
  optimistic: UnifiedOptimisticConfig | null,
): UnifiedRowConfig {
  if (!optimistic || optimistic.anchorKey !== anchorKey(anchor)) return config;
  const effort =
    optimistic.effort !== undefined && config.efforts.includes(optimistic.effort)
      ? optimistic.effort
      : config.effort;
  const fast = optimistic.fast !== undefined && config.fastCapable ? optimistic.fast : config.fast;
  if (effort === config.effort && fast === config.fast) return config;
  const defaultEffort = config.capability?.defaultEffort;
  return {
    ...config,
    effort,
    fast,
    customized:
      config.customized ||
      !!fast ||
      (effort !== null && defaultEffort != null && effort !== defaultEffort),
  };
}

export interface UnifiedRowActions {
  /** 包含还未显示置灰的在途写入和等下一次渲染的排队项。 */
  hasPendingActions: () => boolean;
  /** 异步写入已持续超过 PENDING_VISIBLE_DELAY_MS,控件应显示为不可操作。 */
  pending: boolean;
  /** 在途的深度 / Fast 目标值;渲染该锚点的行配置时覆盖上去。 */
  optimistic: UnifiedOptimisticConfig | null;
  runExternal: (action: () => ActionResult) => ActionResult;
  applyEngine: (
    anchor: UnifiedAnchor,
    entry: UnifiedModelEntry,
    config: UnifiedRowConfig,
    engine: UnifiedEngine,
  ) => ActionResult;
  applyEffort: (
    anchor: UnifiedAnchor,
    entry: UnifiedModelEntry,
    config: UnifiedRowConfig,
    effort: Effort,
  ) => ActionResult;
  applyFast: (
    anchor: UnifiedAnchor,
    entry: UnifiedModelEntry,
    config: UnifiedRowConfig,
    enabled: boolean | 'ultrafast',
  ) => ActionResult;
  resetToRecommended: (
    anchor: UnifiedAnchor,
    entry: UnifiedModelEntry,
    config: UnifiedRowConfig,
  ) => ActionResult;
  addFavorite: (anchor: UnifiedAnchor, config: UnifiedRowConfig) => ActionResult;
  /**
   * 删除一条收藏。`entry` 是该收藏指向的模型行 —— 删的若正是**当前选中锚点**,要先把
   * 该模型的默认配置真的应用出去再删(见实现处的头注)。
   */
  removeFavorite: (anchor: UnifiedAnchor, entry: UnifiedModelEntry) => ActionResult;
  selectRow: (
    anchor: UnifiedAnchor,
    config: UnifiedRowConfig,
    favorite?: ModelFavoriteItem,
    /** 该锚点指向的模型行 —— 「最近使用」记的归一化行身份从这里取(见 selectRow 实现)。 */
    entry?: UnifiedModelEntry,
    /**
     * true = 选中但面板留着(浮层配置、快速配置底栏下的单击):走 onConfigure /
     * onCrossEngineConfigure,调用方不收起面板。
     */
    configuring?: boolean,
  ) => ActionResult;
}

/**
 * 非深度 / Fast 的异步写入超过这个时长才把控件显示为不可操作。本机写入通常几十毫秒就
 * 落地,立即置灰只会造成一闪;这段时间里的点击不会被丢掉,而是排队(见 exclusive)。
 */
export const PENDING_VISIBLE_DELAY_MS = 400;

type ActionName =
  | 'runExternal'
  | 'applyEngine'
  | 'applyEffort'
  | 'applyFast'
  | 'resetToRecommended'
  | 'addFavorite'
  | 'removeFavorite'
  | 'selectRow';

export function useUnifiedRowActions(options: UnifiedRowActionsOptions): UnifiedRowActions {
  // 同一个面板一次只提交一份配置,避免后发请求先完成再被旧回执覆盖;锁覆盖确认、写入、
  // 回滚和收藏收尾。在途时控件看上去可点就一定接得住:新的点击进队列,不静默丢弃 ——
  // 深度 / Fast 按「行 + 维度」各留最新一笔,其余动作只留最新一个,按先后顺序依次提交。
  const busy = useRef(false);
  const mounted = useRef(true);
  const [pending, setPending] = useState(false);
  // 深度 / Fast 写入在途(含排队)时,目标值先画在那一行上:滑杆松手即停在新档,
  // 不回弹到旧值再等回执。整条写入链空闲(或失败)即清除,之后以真实状态为准。
  const [optimistic, setOptimistic] = useState<UnifiedOptimisticConfig | null>(null);
  const queue = useRef(new Map<string, {
    name: ActionName;
    args: unknown[];
    complete?: (result: ActionResult) => void;
  }>());
  // 排队的只是参数:上一笔落定后等一次渲染再提交,走最新一次渲染的动作,拿到上一笔
  // 刚写入的实时值,而不是点击那一刻闭包里的旧值。
  const latestRuns = useRef<Partial<Record<ActionName, (args: unknown[]) => ActionResult>>>({});
  const [drainSignal, setDrainSignal] = useState(0);
  const discardQueue = useCallback(() => {
    for (const item of queue.current.values()) item.complete?.(false);
    queue.current.clear();
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      discardQueue();
    };
  }, [discardQueue]);
  const mergeOptimistic = (adjustment: UnifiedOptimisticConfig) =>
    setOptimistic((current) =>
      current?.anchorKey === adjustment.anchorKey ? { ...current, ...adjustment } : adjustment,
    );
  /** 写入链空闲:清掉排队残留的目标值显示,交回真实状态。 */
  const settleIdle = () => {
    busy.current = false;
    setOptimistic(null);
  };
  /** 依次提交排队项,直到遇到一笔异步写入(它落定后会再次触发)或队列清空。 */
  const drainQueue = () => {
    for (;;) {
      const [key] = queue.current.keys();
      if (key === undefined) return settleIdle();
      const next = queue.current.get(key)!;
      queue.current.delete(key);
      busy.current = false;
      const result = latestRuns.current[next.name]?.(next.args);
      next.complete?.(result);
      if (result === false) discardQueue();
      if (busy.current) return;
    }
  };
  useEffect(() => {
    if (drainSignal > 0) drainQueue();
    // drainQueue 每次渲染都是新函数,但只在落定信号变化时执行一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drainSignal]);
  const exclusive = <A extends unknown[]>(
    name: ActionName,
    action: (...args: A) => ActionResult,
    adjustmentOf?: (...args: A) => UnifiedOptimisticConfig,
  ) => {
    const run = (...args: A): ActionResult => {
      if (options.interactionDisabled) {
        discardQueue();
        return false;
      }
      busy.current = true;
      const target = adjustmentOf?.(...args) ?? null;
      try {
        const result = action(...args);
        if (!(result && typeof result === 'object' && 'then' in result)) {
          busy.current = false;
          return result;
        }
        if (target) mergeOptimistic(target);
        const pendingTimer = target
          ? null
          : setTimeout(() => {
              if (mounted.current) setPending(true);
            }, PENDING_VISIBLE_DELAY_MS);
        return Promise.resolve(result)
          .catch(() => false as const)
          .then((outcome) => {
            if (pendingTimer !== null) clearTimeout(pendingTimer);
            // 这笔没写成时丢掉排队项:调用方已提示失败,不在失败后悄悄接着改。
            if (outcome === false || !mounted.current) discardQueue();
            if (!mounted.current) {
              busy.current = false;
              return outcome;
            }
            setPending(false);
            // 有排队项时锁不放开(新点击继续进队列,不插到前面),等下一次渲染后提交。
            if (queue.current.size > 0) setDrainSignal((signal) => signal + 1);
            else settleIdle();
            return outcome;
          });
      } catch {
        busy.current = false;
        return false;
      }
    };
    latestRuns.current[name] = (queued) => run(...(queued as A));
    return (...args: A): ActionResult => {
      if (options.interactionDisabled) return false;
      if (!busy.current) return run(...args);
      const target = adjustmentOf?.(...args);
      const key = target
        ? `${target.effort !== undefined ? 'effort' : 'fast'}:${target.anchorKey}`
        : 'other';
      // 先删再插:被替换的项移到队尾,排队顺序始终等于最后一次点击的先后。
      queue.current.get(key)?.complete?.(false);
      queue.current.delete(key);
      if (target) mergeOptimistic(target);
      if (name !== 'selectRow') {
        queue.current.set(key, { name, args });
        return;
      }
      // 选模需要等实际保存结果才收起面板。调档等其它操作保持既有的排队返回值。
      return new Promise<void | boolean>((complete) => {
        queue.current.set(key, { name, args, complete });
      });
    };
  };
  const {
    interactionDisabled,
    isLiveRow,
    liveEffort,
    liveFast,
    modelMemory,
    onEffortChangeLive,
    onFastModeChangeLive,
    onSelect,
    onConfigure,
    onSelectedFavoriteAnchorClear,
    recordRecentUsage = false,
    sessionEngineFilter,
    sessionAgent,
    resolveEngineConfig,
    resolveFavoriteConfig,
    resolveDefaultRowConfig,
    selectedFavoriteUid,
    onFavoriteFlash,
    onBeforeRemoveFavorite,
  } = options;

  const favoriteStore: FavoriteStore = options.favoriteStore ?? {
    get: getModelFavorite,
    add: config => { addModelFavorite(config); },
    update: updateModelFavorite,
    remove: removeModelFavorite,
  };
  const favoriteWrite = (write: () => void | Promise<void>): void | Promise<void> => {
    try {
      const result = write();
      if (result) return result.catch((error: unknown) => {
        options.onFavoriteError?.();
        throw error;
      });
    } catch (error) {
      options.onFavoriteError?.();
      throw error;
    }
  };
  const favorites: FavoriteStore = {
    get: favoriteStore.get,
    add: (config) => favoriteWrite(() => favoriteStore.add(config)),
    update: (uid, patch) => favoriteWrite(() => favoriteStore.update(uid, patch)),
    remove: (uid) => favoriteWrite(() => favoriteStore.remove(uid)),
  };

  /**
   * 「最近使用」的唯一记录点:选择**真的应用成功**之后才记 —— 取消确认 / 写入失败 / 抛错都
   * 不记(与收藏锚点「成功才落」同一条规则)。void 视为成功(调用方既有约定);同步 / 异步
   * 结果都接住,并把原结果原样传回去(调用方还要靠 false 决定留不留面板)。
   *
   * 记的是**归一化行身份 + 那一刻生效的整份配置**(引擎 / 深度 / Fast):最近 = 配置副本,
   * 与收藏同一套语义(见 recentModels 文件头),星标也按这份副本与收藏做完全匹配。
   * 缺省字段不落快照(effort 无所谓「跟随推荐」/ fast 关闭)。
   */
  const rememberRecentModel = (
    result: ActionResult,
    entry: UnifiedModelEntry | undefined,
    config: UnifiedRowConfig,
  ): ActionResult => {
    if (!recordRecentUsage || !entry) return result;
    // 归属代次在**发起选择时**捕获:选择可能是异步的(跨引擎事务、远程写),回调落地时用户
    // 可能已经登出 / 切到本地模式。那种情况下绝不能把 A 的一条模型记录写进 B 的分区
    // (2026-09-16 review P1:跨账号串写)。归属变了就整条丢弃 —— 少一条快捷方式远好于串号。
    const ownerAtSelect = getRecentModelsOwner();
    const commit = (applied: void | boolean): void | boolean => {
      if (applied !== false && getRecentModelsOwner() === ownerAtSelect) {
        const rawModelId = entry.enginePreferenceId ?? entry.modelId;
        const stored = options.resolveStoredIdentity?.(entry.providerId, rawModelId);
        recordRecentModel({
          providerId: stored?.providerId ?? entry.providerId,
          modelId: stored?.modelId ?? rawModelId,
          agent: config.engine,
          ...(config.effort ? { effort: config.effort } : {}),
          // 三态：`'ultrafast'` 必须原样存，写成 `true` 会让「最近」里再应用变成普通 Fast。
          ...(config.fast ? { fast: config.fast } : {}),
        });
      }
      return applied;
    };
    if (result && typeof result === 'object' && 'then' in result) {
      return Promise.resolve(result).then(commit);
    }
    return commit(result);
  };

  // ── 「把一份配置真的应用到正在跑的那一份上」的三条链路 ─────────────────────
  // 恢复推荐(§1.4)与「删除当前选中的收藏」(§1.5)是同一件事的两个入口:都要把行回落到
  // 默认 / 推荐配置。三条链路抽在这里,两个入口共用 —— 各写一遍必然漂移成「恢复推荐会
  // 跨引擎确认、删收藏却静默换引擎」。

  /**
   * 这个面板画的是不是一个**已建会话**(有跨引擎切换事务可用)。草稿没有它 —— 换引擎
   * 无损,直接写回草稿即可。两个字段必须同时具备:少了任一个,跨引擎行就没有落点。
   */
  const inSession = sessionEngineFilter !== undefined && sessionAgent !== undefined;
  /**
   * 任务**正在跑**的引擎。只认调用方显式给的 `runtimeAgent`,缺省**不**回落 sessionAgent:
   * 那是面板展示 / 意图目标。冷加载 runtime 未到时回落,会把意图目标当成真实引擎,
   * 点它就绕过确认(2026-08-20 review)。
   */
  const aliasOwner = modelMemory?.editMany
    ? { engine: getModelEnginePrefsOwner(), memory: getProviderModelMemoryOwner() } : undefined;
  const aliasOwnerCurrent = () => aliasOwner !== undefined && aliasOwner.engine === getModelEnginePrefsOwner() &&
    aliasOwner.memory === getProviderModelMemoryOwner();
  const runtimeAgent = sessionEngineFilter?.runtimeAgent;
  const pendingTarget = sessionEngineFilter?.pendingTarget;
  /** 挂着下一条才落地的切换意图。点回真实引擎也要走事务清掉它,不能当普通 SET_MODEL。 */
  const pendingSwitch =
    inSession &&
    runtimeAgent !== undefined &&
    pendingTarget !== undefined &&
    pendingTarget !== runtimeAgent;
  const shouldCrossEngine = (target: AgentKind): boolean => {
    if (sessionEngineFilter === undefined) return false;
    // 真实引擎还没确认:一律走切换确认,不能当同引擎放行。
    if (runtimeAgent === undefined) return true;
    return target !== runtimeAgent || pendingSwitch;
  };
  /**
   * 这条收藏副本是不是**正在跑的完整配置**(来源 + 模型 + 引擎 + 思维 + Fast)。
   * `isLiveRow` 只比身份三元组,给模型行的引擎胶囊 / 实时写入用;收藏的删除回落与
   * 编辑写回必须再比思维 / Fast —— composer、另一窗口或控制端只改了这两格时,
   * uid 还在,但不能把后来的选择覆盖成旧副本(2026-08-20 review)。
   */
  const favoriteCopyIsLive = (anchor: UnifiedAnchor, entry: UnifiedModelEntry): boolean => {
    if (anchor.kind !== 'fav') return false;
    const item = favorites.get(anchor.uid);
    if (!item || !resolveFavoriteConfig) return false;
    const copy = resolveFavoriteConfig(entry, item);
    if (!isLiveRow(entry, copy)) return false;
    if ((copy.effort ?? null) !== (liveEffort ?? null)) return false;
    return copy.fast === (liveFast ?? false);
  };

  /**
   * 把一次 live 写入的结果归一成「成功了没有」:只有明确的 `false` 与抛错算失败,
   * 返回 void 的调用方视为成功 —— 与 `onCrossEngineSelect` 逐字同一条约定,面板里
   * 「真成功才收尾」的判据只有这一份。
   */
  const runLive = async (
    call: () => void | boolean | Promise<void | boolean>,
  ): Promise<boolean> => {
    try {
      return (await call()) !== false;
    } catch {
      // 抛错 = 没写成(device-link 隧道失败 / 本地持久化失败)。
      return false;
    }
  };

  /**
   * 无损应用:引擎没变,深度 / Fast 交给调用方的实时状态 —— 与用户在浮层里手动拖档 /
   * 关 ⚡ 走同一条持久化链路(applyEffort / applyFast 的 live 分支),绝不预写记忆表。
   * Fast **无条件关**:传进来的目标配置恒是「默认 / 推荐态」(无 Fast),而 config.fast
   * 只是本次渲染看到的值,漏关一次留下的是一个用户以为已经回落、实际还在插队加速的任务;
   * 重复关是幂等的。
   *
   * ★ 返回「两笔都写成了没有」(2026-08-17 review 第三轮 G2)。此前这里是 fire-and-forget:
   * 调用方**先**同步清了 override / 记忆 / 收藏,再把两个 live 回调甩出去,于是远程
   * setEffort / setFastMode 或本地持久化一失败,存储已经清掉且不回滚 —— 面板显示推荐态,
   * 任务还在旧配置上跑。顺序因此翻过来,与跨引擎那条链路(runCrossEngineSwitch)一致:
   * **先实时写入成功,后清存储**。
   *
   * 两笔**串行且遇错即停**:深度没写成时不该顺手把 Fast 关掉 —— 那会留下一个用户从没选过的
   * 「旧档 + 无 Fast」组合;直接放弃则整件事一点没动,用户重试即可。
   *
   * ★ 第二笔失败要**回滚第一笔**(2026-08-17 review 第五轮 M1)。此前只是返回 false:深度已经
   * 落到正在跑的那一份上、Fast 没落,而调用方按「没成功」把存储原样留着 —— 任务当场变成
   * 「推荐深度 + 旧 Fast」这个用户从没选过的组合,与保留下来的 override / 收藏再度分离。
   * 回滚走同一条 live 通道(拿进入前的实时深度快照写回去),两笔因此要么都落、要么都不落。
   *
   * 回滚本身也可能失败(隧道断了 / 持久化失败):此时两侧都脏,但**存储仍未清**,面板与
   * 记忆里的还是原配置,用户重试整段即可 —— 所以照旧返回 false,绝不把它当成功收尾。
   */
  const applyDefaultsLive = async (effort: Effort | null): Promise<boolean> => {
    // 快照必须在第一笔写出去之前取:它就是 onEffortChangeLive 写的那个格子的原值。
    const previousEffort = liveEffort ?? null;
    let effortWritten = false;
    if (effort && onEffortChangeLive) {
      if (!(await runLive(() => onEffortChangeLive(effort)))) return false;
      // 目标值与原值相同 = 这一笔什么都没改,不需要回滚(也就不必在意有没有快照)。
      effortWritten = previousEffort !== null && previousEffort !== effort;
    }
    if (onFastModeChangeLive) {
      if (!(await runLive(() => onFastModeChangeLive(false)))) {
        if (effortWritten && previousEffort && onEffortChangeLive) {
          await runLive(() => onEffortChangeLive(previousEffort));
        }
        return false;
      }
    }
    return true;
  };

  /**
   * 有损应用(会话内跨引擎):交给调用方的切换事务(确认弹窗 + 上下文重建),
   * **事务返回非 false 才**执行 `onApplied` 的持久化收尾。
   *
   * 「非 false」现在是**真结果**(2026-08-17 review 第二项:ChatInput 的
   * `onCrossEngineSelect` 已改为 await performAgentSwitch 并透传登记结果),不再是
   * 「确认框过了」那个提前布尔 —— 取消 / 事务失败 / 被 pending send 挡下都会走到
   * 「不收尾」这一支,不会留下「记忆或收藏已经清掉、任务还在旧配置上跑」的半套状态。
   */
  const runCrossEngineSwitch = (args: {
    providerId: string;
    /** 目标引擎的 **wire id**(发出去的那个 id,不是行的归一化身份)。 */
    wireModelId: string;
    targetAgent: AgentKind;
    effort: Effort | null;
    /**
     * 目标 Fast。**必填、不给默认值**(2026-08-17 review,与 favoriteUid 同一条理由):
     * 三个调用点交出来的都是「按目标解析好的显式配置」—— 收藏副本的 fast、恢复推荐 /
     * 删收藏回落的 `false`。留给事务重解析(缺省语义)会按目标引擎的**旧记忆**算 Fast:
     * 收藏 Fast 与记忆值不同、或恢复推荐要明确关 Fast 时,存储清了 / 收藏落了,任务却
     * 还带着记忆里的旧 Fast 在跑 —— 界面配置与运行态分离。
     */
    fast: boolean | 'ultrafast';
    /**
     * 事务成功后会话该把哪条收藏记成「当前选中」。**必填、不给默认值**(2026-08-17 review
     * 第四轮 K3):三个调用点的语义正好相反 —— 编辑选中收藏的引擎要**保住**这条锚点
     * (配置是切过去了,选中的还是这条收藏),恢复推荐 / 删除收藏要**清掉**它。缺省会被
     * 会话侧当成 null,于是「跨引擎编辑收藏」成功后面板退回选中模型行,之后再删这条仍在用
     * 的收藏就走不到「先回落默认配置」那条路。
     */
    favoriteUid: string | null;
    onApplied: () => void | Promise<void>;
  }): Promise<void | false> => {
    if (!sessionEngineFilter) return Promise.resolve();
    return runLive(() =>
      (sessionEngineFilter.onCrossEngineConfigure ?? sessionEngineFilter.onCrossEngineSelect)({
        providerId: args.providerId,
        modelId: args.wireModelId,
        targetAgent: args.targetAgent,
        effort: args.effort ?? '',
        fast: args.fast,
        favoriteUid: args.favoriteUid,
      }),
    ).then(
      (applied) => {
        // 只有明确的 false 表示「没切」(见 UnifiedModelPanelProps.onCrossEngineSelect);
        // 返回 void 的调用方视为已切。
        if (applied === false) return false;
        return args.onApplied();
      },
      // 事务抛错(切换失败)同样按「没应用」处理。
      () => false as const,
    );
  };

  /**
   * 草稿应用:换引擎无损,按**既有选中链路**把整份默认 / 推荐配置写回草稿
   * (与 applyEngine 的草稿分支同形)。`favoriteUid: null` 是这条链路的要点之一 ——
   * 草稿层的收藏锚点由它清掉,否则删完收藏草稿还指着一个不存在的 uid。
   * `fast` 恒 false:两个入口交出来的都是默认 / 推荐态,那里没有 Fast。
   */
  const applyDefaultsToDraft = (args: {
    anchor: UnifiedAnchor;
    engine: UnifiedEngine;
    wireModelId: string;
    effort: Effort | null;
  }): ActionResult => {
    return (onConfigure ?? onSelect)(args.anchor.providerId, args.wireModelId, args.effort ?? '', {
      engine: args.engine,
      fast: false,
      favoriteUid: null,
      rowModelId: args.anchor.modelId,
      resetToRecommended: true,
    });
  };

  /**
   * 在浮层里编辑**当前选中的那一条收藏**(2026-08-17 review 第三轮 G3)。
   *
   * 病根:收藏行的深度 / Fast 此前只更新收藏 store 就返回。选中一条收藏 = 草稿 / 会话正按
   * 那份副本在跑,于是收藏行当场显示新档、锚点仍打勾,**实际提交用的还是旧配置** —— 与
   * 「恢复推荐只清记忆」「删选中收藏只删记录」是同一个病的第三个入口。
   *
   * 三条链路与那两个入口共用同一套判据,不另造第四条:
   *   · 这条收藏描述的就是正在跑的那一份(同模型 + 同引擎)→ 两个 live 回调,与用户在模型行上
   *     手动拖档走完全同一条持久化链路(浮层与面板都留在原地);
   *   · 引擎已经和 live 不是一个(用户刚在同一个浮层里改过引擎胶囊)→ 会话走跨引擎切换事务,
   *     草稿走既有 onSelect 把整份副本写回(favoriteUid **保持该 uid**:编辑不改变「选中的是
   *     这一条收藏」)。跨引擎那条把副本的 Fast 一并显式交给事务(2026-08-17 review:
   *     留给事务按目标记忆重解析,副本 Fast 与记忆值不同时界面与运行态分离)。
   *
   * **引擎编辑并进同一结构**(2026-08-17 review H2):此前收藏行的引擎胶囊只 `updateModelFavorite`
   * 就返回 —— 收藏行当场显示新引擎,草稿 vendor 纹丝不动、会话也没执行跨引擎切换,与深度 /
   * Fast 那两条是同一个病。引擎编辑传 `live: null`(换引擎不存在「同引擎实时写入」这一路),
   * 于是自然落到会话事务 / 草稿 onSelect 两条上。
   *
   * 顺序与 G2 一致:**live 真写成了才**落收藏 store 的这次编辑 —— 写穿失败时收藏原样保留,
   * 不留「收藏行写着新档、任务还在旧档」的半套状态。
   *
   * 收藏持久化是第二笔写入；失败时必须等待运行配置回滚，再向调用方报告失败。
   */
  const applySelectedFavoriteEdit = (args: {
    anchor: UnifiedAnchor;
    entry: UnifiedModelEntry;
    /** 编辑**前**的行配置,只用于判「这条收藏是不是正在跑的那一份」。 */
    config: UnifiedRowConfig;
    uid: string;
    /** 编辑**后**的整份副本配置(旧副本 ⊕ 这次改的那一格),引擎 / wire id / 深度 / Fast 齐活。 */
    target: UnifiedRowConfig;
    /**
     * 把这次改的那一格写到 live 上;归一后的「成功了没有」。
     * `null` = 这一维没有同引擎实时通道(引擎编辑),直接走下面两条链路。
     */
    live: (() => Promise<boolean>) | null;
    rollback?: () => void | Promise<void>;
    /** 落收藏 store 的这次编辑。 */
    commit: () => void | Promise<void>;
  }): ActionResult => {
    const commitOrRestore = async (restore: () => unknown) => {
      try {
        await args.commit();
      } catch (error) {
        await restore();
        throw error;
      }
    };
    if (args.live && isLiveRow(args.entry, args.config)) {
      return args.live().then(async (applied) => {
        if (applied) return commitOrRestore(async () => { await args.rollback?.(); });
        await args.rollback?.();
        return false;
      });
    }
    const wireModelId = args.target.wireModelId ?? args.anchor.modelId;
    if (inSession) {
      return runCrossEngineSwitch({
        providerId: args.anchor.providerId,
        wireModelId,
        targetAgent: args.target.agent,
        effort: args.target.effort,
        // 编辑后副本的 Fast(resolveFavoriteConfig 已按目标引擎能力门控)。
        fast: args.target.fast,
        // 编辑不改变「选中的是这一条收藏」:锚点随事务一起交出去,会话侧在**事务真成功后**
        // 按编辑后的目标值(wire id / 引擎)重记这条锚点。草稿分支下面那条 onSelect 里的
        // `favoriteUid: args.uid` 是同一个语义,两条链路必须一致(2026-08-17 review K3)。
        favoriteUid: args.uid,
        onApplied: () => commitOrRestore(() => sessionEngineFilter && (sessionEngineFilter.onCrossEngineConfigure ?? sessionEngineFilter.onCrossEngineSelect)({
          providerId: args.anchor.providerId,
          modelId: args.config.wireModelId ?? args.anchor.modelId,
          targetAgent: args.config.agent,
          effort: args.config.effort ?? '',
          fast: args.config.fast,
          favoriteUid: args.uid,
        })),
      });
    }
    return runLive(() =>
      (onConfigure ?? onSelect)(args.anchor.providerId, wireModelId, args.target.effort ?? '', {
        engine: args.target.engine,
        fast: args.target.fast,
        favoriteUid: args.uid,
        rowModelId: args.anchor.modelId,
      }),
    ).then((applied): ActionResult => {
      if (!applied) return false;
      return commitOrRestore(() => (onConfigure ?? onSelect)(
        args.anchor.providerId, args.config.wireModelId ?? args.anchor.modelId,
        args.config.effort ?? '', {
          engine: args.config.engine, fast: args.config.fast,
          favoriteUid: args.uid, rowModelId: args.anchor.modelId,
        },
      ));
    });
  };

  /**
   * 在**普通模型行**上改了实时配置之后,把「当前选中的收藏」锚点清掉
   * (2026-08-17 review 第五轮 M2)。
   *
   * 病根:`isLiveRow` 只比 (来源, 模型, 引擎) —— 选中一条收藏时,同一个模型的**模型行**同样
   * 判成 live 行。用户在那一行的浮层里改深度 / Fast,写的是正在跑的那一份,可
   * `selectedFavoriteUid` 纹丝不动:锚点校验(会话侧比 wire id + 引擎、草稿侧同构)不看深度 /
   * Fast,于是收藏行继续打勾、配置却已经不是它了;之后删这条收藏还会被误判成「删的是正在用的
   * 那一份」而触发一次多余的回落。
   *
   * 清锚交出去的是**这次改完之后**的整行配置(`favoriteUid: null`),形状与选中一行逐字相同:
   * 草稿侧靠它走既有的 favoriteUid 通道置空,会话侧等价于 `onSessionFavoriteAnchorChange(null)`。
   * 收藏行自己的编辑(fav 锚点)不走这里 —— 那是「编辑选中的那条收藏」,锚点必须保住。
   */
  const clearFavoriteAnchorForLiveRow = (
    anchor: UnifiedAnchor,
    target: UnifiedRowConfig,
  ): ActionResult => {
    return onSelectedFavoriteAnchorClear?.(
      anchor.providerId,
      target.wireModelId ?? anchor.modelId,
      target.effort ?? '',
      {
        engine: target.engine,
        fast: target.fast,
        favoriteUid: null,
        rowModelId: anchor.modelId,
      },
    );
  };

  const applyEngine: UnifiedRowActions['applyEngine'] = (anchor, entry, config, engine) => {
    if (interactionDisabled) return;
    if (anchor.kind === 'fav') {
      const commit = () => favorites.update(anchor.uid, { agent: engine });
      // 编辑后的整份副本 = 旧副本 ⊕ 新引擎,由收藏行**同一条**解析链路算出(见
      // resolveFavoriteConfig 头注:换引擎会连带换 wire id / 档位集合 / Fast 能力)。
      const target =
        selectedFavoriteUid === anchor.uid && engine !== config.engine
          ? resolveFavoriteConfig?.(entry, {
              providerId: anchor.providerId,
              modelId: anchor.modelId,
              agent: engine,
              ...(config.effort ? { effort: config.effort } : {}),
              ...(config.fast ? { fast: config.fast } : {}),
            })
          : undefined;
      // 改的不是当前选中的那条收藏(或引擎没变 / 没注入解析器)→ 它只描述「下次选它用什么」,
      // 行为不变:只改副本。副本已不再是正在跑的配置时同样只改记录,不隐式写回运行态。
      if (!target || !favoriteCopyIsLive(anchor, entry)) {
        return commit();
      }
      return applySelectedFavoriteEdit({
        anchor,
        entry,
        config,
        uid: anchor.uid,
        target,
        // 换引擎没有「同引擎实时写入」这一路:草稿走 onSelect 整份写回,会话走跨引擎事务。
        live: null,
        commit,
      });
    }
    // **选中行**的引擎胶囊不是普通 override(2026-08-14):它改的是「正在跑什么」——
    // 选中行强制按 live 引擎显示(UnifiedModelPanel.configOf.forceEngine),只写 override
    // 的话显示纹丝不动,胶囊就成了假按钮。
    if (isLiveRow(entry, config)) {
      const resolved = resolveEngineConfig?.(entry, engine);
      // Switching the Harness does not express a new depth preference. Keep the
      // current choice, adapting only when the target cannot execute that tier.
      // Do not rewrite the source Harness's saved preference on this path.
      const next = resolved && {
        ...resolved,
        effort: resolved.efforts.length === 0 ? null
          : (clampEffortToSupported(config.effort, resolved.efforts) ?? resolved.effort),
      };
      if (sessionEngineFilter && sessionAgent !== undefined) {
        const targetAgent = agentKindOfEngine(engine);
        // 已在真实引擎上、也没有待发送意图 → 无事可做。真实引擎未知、或挂着意图时
        // 点回正在跑的引擎,都走切换事务(未知 fail-closed;意图由 same-engine 路径清掉)。
        if (!shouldCrossEngine(targetAgent)) return;
        // 会话内改选中行的引擎 = 一次跨引擎切换:交给 performAgentSwitch 事务(确认弹窗
        // + 上下文重建)。**不预写全局 override**:用户取消确认时不该留下任何痕迹。
        return (sessionEngineFilter.onCrossEngineConfigure ?? sessionEngineFilter.onCrossEngineSelect)({
          providerId: anchor.providerId,
          modelId: next?.wireModelId ?? anchor.modelId,
          targetAgent,
          effort: next?.effort ?? '',
          // 浮层展示的目标配置里 Fast 已按目标引擎解析 / 门控 —— 显式交给事务(用户看着
          // 什么点的下去就用什么)。没注入解析器时拿不到目标配置,缺省让事务自行重解析。
          ...(next ? { fast: next.fast } : {}),
          // 改的是**模型行**的引擎,与任何收藏无关 → 显式清锚点(切过去之后正在跑的是这一行
          // 的配置,不再是某条收藏那份副本)。
          favoriteUid: null,
        });
      }
      // 草稿的选中行:换引擎无损 —— override 落库,同时把新引擎的整份配置写回草稿
      // (与选中一行同一条链路),行随之按新引擎显示。
      if (next) {
        return runLive(() =>
          (onConfigure ?? onSelect)(anchor.providerId, next.wireModelId ?? anchor.modelId, next.effort ?? '', {
            engine: next.engine,
            fast: next.fast,
            favoriteUid: null,
            rowModelId: anchor.modelId,
          }),
        ).then((applied) => {
          if (!applied) return false;
            if (entry.aliasEntries) return aliasOwnerCurrent() && editModelEngineOverrides(anchor.providerId, entryModelIds(entry).map((modelId) => ({ modelId, agent: engine })));
          (options.engineStore?.set ?? setModelEngineOverride)(anchor.providerId, enginePreferenceModelIds(entry)[0]!, engine);
        });
      }
      return;
    }
    if (entry.aliasEntries) return aliasOwnerCurrent() && editModelEngineOverrides(anchor.providerId, entryModelIds(entry).map((modelId) => ({ modelId, agent: engine })));
    (options.engineStore?.set ?? setModelEngineOverride)(anchor.providerId, enginePreferenceModelIds(entry)[0]!, engine);
  };

  const applyEffort: UnifiedRowActions['applyEffort'] = (anchor, entry, config, effort) => {
    if (interactionDisabled) return;
    if (anchor.kind === 'fav') {
      const commit = () => favorites.update(anchor.uid, { effort });
      // 改的不是当前选中的那条收藏(或压根没有 live 深度通道)→ 它只描述「下次选它用什么」,
      // 行为不变:只改副本。
      if (
        selectedFavoriteUid !== anchor.uid ||
        !onEffortChangeLive ||
        !favoriteCopyIsLive(anchor, entry)
      ) {
        return commit();
      }
      return applySelectedFavoriteEdit({
        anchor,
        entry,
        config,
        uid: anchor.uid,
        // 只动深度这一格,引擎 / wire id / Fast 沿用这条收藏当前的解析结果。
        target: { ...config, effort },
        live: () => runLive(() => onEffortChangeLive(effort)),
        rollback: async () => { await onEffortChangeLive(config.effort ?? ''); },
        commit,
      });
    }
    if (entry.aliasEntries && !aliasOwnerCurrent()) return false;
    if (entry.aliasEntries && isLiveRow(entry, config) && onEffortChangeLive) {
      return runLive(() => onEffortChangeLive(effort)).then(async (applied) => {
        if (!applied || !aliasOwnerCurrent()) return false;
        const saved = modelMemory?.editMany?.(entryWireIds(entry, config.agent).map((model) => ({
          kind: 'set-effort' as const, agent: config.agent, providerId: anchor.providerId, model, effort,
        }))) ?? false;
        if (!saved) {
          if (liveEffort) await runLive(() => onEffortChangeLive(liveEffort));
          return false;
        }
        if (selectedFavoriteUid && onSelectedFavoriteAnchorClear) {
          return clearFavoriteAnchorForLiveRow(anchor, { ...config, effort });
        }
        return true;
      });
    }
    if (isLiveRow(entry, config) && onEffortChangeLive) {
      // 当前选中的是一条收藏,而用户改的是**同模型的普通模型行** → 写成功后清锚点
      // (见 clearFavoriteAnchorForLiveRow 的头注)。顺序与本文件其它入口一致:先应用、后落状态。
      if (selectedFavoriteUid && onSelectedFavoriteAnchorClear) {
        return runLive(() => onEffortChangeLive(effort)).then((applied) => {
          if (!applied) return false;
          return clearFavoriteAnchorForLiveRow(anchor, { ...config, effort });
        });
      }
      // 选中行的深度是会话实时状态,交给调用方持久化(与旧版 handleEditEffort 同语义)。
      return onEffortChangeLive(effort);
    }
    // ★ 记忆表(providerModelMemory)的既有消费方全部按 **wire id** 存取(会话恢复、
    // device-link 镜像、IM /model)。这里写归一化 id 会造出一份谁也读不到的影子记录,
    // 同时污染那张表。anchor.modelId 只是行身份,不是可以发出去的东西。
    if ((!modelMemory || modelMemory.supportsAgent?.(config.agent) === false) && onConfigure) {
      // 第 4 参(preferredEntry)不传 —— 「配置应用」不是一次模型选择,最近使用不在此记录。
      return selectRow(anchor, { ...config, effort }, undefined, undefined, true);
    }
    if (entry.aliasEntries) return modelMemory?.editMany?.(entryWireIds(entry, config.agent).map((model) => ({
      kind: 'set-effort' as const, agent: config.agent, providerId: anchor.providerId, model, effort,
    }))) ?? false;
    modelMemory?.setEffort(
      config.agent,
      anchor.providerId,
      config.wireModelId ?? anchor.modelId,
      effort,
    );
  };

  const applyFast: UnifiedRowActions['applyFast'] = (anchor, entry, config, enabled) => {
    if (interactionDisabled) return;
    if (anchor.kind === 'fav') {
      const commit = () => favorites.update(anchor.uid, { fast: enabled });
      // 同 applyEffort:非选中收藏(或没有 live Fast 通道)只改副本,不动正在跑的那一份。
      if (
        selectedFavoriteUid !== anchor.uid ||
        !onFastModeChangeLive ||
        !favoriteCopyIsLive(anchor, entry)
      ) {
        return commit();
      }
      return applySelectedFavoriteEdit({
        anchor,
        entry,
        config,
        uid: anchor.uid,
        // 只动 Fast 这一格。
        target: { ...config, fast: enabled },
        live: () => runLive(() => onFastModeChangeLive(enabled)),
        rollback: async () => { await onFastModeChangeLive(config.fast ?? false); },
        commit,
      });
    }
    if (entry.aliasEntries && !aliasOwnerCurrent()) return false;
    if (entry.aliasEntries && isLiveRow(entry, config) && onFastModeChangeLive) {
      return runLive(() => onFastModeChangeLive(enabled)).then(async (applied) => {
        if (!applied || !aliasOwnerCurrent()) return false;
        const saved = modelMemory?.editMany?.(entryWireIds(entry, config.agent).map((model) => ({
          kind: 'set-fast' as const, agent: config.agent, providerId: anchor.providerId, model, enabled,
        }))) ?? false;
        if (!saved) {
          await runLive(() => onFastModeChangeLive(liveFast ?? false));
          return false;
        }
        if (selectedFavoriteUid && onSelectedFavoriteAnchorClear) {
          return clearFavoriteAnchorForLiveRow(anchor, { ...config, fast: enabled });
        }
        return true;
      });
    }
    if (isLiveRow(entry, config) && onFastModeChangeLive) {
      // 同 applyEffort:改的是**普通模型行**的实时 Fast,而当前选中的是一条收藏 → 写成功后清锚点。
      if (selectedFavoriteUid && onSelectedFavoriteAnchorClear) {
        return runLive(() => onFastModeChangeLive(enabled)).then((applied) => {
          if (!applied) return false;
          return clearFavoriteAnchorForLiveRow(anchor, { ...config, fast: enabled });
        });
      }
      // 选中行的 Fast 必须等调用方持久化成功后再由上层同步草稿;这里绝不预写 modelMemory
      // (device-link 远程失败会污染被控端草稿 —— 与旧版同一条禁令)。
      return onFastModeChangeLive(enabled);
    }
    // 同上:Fast 槽也按 wire id 存取。
    if ((!modelMemory || modelMemory.supportsAgent?.(config.agent) === false) && onConfigure) {
      return selectRow(anchor, { ...config, fast: enabled }, undefined, undefined, true);
    }
    if (entry.aliasEntries) return modelMemory?.editMany?.(entryWireIds(entry, config.agent).map((model) => ({
      kind: 'set-fast' as const, agent: config.agent, providerId: anchor.providerId, model, enabled,
    }))) ?? false;
    modelMemory?.setFast(
      config.agent,
      anchor.providerId,
      config.wireModelId ?? anchor.modelId,
      enabled,
    );
  };

  const resetConfiguration: UnifiedRowActions['resetToRecommended'] = (anchor, entry, config) => {
    if (interactionDisabled || anchor.kind === 'fav') return;
    const recommendedAgent = entry.recommended;
    const recommendedEngine = engineOfAgentKind(recommendedAgent);
    // 推荐档一律取 M1 已解析的那一份(`UnifiedAgentCapability.defaultEffort`,缺省回落
    // 已经在那边应用过),不在这里另推一遍 —— 两处各推必然漂移。
    const defaultEffort = entry.capabilities[recommendedAgent]?.defaultEffort ?? null;
    // 推荐格与当前生效格的 wire id 可能不同；恢复时两格都要删，避免跨引擎残留继续
    // 被 hasAnyProviderModelOverride 识别成用户配置。
    const recommendedWireId = wireModelIdOf(entry, recommendedAgent);

    const memorySlots = [
      {
        agent: config.agent,
        wireModelId: config.wireModelId ?? anchor.modelId,
        defaultEffort: entry.capabilities[config.agent]?.defaultEffort ?? null,
      },
      {
        agent: recommendedAgent,
        wireModelId: recommendedWireId,
        defaultEffort,
      },
    ].flatMap((slot) => entry.aliasEntries
      ? entryWireIds(entry, slot.agent).map((wireModelId) => ({ ...slot, wireModelId })) : [slot]).filter(
      (slot, index, slots) =>
        slots.findIndex(
          (candidate) =>
            candidate.agent === slot.agent && candidate.wireModelId === slot.wireModelId,
        ) === index,
    );

    /** 「跟随推荐」的持久化部分:删 override + 删掉当前与推荐引擎两格的深度 / Fast 记忆。 */
    const resetStoredConfig = (): void => {
      if (entry.aliasEntries) {
        if (!aliasOwnerCurrent()) throw new Error('Alias preference owner changed');
        const before = entryModelIds(entry).map((modelId) => ({ modelId, agent: getModelEngineOverride(anchor.providerId, modelId) }));
        if (!editModelEngineOverrides(anchor.providerId, before.map(({ modelId }) => ({ modelId })))) throw new Error('Alias preference save failed');
        const ok = modelMemory?.editMany?.(memorySlots.flatMap((slot) => [
          { kind: 'clear-effort' as const, agent: slot.agent, providerId: anchor.providerId, model: slot.wireModelId },
          { kind: 'clear-fast' as const, agent: slot.agent, providerId: anchor.providerId, model: slot.wireModelId },
        ]));
        if (!ok) {
          editModelEngineOverrides(anchor.providerId, before);
          throw new Error('Alias preference reset failed');
        }
        return;
      }
      for (const id of enginePreferenceModelIds(entry)) (options.engineStore?.clear ?? clearModelEngineOverride)(anchor.providerId, id);
      // ★ 删,不是写快照(2026-08-17 review H3)。记忆表是 override 表:表里没有该键
      // ⇒ 跟随当前版本的目录默认。此前这里把**这一版**的 defaultEffort 快照写回记忆槽,
      // 于是服务端之后改了推荐档,点过「恢复推荐」的用户被钉死在旧值上 —— 与
      // clearModelEngineOverride 的语义(configuration-and-overrides §4)自相矛盾。
      // 没有删除入口的注入方(device-link 被控端镜像:隧道协议没有「删除」那一笔)退回
      // 既有的快照写法,行为与改动前一致。
      for (const slot of memorySlots) {
        if (modelMemory?.clearEffort) {
          modelMemory.clearEffort(slot.agent, anchor.providerId, slot.wireModelId);
        } else if (slot.defaultEffort) {
          modelMemory?.setEffort(
            slot.agent,
            anchor.providerId,
            slot.wireModelId,
            slot.defaultEffort,
          );
        }
      }
      // Fast 无条件收回:`config.fast` 是**当前生效引擎**那一格的值,拿它当门会漏掉「行现在
      // 落在 codex(Fast 关),推荐引擎槽里还留着上次开的 Fast」这一路 —— 恢复推荐后行会
      // 当场翻回带 ⚡ 的样子。当前格与推荐格都按各自 wire id 收回。
      // 记忆表缺省即「关」,所以删除与写 false 的显示等价,但删除不会把「关」固化成用户配置。
      for (const slot of memorySlots) {
        if (modelMemory?.clearFast) {
          modelMemory.clearFast(slot.agent, anchor.providerId, slot.wireModelId);
        } else {
          modelMemory?.setFast(slot.agent, anchor.providerId, slot.wireModelId, false);
        }
      }
    };

    // 非 live 行:改的只是「下次选它用什么」,清记忆就够了。
    if (!isLiveRow(entry, config)) {
      resetStoredConfig();
      return;
    }

    // 本地/被控端草稿没有会话运行态；即使推荐引擎没变，也必须走草稿整行直通。
    // 走 effort/Fast live 回调会先把推荐档重新写进记忆并再次打上 tuning custom，随后
    // resetStoredConfig 虽删掉记忆键，却没有入口撤销草稿层的 custom lock。
    if (!inSession) {
      return runLive(() =>
        applyDefaultsToDraft({
          anchor,
          engine: recommendedEngine,
          wireModelId: recommendedWireId,
          effort: defaultEffort,
        }),
      ).then((applied) => {
        if (!applied) return false;
        resetStoredConfig();
      });
    }

    // ★ live 选中行还得把推荐配置**真的应用到正在跑的那一份**(2026-08-17 review):
    // 会话的实时深度 / Fast、草稿的 vendor+model 配置都**不读记忆表**(选中行读的是 live 值,
    // 见 UnifiedModelPanel.configOf)。只清记忆的话,用户点完「恢复推荐」当前任务照旧用着
    // 旧引擎 / 旧深度 / 旧 Fast 在跑,浮层却已经显示成推荐态 —— 显示与事实分家。
    if (recommendedAgent === config.agent) {
      // 引擎没变:推荐态 = 跟随推荐档 + 无 Fast,两个 live 回调即「应用」。
      // 顺序与跨引擎分支一致(2026-08-17 review 第三轮 G2):**两笔实时写入都成功了才**清存储。
      // 反过来先清后写,一旦远程 setEffort / setFastMode 失败,override 与记忆已经没了、
      // 任务还在旧配置上跑 —— 面板显示的推荐态与事实分家,且没有可回滚的原值。
      return applyDefaultsLive(defaultEffort).then((applied) => {
        if (!applied) return false;
        resetStoredConfig();
        return clearFavoriteAnchorForLiveRow(anchor, {
          ...config,
          effort: defaultEffort,
          fast: false,
        });
      });
    }

    // 推荐引擎 ≠ 当前引擎 —— 这一下等于「把行切回推荐引擎」,必须走与 applyEngine 完全
    // 相同的两条链路,不另造第三条。
    if (inSession) {
      // 会话内换引擎有损(确认弹窗 + 上下文重建):先跑事务,**成功了才**落 override / 记忆。
      // 顺序刻意与 applyEngine 的会话分支一致(那里的规则是「不预写 override,取消不留痕」)——
      // 取消 = 一点都没应用,不会出现「override 清了、任务还在旧引擎上」的半套状态。
      return runCrossEngineSwitch({
        providerId: anchor.providerId,
        wireModelId: recommendedWireId,
        targetAgent: recommendedAgent,
        effort: defaultEffort,
        // 推荐态没有 Fast:**显式关**(2026-08-17 review)。留给事务重解析会读回目标引擎
        // 记忆里残留的 Fast —— 恢复完的任务还插队加速,与同引擎分支 applyDefaultsLive
        // 的无条件关不一致。
        fast: false,
        // 恢复推荐 = 回到「这一行的默认配置」,不再跟着任何收藏副本跑 → 清锚点
        // (与草稿分支 applyDefaultsToDraft 里的 `favoriteUid: null` 同一语义)。
        favoriteUid: null,
        onApplied: resetStoredConfig,
      });
    }
  };

  const resetToRecommended: UnifiedRowActions['resetToRecommended'] = async (anchor, entry, config) => {
    if (interactionDisabled || anchor.kind !== 'model') return;
    const owner = getProviderModelMemoryOwner();
    const resetThinking = config.agent === 'pi' && config.capability?.thinkingToggle === true;
    const restoreLiveThinking = resetThinking && isLiveRow(entry, config) && options.liveThinking === false;
    // Keep the existing write lock and owner-aware callback. Never clear a saved
    // preference before the runtime accepts the restored switch.
    if (restoreLiveThinking && (!options.onThinkingChangeLive ||
      !await runLive(() => options.onThinkingChangeLive!(true)))) return false;
    if (owner !== getProviderModelMemoryOwner()) return false;
    if (!await runLive(() => resetConfiguration(anchor, entry, config))) {
      // A later configuration write failed: restore the old switch as well.
      if (restoreLiveThinking && owner === getProviderModelMemoryOwner())
        await runLive(() => options.onThinkingChangeLive!(false));
      return false;
    }
    if (owner === getProviderModelMemoryOwner()) {
      // Like effort/Fast, clear both engine slots: switching back to the
      // recommendation must not revive its previously saved thinking override.
      for (const agent of new Set([config.agent, entry.recommended])) {
        if (entry.capabilities[agent]?.thinkingToggle !== true) continue;
        for (const model of entryWireIds(entry, agent)) {
          if (modelMemory?.clearThinking) modelMemory.clearThinking(agent, anchor.providerId, model);
          else modelMemory?.setThinking?.(agent, anchor.providerId, model, true);
        }
      }
    }
  };

  const addFavorite: UnifiedRowActions['addFavorite'] = (anchor, config) => {
    if (interactionDisabled) return;
    const rawModelId = config.storedModelId ?? anchor.modelId;
    const stored = options.resolveStoredIdentity?.(anchor.providerId, rawModelId);
    const result = favorites.add({
      providerId: stored?.providerId ?? anchor.providerId,
      modelId: stored?.modelId ?? rawModelId,
      agent: config.engine,
      ...(config.effort ? { effort: config.effort } : {}),
      ...(config.fast ? { fast: config.fast } : {}),
    });
    if (result) return result.then(() => { onFavoriteFlash(anchorKey(anchor)); });
    onFavoriteFlash(anchorKey(anchor));
  };

  /**
   * 删除一条收藏。
   *
   * ★ 删的若正是**当前选中锚点**(2026-08-17 review):收藏是一份配置副本,选中它 =
   * 草稿 / 会话正按那份副本(自定义引擎 / 深度 / Fast)在跑。只删记录的话,视觉上选中态
   * 回落到模型行,**正在跑的那一份配置却纹丝不动** —— 行上写着推荐态,任务还带着收藏那份
   * 引擎和 ⚡,配置状态与显示当场分家(与「恢复推荐只清记忆」是同一个病)。
   *
   * 所以要先把该模型的**默认配置真的应用出去**,再删收藏:三条链路与恢复推荐共用
   * (applyDefaultsLive / runCrossEngineSwitch / applyDefaultsToDraft)。
   * **顺序**:先应用、后删记录 —— 会话跨引擎那一路只有事务真成功才删,取消 / 失败时
   * 收藏原样保留、配置一点不动,用户重试即可;反过来先删再切,一旦切换被拒,那条收藏
   * 就永久没了(收藏是用户手存的东西,不可逆)。
   */
  const removeFavorite: UnifiedRowActions['removeFavorite'] = (anchor, entry) => {
    if (interactionDisabled || anchor.kind !== 'fav') return;
    const commit = () => {
      const result = favorites.remove(anchor.uid);
      if (result) return result.then(() => { onBeforeRemoveFavorite(anchor); });
      onBeforeRemoveFavorite(anchor);
    };
    // 删除前再次核对收藏仍是实时配置，避免覆盖后来从其他入口修改的值:
    // 副本仍是正在跑的那一份。用户选中收藏后又从别的入口改了模型/思维,uid 还在,
    // 但不能把后来的选择覆盖成这条旧收藏的默认(2026-08-20 review P1)。
    const fallback =
      selectedFavoriteUid && selectedFavoriteUid === anchor.uid && favoriteCopyIsLive(anchor, entry)
        ? resolveDefaultRowConfig?.(entry)
        : undefined;
    if (!fallback) {
      return commit();
    }
    const wireModelId = fallback.wireModelId ?? anchor.modelId;
    // 草稿:恒走 onSelect —— 除了把默认配置写回草稿,它还是清掉草稿层收藏锚点
    // (favoriteUid → null)的唯一入口,同引擎也不能只发 live 回调。
    if (!inSession) {
      return runLive(() =>
        applyDefaultsToDraft({
          anchor,
          engine: fallback.engine,
          wireModelId,
          effort: fallback.effort,
        }),
      ).then((applied): ActionResult => {
        if (!applied) return false;
        return commit();
      });
    }
    // 会话内回落:默认引擎 ≠ 正在跑的引擎,或正挂着待发送意图,都走切换事务。
    // 挂着 Pi 意图、默认却回到 Claude 时,只复位深度 / Fast 清不掉意图,下一条消息
    // 仍会切到 Pi —— 与引擎胶囊 / 普通行的 same-engine 取消同一条 shouldCrossEngine。
    if (shouldCrossEngine(fallback.agent)) {
      return runCrossEngineSwitch({
        providerId: anchor.providerId,
        wireModelId,
        targetAgent: fallback.agent,
        effort: fallback.effort,
        // 默认配置的 Fast(resolveDefaultRowConfig 给的是「无收藏语境」的那一份,恒为关)——
        // 与恢复推荐同族:显式交给事务,不留给目标记忆重解析。
        fast: fallback.fast,
        // 这条收藏马上就没了 → 清锚点(留着会让面板在一条已删的收藏上打勾)。
        favoriteUid: null,
        onApplied: commit,
      });
    }
    // 会话 + 默认引擎 == 正在跑的引擎,且没有待发送意图:无损,两个 live 回调把深度 / Fast 复位。
    // 与跨引擎分支同一条顺序:**live 真写成了才**删记录。
    return applyDefaultsLive(fallback.effort).then((applied): ActionResult => {
      if (!applied) return false;
      return commit();
    });
  };

  const selectRow = (
    anchor: UnifiedAnchor,
    config: UnifiedRowConfig,
    favorite?: ModelFavoriteItem,
    entry?: UnifiedModelEntry,
    configuring = false,
  ): ActionResult => {
    if (interactionDisabled) return;
    const effort = config.effort ?? '';
    // 跨引擎选择不走普通 onSelect(那条链路只换 model / provider):交给调用方的切换事务
    // (performAgentSwitch —— 确认弹窗、上下文重建等语义都在那边;深度与 Fast 按行上
    // 显示的目标值显式带过去,不带旧引擎的实时值)。
    // 草稿场景没有 sessionEngineFilter,换引擎没有代价,恒走 onSelect。
    // 交出去的一律是**该引擎的 wire id**(建会话 / 切模型 / 写 draft 都用它);
    // 行的归一化身份另放在 config.rowModelId 里,调用方要记 override / 收藏时用那个。
    const wireModelId = config.wireModelId ?? anchor.modelId;
    const result =
      sessionEngineFilter && shouldCrossEngine(config.agent)
        ? // 收藏锚点一并交出去:会话侧要在事务**真成功后**才把它记成「当前选中的收藏」
          // (取消 / 失败时什么都没换,锚点当然不能动)。同引擎那一路由 onSelect 的 config 带走。
          // configuring 时优先走配置入口（#4496 的 onCrossEngineConfigure），否则才是切换事务。
          (configuring && sessionEngineFilter.onCrossEngineConfigure
            ? sessionEngineFilter.onCrossEngineConfigure
            : sessionEngineFilter.onCrossEngineSelect)({
            providerId: anchor.providerId,
            modelId: wireModelId,
            targetAgent: config.agent,
            effort,
            // 行上显示的 Fast 就是按目标引擎解析好的那个值(resolveUnifiedRowConfig /
            // resolveFavoriteRowConfig 均已过能力门控):显式交给事务,收藏副本「Fast 关」
            // 也要能压过目标记忆里残留的「开」(2026-08-17 review)。
            fast: config.fast,
            favoriteUid: favorite ? favorite.uid : null,
          })
        : // 生效引擎 / Fast / 收藏锚点随选中一起交出去:调用方(M5 新会话)要按它派生
          // newMakerDraft 的 vendor,再重推一遍必然与行上显示的三元组漂移。
          (configuring && onConfigure ? onConfigure : onSelect)(
            anchor.providerId,
            wireModelId,
            effort,
            {
              engine: config.engine,
              fast: config.fast,
              favoriteUid: favorite ? favorite.uid : null,
              rowModelId: anchor.modelId,
            },
          );
    return rememberRecentModel(result, entry, config);
  };

  return {
    hasPendingActions: () => busy.current,
    pending,
    optimistic,
    runExternal: exclusive('runExternal', (action: () => ActionResult) => action()),
    applyEngine: exclusive('applyEngine', applyEngine),
    applyEffort: exclusive('applyEffort', applyEffort, (anchor, _entry, _config, effort) => ({
      anchorKey: anchorKey(anchor),
      effort,
    })),
    applyFast: exclusive('applyFast', applyFast, (anchor, _entry, _config, enabled) => ({
      anchorKey: anchorKey(anchor),
      fast: enabled,
    })),
    resetToRecommended: exclusive('resetToRecommended', resetToRecommended),
    addFavorite: exclusive('addFavorite', addFavorite),
    removeFavorite: exclusive('removeFavorite', removeFavorite),
    selectRow: exclusive('selectRow', selectRow),
  };
}
