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
  '查询当前任务可用的模型。Codex、Claude Code、Pi、ACP 的型号不可跨引擎使用。',
  '传 query（如 neon）或 overview=true 查看精简目录。choices 含合并路由、智能组和直连，select 是普通任务选择参数；sources 和 pools 给出成员的来源及额度。组可能调用其它型号。历史频率不代表偏好。时间戳为毫秒，next_offset 用于翻页。',
  'device 是任务电脑，取 list_machines 返回的 deviceId。provider_device_id 是该电脑可用的供应商位置，取 locations。local 相对任务电脑。省略时沿用当前位置；execution_device_id、agent_device_id 是兼容旧名。',
  '原目录返回 custom_routes、merged_provider_routes（旧宿主用 model_groups），可将 id 传给 model_group 托管选路。引擎列表为 codex、claude_code、pi、plugin_engines。查不到插件目录时 plugin_engine_catalog_unavailable=true；引擎 unavailable 时不能用。',
  '普通任务用 send_to_session 或 set_session_runtime 选 device、provider_device_id、agent_kind、model；Worker 用 execution_device_id、agent_device_id、agent。直连可传目录内 provider_id（以目标工具支持为准），否则沿用默认来源。ACP 的 model 省略或填 default 时由引擎选择。',
  'providers[].membership_source 为 account-catalog、public-catalog 或 user-configured，省略表示未知。订阅优先按账号目录判断，目录列出也不保证准入；不可自行改用按量或其它账号。',
  '仅在用户明确选折扣路由时使用 tier=budget（Codex API key 模式）。官方或仅点名型号用 tier=standard；两者可能同名。保留用户显式添加或指定的型号。',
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
