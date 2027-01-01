import { randomUUID } from 'node:crypto';

import type { AppModelsRequest } from '@cindy/mcps';
import type { ProviderView } from '@cindy/model-providers';

import {
  DEFAULT_MODEL_GROUP_EFFORT,
  MODEL_GROUP_HIDDEN_AUTO_LIMIT,
  MODEL_GROUP_LIMITS,
  modelGroupAgentDeviceId,
  modelGroupAutoSwitchOn,
  modelGroupCandidateKey,
  modelGroupRouteEffort,
  modelGroupSourceKey,
  replaceModelGroupSources,
  normalizeModelGroupsConfig,
  sanitizeModelGroupNote,
  type ModelGroupAgentKind,
  type ModelGroupCandidate,
  type ModelGroupException,
  type ModelGroupRoute,
  type ModelGroupSource,
  type ModelGroupSourceRoute,
  type ModelGroupsConfig,
} from '../../shared/modelGroups.js';
import { isPluginEngineSelectable, pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId, type PluginEngineView } from '../../shared/pluginEngines.js';
import { isPluginEngineModelRouteAvailable, isPluginModelPickerRouteAvailable } from '../cindy-brain/ghostModelPicker.js';
import type { PluginModelTarget } from '../maker-ipc/pluginEnginesIpc.js';
import { buildAiModelGroupDiscovery, localPluginModelTargets } from '../model-groups/aiDiscovery.js';
import { MODEL_GROUPS_KEPT_FIELDS, readModelGroupsConfig, readStoredModelGroupsConfig, writeModelGroupsConfig } from '../model-groups/store.js';

type Change = Extract<AppModelsRequest, { operation: 'customRoutes' }>['change'];
type CreateChange = Extract<Change, { action: 'create' }>;
type CandidateInput = NonNullable<CreateChange['candidates']>[number];
type ExceptionInput = NonNullable<CreateChange['exceptions']>[number];
type MemberInput = NonNullable<Extract<Change, { action: 'createMerged' }>['sources']>[number];

export interface CustomRouteSources {
  refresh?(): Promise<void>;
  pluginEngines?(
    selection?: 'all' | readonly PluginModelTarget[],
  ): readonly PluginEngineView[] | Promise<readonly PluginEngineView[]>;
}

function candidatePluginTarget(
  candidate: Pick<ModelGroupCandidate, 'agentKind' | 'agentDeviceId' | 'providerId' | 'model'>,
): PluginModelTarget | null {
  if (candidate.agentKind !== 'acp' || candidate.agentDeviceId) return null;
  if (pluginEngineHostProviderIdFromProviderId(candidate.providerId)) return null;
  return { providerId: candidate.providerId, model: candidate.model, requireEfforts: false };
}

export function customRoutePluginEngineSelection(
  change: Change,
  config: ModelGroupsConfig = readModelGroupsConfig(),
): 'all' | PluginModelTarget[] | false {
  if (change.action === 'delete' || change.action === 'deleteMerged') return false;
  if (change.action === 'list') return localPluginModelTargets(config);
  if (change.action === 'get') {
    const route = userRoutesOf(config).find((item) => item.id === change.routeId);
    if (!route) return [];
    const targets = new Map<string, PluginModelTarget>();
    for (const candidate of route.candidates) {
      if (candidate.merged) continue;
      const target = candidatePluginTarget(candidate);
      if (target) targets.set(`${target.providerId}\u0000${target.model}`, target);
    }
    return [...targets.values()];
  }
  if (change.action === 'setNote') {
    const target = userRoutesOf(config).find((route) => route.id === change.routeId);
    return target ? localPluginModelTargets(config, [target]) : [];
  }
  if (change.action === 'create' || change.action === 'update') {
    if (change.action === 'update' && change.candidates === undefined) {
      const current = userRoutesOf(config).find((route) => route.id === change.routeId);
      if (!current) return [];
      const targets = new Map<string, PluginModelTarget>();
      for (const candidate of current.candidates) {
        if (candidate.merged) continue;
        const target = candidatePluginTarget(candidate);
        if (target) targets.set(`${target.providerId}\u0000${target.model}`, target);
      }
      for (const target of localPluginModelTargets(config, [current])) {
        targets.set(`${target.providerId}\u0000${target.model}`, target);
      }
      return [...targets.values()];
    }
    const targets = new Map<string, PluginModelTarget>();
    for (const item of change.candidates ?? []) {
      if ('mergedRouteId' in item || 'mergedSource' in item) {
        const child = 'mergedRouteId' in item
          ? config.routes.find((route) => route.id === item.mergedRouteId && !!route.parent)
          : config.routes.find((route) => route.parent?.id === item.mergedSource.routeId && (route.parent.model ?? route.id) === item.mergedSource.model);
        if (child) {
          for (const target of localPluginModelTargets(config, [child])) {
            targets.set(`${target.providerId}\u0000${target.model}`, target);
          }
        }
        continue;
      }
      if (item.agent !== 'acp' || item.agentDeviceId) continue;
      if (pluginEngineHostProviderIdFromProviderId(item.providerId)) continue;
      targets.set(`${item.providerId}\u0000${item.model}`, {
        providerId: item.providerId,
        model: item.model,
        requireEfforts: false,
      });
    }
    return [...targets.values()];
  }
  const existing = change.action === 'updateMerged'
    ? new Set(((config.sourceRoutes ?? []).find((route) => route.id === change.routeId)?.sources ?? []).map(modelGroupSourceKey))
    : new Set<string>();
  const needsPluginMemberCheck = (change.sources ?? []).some((item) => {
    if (item.agentDeviceId || item.accountId) return false;
    if (!pluginEngineKeyFromProviderId(item.providerId) || pluginEngineHostProviderIdFromProviderId(item.providerId)) return false;
    return !existing.has(modelGroupSourceKey({ providerId: item.providerId }));
  });
  return needsPluginMemberCheck ? 'all' : [];
}

export interface CustomRouteContext {
  providers: readonly ProviderView[];
  pluginEngines: readonly PluginEngineView[] | null;
  broadcastChanged?(): void;
}

class RouteEditError extends Error {
  constructor(readonly errorCode: string, message: string) {
    super(message);
  }
}

const LOCAL_AGENTS = ['claude-code', 'codex', 'pi'] as const;
const KIND_OF_AGENT: Record<'claude-code' | 'codex' | 'pi' | 'acp', ModelGroupAgentKind> = { 'claude-code': 'cc', codex: 'codex', pi: 'pi', acp: 'acp' };
const AGENT_OF_KIND: Record<ModelGroupAgentKind, string> = { cc: 'claude-code', codex: 'codex', pi: 'pi', acp: 'acp' };

const userRoutesOf = (config: ModelGroupsConfig) => config.routes.filter((route) => !route.parent);
const userSourceRoutesOf = (config: ModelGroupsConfig) => (config.sourceRoutes ?? []).filter((route) => !route.auto);

function save(next: ModelGroupsConfig, ctx: CustomRouteContext): ModelGroupsConfig {
  const keep = MODEL_GROUPS_KEPT_FIELDS.filter((key) => !Object.hasOwn(next, key));
  const saved = writeModelGroupsConfig(normalizeModelGroupsConfig(next), keep);
  ctx.broadcastChanged?.();
  return saved;
}

function routeNotFound(routeId: string): RouteEditError {
  return new RouteEditError('ROUTE_NOT_FOUND', `找不到路由 "${routeId}"。请先用 action="list" 查看现有路由。`);
}

function localCandidateSelectable(candidate: Pick<ModelGroupCandidate, 'agentKind' | 'providerId' | 'model'>, ctx: CustomRouteContext): boolean | undefined {
  if (candidate.agentKind === 'acp') {
    if (!ctx.pluginEngines) return undefined;
    return isPluginEngineModelRouteAvailable({ agentKind: 'acp', providerId: candidate.providerId, model: candidate.model, effort: '', fastMode: false }, ctx.pluginEngines, ctx.providers);
  }
  const view = ctx.providers.find((provider) => provider.id === candidate.providerId);
  if (!view || view.removed || view.subscriptionPoolAlias) return false;
  return isPluginModelPickerRouteAvailable(
    { agentKind: candidate.agentKind, providerId: candidate.providerId, model: candidate.model, effort: '', fastMode: false },
    ctx.providers as ProviderView[],
    LOCAL_AGENTS,
  );
}

function candidateKnobs(item: CandidateInput): Partial<ModelGroupCandidate> {
  return {
    ...(item.off ? { off: true } : {}),
    ...(item.weight !== undefined && item.weight !== 1 ? { weight: item.weight } : {}),
    ...(item.tier ? { tier: item.tier } : {}),
    ...(item.effort ? { effort: item.effort } : {}),
  };
}

function mergedIdentity(child: ModelGroupRoute | undefined, label: string): ModelGroupCandidate {
  if (!child?.parent) throw new RouteEditError('MERGED_ROUTE_NOT_FOUND', `${label}引用的合并供应商路由不存在；请用 list_available_models 或 get 重新查看。`);
  const member = child.candidates.find((item) => !item.off) ?? child.candidates[0];
  if (!member) throw new RouteEditError('MERGED_ROUTE_EMPTY', `${label}引用的合并供应商在这个模型上没有成员。`);
  return {
    agentKind: member.agentKind,
    providerId: member.providerId,
    model: member.model,
    ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
    merged: { id: child.parent.id, model: child.parent.model ?? child.id },
  };
}

function resolveCandidate(item: CandidateInput, index: number, existing: readonly ModelGroupCandidate[], config: ModelGroupsConfig, ctx: CustomRouteContext): ModelGroupCandidate {
  const label = `第 ${index + 1} 个来源`;
  const strip = (candidate: ModelGroupCandidate): ModelGroupCandidate => {
    const { off: _off, weight: _weight, tier: _tier, effort: _effort, via: _via, ...identity } = candidate;
    void _off; void _weight; void _tier; void _effort; void _via;
    return identity;
  };
  if ('mergedRouteId' in item || 'mergedSource' in item) {
    const ref = 'mergedRouteId' in item
      ? (() => {
          const child = config.routes.find((route) => route.id === item.mergedRouteId && !!route.parent);
          return child?.parent ? { id: child.parent.id, model: child.parent.model ?? child.id, child } : null;
        })()
      : { id: item.mergedSource.routeId, model: item.mergedSource.model, child: undefined };
    if (ref) {
      const same = existing.find((candidate) => candidate.merged?.id === ref.id && candidate.merged.model === ref.model);
      if (same) return strip(same);
      const child = ref.child ?? config.routes.find((route) => route.parent?.id === ref.id && (route.parent.model ?? route.id) === ref.model);
      return mergedIdentity(child, label);
    }
    return mergedIdentity(undefined, label);
  }
  const agentKind = KIND_OF_AGENT[item.agent];
  if (agentKind === 'acp' && !pluginEngineKeyFromProviderId(item.providerId)) {
    throw new RouteEditError('INVALID_SOURCE', `${label}：插件引擎的 providerId 应为 list_available_models.plugin_engines[].provider_id。`);
  }
  let agentDeviceId: string | undefined;
  if (item.agentDeviceId !== undefined) {
    agentDeviceId = modelGroupAgentDeviceId(item.agentDeviceId) ?? undefined;
    if (!agentDeviceId) throw new RouteEditError('INVALID_SOURCE', `${label}：运行位置无效。`);
    if (item.accountId) throw new RouteEditError('INVALID_SOURCE', `${label}：其他电脑或分享来的来源不能指定账号。`);
  }
  const identity: ModelGroupCandidate = {
    agentKind, providerId: item.providerId, model: item.model,
    ...(agentDeviceId ? { agentDeviceId } : {}),
    ...(item.accountId ? { accountId: item.accountId } : {}),
  };
  const key = modelGroupCandidateKey(identity);
  const kept = existing.find((candidate) => !candidate.merged && modelGroupCandidateKey(candidate) === key);
  if (kept) return { ...identity, ...(kept.allowCredits ? { allowCredits: true as const } : {}) };
  if (item.accountId) {
    throw new RouteEditError('ACCOUNT_NOT_SUPPORTED', `${label}：设置页添加来源时不指定账号槽位；新加入的来源请省略 accountId。`);
  }
  if (agentDeviceId) {
    if (agentKind === 'acp' && pluginEngineHostProviderIdFromProviderId(item.providerId)) {
      throw new RouteEditError('MODEL_NOT_AVAILABLE', `${label}：使用本机供应商的插件引擎只能在本机运行。`);
    }
    return identity;
  }
  const selectable = localCandidateSelectable(identity, ctx);
  if (selectable === undefined) {
    throw new RouteEditError('PLUGIN_ENGINES_UNAVAILABLE', `${label}：暂时读不到本机插件引擎目录，无法核实这个来源。`);
  }
  if (!selectable) {
    throw new RouteEditError('MODEL_NOT_AVAILABLE',
      `${label}（${item.agent} · ${item.providerId} · ${item.model}）不是本机此刻可选的型号；请先用 list_available_models 查看可用的供应商与型号。`);
  }
  return identity;
}

function resolveCandidates(inputs: readonly CandidateInput[], existing: readonly ModelGroupCandidate[], config: ModelGroupsConfig, ctx: CustomRouteContext): ModelGroupCandidate[] {
  if (inputs.length > MODEL_GROUP_LIMITS.candidates) {
    throw new RouteEditError('SOURCE_LIMIT_REACHED', `一条路由最多 ${MODEL_GROUP_LIMITS.candidates} 个来源。`);
  }
  const seen = new Set<string>();
  return inputs.map((item, index) => {
    const candidate = { ...resolveCandidate(item, index, existing, config, ctx), ...candidateKnobs(item) };
    const key = modelGroupCandidateKey(candidate);
    if (seen.has(key)) throw new RouteEditError('DUPLICATE_SOURCE', `第 ${index + 1} 个来源与前面的来源重复。`);
    seen.add(key);
    return candidate;
  });
}

function resolveExceptions(inputs: readonly ExceptionInput[], selfId: string, modelRouteIds: ReadonlySet<string>): ModelGroupException[] {
  if (inputs.length > MODEL_GROUP_LIMITS.exceptions) {
    throw new RouteEditError('EXCEPTION_LIMIT_REACHED', `一条路由最多 ${MODEL_GROUP_LIMITS.exceptions} 条例外。`);
  }
  let image = false;
  return inputs.map((item, index): ModelGroupException => {
    const label = `第 ${index + 1} 条例外`;
    if (item.type === 'image') {
      if (image) throw new RouteEditError('DUPLICATE_EXCEPTION', `${label}：带图片的例外只能有一条。`);
      image = true;
      return { when: { type: 'image' }, use: 'vision' };
    }
    if (item.from === item.to) throw new RouteEditError('INVALID_EXCEPTION', `${label}：开始与结束时间不能相同。`);
    if (item.routeId === selfId || !modelRouteIds.has(item.routeId)) {
      throw new RouteEditError('EXCEPTION_TARGET_INVALID', `${label}：时段只能改走另一条已有的自定义路由。`);
    }
    const days = [...new Set(item.days ?? [])].sort((a, b) => a - b);
    return {
      when: { type: 'hours', from: item.from, to: item.to, ...(days.length > 0 && days.length < 7 ? { days } : {}) },
      use: { type: 'route', routeId: item.routeId },
    };
  });
}

const modelRouteIdsOf = (config: ModelGroupsConfig) => new Set(userRoutesOf(config).map((route) => route.id));

function redirectsTo(config: ModelGroupsConfig, id: string): number {
  const lists: (ModelGroupException[] | undefined)[] = [
    ...userRoutesOf(config).filter((route) => route.id !== id).map((route) => route.exceptions),
    ...userSourceRoutesOf(config).map((route) => route.exceptions),
    ...Object.values(config.autoExceptions ?? {}),
  ];
  return lists.flatMap((list) => list ?? []).filter((item) => item.use !== 'vision' && item.use.routeId === id).length;
}

function exceptionView(item: ModelGroupException) {
  if (item.when.type === 'image' || item.use === 'vision') return { type: 'image' as const };
  return { type: 'hours' as const, from: item.when.from, to: item.when.to, ...(item.when.days ? { days: item.when.days } : {}), routeId: item.use.routeId };
}

function customRouteDetail(route: ModelGroupRoute, config: ModelGroupsConfig, ctx: CustomRouteContext) {
  return {
    kind: 'custom' as const,
    id: route.id,
    name: route.name,
    ...(route.note ? { note: route.note } : {}),
    strategy: route.strategy,
    effort: modelGroupRouteEffort(route) ?? DEFAULT_MODEL_GROUP_EFFORT,
    autoSwitch: modelGroupAutoSwitchOn(route),
    candidates: route.candidates.map((candidate) => {
      const knobs = {
        ...(candidate.off ? { off: true } : {}),
        ...(candidate.weight !== undefined ? { weight: candidate.weight } : {}),
        ...(candidate.tier ? { tier: candidate.tier } : {}),
        ...(candidate.effort ? { effort: candidate.effort } : {}),
      };
      if (candidate.merged) {
        const merged = candidate.merged;
        const child = config.routes.find((item) => item.parent?.id === merged.id && (item.parent.model ?? item.id) === merged.model);
        return {
          mergedSource: { routeId: merged.id, model: merged.model },
          ...(child ? { mergedRouteId: child.id, name: child.name } : { available: false }),
          ...knobs,
        };
      }
      const available = candidate.agentDeviceId ? undefined : localCandidateSelectable(candidate, ctx);
      return {
        agent: AGENT_OF_KIND[candidate.agentKind],
        providerId: candidate.providerId,
        model: candidate.model,
        ...(candidate.agentDeviceId ? { agentDeviceId: candidate.agentDeviceId } : {}),
        ...(candidate.accountId ? { accountId: candidate.accountId } : {}),
        ...knobs,
        ...(candidate.allowCredits ? { allowCredits: true } : {}),
        ...(available === false ? { available: false } : {}),
      };
    }),
    exceptions: (route.exceptions ?? []).map(exceptionView),
  };
}

function memberView(source: ModelGroupSource) {
  return {
    providerId: source.providerId,
    ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}),
    ...(source.accountId ? { accountId: source.accountId } : {}),
    ...(source.off ? { off: true } : {}),
    ...(source.weight !== undefined ? { weight: source.weight } : {}),
    ...(source.tier ? { tier: source.tier } : {}),
    ...(source.sameModelsOnly ? { sameModelsOnly: true } : {}),
  };
}

function mergedRouteDetail(route: ModelGroupSourceRoute, config: ModelGroupsConfig) {
  return {
    kind: 'merged' as const,
    id: route.id,
    name: route.name,
    auto: route.auto === true,
    ...(route.customName ? { customName: true } : {}),
    ...(route.hidden ? { hidden: true } : {}),
    strategy: route.strategy,
    autoSwitch: modelGroupAutoSwitchOn(route),
    sources: route.sources.map(memberView),
    exceptions: (route.exceptions ?? []).map(exceptionView),
    models: config.routes
      .filter((item) => item.parent?.id === route.id)
      .map((item) => ({ mergedRouteId: item.id, name: item.name, sources: item.candidates.filter((candidate) => !candidate.off).length,
        ...(item.hidden ? { hidden: true } : {}) })),
  };
}

function mergedRouteSummary(route: ModelGroupSourceRoute, config: ModelGroupsConfig) {
  return {
    id: route.id,
    name: route.name,
    auto: route.auto === true,
    ...(route.customName ? { customName: true } : {}),
    ...(route.hidden ? { hidden: true } : {}),
    strategy: route.strategy,
    autoSwitch: modelGroupAutoSwitchOn(route),
    sources: route.sources.filter((source) => !source.off).length,
    models: config.routes.filter((item) => item.parent?.id === route.id && !item.hidden).length,
  };
}

function customRouteSummary(saved: ModelGroupsConfig, id: string, ctx: CustomRouteContext) {
  return buildAiModelGroupDiscovery(saved, { providers: ctx.providers, ...(ctx.pluginEngines ? { pluginEngines: ctx.pluginEngines } : {}) })
    .customRoutes.find((item) => item.id === id) ?? null;
}

const memberKnobs = (item: MemberInput): Partial<ModelGroupSource> => ({
  ...(item.off ? { off: true } : {}),
  ...(item.weight !== undefined && item.weight !== 1 ? { weight: item.weight } : {}),
  ...(item.tier ? { tier: item.tier } : {}),
});

function stripMember(source: ModelGroupSource): ModelGroupSource {
  const { off: _off, weight: _weight, tier: _tier, ...rest } = source;
  void _off; void _weight; void _tier;
  return rest;
}

function assertAddableMember(item: MemberInput, label: string, ctx: CustomRouteContext): void {
  if (item.agentDeviceId) {
    if (!modelGroupAgentDeviceId(item.agentDeviceId)) throw new RouteEditError('INVALID_SOURCE', `${label}：运行位置无效。`);
    if (item.accountId) throw new RouteEditError('INVALID_SOURCE', `${label}：其他电脑或分享来的来源不能指定账号。`);
    return;
  }
  if (item.accountId) {
    throw new RouteEditError('MEMBER_NEEDS_SETTINGS', `${label}：按账号加入的成员请在设置页「智能路由」里添加。`);
  }
  if (pluginEngineKeyFromProviderId(item.providerId)) {
    if (!ctx.pluginEngines) throw new RouteEditError('PLUGIN_ENGINES_UNAVAILABLE', `${label}：暂时读不到本机插件引擎目录，无法核实这个来源。`);
    const engine = ctx.pluginEngines.find((view) => view.providerId === item.providerId);
    if (!engine || engine.suspended || !isPluginEngineSelectable(engine) || (engine.models.length === 0 && engine.defaultModelAllowed === false)) {
      throw new RouteEditError('SOURCE_NOT_AVAILABLE', `${label}（${item.providerId}）不是本机此刻可用的插件引擎。`);
    }
    if (engine.accounts?.methods.length) {
      throw new RouteEditError('MEMBER_NEEDS_SETTINGS', `${label}：这个插件引擎按账号加入，请在设置页「智能路由」里添加。`);
    }
    return;
  }
  const view = ctx.providers.find((provider) => provider.id === item.providerId);
  if (!view || !view.connected || view.suspended || view.removed || view.subscriptionPoolAlias) {
    throw new RouteEditError('SOURCE_NOT_AVAILABLE', `${label}（${item.providerId}）不是本机此刻已连接的供应商；请先用 list_model_providers 查看。`);
  }
  if (view.subscriptionAccountPool || view.subscriptionPool || (view.subscriptionAccountKeys?.length ?? 0) >= 2) {
    throw new RouteEditError('MEMBER_NEEDS_SETTINGS', `${label}：这个供应商有多个账号，需按账号加入，请在设置页「智能路由」里添加。`);
  }
}

function resolveMembers(inputs: readonly MemberInput[], current: readonly ModelGroupSource[], auto: boolean, ctx: CustomRouteContext): ModelGroupSource[] {
  if (inputs.length > MODEL_GROUP_LIMITS.candidates) {
    throw new RouteEditError('SOURCE_LIMIT_REACHED', `一条路由最多 ${MODEL_GROUP_LIMITS.candidates} 个成员。`);
  }
  const seen = new Set<string>();
  const next = inputs.map((item, index) => {
    const label = `第 ${index + 1} 个成员`;
    const identity = { providerId: item.providerId, ...(item.agentDeviceId ? { agentDeviceId: item.agentDeviceId } : {}), ...(item.accountId ? { accountId: item.accountId } : {}) };
    const key = modelGroupSourceKey(identity);
    if (seen.has(key)) throw new RouteEditError('DUPLICATE_SOURCE', `${label}与前面的成员重复。`);
    seen.add(key);
    const existing = current.find((source) => modelGroupSourceKey(source) === key);
    if (existing) return { ...stripMember(existing), ...memberKnobs(item) };
    if (auto) throw new RouteEditError('MEMBERS_FIXED', `${label}不在这条自动合成的路由里；自动合成的路由成员跟着连接增减，只能调整顺序、开关、权重与档位。`);
    assertAddableMember(item, label, ctx);
    return { ...identity, ...memberKnobs(item) };
  });
  if (auto && next.length !== current.length) {
    throw new RouteEditError('MEMBERS_FIXED', '自动合成的路由不能增删成员：sources 须列出 get 返回的全部成员（可调整顺序、off、weight、tier）。');
  }
  return next;
}

export function manageCustomRoutes(change: Change, ctx: CustomRouteContext): Record<string, unknown> {
  try {
    return run(change, ctx);
  } catch (error) {
    if (error instanceof RouteEditError) return { ok: false, errorCode: error.errorCode, message: error.message };
    throw error;
  }
}

function run(change: Change, ctx: CustomRouteContext): Record<string, unknown> {
  const config = readModelGroupsConfig();
  const persisted = readStoredModelGroupsConfig();
  if (change.action === 'list') {
    const discovery = buildAiModelGroupDiscovery(config, { providers: ctx.providers, ...(ctx.pluginEngines ? { pluginEngines: ctx.pluginEngines } : {}) });
    const mergedRoutes = (config.sourceRoutes ?? []).map((route) => mergedRouteSummary(route, config));
    return { scope: 'local', routes: discovery.customRoutes, ...(mergedRoutes.length > 0 ? { mergedRoutes } : {}) };
  }
  if (change.action === 'get') {
    const route = userRoutesOf(config).find((item) => item.id === change.routeId);
    if (route) return { scope: 'local', route: customRouteDetail(route, config, ctx) };
    const merged = (config.sourceRoutes ?? []).find((item) => item.id === change.routeId);
    if (merged) return { scope: 'local', route: mergedRouteDetail(merged, config) };
    throw routeNotFound(change.routeId);
  }
  if (change.action === 'setNote') {
    const target = userRoutesOf(config).find((route) => route.id === change.routeId);
    if (!target) throw new RouteEditError('ROUTE_NOT_FOUND', `找不到自定义路由 "${change.routeId}"。请先用 action="list" 查看现有自定义路由。`);
    const nextNote = sanitizeModelGroupNote(change.note);
    const updatedRoutes = userRoutesOf(config).map((route) => {
      if (route.id !== change.routeId) return route;
      const { note: _previous, ...rest } = route;
      void _previous;
      return nextNote ? { ...rest, note: nextNote } : rest;
    });
    const saved = writeModelGroupsConfig({ ...config, routes: updatedRoutes }, MODEL_GROUPS_KEPT_FIELDS);
    ctx.broadcastChanged?.();
    return { scope: 'local', updated: true, route: customRouteSummary(saved, change.routeId, ctx) };
  }
  if (change.action === 'create') {
    if (userRoutesOf(config).length >= MODEL_GROUP_LIMITS.routes) {
      throw new RouteEditError('ROUTE_LIMIT_REACHED', `最多 ${MODEL_GROUP_LIMITS.routes} 条自定义路由。`);
    }
    const id = randomUUID();
    const note = sanitizeModelGroupNote(change.note);
    const route: ModelGroupRoute = {
      id,
      name: change.name,
      ...(note ? { note } : {}),
      strategy: change.strategy ?? 'expiring',
      effort: change.effort ?? DEFAULT_MODEL_GROUP_EFFORT,
      candidates: resolveCandidates(change.candidates ?? [], [], config, ctx),
      ...(change.exceptions?.length ? { exceptions: resolveExceptions(change.exceptions, id, modelRouteIdsOf(config)) } : {}),
      ...(change.autoSwitch === false ? { autoSwitch: false as const } : {}),
    };
    const saved = save({ ...persisted, routes: [...persisted.routes, route] }, ctx);
    const stored = userRoutesOf(saved).find((item) => item.id === id);
    return { scope: 'local', created: true, route: customRouteSummary(saved, id, ctx), ...(stored ? { detail: customRouteDetail(stored, saved, ctx) } : {}) };
  }
  if (change.action === 'update') {
    const current = userRoutesOf(config).find((route) => route.id === change.routeId);
    if (!current) throw routeNotFound(change.routeId);
    const { routeId: _id, action: _action, ...patch } = change;
    void _id; void _action;
    if (Object.values(patch).every((value) => value === undefined)) {
      throw new RouteEditError('NOTHING_TO_UPDATE', '没有要修改的字段。');
    }
    let next: ModelGroupRoute = { ...current };
    if (change.name !== undefined) next.name = change.name;
    if (change.note !== undefined) {
      const { note: _previous, ...rest } = next;
      void _previous;
      const note = sanitizeModelGroupNote(change.note);
      next = note ? { ...rest, note } : rest;
    }
    if (change.strategy !== undefined) next.strategy = change.strategy;
    if (change.effort !== undefined) next.effort = change.effort;
    if (change.autoSwitch !== undefined) {
      const { autoSwitch: _was, ...rest } = next;
      void _was;
      next = change.autoSwitch ? rest : { ...rest, autoSwitch: false };
    }
    if (change.candidates !== undefined) next.candidates = resolveCandidates(change.candidates, current.candidates, config, ctx);
    if (change.exceptions !== undefined) {
      const { exceptions: _was, ...rest } = next;
      void _was;
      const exceptions = resolveExceptions(change.exceptions, current.id, modelRouteIdsOf(config));
      next = exceptions.length > 0 ? { ...rest, exceptions } : rest;
    }
    const saved = save({ ...persisted, routes: persisted.routes.map((route) => (route.id === current.id ? next : route)) }, ctx);
    const stored = userRoutesOf(saved).find((item) => item.id === current.id);
    return { scope: 'local', updated: true, route: customRouteSummary(saved, current.id, ctx), ...(stored ? { detail: customRouteDetail(stored, saved, ctx) } : {}) };
  }
  if (change.action === 'delete') {
    const current = userRoutesOf(config).find((route) => route.id === change.routeId);
    if (!current) throw routeNotFound(change.routeId);
    const removedTimeExceptions = redirectsTo(config, current.id);
    save({ ...persisted, routes: persisted.routes.filter((route) => route.id !== current.id) }, ctx);
    return {
      scope: 'local', deleted: true, routeId: current.id, name: current.name, removedTimeExceptions,
      message: '已删除这条路由，别的路由里改走它的时段例外一并删除。已经开始的任务不受影响，继续用当前模型，不再按这条路由自动换来源；仍选着它的新任务默认、自动化或伙伴会沿用各自保存的具体模型。',
    };
  }
  if (change.action === 'createMerged') {
    if (userSourceRoutesOf(config).length >= MODEL_GROUP_LIMITS.routes * 2) {
      throw new RouteEditError('ROUTE_LIMIT_REACHED', `最多 ${MODEL_GROUP_LIMITS.routes * 2} 条自建的合并供应商路由。`);
    }
    const id = randomUUID();
    const route: ModelGroupSourceRoute = {
      id,
      name: change.name,
      strategy: change.strategy ?? 'expiring',
      sources: resolveMembers(change.sources ?? [], [], false, ctx),
      ...(change.autoSwitch === false ? { autoSwitch: false as const } : {}),
      ...(change.exceptions?.length ? { exceptions: resolveExceptions(change.exceptions, id, modelRouteIdsOf(config)) } : {}),
    };
    const saved = save({ ...persisted, sourceRoutes: [...userSourceRoutesOf(persisted), route] }, ctx);
    const stored = (saved.sourceRoutes ?? []).find((item) => item.id === id);
    return { scope: 'local', created: true, route: stored ? mergedRouteDetail(stored, saved) : null };
  }
  if (change.action === 'updateMerged') {
    const current = (config.sourceRoutes ?? []).find((route) => route.id === change.routeId);
    if (!current) throw routeNotFound(change.routeId);
    const { routeId: _id, action: _action, ...patch } = change;
    void _id; void _action;
    if (Object.values(patch).every((value) => value === undefined)) {
      throw new RouteEditError('NOTHING_TO_UPDATE', '没有要修改的字段。');
    }
    const exceptions = change.exceptions !== undefined ? resolveExceptions(change.exceptions, current.id, modelRouteIdsOf(config)) : undefined;
    let next: ModelGroupsConfig;
    if (current.auto) {
      const stillHidden = change.hidden ?? current.hidden === true;
      if (stillHidden && (change.strategy !== undefined || change.autoSwitch !== undefined || change.sources !== undefined || change.exceptions !== undefined)) {
        throw new RouteEditError('ROUTE_HIDDEN', '这条自动合成的路由已隐藏；要修改选法、成员或例外，请同时传 hidden=false 重新显示。');
      }
      next = { ...persisted };
      if (change.name !== undefined) {
        const rest = Object.fromEntries(Object.entries(config.autoName ?? {}).filter(([id]) => id !== current.id));
        if (change.name !== null && Object.keys(rest).length >= MODEL_GROUP_HIDDEN_AUTO_LIMIT) {
          throw new RouteEditError('LIMIT_REACHED', `最多给 ${MODEL_GROUP_HIDDEN_AUTO_LIMIT} 条自动合成的路由改名。`);
        }
        next.autoName = change.name === null ? rest : { ...rest, [current.id]: change.name };
      }
      if (change.hidden !== undefined) {
        const rest = (config.hiddenAuto ?? []).filter((id) => id !== current.id);
        if (change.hidden && rest.length >= MODEL_GROUP_HIDDEN_AUTO_LIMIT) {
          throw new RouteEditError('LIMIT_REACHED', `最多隐藏 ${MODEL_GROUP_HIDDEN_AUTO_LIMIT} 条自动合成的路由。`);
        }
        next.hiddenAuto = change.hidden ? [...rest, current.id] : rest;
      }
      if (change.strategy !== undefined) next.autoStrategy = { ...(config.autoStrategy ?? {}), [current.id]: change.strategy };
      if (change.autoSwitch !== undefined) {
        const rest = (config.autoSwitchOff ?? []).filter((id) => id !== current.id);
        next.autoSwitchOff = change.autoSwitch ? rest : [...rest, current.id];
      }
      if (exceptions) next.autoExceptions = { ...(config.autoExceptions ?? {}), [current.id]: exceptions };
      if (change.sources !== undefined) {
        const members = resolveMembers(change.sources, current.sources, true, ctx);
        const shown = new Set(members.map(modelGroupSourceKey));
        const away = (config.autoSources?.[current.id] ?? []).filter((item) => !shown.has(modelGroupSourceKey(item)));
        next.autoSources = { ...(config.autoSources ?? {}), [current.id]: [...members, ...away] };
      }
    } else {
      if (change.hidden !== undefined) throw new RouteEditError('NOT_EDITABLE', '只有自动合成的路由可以隐藏；自建的合并路由不需要时请用 deleteMerged 删除。');
      if (change.name === null) throw new RouteEditError('INVALID_INPUT', '自建的合并路由必须保留名称。');
      let route: ModelGroupSourceRoute = { ...(persisted.sourceRoutes ?? []).find((item) => item.id === current.id) ?? current };
      if (change.name !== undefined) route.name = change.name;
      if (change.strategy !== undefined) route.strategy = change.strategy;
      if (change.autoSwitch !== undefined) {
        const { autoSwitch: _was, ...rest } = route;
        void _was;
        route = change.autoSwitch ? rest : { ...rest, autoSwitch: false };
      }
      if (change.sources !== undefined) {
        route = replaceModelGroupSources(route, resolveMembers(change.sources, current.sources, false, ctx));
      }
      if (exceptions) {
        const { exceptions: _was, ...rest } = route;
        void _was;
        route = exceptions.length > 0 ? { ...rest, exceptions } : rest;
      }
      next = { ...persisted, sourceRoutes: (persisted.sourceRoutes ?? []).map((item) => (item.id === current.id ? route : item)) };
    }
    const saved = save(next, ctx);
    const stored = (saved.sourceRoutes ?? []).find((item) => item.id === current.id);
    return { scope: 'local', updated: true, route: stored ? mergedRouteDetail(stored, saved) : null };
  }
  const current = (config.sourceRoutes ?? []).find((route) => route.id === change.routeId);
  if (!current) throw routeNotFound(change.routeId);
  if (current.auto) throw new RouteEditError('NOT_EDITABLE', '自动合成的合并路由不能删除，只能用 updateMerged 的 hidden=true 隐藏。');
  const referencedBy = userRoutesOf(config).filter((route) => route.candidates.some((candidate) => candidate.merged?.id === current.id)).map((route) => route.id);
  save({ ...persisted, sourceRoutes: (persisted.sourceRoutes ?? []).filter((route) => route.id !== current.id) }, ctx);
  return {
    scope: 'local', deleted: true, routeId: current.id, name: current.name,
    ...(referencedBy.length > 0 ? { referencedByCustomRoutes: referencedBy } : {}),
    message: referencedBy.length > 0
      ? '已删除。已经开始的任务不受影响。引用它的自定义路由里那一行保留但不再可用，可用 update 移除。'
      : '已删除。已经开始的任务不受影响。',
  };
}
