import { routeSelectionGuidance } from '../shared/routeSelectionGuidance.js';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult } from '../lizi_xdtHelperMcpServer.js';
import { okPayload, errorPayload } from './_payload.js';
import { LOCAL_AGENT_DEVICE, toHostAgentDeviceId } from './create_worker.js';

type ModelMembershipSource = 'account-catalog' | 'public-catalog' | 'user-configured';

export interface ModelDescriptor {
  id: string;
  label: string;
  providers?: Array<{ id: string; name: string; modelDetails?: { membershipSource?: ModelMembershipSource } }>;
  defaultProviderId?: string | null;
}

type ModelTier = 'budget' | 'standard';

interface TaggedModel {
  id: string;
  label: string;
  tier: ModelTier;
  providers?: Array<{ provider_id: string; provider_name: string; membership_source?: ModelMembershipSource }>;
  default_provider_id?: string | null;
}

function isBudgetWireModel(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  return (
    (id.startsWith('openai-codex/') && id.length > 'openai-codex/'.length) ||
    (id.startsWith('codex/') && id.length > 'codex/'.length)
  );
}

function isMembershipSource(value: unknown): value is ModelMembershipSource {
  return value === 'account-catalog' || value === 'public-catalog' || value === 'user-configured';
}

function tagTier(models: ModelDescriptor[] | undefined): TaggedModel[] | undefined {
  if (!models) return undefined;
  return models.map((m) => ({
    id: m.id,
    label: m.label,
    tier: isBudgetWireModel(m.id) ? 'budget' : 'standard',
    ...(m.providers
      ? {
          providers: m.providers.map((provider) => {
            const source = provider.modelDetails?.membershipSource;
            return {
              provider_id: provider.id,
              provider_name: provider.name,
              ...(isMembershipSource(source) ? { membership_source: source } : {}),
            };
          }),
        }
      : {}),
    ...(m.defaultProviderId !== undefined
      ? { default_provider_id: m.defaultProviderId }
      : {}),
  }));
}

export interface PluginEngineDescriptor {
  providerId: string;
  name: string;
  available: boolean;
  message?: string;
  models: Array<{ id: string; label: string; efforts?: string[] }>;
}

export interface AvailableCustomRouteSummary {
  id: string;
  name: string;
  note?: string;
  models: string[];
  strategy: string;
  effort?: string;
  sources: number;
  available?: boolean;
}

export interface AvailableMergedProviderRouteSummary {
  id: string;
  name: string;
  parentName: string;
  strategy: string;
  sources: number;
}

export interface AvailableModelGroupSummary {
  id: string;
  name: string;
  kind?: 'custom' | 'merged_provider';
  note?: string;
  models?: string[];
  effort?: string;
  parentName?: string;
  strategy: string;
  sources: number;
  available?: boolean;
}

export interface ListAvailableModelsDeps {
  getSessionContext?: () => { sessionId?: string; hostCaller?: unknown };
  listAvailableModels: (params: {
    agent?: 'claude-code' | 'codex' | 'pi' | 'acp';
    callerSessionId?: string;
    overview?: { query: string; scenario: 'all' | 'project'; days: 7 | 30; offset: number };
    executionDeviceId?: string;
    agentDeviceId?: string | null;
  }) => Promise<ControlResult<{
    agentDeviceId?: string | null;
    overview?: Record<string, unknown>;
    modelCatalogInvalidations?: true;
    backgroundCatalogInvalidations?: true;
    locations?: Array<{ agentDeviceId: string; name: string }>;
    codex?: ModelDescriptor[];
    claude_code?: ModelDescriptor[];
    pi?: ModelDescriptor[];
    pluginEngineCatalogUnavailable?: true;
    pluginEngines?: PluginEngineDescriptor[];
    customRoutes?: AvailableCustomRouteSummary[];
    mergedProviderRoutes?: AvailableMergedProviderRouteSummary[];
    modelGroups?: AvailableModelGroupSummary[];
  }, string>>;
}

function toToolAgentDeviceId(value: string | null): string {
  return value ?? LOCAL_AGENT_DEVICE;
}

const CUSTOM_ROUTE_SELECTION_GUIDANCE = routeSelectionGuidance('custom_routes', 'model_group');

const DESCRIPTION = [
  '列出当前 host 可用的自定义路由（优先展示）及每个 agent 的 model id 目录候选, 用于切换模型、send_to_session 新建普通任务、create_worker / create_workers 或 set_session_runtime / set_worker_runtime 前查看可选项。列入目录不保证上游账号准入。',
  'Codex 和 Claude Code 支持的 model 完全不同, 不可跨用。',
  '',
  '普通任务使用 device 选择任务电脑、provider_device_id 选择供应商位置；execution_device_id / agent_device_id 是兼容旧名。位置参数同时给新旧名时必须一致。',
  '传 query（如 neon）或 overview=true 返回精简事实。choices 含匹配的合并路由、混合组和直连，select 为普通任务参数；按 sources、pools 引用读各成员额度。组可能调用其它型号。目录可用性不保证准入。历史计数不是明确偏好。时间戳为毫秒。next_offset 可继续查看。旧接口字段说明仅适用于未开启精简查询时。',
  '参数:',
  '- agent: 可选, codex / claude-code / pi / acp; 不传返全部(含 custom_routes 与 plugin_engines)',
  '- device: 可选，任务和文件所在电脑，取 list_machines 的 machines.computers[].deviceId；local 为本机。旧名 execution_device_id 继续支持。',
  '- provider_device_id: 可选，模型供应商位置，取 locations[].provider_device_id；local 相对 device 指定的任务电脑。不传 device 时保留当前任务的模型位置。旧名 agent_device_id 继续支持。',
  '',
  '返回值:',
  '- custom_routes（排在最前）: 用户自建的自定义路由 [{id, name, note?, models, strategy, effort?, sources, available?}]。send_to_session(create)、set_session_runtime、create_worker / create_workers 与 set_worker_runtime 均可传 model_group: id 按路由自动选路并持续托管（跨电脑建任务或建 Worker 传该目标电脑的 custom_routes[].id 亦可）。当用户说「换成某某路由」「找某某去做…」或未指定具体模型时，优先按 name 和 note 选用匹配的 custom_routes。',
  '- selection_guidance: 存在 custom_routes 时返回选型优先级提示。',
  '- device: 显式查询的任务电脑；provider_device_id: 实际模型位置；locations: 其他可选供应商位置。agent_device_id 保留为旧名。send_to_session 使用同一 device、provider_device_id 和 model；Worker 仍用 execution_device_id、agent_device_id。',
  '- codex: Codex agent 的可用 model 列表 [{id, label, tier, providers, default_provider_id}]',
  '- claude_code: Claude Code agent 的可用 model 列表 [{id, label, tier, providers, default_provider_id}]',
  '- pi: Pi agent 的可用 model 列表 [{id, label, tier, providers, default_provider_id}]',
  '- plugin_engines: 不传 agent 或 agent="acp" 时列出所查位置开放的插件执行引擎 [{provider_id, name, available, message?, models:[{id, label, efforts?}]}]。available=false 的引擎当前不能用。新建普通任务时 agent_kind 传 acp，沿用同一 device 与 provider_device_id；创建 Worker 时 agent 传 acp，沿用同一 execution_device_id 与 agent_device_id。跨电脑工作设备须为同账号电脑；模型来源按工作电脑可用且获授权的目录选择。两者均从同一次查询选 provider_id、model 和 effort；model 省略或为 default 时由引擎选择。',
  '- plugin_engine_catalog_unavailable: true 表示未能取得插件目录，不等于没有插件引擎，已返回的内置模型仍有效。',
  '- providers: 当前已连接且在目录中声明该模型的来源 [{provider_id, provider_name, membership_source?}]。本机新建普通任务可用 send_to_session 的可选 provider_id 指定本机连接；需要指定连接时先确认工具声明该参数。省略时沿用原选路。创建 Worker 可传给 create_worker/create_workers。',
  '- membership_source: 该来源的选型依据。account-catalog = 当前或恢复的账号目录列出；public-catalog = 仅公共 Pi 目录候选；user-configured = 用户显式添加。缺失表示未知（旧 host 或其它路由），不表示不支持。账号目录也可能过期，最终准入由上游决定。',
  '从具体 ChatGPT 订阅候选中自主选型时，在用户允许的型号、来源和位置范围内优先 account-catalog；不要把公共候选当成账号已支持。保留用户明确选择与显式添加的型号，不凭目录缺席拒绝，也不据此切换到 API key、付费网关或其它账号。',
  '- default_provider_id: 未显式选择来源时 host 当前解析出的默认来源；providers 只有一项时直接使用该项。',
  '- merged_provider_routes: 按供应商合并的路由展开项 [{id, name, parent_name, strategy, sources}]，同样可传给 model_group: id；与用户自建的 custom_routes 分离列出（旧 host 仍可能只返回扁平 model_groups）。',
  '',
  'tier 字段 (用于精准选型, 不要靠 label 推断):',
  "- tier='budget': openai-codex/ 或 codex/ 前缀的 gateway 折扣路由 (如 openai-codex/gpt-5.5、codex/gpt-5.5)",
  "- tier='standard': 官方原版 (如 gpt-5.5)",
  '选型规则: 用户明确要求折扣路由 → 选 tier=budget 的模型; 说「官方 / 原版 / 普通版」→ 选 tier=standard。',
  '默认规则: 用户只报模型名 (如 "gpt-5.5") 时, 一律默认 tier=standard (官方原版); 只有用户明确要求折扣路由才允许选 tier=budget。',
  '注意 budget 与 standard 可能 label 同名 (都叫 GPT-5.5), 必须用 tier 区分, 不能只看 label。',
  'tier=budget 仅在 Codex「API key 模式」下可用; OAuth 模式下 create_worker 会返 BUDGET_MODEL_REQUIRES_API_MODE。用户要 budget 档时, 若被拒就如实告知需切到 API key 模式。',
].join('\n');

export function registerListAvailableModelsTool(
  registry: XdtHelperToolRegistry,
  deps: ListAvailableModelsDeps,
): void {
  registry.register({
    name: 'list_available_models',
    category: 'control',
    description: DESCRIPTION,
    inputShape: {
      query: z.string().trim().min(1).max(128).optional().describe('查型号、组或来源，大小写不敏感'),
      overview: z.boolean().optional().describe('只读精简目录、额度、默认和近期使用'),
      scenario: z.enum(['all', 'project']).optional().describe('project 按项目任务统计，作为开发场景近似'),
      days: z.union([z.literal(7), z.literal(30)]).optional().describe('最近使用天数，默认 7'),
      offset: z.number().int().nonnegative().optional().describe('精简结果分页偏移'),
      device: z.string().trim().min(1).max(128).optional().describe('任务所在电脑，取 list_machines 的 machines.computers[].deviceId；查询在这台电脑创建任务可用的模型。省略保持当前任务的位置。'),
      provider_device_id: z.string().trim().min(1).max(128).optional().describe('模型供应商所在电脑；local 相对 device 指定的任务电脑。agent_device_id 为兼容旧名。'),
      agent: z
        .enum(['codex', 'claude-code', 'pi', 'acp'])
        .optional()
        .describe('可选, 只查某一 agent 的 model 列表(acp = 插件引擎); 不传返全部'),
      agent_device_id: z
        .string()
        .trim()
        .min(1)
        .max(128)
        .optional()
        .describe('可选, 模型位置: locations[].agent_device_id 或 "local"；指定工作电脑时相对它，否则不传跟 Lead'),
      execution_device_id: z.string().trim().min(1).max(128).optional()
        .describe('兼容旧名；优先用 device 指定任务电脑，查询它可用的模型与远程供应商'),
    },
    handler: async ({ query, overview, scenario, days, offset, agent, agent_device_id, execution_device_id, device, provider_device_id }) => {
      if ((device !== undefined && execution_device_id !== undefined && device !== execution_device_id)
        || (provider_device_id !== undefined && agent_device_id !== undefined && provider_device_id !== agent_device_id))
        return errorPayload('INVALID_ARGS', '设备参数与兼容旧名不一致，请只指定一个任务位置和一个供应商位置。');
      execution_device_id = device ?? execution_device_id;
      agent_device_id = provider_device_id ?? agent_device_id;
      const context = deps.getSessionContext?.();
      const callerSessionId = context?.sessionId;
      const compact = query || overview || scenario || days || offset !== undefined;
      if (compact && (!callerSessionId || context?.hostCaller))
        return errorPayload('PERMISSION_DENIED', '精简查询只对获准的任务开放。');
      const result = await deps.listAvailableModels({
        ...(compact ? { overview: { query: query ?? '', scenario: scenario ?? 'all', days: days ?? 7, offset: offset ?? 0 } } : {}),
        agent,
        ...(callerSessionId ? { callerSessionId } : {}),
        ...(execution_device_id !== undefined ? { executionDeviceId: execution_device_id } : {}),
        ...toHostAgentDeviceId(agent_device_id),
      });
      if (!result.ok) {
        if (result.errorCode === 'HOST_NOT_READY') {
          return errorPayload('HOST_NOT_READY', `${BRAND_NAME} 主进程协同服务尚未就绪。`);
        }
        return errorPayload(
          result.errorCode === 'PERMISSION_DENIED' || result.errorCode.startsWith('REMOTE_AGENT_') || result.errorCode === 'UNSUPPORTED_CAPABILITY' ? result.errorCode : 'INTERNAL',
          result.message,
        );
      }
      if (compact) {
        if (!result.overview) return errorPayload('UNSUPPORTED_CAPABILITY', '当前入口未提供精简查询，请省略精简参数查看原目录。');
        return okPayload(result.overview);
      }
      const hasStructuredRoutes = result.customRoutes !== undefined || result.mergedProviderRoutes !== undefined;
      return okPayload({
        ...(execution_device_id !== undefined ? { device: execution_device_id } : {}),
        ...(result.agentDeviceId !== undefined
          ? { provider_device_id: toToolAgentDeviceId(result.agentDeviceId), agent_device_id: toToolAgentDeviceId(result.agentDeviceId) }
          : {}),
        ...(result.customRoutes?.length
          ? {
              custom_routes: result.customRoutes.map((route) => ({
                id: route.id,
                name: route.name,
                ...(route.note ? { note: route.note } : {}),
                models: route.models,
                strategy: route.strategy,
                ...(route.effort ? { effort: route.effort } : {}),
                sources: route.sources,
                ...(route.available !== undefined ? { available: route.available } : {}),
              })),
              selection_guidance: CUSTOM_ROUTE_SELECTION_GUIDANCE,
            }
          : {}),
        ...(result.locations
          ? {
              locations: result.locations.map((location) => ({
                provider_device_id: location.agentDeviceId,
                agent_device_id: location.agentDeviceId,
                name: location.name,
              })),
            }
          : {}),
        codex: tagTier(result.codex),
        claude_code: tagTier(result.claude_code),
        pi: tagTier(result.pi),
        ...(result.pluginEngineCatalogUnavailable ? { plugin_engine_catalog_unavailable: true } : {}),
        ...(!result.pluginEngineCatalogUnavailable && (agent === 'acp' || result.pluginEngines?.length)
          ? {
              plugin_engines: (result.pluginEngines ?? []).map((engine) => ({
                provider_id: engine.providerId,
                name: engine.name,
                available: engine.available,
                ...(engine.message ? { message: engine.message } : {}),
                models: engine.models,
              })),
            }
          : {}),
        ...(result.mergedProviderRoutes?.length
          ? {
              merged_provider_routes: result.mergedProviderRoutes.map((route) => ({
                id: route.id,
                name: route.name,
                parent_name: route.parentName,
                strategy: route.strategy,
                sources: route.sources,
              })),
            }
          : {}),
        ...(!hasStructuredRoutes && result.modelGroups?.length ? { model_groups: result.modelGroups } : {}),
      });
    },
  });
}
