import type { FavoriteStore } from '@/state/useRemoteModelFavorites';
import { getProviderModelMemoryOwner } from '@/state/providerModelMemory';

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
  isLiveRow: (entry: UnifiedModelEntry, config: UnifiedRowConfig) => boolean;
  liveEffort?: Effort | undefined;
  liveFast?: boolean | 'ultrafast' | undefined;
  liveThinking?: boolean;
  onThinkingChangeLive?: (enabled: boolean) => ActionResult;
  modelMemory?: ModelMemoryAccessors | undefined;
  onEffortChangeLive?: ((effort: Effort) => void | boolean | Promise<void | boolean>) | undefined;
  onFastModeChangeLive?:
    ((enabled: boolean | 'ultrafast') => void | boolean | Promise<void | boolean>) | undefined;
  onSelect: (
    providerId: string,
    modelId: string,
    effort: Effort | '',
    config: UnifiedSelectedRow,
  ) => ActionResult;
  onConfigure?: UnifiedRowActionsOptions['onSelect'];
  onSelectedFavoriteAnchorClear?:
    | ((
        providerId: string,
        modelId: string,
        effort: Effort | '',
        config: UnifiedSelectedRow,
      ) => ActionResult)
    | undefined;
  recordRecentUsage?: boolean;
  resolveStoredIdentity?: (
    providerId: string,
    modelId: string,
  ) => { providerId: string; modelId: string } | null;
  sessionEngineFilter?:
    | {
        currentAgent: AgentKind;
        runtimeAgent?: AgentKind;
        pendingTarget?: AgentKind;
        onCrossEngineConfigure?: NonNullable<UnifiedRowActionsOptions['sessionEngineFilter']>['onCrossEngineSelect'];
        onCrossEngineSelect: (args: {
          providerId: string;
          modelId: string;
          targetAgent: AgentKind;
          effort: Effort | '';
          fast?: boolean | 'ultrafast';
          favoriteUid?: string | null;
        }) => void | boolean | Promise<void | boolean>;
      }
    | undefined;
  sessionAgent?: AgentKind | undefined;
  resolveEngineConfig?:
    ((entry: UnifiedModelEntry, engine: UnifiedEngine) => UnifiedRowConfig) | undefined;
  resolveFavoriteConfig?:
    ((entry: UnifiedModelEntry, favorite: ModelFavoriteConfig) => UnifiedRowConfig) | undefined;
  resolveDefaultRowConfig?: ((entry: UnifiedModelEntry) => UnifiedRowConfig) | undefined;
  selectedFavoriteUid?: string | null | undefined;
  onFavoriteFlash: (anchorKeyValue: string) => void;
  onBeforeRemoveFavorite: (anchor: UnifiedAnchor) => void;
}

export interface UnifiedOptimisticConfig {
  anchorKey: string;
  effort?: Effort;
  fast?: boolean | 'ultrafast';
}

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
  pending: boolean;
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
  removeFavorite: (anchor: UnifiedAnchor, entry: UnifiedModelEntry) => ActionResult;
  selectRow: (
    anchor: UnifiedAnchor,
    config: UnifiedRowConfig,
    favorite?: ModelFavoriteItem,
    entry?: UnifiedModelEntry,
  ) => ActionResult;
}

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
  const busy = useRef(false);
  const mounted = useRef(true);
  const [pending, setPending] = useState(false);
  const [optimistic, setOptimistic] = useState<UnifiedOptimisticConfig | null>(null);
  const queue = useRef(new Map<string, {
    name: ActionName;
    args: unknown[];
    complete?: (result: ActionResult) => void;
  }>());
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
  const settleIdle = () => {
    busy.current = false;
    setOptimistic(null);
  };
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
            if (outcome === false || !mounted.current) discardQueue();
            if (!mounted.current) {
              busy.current = false;
              return outcome;
            }
            setPending(false);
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
      queue.current.get(key)?.complete?.(false);
      queue.current.delete(key);
      if (target) mergeOptimistic(target);
      if (name !== 'selectRow') {
        queue.current.set(key, { name, args });
        return;
      }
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

  const rememberRecentModel = (
    result: ActionResult,
    entry: UnifiedModelEntry | undefined,
    config: UnifiedRowConfig,
  ): ActionResult => {
    if (!recordRecentUsage || !entry) return result;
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

  const inSession = sessionEngineFilter !== undefined && sessionAgent !== undefined;
  const aliasOwner = modelMemory?.editMany
    ? { engine: getModelEnginePrefsOwner(), memory: getProviderModelMemoryOwner() } : undefined;
  const aliasOwnerCurrent = () => aliasOwner !== undefined && aliasOwner.engine === getModelEnginePrefsOwner() &&
    aliasOwner.memory === getProviderModelMemoryOwner();
  const runtimeAgent = sessionEngineFilter?.runtimeAgent;
  const pendingTarget = sessionEngineFilter?.pendingTarget;
  const pendingSwitch =
    inSession &&
    runtimeAgent !== undefined &&
    pendingTarget !== undefined &&
    pendingTarget !== runtimeAgent;
  const shouldCrossEngine = (target: AgentKind): boolean => {
    if (sessionEngineFilter === undefined) return false;
    if (runtimeAgent === undefined) return true;
    return target !== runtimeAgent || pendingSwitch;
  };
  const favoriteCopyIsLive = (anchor: UnifiedAnchor, entry: UnifiedModelEntry): boolean => {
    if (anchor.kind !== 'fav') return false;
    const item = favorites.get(anchor.uid);
    if (!item || !resolveFavoriteConfig) return false;
    const copy = resolveFavoriteConfig(entry, item);
    if (!isLiveRow(entry, copy)) return false;
    if ((copy.effort ?? null) !== (liveEffort ?? null)) return false;
    return copy.fast === (liveFast ?? false);
  };

  const runLive = async (
    call: () => void | boolean | Promise<void | boolean>,
  ): Promise<boolean> => {
    try {
      return (await call()) !== false;
    } catch {
      return false;
    }
  };

  const applyDefaultsLive = async (effort: Effort | null): Promise<boolean> => {
    const previousEffort = liveEffort ?? null;
    let effortWritten = false;
    if (effort && onEffortChangeLive) {
      if (!(await runLive(() => onEffortChangeLive(effort)))) return false;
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

  const runCrossEngineSwitch = (args: {
    providerId: string;
    wireModelId: string;
    targetAgent: AgentKind;
    effort: Effort | null;
    fast: boolean | 'ultrafast';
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
        if (applied === false) return false;
        return args.onApplied();
      },
      () => false as const,
    );
  };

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

  const applySelectedFavoriteEdit = (args: {
    anchor: UnifiedAnchor;
    entry: UnifiedModelEntry;
    config: UnifiedRowConfig;
    uid: string;
    target: UnifiedRowConfig;
    live: (() => Promise<boolean>) | null;
    rollback?: () => void | Promise<void>;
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
        fast: args.target.fast,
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
      if (!target || !favoriteCopyIsLive(anchor, entry)) {
        return commit();
      }
      return applySelectedFavoriteEdit({
        anchor,
        entry,
        config,
        uid: anchor.uid,
        target,
        live: null,
        commit,
      });
    }
    if (isLiveRow(entry, config)) {
      const resolved = resolveEngineConfig?.(entry, engine);
      const next = resolved && {
        ...resolved,
        effort: resolved.efforts.length === 0 ? null
          : (clampEffortToSupported(config.effort, resolved.efforts) ?? resolved.effort),
      };
      if (sessionEngineFilter && sessionAgent !== undefined) {
        const targetAgent = agentKindOfEngine(engine);
        if (!shouldCrossEngine(targetAgent)) return;
        return (sessionEngineFilter.onCrossEngineConfigure ?? sessionEngineFilter.onCrossEngineSelect)({
          providerId: anchor.providerId,
          modelId: next?.wireModelId ?? anchor.modelId,
          targetAgent,
          effort: next?.effort ?? '',
          ...(next ? { fast: next.fast } : {}),
          favoriteUid: null,
        });
      }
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
      if (selectedFavoriteUid && onSelectedFavoriteAnchorClear) {
        return runLive(() => onEffortChangeLive(effort)).then((applied) => {
          if (!applied) return false;
          return clearFavoriteAnchorForLiveRow(anchor, { ...config, effort });
        });
      }
      return onEffortChangeLive(effort);
    }
    if ((!modelMemory || modelMemory.supportsAgent?.(config.agent) === false) && onConfigure) {
      return selectRow(anchor, { ...config, effort }, undefined, undefined, 'effort');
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
      if (selectedFavoriteUid && onSelectedFavoriteAnchorClear) {
        return runLive(() => onFastModeChangeLive(enabled)).then((applied) => {
          if (!applied) return false;
          return clearFavoriteAnchorForLiveRow(anchor, { ...config, fast: enabled });
        });
      }
      return onFastModeChangeLive(enabled);
    }
    if ((!modelMemory || modelMemory.supportsAgent?.(config.agent) === false) && onConfigure) {
      return selectRow(anchor, { ...config, fast: enabled }, undefined, undefined, 'fast');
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
    const defaultEffort = entry.capabilities[recommendedAgent]?.defaultEffort ?? null;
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
      for (const slot of memorySlots) {
        if (modelMemory?.clearFast) {
          modelMemory.clearFast(slot.agent, anchor.providerId, slot.wireModelId);
        } else {
          modelMemory?.setFast(slot.agent, anchor.providerId, slot.wireModelId, false);
        }
      }
    };

    if (!isLiveRow(entry, config)) {
      resetStoredConfig();
      return;
    }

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

    if (recommendedAgent === config.agent) {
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

    if (inSession) {
      return runCrossEngineSwitch({
        providerId: anchor.providerId,
        wireModelId: recommendedWireId,
        targetAgent: recommendedAgent,
        effort: defaultEffort,
        fast: false,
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
    if (restoreLiveThinking && (!options.onThinkingChangeLive ||
      !await runLive(() => options.onThinkingChangeLive!(true)))) return false;
    if (owner !== getProviderModelMemoryOwner()) return false;
    if (!await runLive(() => resetConfiguration(anchor, entry, config))) {
      if (restoreLiveThinking && owner === getProviderModelMemoryOwner())
        await runLive(() => options.onThinkingChangeLive!(false));
      return false;
    }
    if (owner === getProviderModelMemoryOwner()) {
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

  const removeFavorite: UnifiedRowActions['removeFavorite'] = (anchor, entry) => {
    if (interactionDisabled || anchor.kind !== 'fav') return;
    const commit = () => {
      const result = favorites.remove(anchor.uid);
      if (result) return result.then(() => { onBeforeRemoveFavorite(anchor); });
      onBeforeRemoveFavorite(anchor);
    };
    const fallback =
      selectedFavoriteUid && selectedFavoriteUid === anchor.uid && favoriteCopyIsLive(anchor, entry)
        ? resolveDefaultRowConfig?.(entry)
        : undefined;
    if (!fallback) {
      return commit();
    }
    const wireModelId = fallback.wireModelId ?? anchor.modelId;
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
    if (shouldCrossEngine(fallback.agent)) {
      return runCrossEngineSwitch({
        providerId: anchor.providerId,
        wireModelId,
        targetAgent: fallback.agent,
        effort: fallback.effort,
        fast: fallback.fast,
        favoriteUid: null,
        onApplied: commit,
      });
    }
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
    configuring?: 'effort' | 'fast',
  ): ActionResult => {
    if (interactionDisabled) return;
    const effort = config.effort ?? '';
    const wireModelId = config.wireModelId ?? anchor.modelId;
    const result =
      sessionEngineFilter && shouldCrossEngine(config.agent)
        ?
          (configuring && sessionEngineFilter.onCrossEngineConfigure
            ? sessionEngineFilter.onCrossEngineConfigure
            : sessionEngineFilter.onCrossEngineSelect)({
            providerId: anchor.providerId,
            modelId: wireModelId,
            targetAgent: config.agent,
            effort,
            fast: config.fast,
            favoriteUid: favorite ? favorite.uid : null,
          })
        :
          (configuring && onConfigure ? onConfigure : onSelect)(
            anchor.providerId,
            wireModelId,
            effort,
            {
              engine: config.engine,
              fast: config.fast,
              favoriteUid: favorite ? favorite.uid : null,
              rowModelId: anchor.modelId,
              ...(configuring === 'effort' || config.rememberedEffort === effort ? { effortChosen: true as const } : {}),
              ...(anchor.kind === 'recent' ? { fromRecent: true as const } : {}),
            },
          );
    return rememberRecentModel(result, entry, config);
  };

  return {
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
