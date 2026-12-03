/**
 * 供应商路由在选模型面板里的样子(2026-11-30 用户裁决，取代 2026-11-24「成员不再各占一格」)：合并后的路由收进
 * 「智能路由」那一格，在那里用二级菜单和用户自己排的路由并列；它合并的那几个成员照常各占一格——在某个成员那一格里选，
 * 就是只用这一家，在「智能路由」里选，才是交给路由在几个来源里挑。
 *
 * 做法：按主进程已经展开好的路由(每个模型一条，带 parent)拼出一个只在面板里用的供应商条目(`sroute:` 开头)，模型行与
 * 普通行完全一样(思考深度、Fast、收藏照常能用)；选中其中一行时，草稿里记的仍是一个真实成员的模型(显示名、思考深度、
 * Fast 都按它来)，另外记下那条展开的路由——开任务时由路由按选法决定这次到底用哪个成员。面板外的代码看不到这个拼出来的条目。
 */
import { scrubProviderShareLabel } from '@cindy/device-link';
import type { AgentKind, CatalogModel, ProviderView } from '@cindy/model-providers';
import { CONNECTION_BRANDS, CONNECTION_BRAND_OPTIONS, resolveProviderLogoKind } from '@cindy/model-providers/branding';

import { isPluginEngineSelectable, type PluginEngineChoice } from '@/lib/pluginEngineSelection';
import {
  MODEL_GROUP_AUTO_PREFIX,
  isMergedRouteSource,
  modelGroupSourceKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSelection,
  type ModelGroupSourceRoute,
} from '../../../shared/modelGroups';
import { PLUGIN_ENGINE_DEFAULT_MODEL, pluginEngineKeyFromProviderId, type PluginEngineModel } from '../../../shared/pluginEngines';

export const SOURCE_ROUTE_PROVIDER_PREFIX = 'sroute:';

/** 面板里这一格是不是合并了整个供应商的路由(不是一个真实的供应商)。 */
export function isSourceRouteProviderId(providerId: string | null | undefined): boolean {
  return !!providerId && providerId.startsWith(SOURCE_ROUTE_PROVIDER_PREFIX);
}

export interface SourceRouteHit {
  /** 这个模型对应的那条展开的路由：选中后记到草稿的 modelGroup。 */
  route: ModelGroupRoute;
  /** 草稿里记的那个真实成员的模型。 */
  candidate: ModelGroupCandidate;
}

export interface SourceRouteProviders {
  providers: ProviderView[];
  /** 面板里选中了拼出来的供应商的一行：对应哪条路由、记哪个真实成员。不是这种行返回 null。 */
  hit(providerId: string | null | undefined, modelId: string): SourceRouteHit | null;
  /**
   * 合并条目中某一行的可见性：按其背后真实成员在各自位置的可见性覆盖判定，任一成员可见即显示。
   * 不是合并条目或找不到对应路由时返回 null，由调用方按普通供应商规则判定。
   */
  isModelVisible(
    providerId: string,
    modelId: string,
    agent: AgentKind,
    checkMember: (member: SourceRouteMemberModel) => boolean,
  ): boolean | null;
  /**
   * 选着的那条展开的路由(`activeRouteId`)在面板里是哪个合并后的条目；没选路由返回 null——只记着一个成员的选择显示在
   * 那个成员自己那一格(「只用这一家」)，不再算进合并后的条目。
   */
  shownAs(providerId: string | null | undefined, activeRouteId?: string | null, agentDeviceId?: string | null): string | null;
  /**
   * 选着的那条展开的路由在合并条目里对应的代表 modelId(成员的实际 wire modelId 如 `byok-codex/gpt-6-luna`
   * 对应 `gpt-6-luna`)；没选路由返回 null。
   */
  shownModelId(providerId: string | null | undefined, modelId: string, activeRouteId?: string | null, agentDeviceId?: string | null): string | null;
  /**
   * 一个成员的模型并在哪个合并后的条目里、在那里是哪一行：升级前存下的选择(收藏、最近、草稿)只记了成员、没记
   * 「只用这一家」，照旧算作交给路由(见 implicitSourceRouteSelection)，要靠它找回合并后的那一行。不在任何合并条目里返回 null。
   */
  mergedOf(providerId: string, modelId: string, agentDeviceId?: string | null): { providerId: string; modelId: string } | null;
  /**
   * 合并后的条目在侧栏显示谁的额度：排在最前、没停用的那个成员(按路由的先后；2026-11-26 用户反馈合并后看不到用量)。
   * 不是合并条目或成员都停用了返回 null。
   */
  usageMember(providerId: string): { provider: ProviderView; agentDeviceId: string | null } | null;
  /**
   * 合并后的条目在「智能路由」顶部二级页签里显示的简短名称(不带「· 路由（N 个来源）」与单账号详情)；
   * 不是合并条目返回 null。
   */
  shortName(providerId: string): string | null;
}

const COPY_SUFFIX = /\s\((?:[2-9]|[1-9]\d+)\)$/;
const BRAND_FALLBACK_NAME = new Map<string, string>(
  CONNECTION_BRAND_OPTIONS.map(({ value, label }) => [CONNECTION_BRANDS[value], label]),
);

function sourceRouteShortName(
  route: Pick<ModelGroupSourceRoute, 'id' | 'name' | 'auto'>,
  logoKind?: string | null,
): string {
  if (!route.auto && !route.id.startsWith(MODEL_GROUP_AUTO_PREFIX)) return route.name;
  const fallback = (logoKind && BRAND_FALLBACK_NAME.get(logoKind)) || route.name;
  const cleaned = scrubProviderShareLabel(route.name, [], fallback).replace(COPY_SUFFIX, '').trim();
  return cleaned || fallback;
}

const agentOf = (kind: 'cc' | 'codex' | 'pi'): AgentKind => (kind === 'cc' ? 'claude-code' : kind);

/** 成员在自己那里的一个模型：选择器与设置页按它问「这个成员的模型选择器里显不显示」(显示开关，不是停用)。 */
export interface SourceRouteMemberModel {
  agentDeviceId: string | null;
  providerId: string;
  model: CatalogModel;
  agent: AgentKind;
}

/**
 * 合并路由下的一个模型(展开出来的那一条)，参与的成员里有没有在各自的模型选择器里显示它：有一个显示就算显示。
 * 被取消参与的来源与插件引擎不看；`agent` 给了只看用这个引擎的来源(选择器里一行只对应一个引擎)。
 * 一个成员的模型也查不到时返回 null，由调用方按没有开关记录处理。选择器与设置页「显示的模型」共用这一条规则。
 */
export function sourceRouteMembersShow(
  route: Pick<ModelGroupRoute, 'candidates'>,
  modelOf: (candidate: ModelGroupCandidate, agent: AgentKind) => CatalogModel | undefined,
  checkMember: (member: SourceRouteMemberModel) => boolean,
  agent?: AgentKind,
): boolean | null {
  let checked = false;
  for (const candidate of route.candidates) {
    if (candidate.off || candidate.agentKind === 'acp') continue;
    const candidateAgent = agentOf(candidate.agentKind);
    if (agent && candidateAgent !== agent) continue;
    const model = modelOf(candidate, candidateAgent);
    if (!model) continue;
    checked = true;
    if (checkMember({ agentDeviceId: candidate.agentDeviceId ?? null, providerId: candidate.providerId, model, agent: candidateAgent })) return true;
  }
  return checked ? false : null;
}
const memberKey = (agentDeviceId: string | null | undefined, providerId: string) => `${agentDeviceId ?? ''}\u0000${providerId}`;
const isProviderMemberUsable = (provider: ProviderView): boolean =>
  provider.connected !== false && provider.suspended !== true && provider.removed !== true;

/**
 * 合并路由下的一个模型在面板里是哪一行：草稿里记哪个真实成员、算在哪个引擎下。优先挑已连接、未停用且未隐藏的来源，
 * 避免首个成员停用/隐藏时把坏成员当代表；取消参与的来源与插件引擎不当代表。选择器拼条目与设置页「显示的模型」
 * 的默认状态共用这一条——两边按同一个引擎问成员的显示开关，才不会一边显示一边不显示。
 */
export function sourceRouteRowMember<M extends { provider: ProviderView }>(
  route: Pick<ModelGroupRoute, 'candidates'>,
  memberOf: (candidate: ModelGroupCandidate) => M | undefined,
): { candidate: ModelGroupCandidate; agent: AgentKind; model: CatalogModel; member: M } | null {
  let picked: { candidate: ModelGroupCandidate; agent: AgentKind; model: CatalogModel; member: M } | null = null;
  for (const candidate of route.candidates) {
    if (candidate.off || candidate.agentKind === 'acp') continue;
    const agent = agentOf(candidate.agentKind);
    const member = memberOf(candidate);
    const model = member?.provider.models?.[agent]?.find((item) => item.id === candidate.model);
    if (!member || !model) continue;
    const usable = isProviderMemberUsable(member.provider);
    if (usable && member.provider.hidden !== true) return { candidate, agent, model, member };
    if (!picked || (usable && !isProviderMemberUsable(picked.member.provider))) picked = { candidate, agent, model, member };
  }
  return picked;
}

function canonicalAutoPriorityModelId(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

/** Auto(expiring) 合并路由下按本机用量优先级将高频模型排到靠前位置；无用量记录的模型保持原有目录顺序。 */
function sortAutoModelsByPriority<T extends { id: string }>(
  list: T[],
  priorities: Record<string, number> | undefined,
): T[] {
  if (!priorities || list.length < 2) return list;
  const scoreOf = (id: string) => {
    const score = priorities[canonicalAutoPriorityModelId(id)];
    return typeof score === 'number' && Number.isFinite(score) && score > 0 ? score : 0;
  };
  let anyScored = false;
  const indexed = list.map((item, index) => {
    const score = scoreOf(item.id);
    if (score > 0) anyScored = true;
    return { item, index, score };
  });
  if (!anyScored) return list;
  indexed.sort((a, b) => b.score - a.score || a.index - b.index);
  return indexed.map((entry) => entry.item);
}

export function withSourceRouteProviders(
  providers: ProviderView[],
  config: ModelGroupsConfig | null | undefined,
  /** 其他电脑与分享来的位置上的供应商(成员可以在那里)；没读到的位置不在里面，那里的成员这次不算。 */
  remote?: ReadonlyMap<string, readonly ProviderView[]>,
  /**
   * 合并后的条目在面板里叫什么(2026-11-25 用户反馈：与普通供应商混在一起分不出来)：调用方给出带「路由、几个来源」
   * 的写法，侧栏提示、模型行下面那一行、「全部」里的分组标题都用它。不给就用路由自己的名字。
   */
  label?: (name: string, members: number) => string,
): SourceRouteProviders {
  const routes = (config?.sourceRoutes ?? []).filter((route) => !route.hidden);
  const none: SourceRouteProviders = {
    providers,
    hit: () => null,
    isModelVisible: () => null,
    shownAs: () => null,
    shownModelId: () => null,
    mergedOf: () => null,
    usageMember: () => null,
    shortName: () => null,
  };
  if (!config || routes.length === 0) return none;
  const viewsAt = (agentDeviceId: string | undefined) => (agentDeviceId ? remote?.get(agentDeviceId) ?? [] : providers);
  const hits = new Map<string, SourceRouteHit>();
  const memberOf = new Map<string, string>();
  const byRoute = new Map<string, string>();
  const routeRepModel = new Map<string, string>();
  const candidateRepModel = new Map<string, { routeProviderId: string; modelId: string }>();
  const routeMembers = new Map<string, { provider: ProviderView; agentDeviceId: string | undefined }[]>();
  const virtual: { entry: ProviderView }[] = [];
  const usageMembers = new Map<string, { provider: ProviderView; agentDeviceId: string | null }>();
  const shortNames = new Map<string, string>();
  for (const route of routes) {
    // 已被用户取消参与路由的成员(source.off)不再并入合并条目，恢复在选择器里独立显示与选用。
    // 只并同名模型的来源(别家的插件引擎)同样不并入：它别的模型还要在自己那一格里选。
    const members = route.sources
      .filter(isMergedRouteSource)
      .flatMap((source) => viewsAt(source.agentDeviceId)
        .filter((provider) => provider.id === source.providerId)
        .map((provider) => ({ provider, agentDeviceId: source.agentDeviceId })));
    const id = `${SOURCE_ROUTE_PROVIDER_PREFIX}${route.id}`;
    const models: Partial<Record<AgentKind, CatalogModel[]>> = {};
    for (const child of config.routes) {
      if (child.parent?.id !== route.id || child.hidden) continue;
      // 草稿里记的那个真实成员(sourceRouteRowMember)。
      const picked = sourceRouteRowMember(child, (candidate) => members.find((item) =>
        item.provider.id === candidate.providerId && (item.agentDeviceId ?? null) === (candidate.agentDeviceId ?? null)));
      if (!picked) continue;
      (models[picked.agent] ??= []).push({ ...picked.model, name: child.name });
      hits.set(`${id}\u0000${picked.model.id}`, { route: child, candidate: picked.candidate });
      byRoute.set(child.id, id);
      routeRepModel.set(child.id, picked.model.id);
      for (const candidate of child.candidates) {
        if (candidate.off || candidate.agentKind === 'acp') continue;
        const key = `${memberKey(candidate.agentDeviceId, candidate.providerId)}\u0000${candidate.model}`;
        if (!candidateRepModel.has(key)) {
          candidateRepModel.set(key, { routeProviderId: id, modelId: picked.model.id });
        }
      }
    }
    const agents = Object.keys(models) as AgentKind[];
    // 全部模型被用户设为「不显示」时，仍保留这个空的合并条目并收起成员；否则成员会在普通供应商列表里重现。
    const children = config.routes.filter((child) => child.parent?.id === route.id);
    if (members.length === 0 || (agents.length === 0 && !(children.length > 0 && children.every((child) => child.hidden)))) continue;
    if (route.strategy === 'expiring' && config.autoModelPriorities) {
      for (const agent of agents) {
        const list = models[agent];
        if (list) models[agent] = sortAutoModelsByPriority(list, config.autoModelPriorities);
      }
    }
    routeMembers.set(id, members);
    const usableMembers = members.filter((member) => isProviderMemberUsable(member.provider));
    // 优先以可用且未隐藏成员为底：首个成员被隐藏或停用时，不把整个合并路由标成 hidden/suspended 而连带隐藏其余成员。
    const base = (usableMembers.find((member) => member.provider.hidden !== true)
      ?? usableMembers[0]
      ?? members.find((member) => member.provider.hidden !== true)
      ?? members[0]).provider;
    const lead = usableMembers[0] ?? members[0];
    if (lead) usageMembers.set(id, { provider: lead.provider, agentDeviceId: lead.agentDeviceId ?? null });
    const logoKind = base.logoKind ?? resolveProviderLogoKind(base.id, base.routing) ?? undefined;
    const cleanName = sourceRouteShortName(route, logoKind);
    shortNames.set(id, cleanName);
    // 以选中的底成员沿用品牌、接入方式与图标；模型与各引擎的路由信息取全部成员的，成员私有的隐藏/停用/账号状态一律剥离。
    virtual.push({
      entry: {
        ...base,
        id,
        // 来源数与设置里那一行数的相同：只并同名模型的来源没关掉的也算一个。
        name: label ? label(cleanName, members.length + route.sources.filter((source) => !source.off && source.sameModelsOnly).length) : cleanName,
        agents,
        // 合并后的条目自己的 id 认不出品牌：明确沿用底成员的品牌图标。
        logoKind,
        models: models as ProviderView['models'],
        routing: Object.assign({}, ...members.map((member) => member.provider.routing)) as ProviderView['routing'],
        connected: usableMembers.length > 0,
        hidden: undefined,
        suspended: undefined,
        removed: undefined,
        // 这些说的是某一个成员自己的账号、状态、组与远程设置，不属于合并后的条目。
        subscriptionAccountKeys: undefined,
        subscriptionPoolAlias: undefined,
        subscriptionPoolTarget: undefined,
        subscriptionAccountPool: undefined,
        subscriptionAccount: undefined,
        openAiAccount: undefined,
        subscriptionReadUnavailable: undefined,
        subscriptionReadUnreachable: undefined,
        subscriptionModelsConfirmedAt: undefined,
        subscriptionDisplayModels: undefined,
        subscriptionFastPolicy: undefined,
        modelDiscoveryFailure: undefined,
        disableOverrideCount: undefined,
        remoteInvocationEnabled: undefined,
        remoteModelIds: undefined,
        ...({ group: undefined, runLocation: undefined } as object),
      },
    });
    for (const member of members) memberOf.set(memberKey(member.agentDeviceId, member.provider.id), id);
  }
  if (virtual.length === 0) return none;
  return {
    // 合并后的条目排在前面(面板把它们收进「智能路由」那一格)，成员照常各占一格。
    providers: [...virtual.map((item) => item.entry), ...providers],
    hit: (providerId, modelId) => (providerId ? hits.get(`${providerId}\u0000${modelId}`) ?? null : null),
    isModelVisible: (providerId, modelId, agent, checkMember) => {
      if (!isSourceRouteProviderId(providerId)) return null;
      const hit = hits.get(`${providerId}\u0000${modelId}`);
      const members = routeMembers.get(providerId);
      if (!hit || !members) return null;
      // 用户在这条路由下点名要显示的(2026-11-29 用户裁决)：不再按成员的显示开关收起。
      if (hit.route.shown) return true;
      return sourceRouteMembersShow(hit.route, (candidate, candidateAgent) => members.find((item) =>
        item.provider.id === candidate.providerId && (item.agentDeviceId ?? null) === (candidate.agentDeviceId ?? null))
        ?.provider.models?.[candidateAgent]?.find((item) => item.id === candidate.model), checkMember, agent);
    },
    shownAs: (_providerId, activeRouteId) => (activeRouteId && byRoute.get(activeRouteId)) || null,
    shownModelId: (_providerId, _modelId, activeRouteId) =>
      (activeRouteId && routeRepModel.has(activeRouteId) ? routeRepModel.get(activeRouteId) ?? null : null),
    mergedOf: (providerId, modelId, agentDeviceId) => {
      const merged = memberOf.get(memberKey(agentDeviceId, providerId));
      if (!merged) return null;
      const mapped = candidateRepModel.get(`${memberKey(agentDeviceId, providerId)}\u0000${modelId}`);
      return { providerId: merged, modelId: mapped?.routeProviderId === merged ? mapped.modelId : modelId };
    },
    usageMember: (providerId) => usageMembers.get(providerId) ?? null,
    shortName: (providerId) => shortNames.get(providerId) ?? null,
  };
}

export interface SourceRoutePluginEngines {
  engines: PluginEngineChoice[];
  hit(providerId: string | null | undefined, modelId: string): SourceRouteHit | null;
  shownAs(providerId: string | null | undefined, activeRouteId?: string | null, deviceId?: string | null): string | null;
  /** 选着的那条展开的路由在合并插件引擎条目里对应的代表 modelId；没选路由返回 null。 */
  shownModelId(activeRouteId?: string | null): string | null;
  /** 一个成员插件引擎的模型并在哪个合并插件引擎条目里、在那里是哪一行；不在任何合并条目里返回 null。 */
  mergedOf(providerId: string, modelId: string, deviceId?: string | null): { providerId: string; modelId: string } | null;
  shortName(providerId: string): string | null;
}

/**
 * 合并了插件执行引擎(如本机多账号 Antigravity、本机 + 分享来的 Antigravity)的供应商路由在选择器里的样子：
 * 与内置供应商路由同一条规则(2026-11-30 / 2026-12-02)：合并路由收在「智能路由」的二级菜单里，
 * 真实插件引擎成员照常保留在左栏独立占格，不再隐藏成员；在左栏点成员就是只用那一家，在「智能路由」里点才是走路由。
 */
export function withSourceRoutePluginEngines(
  engines: readonly PluginEngineChoice[],
  config: ModelGroupsConfig | null | undefined,
  _current?: { providerId: string; modelId: string; deviceId?: string | null; keepMember?: boolean } | null,
  label?: (name: string, members: number) => string,
  _keepMembers = false,
): SourceRoutePluginEngines {
  const routes = (config?.sourceRoutes ?? []).filter((route) => !route.hidden);
  const none: SourceRoutePluginEngines = {
    engines: [...engines],
    hit: () => null,
    shownAs: () => null,
    shownModelId: () => null,
    mergedOf: () => null,
    shortName: () => null,
  };
  if (!config || routes.length === 0 || engines.length === 0) return none;
  const hits = new Map<string, SourceRouteHit>();
  const byRoute = new Map<string, string>();
  const routeRepModel = new Map<string, string>();
  const candidateRepModel = new Map<string, { routeProviderId: string; modelId: string }>();
  const shortNames = new Map<string, string>();
  const virtual: PluginEngineChoice[] = [];
  for (const route of routes) {
    // 混有内置供应商与插件引擎的手动路由由 withSourceRouteProviders 承载，不重复拼第二格。
    if (route.sources.some((source) => !source.off && !pluginEngineKeyFromProviderId(source.providerId))) continue;
    // 已被用户取消参与路由的成员(source.off)、只并同名模型的来源不并入合并条目，照旧独立显示与选用。
    const activeSources = route.sources.filter(isMergedRouteSource);
    const seenMembers = new Set<string>();
    const members: PluginEngineChoice[] = [];
    for (const source of activeSources) {
      for (const engine of engines) {
        if (engine.providerId !== source.providerId || (engine.deviceId ?? null) !== (source.agentDeviceId ?? null)) continue;
        const key = memberKey(engine.deviceId, engine.providerId);
        if (seenMembers.has(key)) continue;
        seenMembers.add(key);
        members.push(engine);
      }
    }
    if (members.length === 0) continue;
    const id = `${SOURCE_ROUTE_PROVIDER_PREFIX}${route.id}`;
    const isMemberUsable = (engine: PluginEngineChoice) => isPluginEngineSelectable(engine) && !engine.suspended;
    const models: PluginEngineModel[] = [];
    let allowDefault = false;
    let hasUsableCandidate = false;
    for (const child of config.routes) {
      if (child.parent?.id !== route.id || child.hidden) continue;
      let picked: { candidate: ModelGroupCandidate; member: PluginEngineChoice; model?: PluginEngineModel } | null = null;
      for (const candidate of child.candidates) {
        if (candidate.off || candidate.agentKind !== 'acp') continue;
        const member = members.find((engine) =>
          engine.providerId === candidate.providerId && (engine.deviceId ?? null) === (candidate.agentDeviceId ?? null));
        if (!member) continue;
        if (candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL) {
          if (member.defaultModelAllowed === false) continue;
          if (isMemberUsable(member)) {
            picked = { candidate, member };
            break;
          }
          picked ??= { candidate, member };
          continue;
        }
        const model = member.models.find((item) => item.id === candidate.model);
        if (!model) continue;
        if (isMemberUsable(member)) {
          picked = { candidate, member, model };
          break;
        }
        picked ??= { candidate, member, model };
      }
      if (!picked) continue;
      if (isMemberUsable(picked.member)) hasUsableCandidate = true;
      const repModelId = picked.model ? picked.model.id : PLUGIN_ENGINE_DEFAULT_MODEL;
      if (picked.model) {
        models.push({ ...picked.model, displayName: child.name });
      } else {
        allowDefault = true;
      }
      hits.set(`${id}\u0000${repModelId}`, { route: child, candidate: picked.candidate });
      byRoute.set(child.id, id);
      routeRepModel.set(child.id, repModelId);
      for (const candidate of child.candidates) {
        if (candidate.off || candidate.agentKind !== 'acp') continue;
        const identity = memberKey(candidate.agentDeviceId, candidate.providerId);
        if (!seenMembers.has(identity)) continue;
        const key = `${identity}\u0000${candidate.model}`;
        if (!candidateRepModel.has(key)) {
          candidateRepModel.set(key, { routeProviderId: id, modelId: repModelId });
        }
      }
    }
    const children = config.routes.filter((child) => child.parent?.id === route.id);
    if (models.length === 0 && !allowDefault && !(children.length > 0 && children.every((child) => child.hidden))) continue;
    const orderedModels = route.strategy === 'expiring' && config.autoModelPriorities
      ? sortAutoModelsByPriority(models, config.autoModelPriorities)
      : models;
    // 优先以可用成员为底：首个成员暂停或不可用时，不把整个合并路由标成不可用并隐藏仍可用的其余成员。
    const base = members.find((member) => isMemberUsable(member) && member.hidden !== true)
      ?? members.find(isMemberUsable)
      ?? members[0];
    const cleanName = sourceRouteShortName(route);
    shortNames.set(id, cleanName);
    virtual.push({
      ...base,
      key: id,
      providerId: id,
      deviceId: undefined,
      deviceName: undefined,
      name: label ? label(cleanName, activeSources.length) : cleanName,
      models: orderedModels,
      defaultModelAllowed: allowDefault,
      availability: hasUsableCandidate
        ? (isPluginEngineSelectable(base) ? base.availability : { state: 'available' })
        : (base.availability.state === 'unavailable' ? base.availability : { state: 'unavailable' }),
      reportsUsage: undefined,
      hidden: undefined,
      suspended: undefined,
    });
  }
  if (virtual.length === 0) return none;
  return {
    engines: [...virtual, ...engines],
    hit: (providerId, modelId) => (providerId ? hits.get(`${providerId}\u0000${modelId}`) ?? null : null),
    shownAs: (_providerId, activeRouteId) => (activeRouteId ? byRoute.get(activeRouteId) ?? null : null),
    shownModelId: (activeRouteId) => (activeRouteId ? routeRepModel.get(activeRouteId) ?? null : null),
    mergedOf: (providerId, modelId, deviceId) => {
      const mapped = candidateRepModel.get(`${memberKey(deviceId, providerId)}\u0000${modelId}`);
      return mapped ? { providerId: mapped.routeProviderId, modelId: mapped.modelId } : null;
    },
    shortName: (providerId) => shortNames.get(providerId) ?? null,
  };
}

function sameModelsOnlyKeys(config: ModelGroupsConfig): Set<string> {
  return new Set((config.sourceRoutes ?? []).flatMap((route) => route.sources
    .filter((source) => source.sameModelsOnly).map((source) => `${route.id}\u0000${modelGroupSourceKey(source)}`)));
}

function sourceRouteMatchesMember(
  route: ModelGroupRoute,
  listedAlone: ReadonlySet<string>,
  current: { providerId?: string | null; model: string; agentDeviceId?: string | null; agentKind?: 'acp' },
): boolean {
  if (!route.parent || route.hidden || !current.providerId) return false;
  return route.candidates.some((candidate) =>
    !candidate.off
    && (!current.agentKind || candidate.agentKind === current.agentKind)
    && (candidate.agentDeviceId ?? null) === (current.agentDeviceId ?? null)
    && candidate.providerId === current.providerId
    && candidate.model === current.model
    && !listedAlone.has(`${route.parent!.id}\u0000${modelGroupSourceKey(candidate)}`));
}

/**
 * 草稿里记的是某条供应商路由成员的模型、却没记路由(升级前留下的草稿、从「最近」或收藏里直接点到成员)：开任务时仍按
 * 那条路由选成员。成员在面板里已经不单列，面板把这个模型显示在合并后的条目下，用户选的只能是合并后的条目——
 * 不能出现「看着是合并的，实际固定用一个成员、出问题也不换」。隐藏了的供应商路由不算，那时成员照旧单列。
 * 只并同名模型的来源(别家的插件引擎，如 Antigravity 里的 Claude)也不算：它在面板里照旧单列，在它那一格里选的就是它自己。
 */
export function implicitSourceRouteSelection(
  config: ModelGroupsConfig,
  current: { providerId?: string | null; model: string; agentDeviceId?: string | null; agentKind?: 'acp' },
): ModelGroupSelection | null {
  if (!current.providerId) return null;
  const listedAlone = sameModelsOnlyKeys(config);
  const route = config.routes.find((item) => sourceRouteMatchesMember(item, listedAlone, current));
  return route ? { type: 'route', id: route.id } : null;
}

/**
 * 校验草稿已附挂的合并供应商路由(`selection`)是否真正属于当前选中的插件引擎与模型：
 * 仅接受未隐藏、带 `parent` 且非 `sameModelsOnly` 的匹配 `acp` 候选；不匹配时返回 null，
 * 防止休眠内置模型或跨窗口残留的 `draft.modelGroup` 劫持插件引擎的展示、快捷调档与发送。
 */
export function attachedSourceRouteForPluginEngine(
  config: ModelGroupsConfig,
  selection: ModelGroupSelection | null | undefined,
  engine: { providerId: string; modelId: string; deviceId?: string | null },
): ModelGroupSelection | null {
  if (!selection || selection.deviceId) return null;
  const route = config.routes.find((item) => item.id === selection.id);
  if (!route) return null;
  return sourceRouteMatchesMember(route, sameModelsOnlyKeys(config), {
    agentKind: 'acp',
    providerId: engine.providerId,
    model: engine.modelId,
    agentDeviceId: engine.deviceId ?? null,
  })
    ? selection
    : null;
}

/**
 * 新建草稿选着插件引擎时，展示层与发送层共用的合并路由解析：
 * - `sourceRoutesImplicit` 关闭（例如在左栏直选了单成员，标记了 `sourcePinned`）时返回 null；
 * - 否则优先采用经 `attachedSourceRouteForPluginEngine` 核验匹配的已附挂路由；
 * - 残留的错配路由一律忽略，回落到按该插件引擎自身查 `implicitSourceRouteSelection`。
 */
export function resolveDraftPluginSourceRoute(
  config: ModelGroupsConfig,
  options: {
    activeModelGroup: ModelGroupSelection | null | undefined;
    sourceRoutesImplicit: boolean;
    pluginEngine: { providerId: string; modelId: string; deviceId?: string | null } | null | undefined;
  },
): ModelGroupSelection | null {
  const { activeModelGroup, sourceRoutesImplicit, pluginEngine } = options;
  if (!pluginEngine || !sourceRoutesImplicit) return null;
  return attachedSourceRouteForPluginEngine(config, activeModelGroup, pluginEngine)
    ?? implicitSourceRouteSelection(config, {
      agentKind: 'acp',
      providerId: pluginEngine.providerId,
      model: pluginEngine.modelId,
      agentDeviceId: pluginEngine.deviceId ?? null,
    });
}

/**
 * 用户按模型排的路由(不含供应商路由展开项 `route.parent` 与隐藏项 `route.hidden`)。
 * 「智能路由」格与「其他电脑」的模式格共用此口径，避免远端供应商路由展开出来的每个模型漏进模式列表。
 */
export function userDefinedModelGroupRoutes(config: ModelGroupsConfig | null | undefined): ModelGroupRoute[] {
  return (config?.routes ?? []).filter((route) => !route.parent && !route.hidden);
}

/**
 * 为本机选择器「其他电脑」那一段过滤某台远程电脑的模型组配置(model-groups.md §6.3)：
 * 1) 剥离该电脑自己的供应商路由展开项(`route.parent`)与隐藏项；
 * 2) 发送时 `draftModelGroupRouting.ts` 只在该电脑本机且开启「允许被远程调用」的来源里选路，
 *    当调用方传入该电脑允许远程调用的供应商集合时，只保留至少含一个可达本地成员(或经时段例外可达)的路由，
 *    并始终保留当前已选中的 `activeRouteId` 以免已选状态凭空消失。
 */
export function filterRemoteDeviceModelGroupsConfig(
  config: ModelGroupsConfig | null | undefined,
  options?: {
    remoteInvocableProviderIds?: ReadonlySet<string>;
    remoteInvocablePluginProviderIds?: ReadonlySet<string>;
    activeRouteId?: string | null;
  },
): ModelGroupsConfig {
  const userDefined = userDefinedModelGroupRoutes(config);
  if (!options?.remoteInvocableProviderIds) return { routes: userDefined };
  const byId = new Map(userDefined.map((route) => [route.id, route]));
  const isRouteCallable = (route: ModelGroupRoute, seen = new Set<string>()): boolean => {
    if (seen.has(route.id)) return false;
    seen.add(route.id);
    // 候选列表为空时（新建空模式或精简载荷）不误判为不可达；列有具体候选时要求至少一项为本机且允许远程调用。
    if (route.candidates.length === 0) return true;
    const hasCallableCandidate = route.candidates.some((candidate) => {
      if (candidate.off || candidate.agentDeviceId) return false;
      if (candidate.agentKind === 'acp') {
        return options.remoteInvocablePluginProviderIds
          ? options.remoteInvocablePluginProviderIds.has(candidate.providerId)
          : true;
      }
      return options.remoteInvocableProviderIds!.has(candidate.providerId);
    });
    if (hasCallableCandidate) return true;
    return (route.exceptions ?? []).some((exception) => {
      if (exception.when.type !== 'hours' || typeof exception.use !== 'object' || exception.use.type !== 'route') return false;
      const target = byId.get(exception.use.routeId);
      return !!target && isRouteCallable(target, seen);
    });
  };
  return {
    routes: userDefined.filter((route) => route.id === options.activeRouteId || isRouteCallable(route)),
  };
}
