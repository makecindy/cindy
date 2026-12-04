/**
 * 供应商路由(shared/modelGroups.ts 的 ModelGroupSourceRoute)在这台电脑上的两件事，都是纯函数：
 *   - 自动合成：同一家的几个已连接的供应商自动合成一条(成员跟着连接增减，不存盘)；
 *   - 展开：一条供应商路由在它成员提供的每个模型上展开成一条普通路由，之后选路、说明、撞配额换来源都走普通路由那一套。
 * 「能不能为新任务选用」由调用方给，与解析路由时用的是同一个判断。
 */
import { createHash } from 'node:crypto';
import { scrubProviderShareLabel } from '@cindy/device-link';
import { GOOGLE_GEMINI_PROVIDER_NAME, isAntigravityEngine } from '@cindy/maker-shared/branding';
import {
  effectiveSubscriptionAccountKeys,
  listedSourceFolds,
  recommendedAgentForModel,
  resolveWireModelId,
  unifiedModelKeyId,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';
import { CONNECTION_BRANDS, CONNECTION_BRAND_OPTIONS, resolveProviderLogoKind } from '@cindy/model-providers/branding';
import {
  MODEL_GROUP_AUTO_PREFIX,
  MODEL_GROUP_EXPANDED_LIMIT,
  MODEL_GROUP_EXPANDED_PREFIX,
  MODEL_GROUP_LIMITS,
  modelGroupTierRank,
  type ModelGroupAgentKind,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSource,
  type ModelGroupSourceRoute,
  modelGroupSourceKey,
} from '../../shared/modelGroups.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineModelDisabled,
  isPluginEngineOfferedRemotely,
  pluginEngineKeyFromProviderId,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { isOrganizationPluginNamespace, parsePluginStoragePart } from '../../shared/pluginIdentity.js';
import { defaultModelGroupSourceTier } from '../../shared/providerQuotaSource.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';

const GROUP_KIND: Partial<Record<AgentKind, ModelGroupAgentKind>> = { 'claude-code': 'cc', codex: 'codex', pi: 'pi' };

/** 这些不是「一家」：Cindy AI 是转接多家模型的按量付费入口，不和任何一家自动合在一起(用户可以自己建路由把它加进去)。 */
const NOT_A_FAMILY = new Set(['xd', 'cindy']);
/** 同一家的不同图标。 */
const FAMILY_OF: Record<string, string> = { 'openai-spectrum': 'openai' };

/** 一个供应商属于哪一家：按它的品牌图标认(设置页和选择器显示的那个)。认不出品牌的自建连接不自动合。 */
export function providerFamily(view: ProviderView): string | null {
  const kind = view.logoKind ?? resolveProviderLogoKind(view.id, view.routing);
  if (!kind || NOT_A_FAMILY.has(kind)) return null;
  return FAMILY_OF[kind] ?? kind;
}

const usable = (view: ProviderView) => view.connected && !view.suspended && !view.removed && !view.subscriptionPoolAlias;

const usableLocalPluginEngine = (engine: PluginEngineView) => !engine.suspended && engine.availability.state !== 'unavailable';
const usableRemotePluginEngine = (engine: PluginEngineView) => isPluginEngineOfferedRemotely(engine);

/** 一个插件执行引擎属于哪一家：Antigravity 跨安装来源归同一家，其余按同一插件+引擎标识归一家(去掉独立账号后缀)。 */
export function pluginEngineFamily(engine: Pick<PluginEngineView, 'providerId' | 'ghostId' | 'name'>): string | null {
  if (isAntigravityEngine(engine)) return 'antigravity';
  const rawKey = pluginEngineKeyFromProviderId(engine.providerId);
  if (!rawKey) return null;
  const baseKey = rawKey.replace(/~[a-z0-9]{8}$/, '');
  const sep = baseKey.lastIndexOf(':');
  if (sep <= 0 || sep >= baseKey.length - 1) return null;
  const storagePart = baseKey.slice(0, sep);
  const harnessId = baseKey.slice(sep + 1);
  const parsed = parsePluginStoragePart(storagePart);
  if (!parsed) return `acp:${baseKey}`;
  return isOrganizationPluginNamespace(parsed.namespace)
    ? `acp:${storagePart}:${harnessId}`
    : `acp:${parsed.ghostId}:${harnessId}`;
}

export function isPluginEngineModelSelectable(engine: PluginEngineView, modelId: string): boolean {
  const disabledIds = engine.disabledModels?.map((item) => item.id);
  if (isPluginEngineModelDisabled(modelId, disabledIds)) return false;
  if (modelId === PLUGIN_ENGINE_DEFAULT_MODEL) return engine.defaultModelAllowed !== false;
  return engine.models.length === 0 || engine.models.some((item) => item.id === modelId);
}

/** 本机多账号订阅池里的单个账号视图，用于把多账号池拆平为路由的独立成员，避免两层自动选路。 */
export interface SourceCatalogAccount {
  id: string;
  label: string;
  accountKey?: string;
  paused?: boolean;
  usable?: boolean;
  /** 若该账号只提供供应商目录里的子集模型（如 Codex 按账号发现），列出归一化后的模型 id。 */
  supportedModelIds?: ReadonlySet<string>;
  apiConnectionId?: string;
}

/** 合成与展开用的目录：本机的供应商、多账号池账号、插件引擎与可用引擎；其他电脑与分享来的位置各自允许远程调用的供应商与插件引擎(读得到的那些)。 */
export interface SourceCatalog {
  views: readonly ProviderView[];
  agents: readonly string[];
  /** 本机多账号订阅池的账号列表（键 = providerId）；未传时沿用整供应商粒度。 */
  localAccounts?: ReadonlyMap<string, readonly SourceCatalogAccount[]>;
  /** 本机已安装的插件执行引擎(如 Antigravity)。 */
  pluginEngines?: readonly PluginEngineView[];
  /** 运行位置(另一台电脑的设备 id 或 `share:<id>`) → 那里的供应商。没读到的位置不在里面。 */
  remote?: ReadonlyMap<string, readonly ProviderView[]>;
  /** 运行位置(另一台电脑的设备 id 或 `share:<id>`) → 那里开放的插件执行引擎。 */
  remotePluginEngines?: ReadonlyMap<string, readonly PluginEngineView[]>;
  /** 这个来源现在能不能为新任务选用；views / agents 是它所在位置的目录。 */
  available(candidate: ModelGroupCandidate, views: readonly ProviderView[], agents: readonly string[]): boolean;
  /** 插件执行引擎的可用性检查；不传时按本机未停用且可用 / 远程已开放远程调用 + 模型允许判断。 */
  pluginEngineAvailable?(candidate: ModelGroupCandidate, engine: PluginEngineView): boolean;
}

/** 别的位置上可以远程调用的引擎，与插件卡片里的远程模型同一份名单。 */
const REMOTE_AGENTS: readonly string[] = ['codex', 'claude-code', 'pi'];

const locationViews = (catalog: SourceCatalog, agentDeviceId: string | undefined) =>
  (agentDeviceId ? catalog.remote?.get(agentDeviceId) ?? [] : catalog.views);
const locationPluginEngines = (catalog: SourceCatalog, agentDeviceId: string | undefined) =>
  (agentDeviceId ? catalog.remotePluginEngines?.get(agentDeviceId) ?? [] : catalog.pluginEngines ?? []);
const locationAgents = (catalog: SourceCatalog, agentDeviceId: string | undefined) => (agentDeviceId ? REMOTE_AGENTS : catalog.agents);

type FamilyMember = {
  id: string;
  name: string;
  view?: ProviderView;
  agentDeviceId?: string;
  accountId?: string;
  account?: SourceCatalogAccount;
  /** 别家的插件引擎，只在与这一家同名的模型上参与(ModelGroupSource.sameModelsOnly)。 */
  sameModelsOnly?: true;
};

/**
 * 本机插件引擎的未暂停账号池成员；没有账号池机制的引擎返回 null(保留整引擎行为)，
 * 有账号池但当前全部暂停或已全部移出为独立连接时返回 []。
 */
function activeLocalPluginEngineAccounts(
  catalog: Pick<SourceCatalog, 'localAccounts'>,
  providerId: string,
): readonly SourceCatalogAccount[] | null {
  if (!catalog.localAccounts?.has(providerId)) return null;
  const all = catalog.localAccounts.get(providerId) ?? [];
  return all.filter((account) => account.paused !== true);
}

function localPluginEngineAccountsOfferModel(
  accounts: readonly SourceCatalogAccount[] | null,
  modelId: string,
): boolean {
  if (accounts === null) return true;
  if (accounts.length === 0) return false;
  if (modelId === PLUGIN_ENGINE_DEFAULT_MODEL) return true;
  return accounts.some((account) => !account.supportedModelIds || account.supportedModelIds.has(modelId));
}

/** 一个插件执行引擎此刻可以选用的模型各自的身份(与供应商的模型按同一把尺对得上的那些；「默认模型」没有身份，不算)。 */
function pluginEngineModelKeys(
  engine: PluginEngineView,
  activeAccounts: readonly SourceCatalogAccount[] | null = null,
): Set<string> {
  return new Set(
    engine.models
      .filter((model) => isPluginEngineModelSelectable(engine, model.id) && localPluginEngineAccountsOfferModel(activeAccounts, model.id))
      .map((model) => pluginEngineSourceModelKey(model.id)),
  );
}

const memberSourceKey = (member: Pick<FamilyMember, 'id' | 'agentDeviceId' | 'accountId'>) =>
  modelGroupSourceKey({
    providerId: member.id,
    ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
    ...(member.accountId ? { accountId: member.accountId } : {}),
  });

const isOwnProviderView = (view: ProviderView | undefined, agentDeviceId: string | undefined): view is ProviderView =>
  Boolean(view) && (!agentDeviceId || !isProviderShareAgentDeviceId(agentDeviceId));

/**
 * 本机供应商有 2 个及以上账号时，拆平为各自独立的路由成员(只列未暂停的)，不再嵌套内层自动选路。
 * 是否拆开按账号数而不是未暂停的账号数：暂停其中一个后，剩下那个仍是带账号的来源，用户在它上面的开关、权重与顺序照样生效。
 */
function flattenableAccounts(
  catalog: Pick<SourceCatalog, 'localAccounts'>,
  providerId: string,
): readonly SourceCatalogAccount[] | null {
  const all = catalog.localAccounts?.get(providerId);
  const active = all?.filter((account) => account.paused !== true);
  return all && all.length >= 2 && active && active.length > 0 ? active : null;
}

function accountKeysFor(
  view: ProviderView | undefined,
  accountId: string | undefined,
  account: SourceCatalogAccount | undefined,
): readonly string[] {
  if (accountId) return account?.accountKey ? [account.accountKey] : [];
  return view ? (effectiveSubscriptionAccountKeys(view) ?? []) : [];
}

interface RunnableProviderModel {
  key: string;
  name: string;
  candidate: ModelGroupCandidate;
}

/**
 * 一个普通供应商成员此刻能展开出的全部聊天模型（复用 locationViews / locationAgents / recommendedAgentForModel /
 * resolveWireModelId / catalog.available）。既给 expandSourceRoute 展开候选，也给 withoutRepeatedAccounts
 * 判断模型覆盖，保证两处口径完全一致，不再误用浏览列表的 subscriptionModelsCoveredBy（它会因 Fast 开关、
 * effortsUnknown 或媒体模型差异把同账号远端错误留下）。
 */
function runnableProviderModels(
  catalog: Pick<SourceCatalog, 'views' | 'agents' | 'available' | 'remote' | 'localAccounts'>,
  view: ProviderView,
  source: Pick<ModelGroupSource, 'agentDeviceId' | 'accountId' | 'off' | 'weight' | 'tier'>,
  account?: SourceCatalogAccount,
): RunnableProviderModel[] {
  if (!usable(view)) return [];
  const views = locationViews(catalog as SourceCatalog, source.agentDeviceId);
  const agents = locationAgents(catalog as SourceCatalog, source.agentDeviceId);
  const allowed = agents.filter((agent): agent is AgentKind => agent in GROUP_KIND);
  const seen = new Set<string>();
  const out: RunnableProviderModel[] = [];
  for (const agent of allowed) {
    for (const model of view.models?.[agent] ?? []) {
      const key = sourceModelKey(view, agent, model.id);
      if (model.disabled || seen.has(key)) continue;
      if (account?.supportedModelIds && !account.supportedModelIds.has(model.id.replace(/^chatgpt\//, ''))) continue;
      // 一个供应商在一个模型上只占一个位置：用这个模型在它上面的推荐引擎，与选择器点这一行时相同。
      const own = unifiedModelKeyId(model.id);
      const recommended = recommendedAgentForModel(views as ProviderView[], view.id, own, { agents: allowed });
      const agentKind = recommended ? GROUP_KIND[recommended] : undefined;
      const wire = recommended ? resolveWireModelId(view, own, recommended) : null;
      if (!recommended || !agentKind || !wire) continue;
      const candidate: ModelGroupCandidate = {
        agentKind, providerId: view.id, model: wire,
        ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}),
        ...(source.accountId ? { accountId: source.accountId } : {}),
        ...(source.off ? { off: true } : {}),
        ...(source.weight ? { weight: source.weight } : {}),
        ...(source.tier ? { tier: source.tier } : {}),
      };
      if (!catalog.available(candidate, views, agents)) continue;
      seen.add(key);
      out.push({
        key,
        name: view.models?.[recommended]?.find((item) => item.id === wire)?.name ?? model.name ?? key,
        candidate,
      });
    }
  }
  return out;
}

/**
 * 同一份配额只算一个成员(2026-11-27 用户反馈)：自己电脑上的一个成员，账号全都已经在其他未停用同账号成员里
 * （如本机拆平后的账号 A、B 共同覆盖另一台电脑上的 A 或 [A, B]），且它实际可运行的聊天模型覆盖方也都能运行时，
 * 不再列它——经它跑用的还是那份配额，只会让按额度挑重复计算、出问题时换到同一份已满的配额上。
 * 规则：绝不因远端电脑而剔除本机来源；已停用成员不作为覆盖方；分享来的读不到账号身份、插件引擎无订阅账号池，均不参与。
 */
function withoutRepeatedAccounts(
  members: readonly FamilyMember[],
  catalog: Pick<SourceCatalog, 'views' | 'agents' | 'available' | 'remote' | 'localAccounts'>,
  offKeys: ReadonlySet<string>,
): FamilyMember[] {
  const runnableKeys = members.map((member) => (
    isOwnProviderView(member.view, member.agentDeviceId)
      ? new Set(runnableProviderModels(
          catalog,
          member.view,
          {
            ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
            ...(member.accountId ? { accountId: member.accountId } : {}),
          },
          member.account,
        ).map((item) => item.key))
      : null
  ));
  const keysOf = members.map((member) => accountKeysFor(member.view, member.accountId, member.account));
  const modelsCoveredBy = (innerModels: ReadonlySet<string>, outerModels: ReadonlySet<string> | null) => {
    if (!outerModels) return false;
    for (const key of innerModels) if (!outerModels.has(key)) return false;
    return true;
  };
  const singleCovers = (outerIndex: number, innerIndex: number) => {
    const outer = members[outerIndex];
    const inner = members[innerIndex];
    if (!isOwnProviderView(outer.view, outer.agentDeviceId) || !isOwnProviderView(inner.view, inner.agentDeviceId)) return false;
    // 绝不因远端电脑而剔除本机来源。
    if (!inner.agentDeviceId && outer.agentDeviceId) return false;
    if (offKeys.has(memberSourceKey(outer))) return false;
    const innerKeys = keysOf[innerIndex];
    const outerKeys = keysOf[outerIndex];
    if (innerKeys.length === 0 || outerKeys.length === 0) return false;
    if (!innerKeys.every((key) => outerKeys.includes(key))) return false;
    const innerModels = runnableKeys[innerIndex];
    if (!innerModels) return false;
    return modelsCoveredBy(innerModels, runnableKeys[outerIndex]);
  };
  const coveredByActiveLocals = (innerIndex: number) => {
    const inner = members[innerIndex];
    if (!inner.agentDeviceId || !isOwnProviderView(inner.view, inner.agentDeviceId)) return false;
    const innerKeys = keysOf[innerIndex];
    const innerModels = runnableKeys[innerIndex];
    if (innerKeys.length === 0 || !innerModels) return false;
    return innerKeys.every((key) => members.some((outer, outerIndex) =>
      outerIndex !== innerIndex
      && !outer.agentDeviceId
      && isOwnProviderView(outer.view, outer.agentDeviceId)
      && !offKeys.has(memberSourceKey(outer))
      && keysOf[outerIndex].includes(key)
      && modelsCoveredBy(innerModels, runnableKeys[outerIndex])));
  };
  return members.filter((_, index) => {
    if (coveredByActiveLocals(index)) return false;
    return !members.some((_, at) => at !== index && singleCovers(at, index) && (at < index || !singleCovers(index, at)));
  });
}

const COPY_SUFFIX = /\s\((?:[2-9]|[1-9]\d+)\)$/;
const PLUGIN_ACCOUNT_SUFFIX = /~[a-z0-9]{8}$/;
const FAMILY_FALLBACK_NAME = new Map<string, string>([
  ...CONNECTION_BRAND_OPTIONS.map(({ value, label }): [string, string] => [CONNECTION_BRANDS[value], label]),
  ['antigravity', GOOGLE_GEMINI_PROVIDER_NAME],
]);

/**
 * 自动合成路由代表整个品牌/引擎家族，不应把首个成员的账号邮箱、登录名或副本序号带进路由名
 * (例如「xAI · dashhuang@gmail.com」→「xAI」)。
 */
function autoSourceRouteName(family: string, own: readonly FamilyMember[]): string {
  const lead = own.find((member) => !PLUGIN_ACCOUNT_SUFFIX.test(member.id)) ?? own[0];
  const fallback = FAMILY_FALLBACK_NAME.get(family) ?? lead.name;
  const raw = PLUGIN_ACCOUNT_SUFFIX.test(lead.id)
    ? lead.name.replace(/\s*·[\s\S]*$/, '').trim() || lead.name
    : lead.name;
  const identities = [lead.view?.subscriptionAccount?.identity, lead.view?.openAiAccount?.identity];
  const cleaned = scrubProviderShareLabel(raw, identities, fallback).replace(COPY_SUFFIX, '').trim();
  return (cleaned || fallback).slice(0, MODEL_GROUP_LIMITS.name);
}

/**
 * Anthropic 账号池目前不产出工作区级 `subscriptionAccountKeys`（见 subscription-account-pools.md）。
 * 在自动路由合成时，只要本机或远端任一侧是缺少完整账号键的 Anthropic 订阅池，就不能让通用浏览折叠
 * `listedSourceFolds` 退化为按供应商 ID（`"anthropic" === "anthropic"`）提前把远端成员剔除——
 * 交由后续保守的 `withoutRepeatedAccounts` 在确实能证明完整账号覆盖时再收起。
 */
function isUnverifiedAnthropicPool(
  view: ProviderView,
  localAccounts?: ReadonlyMap<string, readonly SourceCatalogAccount[]>,
): boolean {
  if ((effectiveSubscriptionAccountKeys(view)?.length ?? 0) > 0) return false;
  if (view.subscriptionAccountPool === 'anthropic' || view.subscriptionPool === 'anthropic') return true;
  const isAnthropic = view.id === 'anthropic' || view.auth?.native === 'claude';
  return isAnthropic && (localAccounts?.get(view.id)?.length ?? 0) >= 2;
}

/**
 * 同一家有两个以上能用的独立来源时自动合成一条：本机多账号池先拆平为各自独立的账号来源（不再两层自动），
 * 再与本机其他同品牌供应商、其他电脑上的、别人分享来的一并汇总。同一个登录在几处出现只算一个；
 * 名字用这一家里排在最前的那个的品牌/基础名（去掉单账号详情与副本编号）。
 */
export function buildAutoSourceRoutes(
  catalog: Pick<SourceCatalog, 'views' | 'agents' | 'available' | 'remote' | 'localAccounts' | 'pluginEngines' | 'remotePluginEngines'>,
  config: Pick<ModelGroupsConfig, 'hiddenAuto' | 'autoStrategy' | 'autoSwitchOff' | 'autoSources' | 'autoExceptions' | 'autoModelShown'>,
  /** 只要只剩一个能用成员的那几家(见 effectiveModelGroupsConfig 的 forSelected)。 */
  single = false,
): ModelGroupSourceRoute[] {
  const views = catalog.views.filter(view => !view.subscriptionPoolAlias);
  const others = [...(catalog.remote ?? [])].map(([deviceId, providers]) => ({ deviceId, providers: providers.filter(view => !view.subscriptionPoolAlias) }));
  // 去重只在自己的电脑之间做(同一个登录在两台电脑上算一个)。别人分享来的各是各的账号，即使供应商同名也都算成员，
  // 与选择器一致：分享不参与这条合并规则。
  // 本机或远端任一侧为缺少完整账号键的 Anthropic 订阅池时，跳过 listedSourceFolds 的按供应商 ID 折叠，
  // 交由下方保守的 withoutRepeatedAccounts 仅在可核实完整账号覆盖时收起(#15255)。
  const unverifiedAnthropicLocalIds = new Set(
    views.filter((view) => isUnverifiedAnthropicPool(view, catalog.localAccounts)).map((view) => view.id),
  );
  const folds = listedSourceFolds({
    base: views,
    baseExempt: (id) => unverifiedAnthropicLocalIds.has(id),
    others: others
      .filter((other) => !isProviderShareAgentDeviceId(other.deviceId))
      .map((other) => ({
        ...other,
        providers: other.providers.filter((view) =>
          !isUnverifiedAnthropicPool(view)
          && !(unverifiedAnthropicLocalIds.has(view.id) && !(effectiveSubscriptionAccountKeys(view)?.length)),
        ),
      })),
  });
  const families = new Map<string, FamilyMember[]>();
  const add = (view: ProviderView, agentDeviceId?: string) => {
    const family = usable(view) ? providerFamily(view) : null;
    if (!family) return;
    if (!agentDeviceId) {
      const accounts = flattenableAccounts(catalog, view.id);
      if (accounts) {
        const expanded = accounts.map((account): FamilyMember => ({
          id: view.id,
          name: view.name,
          view,
          accountId: account.id,
          account,
        }));
        families.set(family, [...(families.get(family) ?? []), ...expanded]);
        return;
      }
    }
    families.set(family, [...(families.get(family) ?? []), { id: view.id, name: view.name, view, ...(agentDeviceId ? { agentDeviceId } : {}) }]);
  };
  // 能用的插件引擎连同它提供的模型：别家(Anthropic、OpenAI)的合并路由按同名模型把它算作一个来源。
  const engineOffers: { engine: PluginEngineView; agentDeviceId?: string; family: string | null; keys: ReadonlySet<string> }[] = [];
  const addPluginEngine = (engine: PluginEngineView, agentDeviceId?: string) => {
    const activeAccounts = !agentDeviceId ? activeLocalPluginEngineAccounts(catalog, engine.providerId) : null;
    const poolHasActive = activeAccounts === null || activeAccounts.length > 0;
    const ok = poolHasActive && (agentDeviceId ? usableRemotePluginEngine(engine) : usableLocalPluginEngine(engine));
    const hasModels = engine.models.some((model) => isPluginEngineModelSelectable(engine, model.id) && localPluginEngineAccountsOfferModel(activeAccounts, model.id))
      || (engine.models.length === 0 && engine.defaultModelAllowed !== false);
    const family = ok && hasModels ? pluginEngineFamily(engine) : null;
    if (family) {
      // 本机多账号插件引擎(如 Antigravity)与 Anthropic/OpenAI 一样按账号拆平并自动合成合并路由(2026-12-02 用户裁决)。
      const accounts = !agentDeviceId ? flattenableAccounts(catalog, engine.providerId) : null;
      if (accounts) {
        const expanded = accounts.map((account): FamilyMember => ({
          id: engine.providerId,
          name: engine.name,
          accountId: account.id,
          account,
        }));
        families.set(family, [...(families.get(family) ?? []), ...expanded]);
      } else {
        families.set(family, [...(families.get(family) ?? []), { id: engine.providerId, name: engine.name, ...(agentDeviceId ? { agentDeviceId } : {}) }]);
      }
    }
    const keys = ok ? pluginEngineModelKeys(engine, activeAccounts) : null;
    if (keys && keys.size > 0) engineOffers.push({ engine, ...(agentDeviceId ? { agentDeviceId } : {}), family, keys });
  };
  /**
   * 别家的插件引擎里与这一家同名的模型(2026-11-29 用户裁决：Antigravity 里的 Claude、GPT 自动算进 Anthropic、OpenAI)：
   * 这一家的成员此刻能跑的模型里，有哪个引擎也提供，那个引擎就是这一家的一个来源，只在同名的那几个模型上参与。
   * 认的是模型的身份(sourceModelKey 与 pluginEngineSourceModelKey 同一把尺)，不靠显示名猜；插件引擎自己那一家不反过来收供应商。
   */
  const sameModelSources = (family: string, members: readonly FamilyMember[]): FamilyMember[] => {
    if (engineOffers.length === 0) return [];
    const keys = new Set<string>();
    for (const member of members) {
      if (!member.view) continue;
      const source = {
        ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
        ...(member.accountId ? { accountId: member.accountId } : {}),
      };
      for (const item of runnableProviderModels(catalog, member.view, source, member.account)) keys.add(item.key);
    }
    if (keys.size === 0) return [];
    return engineOffers
      .filter((offer) => offer.family !== family && [...offer.keys].some((key) => keys.has(key)))
      .map((offer): FamilyMember => ({
        id: offer.engine.providerId, name: offer.engine.name,
        ...(offer.agentDeviceId ? { agentDeviceId: offer.agentDeviceId } : {}),
        sameModelsOnly: true,
      }));
  };
  for (const view of views) if (!folds.hiddenBase.has(view.id)) add(view);
  for (const { deviceId, providers } of others) {
    for (const view of providers) if (!folds.hiddenOther.get(deviceId)?.has(view.id)) add(view, deviceId);
  }
  for (const engine of catalog.pluginEngines ?? []) addPluginEngine(engine);
  for (const [deviceId, engines] of catalog.remotePluginEngines ?? []) {
    for (const engine of engines) addPluginEngine(engine, deviceId);
  }
  const hidden = new Set(config.hiddenAuto ?? []);
  const switchOff = new Set(config.autoSwitchOff ?? []);
  const routes: ModelGroupSourceRoute[] = [];
  for (const [family, found] of families) {
    const id = `${MODEL_GROUP_AUTO_PREFIX}${family}`.slice(0, MODEL_GROUP_LIMITS.id);
    // 成员是谁仍按连接自动定；用户排过先后、填过权重、暂停过的，按他存的来(没排到的新成员排在后面)。
    // 升级兼容：旧版整供应商停用/排序记录自动继承给刚拆平的本机账号成员，直到用户单独调整。
    const saved = config.autoSources?.[id] ?? [];
    const rank = new Map(saved.map((source, index) => [modelGroupSourceKey(source), { index, source }]));
    const savedFor = (source: Pick<ModelGroupSource, 'providerId' | 'agentDeviceId' | 'accountId'>) => {
      const exact = rank.get(modelGroupSourceKey(source));
      if (exact) return { ...exact, exact: true as const };
      const whole = source.accountId ? rank.get(modelGroupSourceKey({ providerId: source.providerId })) : undefined;
      return whole ? { ...whole, exact: false as const } : undefined;
    };
    const offKeys = new Set<string>();
    for (const member of found) {
      const source = {
        providerId: member.id,
        ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
        ...(member.accountId ? { accountId: member.accountId } : {}),
      };
      if (savedFor(source)?.source.off) offKeys.add(memberSourceKey(member));
    }
    // 本家自有成员默认按优先级档位稳定排好(主力订阅在前 → 企业 BYOK / 共享在备用 → 个人按量 API Key 在兜底)，
    // 即使供应商列表里曾把 BYOK 拖到前面，自动合成路由默认仍优先订阅；用户调过 autoSources 的照用户存的来。
    const own = withoutRepeatedAccounts(found, catalog, offKeys)
      .map((member, index) => ({
        member,
        index,
        rank: modelGroupTierRank(defaultModelGroupSourceTier({
          providerId: member.id,
          agentDeviceId: member.agentDeviceId,
          provider: member.view,
          accountPayAsYouGo: Boolean(member.account?.apiConnectionId),
        })),
      }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(({ member }) => member);
    if (own.length === 0) continue;
    // 只并同名模型的来源排在这一家自己的成员后面(用户排过的按他排的)，同样算一个来源：自己一个连接 + 一个这样的来源也合成一条。
    const members = [...own, ...sameModelSources(family, own)];
    if (single ? members.length !== 1 : members.length < 2) continue;
    const detected = members.map(({ id: providerId, agentDeviceId, accountId, sameModelsOnly, account }) => ({
      source: {
        providerId,
        ...(agentDeviceId ? { agentDeviceId } : {}),
        ...(accountId ? { accountId } : {}),
        ...(sameModelsOnly ? { sameModelsOnly } : {}),
      } satisfies ModelGroupSource,
      accountPayAsYouGo: Boolean(account?.apiConnectionId),
    }));
    const ordered = detected
      .map(({ source, accountPayAsYouGo }, index) => ({ source, accountPayAsYouGo, index, saved: savedFor(source) }))
      .sort((a, b) => (a.saved ? a.saved.index : saved.length + a.index) - (b.saved ? b.saved.index : saved.length + b.index) || a.index - b.index)
      .map(({ source, accountPayAsYouGo, saved: kept }): ModelGroupSource => ({
        ...source,
        ...(kept?.source.off ? { off: true } : {}),
        ...(kept?.source.weight ? { weight: kept.source.weight } : {}),
        // 整供应商旧记录的 tier 只继承给订阅账号，不把订阅档位误继承给新并入账号池的按量 API Key。
        ...(kept?.source.tier && (kept.exact || !accountPayAsYouGo) ? { tier: kept.source.tier } : {}),
      }));
    routes.push({
      id,
      name: autoSourceRouteName(family, own),
      strategy: config.autoStrategy?.[id] ?? 'expiring',
      sources: ordered.slice(0, MODEL_GROUP_LIMITS.candidates),
      ...(switchOff.has(id) ? { autoSwitch: false as const } : {}),
      ...(config.autoExceptions?.[id]?.length ? { exceptions: config.autoExceptions[id] } : {}),
      ...(Object.keys(config.autoModelShown?.[id] ?? {}).length > 0 ? { modelShown: config.autoModelShown![id] } : {}),
      auto: true,
      ...(hidden.has(id) ? { hidden: true as const } : {}),
    });
  }
  return routes;
}

/**
 * 模型的身份：认不出是同一个的不合并，不靠显示名猜。这几种写法算同一个模型(model-groups.md §3.4：带不带厂商前缀
 * 视为同一个)：桥接前缀(chatgpt/ 等)；连接自己声明的发送前要去掉的前缀(routing.modelIdRewrite.stripPrefix)；
 * 转接入口与组织连接在模型前加的那一段「厂商/」「连接名/」(openai/gpt-x、byok-连接名/gpt-x)。只去掉恰好一段前缀：
 * 多级路径(accounts/x/models/y)是那个入口自己的编号方式，原样保留。不分大小写。
 */
export function sourceModelKey(view: ProviderView, agent: AgentKind, modelId: string): string {
  const declared = view.routing?.[agent]?.modelIdRewrite?.stripPrefix;
  const id = (declared && modelId.startsWith(declared) ? modelId.slice(declared.length) : modelId).toLowerCase();
  return unifiedModelKeyId(id.replace(/^[a-z0-9][a-z0-9._-]*\/([^/]+)$/, '$1'));
}

/** 展开出来的路由 id 与模型一一对应、稳定不变；每次选路都要重新展开，算过的直接用(有上限)。 */
const expandedIds = new Map<string, string>();
const expandedId = (routeId: string, modelKey: string) => {
  const key = `${routeId}\u0000${modelKey}`;
  let id = expandedIds.get(key);
  if (!id) {
    id = `${MODEL_GROUP_EXPANDED_PREFIX}${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
    if (expandedIds.size >= 4096) expandedIds.clear();
    expandedIds.set(key, id);
  }
  return id;
};

export function pluginEngineSourceModelKey(modelId: string): string {
  return unifiedModelKeyId(modelId.toLowerCase().replace(/^[a-z0-9][a-z0-9._-]*\/([^/]+)$/, '$1'));
}

/** 把手动建的供应商路由里仍指向整池的本机多账号成员拆平为单账号来源，避免嵌套两层自动。 */
function flattenManualSourceRoute(route: ModelGroupSourceRoute, catalog: SourceCatalog): ModelGroupSourceRoute {
  let changed = false;
  const seen = new Set<string>();
  const flattened: ModelGroupSource[] = [];
  for (const source of route.sources) {
    if (!source.agentDeviceId && !source.accountId) {
      const accounts = flattenableAccounts(catalog, source.providerId);
      if (accounts) {
        changed = true;
        for (const account of accounts) {
          const { tier: wholeTier, ...sourceRest } = source;
          const item: ModelGroupSource = {
            ...sourceRest,
            ...(wholeTier && !account.apiConnectionId ? { tier: wholeTier } : {}),
            accountId: account.id,
          };
          const key = modelGroupSourceKey(item);
          if (seen.has(key)) continue;
          seen.add(key);
          flattened.push(item);
        }
        continue;
      }
    }
    const key = modelGroupSourceKey(source);
    if (seen.has(key)) continue;
    seen.add(key);
    flattened.push(source);
  }
  return changed ? { ...route, sources: flattened.slice(0, MODEL_GROUP_LIMITS.candidates) } : route;
}

/**
 * 一条供应商路由展开成每个模型一条普通路由：成员里谁提供这个模型，谁就是这条的来源(顺序同成员顺序)。
 *
 * 「不显示」与「停用」是两件事(2026-11-29 用户裁决，与供应商页的两根轴同义)：
 *   - 显示只管模型选择器里列不列，真源在界面那一侧：选择器按成员各自的显示开关判断(有一个参与的成员显示就显示)，
 *     这里不读那些开关，只带上用户在这条路由里单独定的(route.modelShown)——定为不显示的标为隐藏(照样展开、照样带上
 *     全部来源，已经选了它的任务照样解析)，定为显示的标上 shown(选择器不再按成员的开关把它收起)。
 *   - 停用：成员里停用的模型不成为这条路由的来源；提供它的参与成员都停用了，就不展开，记在 stopped 里给设置页单独列出。
 */
export function expandSourceRouteDetail(route: ModelGroupSourceRoute, catalog: SourceCatalog): {
  routes: ModelGroupRoute[];
  stopped: { model: string; name: string }[];
} {
  type ExpandedItem = { candidate: ModelGroupCandidate; view?: ProviderView; account?: SourceCatalogAccount; off?: boolean };
  // whole：有整个并进来的成员提供这个模型。只并同名模型的来源(source.sameModelsOnly)不带来新模型：只有它提供的不展开。
  const byModel = new Map<string, { name: string; items: ExpandedItem[]; whole: boolean }>();
  const stopped = new Map<string, string>();
  const push = (key: string, name: string, item: ExpandedItem, whole: boolean) => {
    const entry = byModel.get(key) ?? { name, items: [], whole };
    // 名字用整个并进来的成员的叫法(这一家自己的叫法)，不管谁排在前面。
    if (whole && !entry.whole) { entry.name = name; entry.whole = true; }
    entry.items.push(item);
    byModel.set(key, entry);
  };
  for (const source of route.sources) {
    const whole = !source.sameModelsOnly;
    if (pluginEngineKeyFromProviderId(source.providerId)) {
      const engine = locationPluginEngines(catalog, source.agentDeviceId).find((item) => item.providerId === source.providerId);
      const ok = engine && (source.agentDeviceId ? usableRemotePluginEngine(engine) : usableLocalPluginEngine(engine));
      if (!engine || !ok) continue;
      // 插件引擎的模型只有「关闭」一种(收在「已停用」里)，没有单独的显示开关。
      // 被取消参与的成员停用了什么与这条路由无关：到它那里启用也不会让路由多一个能用的来源。
      // 只并同名模型的来源停用了什么也无关：那个模型在这条路由里有没有，看的是这一家自己的成员。
      for (const model of source.off || !whole ? [] : engine.disabledModels ?? []) {
        const key = pluginEngineSourceModelKey(model.id);
        if (!stopped.has(key)) stopped.set(key, model.displayName || model.id);
      }
      const hasLocalPool = !source.agentDeviceId && Boolean(catalog.localAccounts?.has(source.providerId));
      const poolAccounts = hasLocalPool ? (catalog.localAccounts?.get(source.providerId) ?? []) : null;
      const activePoolAccounts = !source.agentDeviceId ? activeLocalPluginEngineAccounts(catalog, source.providerId) : null;
      if (!source.agentDeviceId && source.accountId && poolAccounts !== null) {
        const named = poolAccounts.find((item) => item.id === source.accountId);
        if (!named || named.paused === true) continue;
      } else if (!source.agentDeviceId && !source.accountId && activePoolAccounts !== null && activePoolAccounts.length === 0) {
        continue;
      }
      const account = !source.agentDeviceId && source.accountId
        ? poolAccounts?.find((item) => item.id === source.accountId)
        : undefined;
      const models = engine.models.length > 0
        ? engine.models
        : (engine.defaultModelAllowed !== false ? [{ id: PLUGIN_ENGINE_DEFAULT_MODEL, displayName: PLUGIN_ENGINE_DEFAULT_MODEL }] : []);
      const seen = new Set<string>();
      for (const model of models) {
        if (!isPluginEngineModelSelectable(engine, model.id)) continue;
        if (source.accountId) {
          if (account?.supportedModelIds && model.id !== PLUGIN_ENGINE_DEFAULT_MODEL && !account.supportedModelIds.has(model.id)) continue;
        } else if (!localPluginEngineAccountsOfferModel(activePoolAccounts, model.id)) {
          continue;
        }
        const key = pluginEngineSourceModelKey(model.id);
        if (seen.has(key)) continue;
        const candidate: ModelGroupCandidate = {
          agentKind: 'acp', providerId: engine.providerId, model: model.id,
          ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}),
          ...(source.accountId ? { accountId: source.accountId } : {}),
          ...(source.off ? { off: true } : {}),
          ...(source.weight ? { weight: source.weight } : {}),
          ...(source.tier ? { tier: source.tier } : {}),
        };
        if (catalog.pluginEngineAvailable && !catalog.pluginEngineAvailable(candidate, engine)) continue;
        seen.add(key);
        push(key, model.displayName || model.id, { candidate, account, off: source.off }, whole);
      }
      continue;
    }
    const views = locationViews(catalog, source.agentDeviceId);
    const view = views.find((item) => item.id === source.providerId);
    if (!view || !usable(view)) continue;
    const account = !source.agentDeviceId && source.accountId
      ? catalog.localAccounts?.get(source.providerId)?.find((item) => item.id === source.accountId)
      : undefined;
    const allowed = locationAgents(catalog, source.agentDeviceId).filter((agent): agent is AgentKind => agent in GROUP_KIND);
    for (const agent of source.off || !whole ? [] : allowed) {
      for (const model of view.models?.[agent] ?? []) {
        const key = sourceModelKey(view, agent, model.id);
        if (model.disabled && !stopped.has(key)) stopped.set(key, model.name ?? key);
      }
    }
    for (const { key, name, candidate } of runnableProviderModels(catalog, view, source, account)) {
      push(key, name, { candidate, view, account, off: source.off }, whole);
    }
  }
  const expanded = [...byModel].filter(([, entry]) => entry.whole);
  const deduplicateCandidates = (items: readonly ExpandedItem[]): ModelGroupCandidate[] => {
    if (!route.auto || items.length < 2) return items.map((item) => item.candidate);
    const keysOf = items.map((item) => accountKeysFor(item.view, item.candidate.accountId, item.account));
    // 自动路由按模型展开时同样做账号去重：远端成员若其账号全部已被未停用的本机成员（含拆平后的多个本机账号）覆盖，
    // 展开到本机已能跑的共同模型时不再把同一份配额重复放进候选列表。
    const singleCovers = (outerIndex: number, innerIndex: number) => {
      const outer = items[outerIndex];
      const inner = items[innerIndex];
      if (outer.off) return false;
      if (!isOwnProviderView(outer.view, outer.candidate.agentDeviceId) || !isOwnProviderView(inner.view, inner.candidate.agentDeviceId)) return false;
      if (!inner.candidate.agentDeviceId && outer.candidate.agentDeviceId) return false;
      const innerKeys = keysOf[innerIndex];
      const outerKeys = keysOf[outerIndex];
      return innerKeys.length > 0 && outerKeys.length > 0 && innerKeys.every((key) => outerKeys.includes(key));
    };
    const coveredByActiveLocals = (innerIndex: number) => {
      const inner = items[innerIndex];
      if (!inner.candidate.agentDeviceId || !isOwnProviderView(inner.view, inner.candidate.agentDeviceId)) return false;
      const innerKeys = keysOf[innerIndex];
      if (innerKeys.length === 0) return false;
      return innerKeys.every((key) => items.some((outer, outerIndex) =>
        outerIndex !== innerIndex
        && !outer.off
        && !outer.candidate.agentDeviceId
        && isOwnProviderView(outer.view, outer.candidate.agentDeviceId)
        && keysOf[outerIndex].includes(key)));
    };
    return items
      .filter((_, index) => !coveredByActiveLocals(index)
        && !items.some((_, at) => at !== index && singleCovers(at, index) && (at < index || !singleCovers(index, at))))
      .map((item) => item.candidate);
  };
  const routes = expanded.map(([key, entry]): ModelGroupRoute => ({
    id: expandedId(route.id, key),
    name: entry.name.slice(0, MODEL_GROUP_LIMITS.name),
    strategy: route.strategy,
    candidates: deduplicateCandidates(entry.items),
    ...(route.effort ? { effort: route.effort } : {}),
    ...(route.autoSwitch === false ? { autoSwitch: false as const } : {}),
    ...(route.exceptions?.length ? { exceptions: route.exceptions } : {}),
    parent: { id: route.id, name: route.name, model: key },
    ...(route.hidden || route.modelShown?.[key] === false ? { hidden: true as const } : {}),
    ...(route.modelShown?.[key] === true ? { shown: true as const } : {}),
  }));
  return {
    routes,
    stopped: [...stopped].filter(([key]) => !byModel.get(key)?.whole)
      .map(([model, name]) => ({ model, name: name.slice(0, MODEL_GROUP_LIMITS.name) })),
  };
}

export function expandSourceRoute(route: ModelGroupSourceRoute, catalog: SourceCatalog): ModelGroupRoute[] {
  return expandSourceRouteDetail(route, catalog).routes;
}

/**
 * 存盘的配置 + 此刻的目录 = 读取方看到的配置：用户排的路由、供应商路由(用户建的与自动合成的)及其展开。
 *
 * `forSelected`：给「按已选的路由解析」的读取方(新任务与伙伴的选路、任务里撞配额或出问题时换来源)。自动合成的路由在
 * 一家只剩一个能用的连接时不再列出，但已经选了它的任务与设置要照样解析到剩下的那个来源、由它接替(2026-11-26 review)：
 * 这几家的展开也带上，标为隐藏、不进 sourceRoutes，任何列表都不显示，只能按已存的 id 找到；展开 id 与两个连接时相同，
 * 用户在它上面关掉的「出问题时自动换来源」照样生效。
 */
export function effectiveModelGroupsConfig(stored: ModelGroupsConfig, catalog: SourceCatalog | null, options?: { forSelected?: boolean }): ModelGroupsConfig {
  if (!catalog) return stored;
  const details = [...(stored.sourceRoutes ?? []).map((route) => flattenManualSourceRoute(route, catalog)), ...buildAutoSourceRoutes(catalog, stored)]
    .map((route) => ({ route, ...expandSourceRouteDetail(route, catalog) }));
  const sourceRoutes = details.map(({ route, stopped }): ModelGroupSourceRoute => (stopped.length > 0 ? { ...route, stoppedModels: stopped } : route));
  const expanded = details.flatMap((detail) => detail.routes).slice(0, MODEL_GROUP_EXPANDED_LIMIT);
  const kept = options?.forSelected
    ? buildAutoSourceRoutes(catalog, stored, true).flatMap((route) => expandSourceRoute(route, catalog))
      .slice(0, MODEL_GROUP_EXPANDED_LIMIT).map((route): ModelGroupRoute => ({ ...route, hidden: true }))
    : [];
  // 一个品牌原本只有一条连接 + 别家插件引擎借出的同名模型时，连接断开后新任务不再列出该路由；
  // 已绑定的任务仍应能接替到引擎。只在按已选路由解析时借断开的目录作模型身份锚点，展开后只保留真实可用的插件候选。
  const anchors = options?.forSelected
    ? catalog.views.filter((view) => !usable(view) && !view.removed && !view.subscriptionPoolAlias && providerFamily(view))
    : [];
  const anchorIds = new Set(anchors.map((view) => view.id));
  const recoveryCatalog: SourceCatalog | null = anchors.length > 0 ? {
    ...catalog,
    views: catalog.views.map((view) => anchorIds.has(view.id) ? { ...view, connected: true, suspended: false } : view),
    available: (candidate, views, agents) =>
      (!candidate.agentDeviceId && anchorIds.has(candidate.providerId)) || catalog.available(candidate, views, agents),
  } : null;
  const recovered = recoveryCatalog
    ? buildAutoSourceRoutes(recoveryCatalog, stored)
      .filter((route) => !sourceRoutes.some((listed) => listed.id === route.id) && route.sources.some((source) => source.sameModelsOnly))
      .flatMap((route) => {
        const lending = new Set(route.sources.filter((source) => source.sameModelsOnly && !source.off).map(modelGroupSourceKey));
        return expandSourceRoute(route, recoveryCatalog).map((child) => ({
          ...child,
          candidates: child.candidates.filter((candidate) => candidate.agentKind === 'acp' && lending.has(modelGroupSourceKey(candidate))),
          hidden: true as const,
        })).filter((child) => child.candidates.length > 0 && !kept.some((item) => item.id === child.id));
      })
    : [];
  return {
    ...stored,
    routes: [...stored.routes, ...expanded, ...kept, ...recovered.slice(0, MODEL_GROUP_EXPANDED_LIMIT)],
    ...(sourceRoutes.length > 0 ? { sourceRoutes } : {}),
  };
}
