import type { ModelGroupBindSessionResult, ModelGroupDeferredChoice } from '../../../shared/modelGroups';
/**
 * 模型组在界面这一侧的读写：设置页改完后，选择器不用重开就能看到；新任务发出前把选中的一项解析成具体模型，
 * 并在第一条消息下方写一行用了谁、为什么。配置的事实源在主进程(main/model-groups)。
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { ProviderView } from '@cindy/model-providers';

import { remoteAgentProviders } from '@/components/new-chat/unifiedModelSelection';
import type { PluginModelRouteNote } from '@/lib/ccAgent.types';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useProviderShareReceived } from '@/features/provider-share/providerShareStore';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import { usePickerPluginEngines } from '@/hooks/usePickerPluginEngines';
import { useProviders } from '@/hooks/useProviders';
import { deviceDisplayName } from '@/lib/deviceName';
import { createLogger } from '@/lib/logger';
import { PLUGIN_ENGINE_DEFAULT_MODEL, type PluginEngineChoice } from '@/lib/pluginEngineSelection';
import {
  buildModelGroupRouteNote,
  modelGroupSourceLabel,
  type ModelGroupLocationName,
} from '../../../shared/modelGroupRouteNoteText';
import { providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';

import {
  MODEL_GROUPS_DEFAULTS,
  type ModelGroupAppliedException,
  type ModelGroupCandidate,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupRouteNote,
  type ModelGroupSelection,
  type ModelGroupSessionBindingView,
  type ModelGroupsConfig,
  type ModelGroupSourceRoute,
  type ModelGroupSwitchOffer,
  type ModelGroupTraceEntry,
} from '../../../shared/modelGroups';
import { getDeviceModelGroupSwitchOffer, type ModelGroupStageOutcome } from './remoteModelGroups';

const log = createLogger('model-groups');

/**
 * 缓存按账号分开：换账号只重新挂载页面，这个模块还在。上一个账号的配置不给新账号看，
 * 上一个账号迟到的读取或排队中的保存也不落到新账号上。
 */
let cached: {
  owner: string | null;
  generation: number;
  config: ModelGroupsConfig;
  visible: ModelGroupsConfig;
} | null = null;
let loading: {
  owner: string | null;
  generation: number;
  watchEpoch: number;
  promise: Promise<void | 'failed'>;
  explicitDirty: boolean;
  pushDirty: boolean;
} | null = null;
let saving: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();
let activeWatchers = 0;
let watchEpoch = 0;
let detachSharedWatch: (() => void) | null = null;

const isCachedCurrent = (): boolean =>
  !!cached && isDataOwnerGenerationCurrent({ dataOwnerId: cached.owner, generation: cached.generation });
const currentConfig = (): ModelGroupsConfig => (isCachedCurrent() ? cached!.config : MODEL_GROUPS_DEFAULTS);
/** 选择器等所有使用方看到的：不含用户隐藏的自动路由。只有设置页读全部(要能把隐藏的找回来)。 */
const currentVisible = (): ModelGroupsConfig => (isCachedCurrent() ? cached!.visible : MODEL_GROUPS_DEFAULTS);

function publish(owner: string | null, generation: number, next: ModelGroupsConfig): void {
  if (!isDataOwnerGenerationCurrent({ dataOwnerId: owner, generation })) return;
  const hidden = next.routes.some((route) => route.hidden);
  cached = {
    owner,
    generation,
    config: next,
    visible: hidden ? { ...next, routes: next.routes.filter((route) => !route.hidden) } : next,
  };
  for (const listener of listeners) listener();
}

function runModelGroupsRefresh(reason: 'join' | 'explicit' | 'push'): Promise<void | 'failed'> {
  const { dataOwnerId: owner, generation } = getDataOwnerGeneration();
  const isCurrent = () => isDataOwnerGenerationCurrent({ dataOwnerId: owner, generation });
  if (loading && loading.owner === owner && loading.generation === generation) {
    if (reason === 'explicit') {
      loading.explicitDirty = true;
    } else if (reason === 'push') {
      loading.pushDirty = true;
    } else if (loading.watchEpoch !== watchEpoch) {
      // 最后一个订阅者离开期间监听已拆下，可能漏过广播；新订阅者重连时标记补读一次最新快照。
      loading.explicitDirty = true;
      loading.watchEpoch = watchEpoch;
    }
    return loading.promise;
  }
  const state: NonNullable<typeof loading> = {
    owner,
    generation,
    watchEpoch,
    promise: Promise.resolve(),
    explicitDirty: false,
    pushDirty: false,
  };
  // 读不到(含桥接还没有这个接口)只记日志：选择器照常显示其余内容，不让挂载它的页面报错；
  // 在途读取期间又收到结构变更推送或显式重读时，合并补读一次最新快照，且在 try/finally 内与循环退出同同步阶段清空 loading。
  const promise = (async (): Promise<void | 'failed'> => {
    try {
      while (true) {
        let result: 'failed' | undefined;
        try {
          const pendingSave = saving;
          await pendingSave;
          if (!isCurrent()) return;
          state.explicitDirty = false;
          state.pushDirty = false;
          const next = await window.electronAPI.modelGroups.get();
          if (!isCurrent()) return;
          if (pendingSave === saving) {
            publish(owner, generation, next);
          } else {
            // 保存与这次读取交错时，待已排队的编辑完成后合并补读一次；随后提交的编辑复用同一队列。
            const reload = saving.then(async () => {
              if (!isCurrent()) return;
              state.explicitDirty = false;
              state.pushDirty = false;
              const latest = await window.electronAPI.modelGroups.get();
              publish(owner, generation, latest);
            });
            saving = reload.catch(() => undefined);
            await reload;
          }
        } catch (err: unknown) {
          log.warn('model groups unavailable', err);
          result = 'failed';
        }
        const shouldRepeat = isCurrent() && (state.explicitDirty || (state.pushDirty && activeWatchers > 0));
        if (!shouldRepeat) return result;
      }
    } finally {
      if (loading === state) loading = null;
    }
  })();
  state.promise = promise;
  loading = state;
  return promise;
}

export function refreshModelGroups(): Promise<void | 'failed'> {
  return runModelGroupsRefresh('explicit');
}

function retainModelGroupsSubscription(): () => void {
  activeWatchers += 1;
  if (activeWatchers === 1) {
    watchEpoch += 1;
    // 供应商路由是按已连接的供应商合成和展开的：整个窗口共用一份订阅，同一广播只触发一次失效，最后一个使用者卸载时统一解绑。
    const api = (typeof window !== 'undefined' ? window.electronAPI : undefined) as typeof window.electronAPI | undefined;
    const maker = api?.maker;
    const notifyPush = () => {
      if (activeWatchers > 0) void runModelGroupsRefresh('push');
    };
    const offProviders = maker?.onProvidersChanged?.(notifyPush);
    const offEngines = maker?.onPluginEnginesChanged?.(notifyPush);
    // 本机插件引擎账号池暂停、恢复、登录或移出时主进程已先刷新目录；忽略额度和并发计数推送及非插件订阅池事件，只重读插件账号池结构变化。
    const offAccounts = api?.subscriptionAccounts?.onChanged?.((event) => {
      const payload = event as { providerId?: unknown; change?: unknown } | undefined;
      if (!payload?.change && typeof payload?.providerId === 'string' && pluginEngineKeyFromProviderId(payload.providerId)) {
        notifyPush();
      }
    });
    const offShares = api?.providerShare?.onReceivedChanged?.(notifyPush);
    const offShareCatalog = api?.deviceLink?.onRemotePush?.((push) => {
      if (push.channel === 'maker:provider:changed' && push.deviceId.startsWith('share:')) {
        notifyPush();
      }
    });
    detachSharedWatch = () => {
      if (typeof offProviders === 'function') offProviders();
      if (typeof offEngines === 'function') offEngines();
      if (typeof offAccounts === 'function') offAccounts();
      if (typeof offShares === 'function') offShares();
      if (typeof offShareCatalog === 'function') offShareCatalog();
    };
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeWatchers = Math.max(0, activeWatchers - 1);
    if (activeWatchers === 0) {
      const detach = detachSharedWatch;
      detachSharedWatch = null;
      detach?.();
    }
  };
}

/**
 * 保存排队执行，每次都在上一次保存的结果上改：连点两次「上移」或改名后马上再改别的，
 * 后一次不会用旧的一份把前一次盖掉。
 */
export function saveModelGroups(change: (latest: ModelGroupsConfig) => ModelGroupsConfig): Promise<ModelGroupsConfig> {
  const { dataOwnerId: owner, generation } = getDataOwnerGeneration();
  const run = saving.then(async () => {
    if (
      !isDataOwnerGenerationCurrent({ dataOwnerId: owner, generation })
      || !cached
      || cached.owner !== owner
      || cached.generation !== generation
    ) {
      throw new Error('model groups are not loaded for this account');
    }
    const next = change(cached.config);
    if (next === cached.config) return cached.config;
    const saved = await window.electronAPI.modelGroups.set(next);
    publish(owner, generation, saved);
    return saved;
  });
  saving = run.catch(() => undefined);
  return run;
}

/**
 * 这个本机供应商的账号此刻是不是按账号进了一条没隐藏的合并路由(每个账号是路由里的一个来源)：是就返回那条路由。
 * 这时经路由开的任务用哪个账号、谁先谁后由路由定，供应商自己的选法与账号先后管不到它们。
 */
export function accountsRouteOf(config: ModelGroupsConfig, providerId: string): ModelGroupSourceRoute | null {
  return (config.sourceRoutes ?? []).find((route) => !route.hidden && route.sources.some((source) =>
    !source.off && !source.agentDeviceId && !!source.accountId && source.providerId === providerId)) ?? null;
}

/** 智能路由里有没有路由：用户自己排的，或没隐藏的合并路由(自动合成的、自己建的)。打开模型供应商页时据此决定先落在哪。 */
export function hasSmartRoutes(config: ModelGroupsConfig): boolean {
  return config.routes.some((route) => !route.parent) || (config.sourceRoutes ?? []).some((route) => !route.hidden);
}

/** 当前账号的模型组是否已读到缓存且存在智能路由：设置页切换进模型供应商时可直接落到智能路由，免去二次跳转。 */
export function hasCachedSmartRoutes(): boolean {
  return isCachedCurrent() && hasSmartRoutes(cached!.visible);
}

/** 供应商页用：这个供应商的账号现在归哪条路由管(见 accountsRouteOf)；不归路由管时为 null。 */
export function useAccountsRoute(providerId: string | null | undefined): ModelGroupSourceRoute | null {
  const { config } = useModelGroups(!!providerId);
  return useMemo(() => (providerId ? accountsRouteOf(config, providerId) : null), [config, providerId]);
}

/** 当前账号的模型组；每次挂载或账号代次变化重新读一次，覆盖换账号、同账号修复和别的窗口里的修改。 */
export function useModelGroups(
  enabled = true,
  options: { includeHidden?: boolean } = {},
): { config: ModelGroupsConfig; loaded: boolean; loadFailed: boolean } {
  const ownerState = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const config = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      const offOwner = subscribeDataOwnerGeneration(listener);
      return () => {
        listeners.delete(listener);
        offOwner();
      };
    },
    options.includeHidden ? currentConfig : currentVisible,
    () => MODEL_GROUPS_DEFAULTS,
  );
  const [failedReadOwner, setFailedReadOwner] = useState<typeof ownerState | null>(null);
  useEffect(() => {
    if (!enabled) {
      setFailedReadOwner(null);
      return undefined;
    }
    const release = retainModelGroupsSubscription();
    let active = true;
    void runModelGroupsRefresh('join').then((result) => {
      if (active && result === 'failed' && isDataOwnerGenerationCurrent(ownerState) && !isCachedCurrent()) {
        setFailedReadOwner(ownerState);
      }
    });
    return () => {
      active = false;
      release();
    };
  }, [enabled, ownerState]);
  const loaded = !!cached && cached.owner === ownerState.dataOwnerId && cached.generation === ownerState.generation;
  return {
    config: enabled ? config : MODEL_GROUPS_DEFAULTS,
    loaded,
    loadFailed: enabled && !loaded && failedReadOwner === ownerState,
  };
}

export async function resolveModelGroup(
  selection: ModelGroupSelection,
  context?: ModelGroupResolveRequest['context'],
  /** 显式指定位置过滤；省略则按路由自身候选(含跨位置)。 */
  location?: ModelGroupResolveRequest['location'],
  /** throwOnError: the caller tells the user why routing failed instead of treating it as "no source". */
  options?: { sshHostId?: string; existingSession?: true; throwOnError?: true },
): Promise<ModelGroupResolveResult | null> {
  try {
    return await window.electronAPI.modelGroups.resolve({
      selection,
      ...(context ? { context } : {}),
      ...(options?.existingSession ? { existingSession: true as const } : {}),
      ...(location ? { location } : {}),
      ...(options?.sshHostId ? { sshHostId: options.sshHostId } : {}),
    });
  } catch (err) {
    log.warn('model group resolve failed', err);
    if (options?.throwOnError) throw err;
    return null;
  }
}

/** 只看此刻会选谁：不推进「轮流」，也没有选路凭据(伙伴等保存设置时用，实际选路在主进程)。 */
export async function previewModelGroup(
  selection: ModelGroupSelection,
  context?: ModelGroupResolveRequest['context'],
  location?: ModelGroupResolveRequest['location'],
): Promise<ModelGroupResolveResult | null> {
  try {
    return await window.electronAPI.modelGroups.resolve({
      selection,
      ...(context ? { context } : {}),
      ...(location ? { location } : {}),
      dryRun: true,
    });
  } catch (err) {
    log.warn('model group preview failed', err);
    return null;
  }
}

/**
 * 实际采用后提交选路记录，并记下任务用着哪个候选。取消或失败的调用方不进入这里。
 * 沿用原模型也提交选择记录；撞配额提议没有选路凭据，只更新绑定。
 * 失败只记日志：没有记录时撞配额就不提议换来源，其余一切照旧。
 */
export function commitModelGroupDecision(result: ModelGroupResolveResult | null): void {
  if (result?.decisionId) void window.electronAPI.modelGroups.commit(result.decisionId)
    .catch((err: unknown) => log.warn('model group decision commit failed', err));
}

export async function bindModelGroupSession(
  sessionId: string,
  selection: ModelGroupSelection,
  result: ModelGroupResolveResult | Pick<ModelGroupSwitchOffer, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'> | null,
  options: { taskEffort?: boolean; taskEffortLevel?: string } = {},
): Promise<void> {
  const route: { agentKind: ModelGroupCandidate['agentKind']; providerId: string; model: string; agentDeviceId?: string; accountId?: string } | null =
    !result ? null : 'outcome' in result ? (result.outcome === 'routed' ? result.route : null) : result;
  if (!route) return;
  const binding: ModelGroupBindSessionResult = await window.electronAPI.modelGroups.bindSession({
    sessionId,
    selection,
    route: {
      agentKind: route.agentKind, providerId: route.providerId, model: route.model,
      // 记录带上运行位置与本机账号槽位：同一个供应商下的不同电脑或拆平账号是不同来源。
      ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
      ...(route.accountId ? { accountId: route.accountId } : {}),
    },
    ...(options.taskEffort !== undefined ? { taskEffort: options.taskEffort } : {}),
    ...(options.taskEffort === true && options.taskEffortLevel ? { taskEffortLevel: options.taskEffortLevel } : {}),
  }).catch((err: unknown) => log.warn('model group session binding failed', err));
  if (!binding?.deferred && result && 'outcome' in result) commitModelGroupDecision(result);
}

export async function stageSessionModelGroup(
  sessionId: string,
  selection: ModelGroupSelection,
  deferSelection: ModelGroupDeferredChoice,
): Promise<ModelGroupStageOutcome> {
  try {
    const response = await window.electronAPI.modelGroups.bindSession({
      sessionId, selection, deferSelection,
    });
    return response?.deferred === true ? { staged: true } : { staged: false };
  } catch (error) {
    log.warn('model group session stage failed', { sessionId, error });
    return { staged: false, error };
  }
}

export async function unbindModelGroupSession(sessionId: string): Promise<boolean> {
  try {
    const api = window.electronAPI?.modelGroups;
    if (!api?.unbindSession) return false;
    const result = await api.unbindSession({ sessionId });
    return result?.unbound === true;
  } catch (err) {
    log.warn('model group session unbind failed', err);
    return false;
  }
}

export async function getModelGroupSessionBinding(sessionId: string): Promise<ModelGroupSessionBindingView | null> {
  try {
    const api = window.electronAPI?.modelGroups;
    if (!api?.getSessionBinding) return null;
    return await api.getSessionBinding({ sessionId });
  } catch (err) {
    log.warn('model group session binding read failed', err);
    return null;
  }
}

/** 一个运行位置(另一台电脑或分享来的供应商)显示成什么名字。 */
/**
 * 按已知的电脑与分享名单取位置的名字，与模型选择器里远程那几行同一份名字；分享写「来自 X 的分享」，
 * 名单里没有(已解除配对等)时写「另一台电脑」，不显示 id。
 */
export function modelGroupLocationNameFrom(
  devices: readonly { deviceId: string; name?: string | null }[],
  shareName?: (agentDeviceId: string) => string | null,
): ModelGroupLocationName {
  return (agentDeviceId) => shareName?.(agentDeviceId) ?? deviceDisplayName(agentDeviceId, undefined, devices);
}

/** 本账号的电脑(含离线的)与收到的分享：设置页显示路线里各来源在哪里运行。 */
export function useModelGroupLocationName(): ModelGroupLocationName {
  const { devices } = useSelectableDevices();
  const { nameFor } = useProviderShareAgentDevices();
  return useMemo(() => modelGroupLocationNameFrom(devices, nameFor), [devices, nameFor]);
}

type CandidateRef = Pick<ModelGroupCandidate, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'>;

export interface ModelGroupCandidateNames {
  provider: ProviderView | undefined;
  pluginEngine?: PluginEngineChoice;
  modelName: string;
  sourceName: string;
  /** 来源连同运行位置：modelGroupSourceLabel。 */
  sourceLabel: string;
  /** 来源不在这台电脑上时它在哪(那台电脑的名字、谁的分享)；在本机时没有。要把位置单独写一行的地方用(智能路由的关系图)。 */
  location?: string;
  /** 在它所在位置的目录里找到了这个供应商。 */
  known: boolean;
  /** 供应商已连接、模型在目录里；不在本机的还要求那里允许远程调用。那边的目录还在读时按已连接。 */
  connected: boolean;
}

/**
 * 设置页里各来源的名字与连接状态：本机的看本机目录；另一台电脑或分享来的看那个位置允许远程调用的目录
 * (与模型选择器远程那几行同一份)，只订阅路线里实际用到的位置。
 */
export function useModelGroupCandidateNames(
  candidates: readonly CandidateRef[],
): (candidate: CandidateRef, fallback?: { modelName?: string; sourceName?: string }) => ModelGroupCandidateNames {
  const { t } = useTranslation();
  const { providers } = useProviders();
  const { received: receivedShares } = useProviderShareReceived();
  const locationName = useModelGroupLocationName();
  const remoteKey = [...new Set(candidates.flatMap((candidate) => (candidate.agentKind !== 'acp' && candidate.agentDeviceId ? [candidate.agentDeviceId] : [])))].sort().join('\n');
  const remoteIds = useMemo(() => (remoteKey ? remoteKey.split('\n') : []), [remoteKey]);
  const catalogs = useDevicesProviders(remoteIds);
  const hasAcp = candidates.some((candidate) => candidate.agentKind === 'acp');
  const acpRemoteKey = [...new Set(candidates.flatMap((candidate) => (candidate.agentKind === 'acp' && candidate.agentDeviceId ? [candidate.agentDeviceId] : [])))].sort().join('\n');
  const acpRemoteIds = useMemo(() => (acpRemoteKey ? acpRemoteKey.split('\n') : []), [acpRemoteKey]);
  const pluginEngines = usePickerPluginEngines({ enabled: hasAcp, rememberedDeviceIds: acpRemoteIds });
  // fallback：目录里找不到时用的名字(如选路结果里带回的)，再找不到才显示 id。
  return useCallback((candidate: CandidateRef, fallback?: { modelName?: string; sourceName?: string }) => {
    if (candidate.agentKind === 'acp') {
      const exactEngine = pluginEngines.findEngine(candidate.providerId, candidate.agentDeviceId);
      const anyEngine = exactEngine ?? pluginEngines.engines.find((item) => item.providerId === candidate.providerId) ?? null;
      const shareId = providerShareIdOfAgentDeviceId(candidate.agentDeviceId);
      const sharedLabel = shareId ? receivedShares.find((share) => share.shareId === shareId)?.providerLabel : undefined;
      const modelEntry = (exactEngine ?? anyEngine)?.models.find((item) => item.id === candidate.model);
      const hasAccountSourceName = !!candidate.accountId && !!fallback?.sourceName && fallback.sourceName !== candidate.providerId;
      const sourceName = hasAccountSourceName
        ? fallback!.sourceName!
        : exactEngine?.name
          ?? (fallback?.sourceName && fallback.sourceName !== candidate.providerId
            ? fallback.sourceName
            : anyEngine?.name ?? sharedLabel ?? fallback?.sourceName ?? t('newChat.pluginEngines.genericName'));
      const modelName = candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL
        ? t('newChat.pluginEngines.defaultModel')
        : modelEntry?.displayName ?? (fallback?.modelName && fallback.modelName !== candidate.model ? fallback.modelName : candidate.model);
      const modelDisabled = !!exactEngine?.disabledModels?.some((item) => item.id === candidate.model);
      const modelAllowed = !!exactEngine && !modelDisabled
        && !(exactEngine.defaultModelAllowed === false && (candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL || !modelEntry));
      return {
        provider: undefined,
        pluginEngine: exactEngine ?? anyEngine ?? undefined,
        modelName,
        sourceName,
        sourceLabel: modelGroupSourceLabel({ sourceName, agentDeviceId: candidate.agentDeviceId }, locationName, t),
        ...(candidate.agentDeviceId ? { location: locationName(candidate.agentDeviceId) } : {}),
        known: !!exactEngine,
        connected: !!exactEngine && !exactEngine.suspended && exactEngine.availability.state !== 'unavailable' && modelAllowed,
      };
    }
    const agent = candidate.agentKind === 'cc' ? 'claude-code' : candidate.agentKind;
    const catalog = candidate.agentDeviceId ? catalogs.get(candidate.agentDeviceId) : undefined;
    const list = candidate.agentDeviceId ? remoteAgentProviders(catalog?.providers ?? []) : providers;
    const provider = list.find((item) => item.id === candidate.providerId);
    const model = provider?.models[agent]?.find((item) => item.id === candidate.model);
    // 那个位置的目录里没有(分享已收回、对方改了目录、还没读到)：先在别处已经读到的目录里找同一个模型和供应商的名字，
    // 都找不到才显示 id，不在界面上露出 claude-opus-5-5、anthropic 这样的原始写法。
    const everywhere = [providers, ...[...catalogs.values()].map((item) => item.providers ?? [])];
    const knownModel = model ?? everywhere.flatMap((views) => views.flatMap((view) => view.models[agent] ?? []))
      .find((item) => item.id === candidate.model);
    const knownProvider = provider ?? everywhere.flat().find((view) => view.id === candidate.providerId);
    const hasAccountSourceName = !!candidate.accountId && !!fallback?.sourceName && fallback.sourceName !== candidate.providerId;
    const sourceName = hasAccountSourceName
      ? fallback!.sourceName!
      : provider?.name ?? (fallback?.sourceName && fallback.sourceName !== candidate.providerId
        ? fallback.sourceName : knownProvider?.name ?? fallback?.sourceName ?? candidate.providerId);
    return {
      provider,
      modelName: model?.name ?? (fallback?.modelName && fallback.modelName !== candidate.model
        ? fallback.modelName : knownModel?.name ?? fallback?.modelName ?? candidate.model),
      sourceName,
      sourceLabel: modelGroupSourceLabel({ sourceName, agentDeviceId: candidate.agentDeviceId }, locationName, t),
      ...(candidate.agentDeviceId ? { location: locationName(candidate.agentDeviceId) } : {}),
      known: !!provider,
      connected: catalog?.loading === true || (!!provider?.connected && !provider.suspended && !!model),
    };
  }, [catalogs, locationName, pluginEngines, providers, receivedShares, t]);
}

/**
 * 撞配额横幅出现时问一次：这个任务的路线里还有没有别的来源能接着用。只在横幅挂上、换了任务、换了一个错误，
 * 或任务现在用的模型变了(用户自己换过模型，旧提议作废)时问，不轮询；enabled 变假(横幅消失)即清空。
 */
export function useModelGroupSwitchOffer(
  sessionId: string | null | undefined,
  enabled: boolean,
  errorKey: string | null,
  modelKey: string,
  /** 远程控制另一台电脑上的任务时传那台的 deviceId；本机任务省略/null。 */
  deviceId?: string | null,
  /** 这次错误是供应商组整组拒绝(见 ModelGroupSwitchOfferHint)。 */
  providerGroupExhausted = false,
): ModelGroupSwitchOffer | null {
  const [offer, setOffer] = useState<{ key: string; value: ModelGroupSwitchOffer } | null>(null);
  const key = enabled && sessionId
    ? `${deviceId ?? ''}\u0000${sessionId}\u0000${errorKey ?? ''}\u0000${modelKey}\u0000${providerGroupExhausted ? 1 : 0}` : null;
  useEffect(() => {
    if (!key || !sessionId) return;
    let cancelled = false;
    const hint = providerGroupExhausted ? { providerGroupExhausted: true } : {};
    const request = deviceId
      ? getDeviceModelGroupSwitchOffer(deviceId, sessionId, hint)
      : window.electronAPI.modelGroups.switchOffer({ sessionId, ...hint });
    request
      .then((value) => { if (!cancelled) setOffer(value ? { key, value } : null); })
      .catch((err: unknown) => log.warn('model group switch offer unavailable', err));
    return () => { cancelled = true; };
  }, [key, sessionId, deviceId, providerGroupExhausted]);
  return offer && offer.key === key ? offer.value : null;
}

/** 点「换来源」那一刻再核对一次：任务仍在这条路线上、下一个来源仍是提议的那个，才动手。 */
export async function isModelGroupSwitchOfferCurrent(
  sessionId: string,
  offer: ModelGroupSwitchOffer,
  deviceId?: string | null,
  providerGroupExhausted = false,
): Promise<boolean> {
  try {
    const hint = providerGroupExhausted ? { providerGroupExhausted: true } : {};
    const latest = deviceId
      ? await getDeviceModelGroupSwitchOffer(deviceId, sessionId, hint)
      : await window.electronAPI.modelGroups.switchOffer({ sessionId, ...hint });
    return !!latest && latest.agentKind === offer.agentKind && latest.providerId === offer.providerId && latest.model === offer.model
      && (latest.agentDeviceId ?? null) === (offer.agentDeviceId ?? null)
      && latest.selection.type === offer.selection.type && latest.selection.id === offer.selection.id;
  } catch (err) {
    log.warn('model group switch offer recheck failed', err);
    return false;
  }
}

/**
 * 本机任务：第一条消息下方写一行说明(文字见 shared/modelGroupRouteNoteText 的 buildModelGroupRouteNote)。
 * 另一台电脑上的任务用 writeDeviceModelGroupRouteNote 请那台代写。组已被删除时不写。
 */
export function writeModelGroupRouteNote(
  sessionId: string,
  result: ModelGroupResolveResult | null,
  keptModelName: string,
  t: TFunction,
  locale: string,
  locationName: ModelGroupLocationName,
): void {
  const built = buildModelGroupRouteNote(result, keptModelName, t, locale, locationName);
  if (!built) return;
  const note: PluginModelRouteNote = built;
  const { messages } = window.electronAPI.localDb;
  void (async () => {
    // 首条消息由 main 在开跑时才落库：等到后把说明定在它之后 1ms，排在首条消息下面、回复上面。
    let createdAt: number | undefined;
    for (let attempt = 0; attempt < 40 && createdAt === undefined; attempt += 1) {
      const rows = await messages.list(sessionId, { limit: 10 }).catch(() => null);
      const user = Array.isArray(rows)
        ? (rows as Array<{ role?: unknown; createdAt?: unknown }>).find((row) => row.role === 'user')
        : undefined;
      const userAt = typeof user?.createdAt === 'string' ? Date.parse(user.createdAt) : Number.NaN;
      if (Number.isFinite(userAt)) createdAt = userAt + 1;
      else await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await messages.create(sessionId, {
      clientId: `model-group-route:${sessionId}`,
      role: 'assistant',
      content: '',
      agentMeta: { pluginModelRoute: note },
      ...(createdAt !== undefined ? { createdAt: new Date(createdAt).toISOString() } : {}),
    });
  })().catch((err: unknown) => log.warn('model group route note failed', err));
}

// 说明文字与主进程(定时任务)共用一份，见 shared/modelGroupRouteNoteText。
export {
  buildModelGroupRouteNote,
  modelGroupExceptionText,
  modelGroupSourceLabel,
  modelGroupWhyText,
  type ModelGroupLocationName,
} from '../../../shared/modelGroupRouteNoteText';
