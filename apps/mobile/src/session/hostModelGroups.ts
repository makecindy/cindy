/**
 * 被控电脑的模型组(model-groups.md §6.3)：手机在那台电脑上新建任务、给进行中的任务换模型时列出那台的模式
 * 与合并后的供应商路由；选路、提交记录、记绑定、解绑与写说明都由那台电脑做，手机只把结果用到创建参数或换模型上。
 *
 * 读取按需：上次成功读取后 15 秒内复用答案；收到组变化时保留展示快照，只为正在使用的目录重读。
 * 若那台是旧版本(没有该 channel)，平时 5 分钟后再问：升级后不必重开 App 就能看到它的模式。
 * 缓存按账号与登录代次隔离：换账号时清空，旧账号的迟到结果不写入。
 */
import { useEffect, useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';

import * as authOwnerGeneration from '@/auth/authOwnerGeneration';
import type { MobileMakerTransport as MakerTransport } from '@/device-link/mobileMakerTransport';
import { MODEL_GROUP_EFFORTS, type CompanionModelGroup } from './companionProfileData';
import type { NewSessionDraft } from './newSession';
import {
  parseHostModelGroupsPayload,
  type HostModelGroupsPayload,
} from './sourceRouteProviders';
import type { RemoteSessionModelGroupBinding } from './types';
import type { UnifiedMobileModelGroupOptions, UnifiedMobileModelGroupQuickEffort } from './UnifiedModelPickerSheet';

export type HostModelGroup = CompanionModelGroup;
export type { HostModelGroupsPayload } from './sourceRouteProviders';

const REREAD_MS = 15_000;
const UNSUPPORTED_REREAD_MS = 5 * 60_000;
const BIND_AWAIT_BUDGET_MS = 2_000;

interface CacheEntry {
  payload: HostModelGroupsPayload | null;
  unsupported: boolean;
  readAt: number | null;
  generation: number;
  pending?: { generation: number; promise: Promise<boolean> };
  readers: Map<() => void, ModelGroupsTransport>;
}

const getMobileAuthOwner = () => authOwnerGeneration.getMobileAuthOwner();
const isMobileAuthOwnerCurrent = (owner: ReturnType<typeof authOwnerGeneration.getMobileAuthOwner>) =>
  authOwnerGeneration.isMobileAuthOwnerCurrent(owner);
const subscribeMobileAuthOwnerSafe = (listener: () => void): (() => void) => {
  try {
    const subscribe = authOwnerGeneration.subscribeMobileAuthOwner;
    return typeof subscribe === 'function' ? subscribe(listener) : () => {};
  } catch {
    return () => {};
  }
};

const cache = new Map<string, CacheEntry>();
subscribeMobileAuthOwnerSafe(() => cache.clear());

/** 当前账号下这台电脑的缓存键；没登录或正在换账号时为 null(不读、不显示)。 */
function cacheKey(deviceId: string): string | null {
  const owner = getMobileAuthOwner();
  return owner.accountKey && !owner.switching ? `${owner.accountKey}\u0000${owner.generation}\u0000${deviceId}` : null;
}

/** 测试用。 */
export function resetHostModelGroupsCacheForTests(): void {
  cache.clear();
}

type ModelGroupsTransport = Pick<MakerTransport, 'listModelGroups'>;

function entryFor(key: string): CacheEntry {
  let entry = cache.get(key);
  if (!entry) {
    entry = { payload: null, unsupported: false, readAt: null, generation: 0, readers: new Map() };
    cache.set(key, entry);
  }
  return entry;
}

function cachedEntry(deviceId: string): CacheEntry | undefined {
  const key = cacheKey(deviceId);
  return key ? cache.get(key) : undefined;
}

function markStale(entry: CacheEntry): void {
  entry.generation++;
  entry.readAt = null;
}

export function markHostModelGroupsStale(deviceId: string): void {
  const entry = cachedEntry(deviceId);
  if (entry) markStale(entry);
}

export function evictHostModelGroups(deviceId: string): void {
  const entry = cachedEntry(deviceId);
  if (!entry) return;
  markStale(entry);
  if (!entry.payload && !entry.unsupported) return;
  entry.payload = null;
  entry.unsupported = false;
  for (const notify of entry.readers.keys()) notify();
}

export function hasHostModelGroupsConsumers(deviceId: string): boolean {
  return !!cachedEntry(deviceId)?.readers.size;
}

export function observedHostModelGroupDeviceIds(): string[] {
  const prefix = cacheKey('');
  if (!prefix) return [];
  return [...cache].filter(([key, entry]) => key.startsWith(prefix) && entry.readers.size > 0)
    .map(([key]) => key.slice(prefix.length));
}

export function refreshObservedHostModelGroups(deviceId: string, canRead: () => boolean): Promise<boolean> {
  const entry = cachedEntry(deviceId);
  const maker = entry?.readers.values().next().value;
  return maker && entry && canRead()
    ? readHostModelGroups(deviceId, maker, () => entry.readers.size > 0 && canRead())
    : Promise.resolve(false);
}

export function readHostModelGroups(deviceId: string, maker: ModelGroupsTransport, wanted = () => true): Promise<boolean> {
  if (typeof maker?.listModelGroups !== 'function') return Promise.resolve(false);
  const key = cacheKey(deviceId);
  if (!key) return Promise.resolve(false);
  const owner = getMobileAuthOwner();
  const entry = entryFor(key);
  const generation = entry.generation;
  const pending = entry.pending;
  if (pending) {
    if (pending.generation === generation) return pending.promise;
    return pending.promise.then(() => entry.generation === generation && cache.get(key) === entry && wanted()
      ? readHostModelGroups(deviceId, maker, wanted) : false);
  }
  const reuseFor = entry.unsupported ? UNSUPPORTED_REREAD_MS : REREAD_MS;
  if (entry.readAt !== null && Date.now() - entry.readAt < reuseFor) return Promise.resolve(false);
  const run = maker.listModelGroups()
    .then((raw) => {
      if (!isMobileAuthOwnerCurrent(owner) || entry.generation !== generation || cache.get(key) !== entry) return false;
      const payload = raw === null ? null : parseHostModelGroupsPayload(raw);
      if (raw !== null && !payload) return false;
      entry.payload = payload;
      entry.unsupported = raw === null;
      entry.readAt = Date.now();
      for (const notify of entry.readers.keys()) notify();
      return true;
    })
    // 连不上时保留上一次的答案。
    .catch(() => false)
    .finally(() => { entry.pending = undefined; });
  entry.pending = { generation, promise: run };
  return run;
}

export function watchMissingHostModelGroup(
  deviceId: string, maker: ModelGroupsTransport, groupId: string, wanted: () => boolean, onMissing: () => void,
): () => void {
  const entry = cachedEntry(deviceId);
  if (!wanted() || !entry?.payload || entry.payload.groups.some(group => group.id === groupId)) return () => {};
  const current = () => entry.readers.has(notify) && cachedEntry(deviceId) === entry && wanted();
  const notify = () => {
    if (!current() || !entry.payload) return;
    stop();
    if (!entry.payload.groups.some(group => group.id === groupId)) onMissing();
  };
  const stop = () => { entry.readers.delete(notify); };
  entry.readers.set(notify, maker);
  markStale(entry);
  void readHostModelGroups(deviceId, maker, current).then((read) => {
    if (!read && current()) return readHostModelGroups(deviceId, maker, current);
  });
  return stop;
}

type HostModelGroupsState = Pick<CacheEntry, 'payload' | 'unsupported'>;

const UNREAD_MODEL_GROUPS: HostModelGroupsState = Object.freeze({ payload: null, unsupported: false });

/** Keep a confirmed unsupported read separate from a pending or failed read. */
export function useHostModelGroupsState(
  deviceId: string | null | undefined,
  maker: ModelGroupsTransport | null | undefined,
  enabled: boolean,
): HostModelGroupsState {
  const [, setVersion] = useState(0);
  // 换账号：缓存已清空，重新渲染为「还没读到」，再按新账号读。
  const [ownerGeneration, setOwnerGeneration] = useState(() => getMobileAuthOwner().generation);
  useEffect(() => subscribeMobileAuthOwnerSafe(() => setOwnerGeneration(getMobileAuthOwner().generation)), []);
  useEffect(() => {
    if (!enabled || !deviceId || !maker || typeof maker.listModelGroups !== 'function') return;
    const key = cacheKey(deviceId);
    if (!key) return;
    const entry = entryFor(key);
    const notify = () => setVersion((value) => value + 1);
    entry.readers.set(notify, maker);
    void readHostModelGroups(deviceId, maker, () => entry.readers.has(notify));
    return () => { entry.readers.delete(notify); };
  }, [enabled, deviceId, maker, ownerGeneration]);
  const key = enabled && deviceId ? cacheKey(deviceId) : null;
  return (key ? cache.get(key) : undefined) ?? UNREAD_MODEL_GROUPS;
}

export function useHostModelGroupsPayload(
  deviceId: string | null | undefined,
  maker: ModelGroupsTransport | null | undefined,
  enabled: boolean,
): HostModelGroupsPayload | null {
  return useHostModelGroupsState(deviceId, maker, enabled).payload;
}

/** 被控电脑的模式列表；null = 还没读到、读不到，或那台不支持模型组。 */
export function useHostModelGroups(
  deviceId: string | null | undefined,
  maker: ModelGroupsTransport | null | undefined,
  enabled: boolean,
): HostModelGroup[] | null {
  return useHostModelGroupsPayload(deviceId, maker, enabled)?.groups ?? null;
}

/** 上次读到的那台电脑的完整路由载荷；没读到或不支持时为 null。 */
export function cachedHostModelGroupsPayload(deviceId: string): HostModelGroupsPayload | null {
  const entry = cachedEntry(deviceId);
  return entry && !entry.unsupported ? entry.payload : null;
}

/** 上次读到的那台电脑的模式；没读到或不支持时为 null。 */
export function cachedHostModelGroups(deviceId: string): HostModelGroup[] | null {
  return cachedHostModelGroupsPayload(deviceId)?.groups ?? null;
}

/** 旧主机省略路由默认时，与电脑一致：沿用所有启用来源共有的档位，否则用中档。 */
export function hostModelGroupDefaultEffort(group: HostModelGroup): string {
  return group.routeEffort ?? group.effort ?? 'medium';
}

export function pendingMergedRouteEffort(
  supported: readonly string[],
  defaultEffort: string | null,
  deferredEffort?: string,
) {
  const effort = deferredEffort
    || (defaultEffort && supported.includes(defaultEffort) ? defaultEffort : supported[0])
    || null;
  return {
    displayEffort: effort,
    checkedEffort: effort && supported.includes(effort) ? effort : null,
  };
}

/** 有来源单独设了别的档：这时「跟随路由」(各来源用自己的档)和「统一用路由默认档」是两回事。 */
function hostModelGroupHasSourceOverrides(group: HostModelGroup): boolean {
  const routeDefault = hostModelGroupDefaultEffort(group);
  return group.candidateEfforts?.some(candidate => candidate.effort !== routeDefault) === true;
}

/**
 * 给这个任务定的一档要不要记成任务覆盖：没有来源单独设档时，选回路由默认档就是跟随路由(不记)；
 * 有来源单独设档时，选路由默认档是「统一用这一档」，要记下(与电脑 #15763 同一口径)。
 */
export function modelGroupTaskEffortOverride(group: HostModelGroup, effort: string): string | undefined {
  return effort === hostModelGroupDefaultEffort(group) && !hostModelGroupHasSourceOverrides(group) ? undefined : effort;
}

/**
 * 选中的自定义路由行尾的强度胶囊：始终写一个具体档位(任务覆盖，否则路由默认档)，不写「自定义」。
 * 有来源单独设档时，菜单多一项「跟随路由」，勾上它 = 不覆盖、各来源用自己的档。
 */
export function buildModelGroupTaskQuickEffort(
  group: HostModelGroup,
  taskEffort: string | null | undefined,
  t: TFunction,
  setTaskEffort: (effort: string | undefined) => void,
  hint: string,
): UnifiedMobileModelGroupQuickEffort {
  const routeDefault = hostModelGroupDefaultEffort(group);
  const override = MODEL_GROUP_EFFORTS.find(level => level === taskEffort);
  const effort = override ?? routeDefault;
  const hasSourceOverrides = hostModelGroupHasSourceOverrides(group);
  return {
    efforts: MODEL_GROUP_EFFORTS,
    effort: hasSourceOverrides ? override ?? '' : effort,
    effortLabel: t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
    recommendedEffort: routeDefault,
    ...(hasSourceOverrides ? {
      customOption: { label: t('models.modelGroups.picker.followRoute'), onSelect: () => setTaskEffort(undefined) },
    } : {}),
    hint,
    onChange: next => setTaskEffort(modelGroupTaskEffortOverride(group, next)),
  };
}

export function buildDraftModelGroupQuickEffort(
  group: HostModelGroup,
  taskEffort: string | null,
  t: TFunction,
  setTaskEffort: (effort: string | undefined) => void,
): UnifiedMobileModelGroupQuickEffort {
  return buildModelGroupTaskQuickEffort(group, taskEffort, t, setTaskEffort, t('models.modelGroups.picker.draftEffortHint'));
}

/**
 * 选择器里没选中的那些自定义路由，行尾也有强度胶囊(写路由默认档)。在菜单里挑一档 = 选中这条路由，
 * 并只给这个任务定这一档；`hint` 写在菜单标题上(「仅本次任务」/「仅当前任务」)。
 */
export function hostModelGroupRowEffort(
  groups: readonly HostModelGroup[] | null,
  hint: string,
  pick: (id: string, override: string | undefined) => Promise<boolean> | boolean,
): NonNullable<UnifiedMobileModelGroupOptions['rowEffort']> {
  return {
    efforts: MODEL_GROUP_EFFORTS,
    hint,
    onPick: (id, effort) => {
      const group = groups?.find(item => item.id === id);
      if (!group) return false;
      if (effort === null) return pick(id, undefined);
      if (!MODEL_GROUP_EFFORTS.some(level => level === effort)) return false;
      return pick(id, modelGroupTaskEffortOverride(group, effort));
    },
  };
}

/** 来源数 · 选法 · 路由默认推理强度，与电脑上选择器里模型组那一行同一写法。 */
export function hostModelGroupHint(
  group: HostModelGroup,
  t: TFunction,
  options?: { omitEffort?: boolean },
): string {
  const effort = hostModelGroupDefaultEffort(group);
  return [
    t('models.modelGroups.sourceCount', { count: group.sources }),
    group.strategy ? t(`models.modelGroups.strategy.${group.strategy}`) : '',
    options?.omitEffort ? '' : t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
    group.note ? group.note.replace(/\s+/g, ' ').trim() : '',
  ].filter(Boolean).join(' · ');
}

/** 选择器里「模型组」与合并供应商路由配置；两者都没有且无托管态时不传。 */
export function useHostModelGroupPickerOptions(
  groups: readonly HostModelGroup[] | null,
  activeId: string | null,
  onSelect: (id: string) => Promise<boolean> | boolean,
  t: TFunction,
  extra?: Partial<Omit<UnifiedMobileModelGroupOptions, 'rows' | 'onSelect'>>,
): UnifiedMobileModelGroupOptions | undefined {
  return useMemo(() => {
    const hasQuickEffort = Boolean(extra?.quickEffort && extra.quickEffort.efforts.length >= 2);
    const hasRowEffort = Boolean(extra?.rowEffort && extra.rowEffort.efforts.length >= 2);
    const rows = (groups ?? []).map((group) => {
      const selected = group.id === activeId;
      const effort = hostModelGroupDefaultEffort(group);
      // 行尾胶囊已经写了档位，说明行就不再重复写。
      const chip = selected ? hasQuickEffort : hasRowEffort;
      return {
        id: group.id,
        title: group.name,
        subtitle: hostModelGroupHint(group, t, { omitEffort: chip }),
        selected,
        effort,
        effortLabel: t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
        ...(hostModelGroupHasSourceOverrides(group)
          ? { followRouteLabel: t('models.modelGroups.picker.followRoute') }
          : {}),
      };
    });
    const hasExtra = Boolean(
      extra?.unsupported
      || extra?.managedMeta
      || (extra?.sourceRoutesPayload && extra.sourceRoutesPayload.sourceRoutes.length > 0),
    );
    if (rows.length === 0 && !hasExtra) return undefined;
    return {
      rows,
      onSelect,
      ...extra,
    };
  }, [groups, activeId, onSelect, t, extra]);
}

// —— 选路结果(那台电脑送来的，按不可信数据收) ——

export type HostModelGroupAgentKind = 'cc' | 'codex' | 'pi' | 'acp';

export interface HostModelGroupRoute {
  agentKind: HostModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  effort?: string;
  fastMode?: true | 'ultrafast';
}

export type HostModelGroupResult = {
  decisionId?: string;
  supportsDeferredSessionSelection?: true;
  groupName: string;
} & (
  | {
      outcome: 'routed';
      route: HostModelGroupRoute;
      modelName: string;
      sourceName: string;
      why: string;
      quota: { usedPercent: number; resetAtMs: number | null } | null;
      limitedUntilMs: number | null;
      exceptions: Array<{ type: 'image' | 'imageFallback' | 'hours'; viaRouteName?: string }>;
    }
  | {
      outcome: 'missing' | 'unavailable';
      /** Sources the route skipped and why, so the app can say why nothing could be used. */
      skipped?: HostModelGroupSkippedSource[];
    });

export interface HostModelGroupSkippedSource {
  modelName: string;
  sourceName: string;
  agentDeviceId?: string;
  why: 'off' | 'unavailable' | 'limited' | 'tight' | 'noVision';
}

const SKIPPED_WHY = new Set<HostModelGroupSkippedSource['why']>(['off', 'unavailable', 'limited', 'tight', 'noVision']);
const MAX_SKIPPED_SOURCES = 32;

export interface HostModelGroupSwitchOffer {
  selection: { type: 'route'; id: string };
  groupName: string;
  agentKind: HostModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  effort?: string;
  fastMode?: true | 'ultrafast';
  modelName: string;
  sourceName: string;
  crossEngine: boolean;
  crossLocation?: boolean;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const str = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const fastModeOf = (value: unknown): true | 'ultrafast' | undefined =>
  value === true || value === 'ultrafast' ? value : undefined;

function parseSkippedSources(trace: unknown): HostModelGroupSkippedSource[] {
  if (!Array.isArray(trace)) return [];
  return trace.slice(0, MAX_SKIPPED_SOURCES).flatMap((item) => {
    const entry = record(item);
    const why = entry?.why;
    if (entry?.state !== 'skipped' || typeof why !== 'string' || !SKIPPED_WHY.has(why as HostModelGroupSkippedSource['why'])) return [];
    const model = str(entry.model, 256);
    const providerId = str(entry.providerId, 256);
    const agentDeviceId = str(entry.agentDeviceId, 256);
    return [{
      modelName: str(entry.modelName, 256) || model,
      sourceName: str(entry.sourceName, 256) || providerId,
      ...(agentDeviceId ? { agentDeviceId } : {}),
      why: why as HostModelGroupSkippedSource['why'],
    }];
  });
}

export function parseHostModelGroupResult(raw: unknown): HostModelGroupResult | null {
  const value = record(raw);
  if (!value) return null;
  const groupName = str(value.groupName, 40);
  const decisionId = str(value.decisionId, 64);
  const base = {
    groupName, ...(decisionId ? { decisionId } : {}),
    ...(value.supportsDeferredSessionSelection === true ? { supportsDeferredSessionSelection: true as const } : {}),
  };
  if (value.outcome === 'missing' || value.outcome === 'unavailable') {
    const skipped = parseSkippedSources(value.trace);
    return { ...base, outcome: value.outcome, ...(skipped.length ? { skipped } : {}) };
  }
  if (value.outcome !== 'routed') return null;
  const route = record(value.route);
  const agentKind = route?.agentKind;
  const providerId = str(route?.providerId, 256);
  const model = str(route?.model, 256);
  if (
    (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp')
    || !providerId
    || (agentKind === 'acp' && !providerId.startsWith('acp-plugin:'))
    || !model
  ) return null;
  const agentDeviceId = str(route?.agentDeviceId, 256);
  const accountId = agentDeviceId ? '' : str(route?.accountId, 128);
  const effort = str(route?.effort, 32);
  const fastMode = fastModeOf(route?.fastMode);
  const quota = record(value.quota);
  const used = num(quota?.usedPercent);
  const picked = Array.isArray(value.trace)
    ? value.trace.map(record).find((entry) => entry?.state === 'picked')
    : undefined;
  const exceptions = (Array.isArray(value.exceptions) ? value.exceptions : []).slice(0, 8).flatMap((item) => {
    const entry = record(item);
    const type = entry?.type;
    if (type !== 'image' && type !== 'imageFallback' && type !== 'hours') return [];
    const via = str(entry?.viaRouteName, 40);
    return [{ type, ...(via ? { viaRouteName: via } : {}) } as const];
  });
  return {
    ...base,
    outcome: 'routed',
    route: {
      agentKind,
      providerId,
      model,
      ...(agentDeviceId ? { agentDeviceId } : {}),
      ...(accountId ? { accountId } : {}),
      ...(effort ? { effort } : {}),
      ...(fastMode ? { fastMode } : {}),
    },
    modelName: str(value.modelName, 256) || model,
    sourceName: str(value.sourceName, 256) || providerId,
    // Newer hosts send the real reason in `pickWhy` and an older stand-in in `why` for apps that predate it.
    why: str(value.pickWhy, 32) || str(value.why, 32),
    quota: used === null ? null : { usedPercent: used, resetAtMs: num(quota?.resetAtMs) },
    limitedUntilMs: num(picked?.limitedUntilMs),
    exceptions,
  };
}

export function parseHostModelGroupSessionBinding(raw: unknown): RemoteSessionModelGroupBinding | null {
  const value = record(raw);
  if (!value) return null;
  const selection = record(value.selection);
  const id = str(selection?.id, 128);
  const routeName = str(value.routeName, 80);
  if (selection?.type !== 'route' || !id || !routeName) return null;
  const deviceId = str(selection.deviceId, 256);
  const parentId = str(value.parentId, 64);
  const parentName = str(value.parentName, 40);
  const taskEffortLevel = str(value.taskEffortLevel, 32);
  const deferredEffort = str(value.deferredEffort, 32);
  const deferredFastMode = value.deferredFastMode === true || value.deferredFastMode === 'ultrafast'
    ? value.deferredFastMode
    : undefined;
  return {
    selection: { type: 'route', id, ...(deviceId ? { deviceId } : {}) },
    routeName,
    ...(parentId ? { parentId } : {}),
    ...(parentName ? { parentName } : {}),
    ...(value.isSourceRoute === true ? { isSourceRoute: true as const } : {}),
    autoSwitch: value.autoSwitch !== false,
    ...(value.pendingSwitch === true ? { pendingSwitch: true as const } : {}),
    ...(value.taskEffort === true ? { taskEffort: true as const } : {}),
    ...(value.taskEffort === true && taskEffortLevel ? { taskEffortLevel } : {}),
    ...(value.pendingSwitch === true && deferredEffort ? { deferredEffort } : {}),
    ...(value.pendingSwitch === true && deferredFastMode ? { deferredFastMode } : {}),
  };
}

export function parseHostModelGroupSwitchOffer(raw: unknown): HostModelGroupSwitchOffer | null {
  const value = record(raw);
  if (!value) return null;
  const selection = record(value.selection);
  const id = str(selection?.id, 128);
  const groupName = str(value.groupName, 80);
  const agentKind = value.agentKind;
  const providerId = str(value.providerId, 256);
  const model = str(value.model, 256);
  if (
    selection?.type !== 'route' || !id || !groupName
    || (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp')
    || !providerId
    || (agentKind === 'acp' && !providerId.startsWith('acp-plugin:'))
    || !model
  ) {
    return null;
  }
  const agentDeviceId = str(value.agentDeviceId, 256);
  const accountId = agentDeviceId ? '' : str(value.accountId, 128);
  const effort = str(value.effort, 32);
  const fastMode = fastModeOf(value.fastMode);
  return {
    selection: { type: 'route', id },
    groupName,
    agentKind,
    providerId,
    model,
    ...(agentDeviceId ? { agentDeviceId } : {}),
    ...(accountId ? { accountId } : {}),
    ...(effort ? { effort } : {}),
    ...(fastMode ? { fastMode } : {}),
    modelName: str(value.modelName, 256) || model,
    sourceName: str(value.sourceName, 256) || providerId,
    crossEngine: value.crossEngine === true,
    ...(value.crossLocation === true ? { crossLocation: true } : {}),
  };
}

/** 读取被控电脑为出错任务算出的「同路由下一个可用来源」提议。 */
export function useHostModelGroupSwitchOffer(
  sessionId: string | null | undefined,
  enabled: boolean,
  maker: Pick<MakerTransport, 'getModelGroupSwitchOffer'> | null | undefined,
  refreshKey: string,
  providerGroupExhausted = false,
): HostModelGroupSwitchOffer | null {
  const [offer, setOffer] = useState<HostModelGroupSwitchOffer | null>(null);
  useEffect(() => {
    if (!enabled || !sessionId || !maker || typeof maker.getModelGroupSwitchOffer !== 'function') {
      setOffer(null);
      return;
    }
    let cancelled = false;
    void maker.getModelGroupSwitchOffer(
      sessionId,
      providerGroupExhausted ? { providerGroupExhausted: true } : undefined,
    )
      .then((raw) => {
        if (!cancelled) setOffer(parseHostModelGroupSwitchOffer(raw));
      })
      .catch(() => {
        if (!cancelled) setOffer(null);
      });
    return () => { cancelled = true; };
  }, [enabled, sessionId, maker, refreshKey, providerGroupExhausted]);
  return offer;
}

/**
 * 选到了来源：这次新建按它建(引擎、模型、来源、推理强度、Fast、运行位置)，不走插件引擎；
 * 没选到时原样返回草稿(沿用原来的模型)。
 */
export function applyHostModelGroupRoute(draft: NewSessionDraft, result: HostModelGroupResult | null): NewSessionDraft {
  if (result?.outcome !== 'routed') return draft;
  const { route } = result;
  if (route.agentKind === 'acp') {
    const next: NewSessionDraft = {
      ...draft,
      fastMode: false,
      pluginEngine: {
        providerId: route.providerId,
        model: route.model,
        effort: route.effort ?? '',
        permissionMode: draft.permissionMode,
        ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
      },
    };
    if (route.agentDeviceId) next.agentDeviceId = route.agentDeviceId;
    else delete next.agentDeviceId;
    return next;
  }
  const next: NewSessionDraft = {
    ...draft,
    agentKind: route.agentKind === 'cc' ? 'claude-code' : route.agentKind,
    model: route.model,
    providerId: route.providerId,
    effort: route.effort ?? '',
    fastMode: route.fastMode ?? false,
    pluginEngine: null,
  };
  if (route.agentDeviceId) next.agentDeviceId = route.agentDeviceId;
  else delete next.agentDeviceId;
  return next;
}

/** 请那台电脑按它的模式选；失败(连不上、旧版本、坏结果)返回 null，调用方沿用原来的模型。 */
export async function resolveHostModelGroup(
  maker: Pick<MakerTransport, 'resolveModelGroup'>,
  id: string,
  context?: { hasImages?: boolean; effort?: string; taskEffort?: true; fastMode?: boolean | 'ultrafast' },
  location?: { agentDeviceId: string | null; sshHostId?: string },
  existingSession?: true,
  /** throwOnError: the caller tells the user why routing failed instead of treating it as "no source". */
  options?: { throwOnError?: true },
): Promise<HostModelGroupResult | null> {
  try {
    const sshHostId = location?.sshHostId?.trim();
    const wireLocation = location ? { agentDeviceId: location.agentDeviceId } : undefined;
    return parseHostModelGroupResult(await maker.resolveModelGroup({
      selection: { type: 'route', id },
      ...(existingSession ? { existingSession } : {}),
      ...(context ? { context } : {}),
      ...(wireLocation ? { location: wireLocation } : {}),
      ...(sshHostId ? { sshHostId } : {}),
    }));
  } catch (error) {
    if (options?.throwOnError) throw error;
    return null;
  }
}

/**
 * 路由里没有能用的来源时的提示：逐个说出被跳过的来源为什么用不了(与电脑上同口径)；
 * 读不到原因(旧电脑没带)时只说路由不可用。
 */
export function hostModelGroupUnavailableText(
  result: HostModelGroupResult | null,
  fallbackName: string,
  t: TFunction,
  deviceName: (agentDeviceId: string) => string,
): string {
  const name = result?.groupName || fallbackName;
  const skipped = result && result.outcome !== 'routed' ? result.skipped ?? [] : [];
  const reasons = skipped.map((entry) => t('models.modelGroups.picker.skippedSource', {
    source: formatHostModelGroupSwitchOfferModel(entry, t, deviceName),
    reason: t(`models.modelGroups.why.${entry.why}`),
  })).join(t('models.modelGroups.why.separator'));
  return reasons
    ? t('models.modelGroups.picker.switchUnavailableWhy', { name, reasons })
    : t('models.modelGroups.picker.switchUnavailable', { name });
}

/** 登记被拒绝且原因是任务不在了(旧电脑对已归档任务也这样回)；对端缺少这个接口的回执不算。 */
export function isHostModelGroupTaskMissing(error: unknown): boolean {
  const text = formatRemoteError(error);
  return /\[NOT_FOUND\]/.test(text) && !/no local IPC handler for channel/.test(text);
}

function formatReset(ms: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(ms);
}

/** 为什么选它：与电脑上任务里的说明同一组措辞(只有选中时会出现的那些)。 */
function whyText(result: Extract<HostModelGroupResult, { outcome: 'routed' }>, t: TFunction, locale: string): string {
  const left = result.quota ? Math.max(0, Math.round(100 - result.quota.usedPercent)) : null;
  const reset = result.quota?.resetAtMs ? formatReset(result.quota.resetAtMs, locale) : null;
  switch (result.why) {
    case 'expiring':
      return left !== null && reset
        ? t('models.modelGroups.why.expiringQuota', { left, reset })
        : t('models.modelGroups.why.expiring');
    case 'usageHabit':
      return left !== null
        ? t('models.modelGroups.why.usageHabitQuota', { left })
        : t('models.modelGroups.why.usageHabit');
    case 'autoBalance':
      return left !== null
        ? t('models.modelGroups.why.autoBalanceQuota', { left })
        : t('models.modelGroups.why.autoBalance');
    case 'soonest':
      return result.limitedUntilMs
        ? t('models.modelGroups.why.soonestUntil', { reset: formatReset(result.limitedUntilMs, locale) })
        : t('models.modelGroups.why.soonest');
    case 'headroom':
      return left !== null ? t('models.modelGroups.why.headroomQuota', { left }) : t('models.modelGroups.why.headroom');
    case 'order': case 'rotate': case 'only': case 'cheapest': case 'cheapestFree': case 'drain': case 'drainNext': case 'weighted': case 'lessBusy': case 'secondaryFallback': case 'paygFallback': case 'tierFallback':
      return t(`models.modelGroups.why.${result.why}`);
    default:
      return '';
  }
}

function exceptionText(result: Extract<HostModelGroupResult, { outcome: 'routed' }>, t: TFunction): string {
  return result.exceptions.map((item) => (item.type === 'hours'
    ? t('models.modelGroups.why.exceptionHours', { name: item.viaRouteName ?? '' })
    : t(`models.modelGroups.why.${item.type === 'image' ? 'exceptionImage' : 'exceptionImageFallback'}`))).join(t('models.modelGroups.why.separator'));
}

/** 横幅「换到 X 继续」里的模型与来源名：跨电脑或分享时标出位置名，与桌面端同口径。 */
export function formatHostModelGroupSwitchOfferModel(
  offer: Pick<HostModelGroupSwitchOffer, 'modelName' | 'sourceName' | 'agentDeviceId'>,
  t: TFunction,
  deviceName: (agentDeviceId: string) => string,
): string {
  const source = offer.agentDeviceId
    ? t('models.modelGroups.sourceOnDevice', { provider: offer.sourceName, device: deviceName(offer.agentDeviceId) })
    : offer.sourceName;
  return `${offer.modelName} · ${source}`;
}

/**
 * 任务里那一行说明(与电脑上同一张说明卡)：选到了写模型 · 来源和原因；没有能用的来源写沿用了原来的模型；
 * 模式已被删除时不写。deviceName 给另一台电脑或分享来的来源起名。
 */
export function buildHostModelGroupRouteNote(
  result: HostModelGroupResult | null,
  keptModelName: string,
  t: TFunction,
  locale: string,
  deviceName: (agentDeviceId: string) => string,
): Record<string, unknown> | null {
  if (!result || result.outcome === 'missing') return null;
  if (result.outcome !== 'routed') {
    return { pluginName: result.groupName, outcome: 'kept', modelName: keptModelName, why: 'unavailable-route', source: 'model-group' };
  }
  const source = result.route.agentDeviceId
    ? t('models.modelGroups.sourceOnDevice', { provider: result.sourceName, device: deviceName(result.route.agentDeviceId) })
    : result.sourceName;
  const reason = [exceptionText(result, t), whyText(result, t, locale)].filter(Boolean).join(t('models.modelGroups.why.separator'));
  return {
    pluginName: result.groupName,
    outcome: 'routed',
    modelName: `${result.modelName} · ${source}`,
    ...(result.route.effort ? { effort: result.route.effort } : {}),
    ...(reason ? { reason } : {}),
    source: 'model-group',
  };
}

/** Save a route for the next send through the controlled task's host. */
export async function stageHostSessionModelGroup(
  maker: Pick<MakerTransport, 'bindModelGroupSession'>,
  sessionId: string,
  groupId: string,
  options?: { effort?: string; taskEffort?: true; fastMode?: boolean | 'ultrafast'; location?: { agentDeviceId: string | null } },
): Promise<{ staged: true } | { staged: false; error?: unknown }> {
  try {
    const response = await maker.bindModelGroupSession({
      sessionId,
      selection: { type: 'route', id: groupId },
      deferSelection: {
        ...(options?.effort ? { effort: options.effort } : {}),
        ...(options?.taskEffort ? { taskEffort: true as const } : {}),
        ...(options?.fastMode !== undefined ? { fastMode: options.fastMode } : {}),
        ...(options?.location ? { location: { agentDeviceId: options.location.agentDeviceId } } : {}),
      },
    });
    return record(response)?.deferred === true ? { staged: true } : { staged: false };
  } catch (error) {
    return { staged: false, error };
  }
}

type ApplyTransport = Pick<MakerTransport, 'commitModelGroupDecision' | 'bindModelGroupSession' | 'writeModelGroupRouteNote'>;

/**
 * 任务已在那台电脑上建好(或已换到选出的来源)：请那台提交这次选路、记下任务用着谁，必要时写说明。
 * 返回的 Promise 最多等待 2 秒完成绑定落盘，避免首轮派发与绑定竞争；超时或失败不阻断任务。
 */
export function applyHostModelGroupResult(
  maker: ApplyTransport,
  sessionId: string,
  groupId: string,
  result: HostModelGroupResult | null,
  note: Record<string, unknown> | null,
  options?: {
    taskEffort?: boolean;
    taskEffortLevel?: string;
    /** When provided, awaits all calls and rethrows matching errors (used by durable outbox retry). */
    throwOnError?: (error: unknown) => boolean;
  },
): Promise<void> {
  if (!result) return Promise.resolve();
  const buildBindPayload = (route: Extract<HostModelGroupResult, { outcome: 'routed' }>['route']) => ({
    sessionId,
    selection: { type: 'route' as const, id: groupId },
    route: {
      agentKind: route.agentKind, providerId: route.providerId, model: route.model,
      ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
      ...(!route.agentDeviceId && route.accountId ? { accountId: route.accountId } : {}),
    },
    ...(options?.taskEffort !== undefined ? { taskEffort: options.taskEffort } : {}),
    ...(options?.taskEffort === true && options.taskEffortLevel ? { taskEffortLevel: options.taskEffortLevel } : {}),
  });
  if (options?.throwOnError) {
    const shouldThrow = options.throwOnError;
    const run = async (task: Promise<unknown>) => {
      try {
        await task;
      } catch (error) {
        if (shouldThrow(error)) throw error;
      }
    };
    const tasks: Promise<void>[] = [];
    if (result.decisionId) tasks.push(run(Promise.resolve(maker.commitModelGroupDecision(result.decisionId))));
    if (result.outcome === 'routed') {
      tasks.push(run(Promise.resolve(maker.bindModelGroupSession(buildBindPayload(result.route)))));
    }
    if (note) tasks.push(run(Promise.resolve(maker.writeModelGroupRouteNote({ sessionId, note }))));
    return Promise.all(tasks).then(() => undefined);
  }
  if (result.decisionId) void maker.commitModelGroupDecision(result.decisionId).catch(() => undefined);
  let bindTask: Promise<unknown> = Promise.resolve();
  if (result.outcome === 'routed') {
    bindTask = Promise.resolve(maker.bindModelGroupSession(buildBindPayload(result.route))).catch(() => undefined);
  }
  if (note) void maker.writeModelGroupRouteNote({ sessionId, note }).catch(() => undefined);
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, BIND_AWAIT_BUDGET_MS);
    void bindTask.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
