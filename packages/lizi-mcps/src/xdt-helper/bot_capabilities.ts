import { z } from "zod";
import type { XdtHelperToolRegistry } from "../lizi_xdtHelperToolRegistry.js";
import type { ControlResult, LiziMcpSessionContext } from "../types.js";
import { errorPayload, okPayload } from "./_payload.js";

export const teammateProfilePatch = z.strictObject({
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(12000).optional(),
  avatar: z.string().min(1).max(256).optional(),
  avatarFile: z.enum(['avatar.png', 'avatar.jpg', 'avatar.webp']).optional().describe('Image in your own .cindy/settings folder. Apply separately with expectedAvatar and expectedVersion.'),
  expectedAvatar: z.string().max(256).optional(),
  userContextSource: z.string().max(12000).optional(),
  identitySource: z.string().max(12000).optional(),
  modelChain: z.array(z.strictObject({
    id: z.string().min(1).max(2048).describe('Enabled route id from get_app_default_model.'),
    effort: z.string().max(64).optional().describe('Only for a concrete model. Omit for a custom route, which uses its own effort configuration.'),
    fastMode: z.union([z.boolean(), z.literal('ultrafast')]).optional(),
  })).min(1).max(5).nullable().optional().describe('This buddy\'s model: supply exactly one route (extra routes are validated but only the first is saved), stored in modelChainOverride; null clears that override and follows the buddy default model, which is the application default unless a separate buddy default is set.'),
});

const speechRoute = z.strictObject({
  modelId: z.string().min(1).max(256),
  providerId: z.string().max(256).optional(),
  agent: z.enum(['claude-code', 'codex', 'pi']).optional(),
  protocol: z.enum(['openai', 'elevenlabs', 'minimax', 'qwen-tts', 'dashscope-tts']).optional(),
});
const voiceRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('inspect') }),
  z.strictObject({ action: z.literal('voices'), route: speechRoute }),
  z.strictObject({ action: z.literal('apply'), revision: z.string().length(64),
    selection: speechRoute.extend({ voice: z.string().min(1).max(256), speed: z.number().positive().optional() }).nullable().optional(),
    sentencePlayback: z.boolean().nullable().optional() }),
]);
export type TeammateVoiceRequest = z.infer<typeof voiceRequest>;
export const groupRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('inspect'), group: z.string().trim().min(1).max(512) }),
  z.strictObject({ action: z.literal('apply'), group: z.string().trim().min(1).max(512),
    connectionRef: z.string().regex(/^[a-f0-9]{12}$/), revision: z.string().max(100),
    replyMode: z.enum(['always', 'mention']) }),
]);
export type TeammateGroupRequest = z.infer<typeof groupRequest>;
export interface TeammateGroupBinding {
  connectionRef: string;
  group: string;
  name: string;
  assignedToSelf: boolean;
  revision: string;
  replyMode: 'always' | 'mention';
}
export interface BotCapabilityCallbacks {
  removePersonalSkill?(input: { callerSessionId: string; slug: string }): Promise<ControlResult<{ changed: boolean }, string>>;
  restoreStandard?(input: { callerSessionId: string }): Promise<ControlResult<{ changed: boolean }, string>>;
  voice?(input: { callerSessionId: string; request: TeammateVoiceRequest }): Promise<ControlResult<{ result: unknown }, string>>;
  iMessageGroup?(input: { callerSessionId: string; request: TeammateGroupRequest | { action: "applyFromProject"; revision: string } }): Promise<
    ControlResult<{ groups: TeammateGroupBinding[] }, string>>;
  /** Plugins omit callerSessionId; the Host then applies the ordinary-task default. */
  models?(params: { callerSessionId?: string; agentDeviceId?: string | null }): Promise<ControlResult<{
    current: AppDefaultModelRoute | null;
    location?: string | null;
    locations?: { agentDeviceId: string; name: string }[];
    available: {
      id: string;
      kind?: 'custom_route';
      name?: string;
      note?: string;
      models?: string[];
      strategy?: string;
      route: AppDefaultModelRoute;
      efforts: string[];
      supportsFastMode?: boolean;
      supportsUltrafastMode?: boolean;
      teammateOnly?: true;
      engine?: string;
      displayName?: string;
    }[];
    pluginEngineCatalogUnavailable?: true;
  }, string>>;
  setDefaultModel?(params: { callerSessionId?: string; id: string; effort?: string; fastMode?: boolean | 'ultrafast' }): Promise<ControlResult<{
    current: AppDefaultModelRoute;
  }, string>>;
  /** Host resolves the caller; tools never accept another Bot's id or raw config. */
  inspect?(params: { callerSessionId: string }): Promise<ControlResult<{ state: BotControlState }, string>>;
  updateProfile?(params: z.infer<typeof teammateProfilePatch> & {
    callerSessionId: string;
    fromProject?: true;
  }): Promise<ControlResult<{ effective: "next-turn" }, string>>;
  list(params: {
    callerSessionId: string;
    kind: TeammateCapabilityKind;
    query?: string;
  }): Promise<
    ControlResult<
      {
        capabilities: {
          id: string;
          name: string;
          description: string;
          joined: boolean;
          available: boolean;
        }[];
      },
      string
    >
  >;
  select(params: {
    callerSessionId: string;
    kind: TeammateCapabilityKind;
    id: string;
    joined: boolean;
  }): Promise<
    ControlResult<{ effective: "next-turn"; joined: boolean }, string>
  >;
}

/**
 * `feature` covers this teammate's own `memory` switch. The others reference shared installations.
 */
export type TeammateCapabilityKind = "skill" | "mcp" | "toolset" | "feature";

export interface AppDefaultModelRoute {
  harness: 'claude' | 'codex' | 'pi' | 'acp'; providerId: string | null;
  model: string; effort: string; fastMode: boolean | 'ultrafast';
  agentDeviceId?: string | null;
  modelGroup?: string;
  modelGroupName?: string;
}

export interface BotControlState {
  settings?: { directory: string | null; device: string; permissionMode: string | null; permissionAuthority: 'host' };
  conversations?: {
    scope: 'local';
    teammateId: string;
    connections: { channel: string; connectionId?: string; status: string; group?: string; replyMode?: string }[];
    connectionsAvailable: boolean;
    guidance: string;
  };
  profile: { id: string; name: string; description: string; identitySource: string; version: number; avatar?: string; userContextSource?: string };
  session: { id: string; workingDir: string | null; remoteHostId: string | null };
  model: { source: "override" | "default"; candidates: { harness: string; providerId?: string | null; model: string; modelGroup?: string; modelGroupName?: string }[] };
  memory: { enabled: boolean; scope: "self" };
  references: { skills: string[]; mcpServers: string[]; toolsets: string[] };
}

/** Shared by the core prompt's self-knowledge and the profile tools' descriptions; details live in read_teammate_skill. */
export const TEAMMATE_CONTROL_GUIDANCE = [
  'Use `get_teammate_state` to inspect your profile, stable chat, configured model candidates, memory switch and capability references. Candidates and references are not proof of the model or tools running this turn; the live runtime and registered tools are authoritative. Empty references do not mean you have no Skills: the shared core and your personal shelf are separate.',
  'Use `update_teammate_profile` when the user asks to change your name, introduction, identity or your own model selection. Read the current version first and patch only the requested fields; for modelChain read `get_app_default_model` first and supply exactly one route (a buddy uses a single model; backup models are no longer used), or null to clear modelChainOverride and follow the buddy default model (it follows the application default unless the user set a separate buddy default). Saves apply next turn and never change the application default, other buddies, Skills, memory or chat history. Details: `read_teammate_skill` name=models.',
].join('\n');

/** @deprecated Internal compatibility export; new teammate guidance uses the product name. */
export const BOT_CONTROL_GUIDANCE = TEAMMATE_CONTROL_GUIDANCE;

const FIND_BOT_CAPABILITIES_CORE =
  "按需查找应用已有的 Skill、MCP 连接或内置工具集，返回可用性和当前伙伴是否已加入；kind=feature 列出自己的记忆开关。";
const FIND_BOT_CAPABILITIES_PLUGIN_SENTENCE =
  "插件用已安装插件网关的 ghost_list / ghost_info 发现并直接按现有授权调用。";

/**
 * Local Cindy sessions keep the plugin/`ghost_*` sentence byte-identical.
 * SSH Claude/Codex mount `cindy_helper` but not the `cindy` gateway, so that
 * sentence must be omitted or the model is told to call unreachable tools.
 */
export function buildFindBotCapabilitiesDescription(cindyAvailable = true): string {
  return cindyAvailable
    ? `${FIND_BOT_CAPABILITIES_CORE}${FIND_BOT_CAPABILITIES_PLUGIN_SENTENCE}`
    : FIND_BOT_CAPABILITIES_CORE;
}

export function withCindyGatedBotToolDescriptions<T extends { name: string; description?: string }>(
  tools: readonly T[],
  cindyAvailable: boolean,
): T[] {
  if (cindyAvailable) return [...tools];
  return tools.map((tool) =>
    tool.name === "find_teammate_capabilities"
      ? { ...tool, description: buildFindBotCapabilitiesDescription(false) }
      : tool,
  );
}

/** Shared capability discovery keeps schemas out of the companion's initial context. */
export function registerBotCapabilityTools(
  registry: XdtHelperToolRegistry,
  deps: {
    getSessionContext: () => LiziMcpSessionContext;
    callbacks: BotCapabilityCallbacks;
    cindyAvailable?: boolean;
  },
): void {
  registerAppDefaultModelTools(registry, deps);
  if (deps.callbacks.inspect) registry.register({
    name: "get_teammate_state",
    category: "bots",
    description: TEAMMATE_CONTROL_GUIDANCE + '\n用户私聊中还返回本机消息平台连接与跨渠道历史检索指引。按话题接续时使用 profile.id 作为 history 工具的 teammate_id，不需要用户先点名渠道；连接不证明旧记录归属。',
    inputShape: {},
    handler: async () => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId) return errorPayload("NOT_A_BOT_SESSION", "当前调用未绑定伙伴任务");
      const result = await deps.callbacks.inspect!({ callerSessionId });
      return result.ok ? okPayload({ state: result.state }) : errorPayload(result.errorCode, result.message);
    },
  });
  if (deps.callbacks.removePersonalSkill) registry.register({
    name: 'remove_teammate_personal_skill',
    category: 'bots',
    description: 'Remove one active personal project skill requested by the owner. Inspect its ownership with list_teammate_skills first, then reread the list.',
    inputShape: { slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) },
    handler: async ({ slug }) => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId) return errorPayload('NOT_A_BOT_SESSION', '当前调用未绑定伙伴任务');
      const result = await deps.callbacks.removePersonalSkill!({ callerSessionId, slug });
      return result.ok ? okPayload({ changed: result.changed }) : errorPayload(result.errorCode, result.message);
    },
  });
  if (deps.callbacks.restoreStandard) registry.register({
    name: 'restore_teammate_standard_skills',
    category: 'bots',
    description: 'Repair missing standard project skills. Keep personal files, own rules and explicit disables. Read the project skill shelf afterwards.',
    inputShape: {},
    handler: async () => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId) return errorPayload('NOT_A_BOT_SESSION', '当前调用未绑定伙伴任务');
      const result = await deps.callbacks.restoreStandard!({ callerSessionId });
      return result.ok ? okPayload({ changed: result.changed }) : errorPayload(result.errorCode, result.message);
    },
  });
  if (deps.callbacks.voice) registry.register({
    name: 'configure_teammate_voice',
    category: 'bots',
    description: 'Read your voice preference, source and available speech models, list voices for a model, or apply your selection and sentence playback with the observed revision.',
    inputShape: { request: voiceRequest },
    handler: async ({ request }) => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId) return errorPayload('NOT_A_BOT_SESSION', '当前调用未绑定伙伴任务');
      const result = await deps.callbacks.voice!({ callerSessionId, request });
      return result.ok ? okPayload({ result: result.result }) : errorPayload(result.errorCode, result.message);
    },
  });
  if (deps.callbacks.iMessageGroup) registry.register({
    name: 'configure_teammate_imessage_group',
    category: 'bots',
    description: 'Inspect a named local authorized iMessage group in your direct user conversation. To receive that group, apply its exact GUID, connection reference, revision and reply mode. The host verifies the server and callback before switching. Other chats keep their routes.',
    inputShape: { request: z.union([groupRequest, z.strictObject({ action: z.literal('applyFromProject'), revision: z.string().min(1).max(100) })]) },
    handler: async ({ request }) => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId) return errorPayload('NOT_A_BOT_SESSION', '当前调用未绑定伙伴任务');
      const result = await deps.callbacks.iMessageGroup!({ callerSessionId, request });
      return result.ok ? okPayload({ groups: result.groups }) : errorPayload(result.errorCode, result.message);
    },
  });
  if (deps.callbacks.updateProfile) registry.register({
    name: "update_teammate_profile",
    category: "bots",
    description: TEAMMATE_CONTROL_GUIDANCE,
    inputShape: {
      ...teammateProfilePatch.shape,
      fromProject: z.literal(true).optional().describe('Apply .cindy/settings/profile.json in your own project at this expectedVersion. Use alone with expectedVersion.'),
    },
    handler: async (input) => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId) return errorPayload("NOT_A_BOT_SESSION", "当前调用未绑定伙伴任务");
      if ((input.fromProject && Object.keys(input).length !== 2) || Object.keys(input).length < 2)
        return errorPayload("INVALID_PARAMS", "请选择要修改的资料");
      const result = await deps.callbacks.updateProfile!({ ...input, callerSessionId });
      return result.ok ? okPayload({ effective: result.effective }) : errorPayload(result.errorCode, result.message);
    },
  });
  const kind = z.enum(["skill", "mcp", "toolset", "feature"]);
  registry.register({
    name: "find_teammate_capabilities",
    category: "bots",
    description: buildFindBotCapabilitiesDescription(deps.cindyAvailable !== false),
    inputShape: { kind, query: z.string().max(200).optional() },
    handler: async (input) => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId)
        return errorPayload("NOT_A_BOT_SESSION", "当前调用未绑定伙伴任务");
      const result = await deps.callbacks.list({ ...input, callerSessionId });
      return result.ok
        ? okPayload({ capabilities: result.capabilities })
        : errorPayload(result.errorCode, result.message);
    },
  });
  registry.register({
    name: "set_teammate_capability",
    category: "bots",
    description:
      "把查到的已有能力加入当前伙伴，或从当前伙伴移除。复用应用已有安装和连接，不修改共享源、凭证或全局开关。kind=feature 开关自己的记忆（memory），只在用户要求时使用。新挂载在下一轮生效；当前轮不要声称已有尚未挂载的工具。",
    inputShape: { kind, id: z.string().min(1).max(512), joined: z.boolean() },
    handler: async (input) => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId)
        return errorPayload("NOT_A_BOT_SESSION", "当前调用未绑定伙伴任务");
      const result = await deps.callbacks.select({ ...input, callerSessionId });
      return result.ok
        ? okPayload({ effective: result.effective, joined: result.joined })
        : errorPayload(result.errorCode, result.message);
    },
  });
  for (const [legacy, name] of [
    ['get_bot_state', 'get_teammate_state'],
    ['update_bot_profile', 'update_teammate_profile'],
    ['find_bot_capabilities', 'find_teammate_capabilities'],
    ['set_bot_capability', 'set_teammate_capability'],
  ]) if (registry.has(name)) registry.registerAlias(legacy, name);
}

/** The same default-model contract is available to ordinary tasks and teammates. */
export function registerAppDefaultModelTools(
  registry: XdtHelperToolRegistry,
  deps: { getSessionContext: () => LiziMcpSessionContext;
    callbacks: Pick<BotCapabilityCallbacks, 'models' | 'setDefaultModel'>;
    category?: 'settings' | 'bots'; },
): void {
  if (deps.callbacks.models) registry.register({
    name: 'get_app_default_model', category: deps.category ?? 'bots',
    description: '读取当前用户在应用中选择的默认模型（若为自定义路由则含 modelGroup / modelGroupName），以及所查询位置可用的自定义路由（kind="custom_route"，排在本机 available 最前，带 name、note、models、id="model-group:<routeId>"）和已连接、已启用且可用的内置模型与插件引擎（ACP）。不传参数默认只查本机并在 locations 中列出同账号其他在线电脑和已授权分享；传入 provider_device_id（兼容 agent_device_id）可查询指定远程电脑或分享上开放的内置模型与插件引擎。修改应用默认模型或伙伴模型链前先读此表；当用户提及路由名或用途（如「把默认模型换成专家」）时优先按 name 与 note 选用排在最前的自定义路由 id。查询不会更改设置。available 中的 id 同时绑定位置、路由或型号、来源账号与引擎；不要猜型号或启用用户关闭的型号。伙伴显式配置的模型链可能与此默认值不同。',
    inputShape: {
      provider_device_id: z.string().trim().min(1).max(128).optional()
        .describe('可选，模型供应商位置：取上次返回的 locations[].provider_device_id（同账号其他在线电脑或已授权分享），或 "local" 表示本机；省略只查本机。'),
      agent_device_id: z.string().trim().min(1).max(128).optional()
        .describe('provider_device_id 的兼容旧名；同时提供时须一致。'),
    },
    handler: async (input) => {
      const context = deps.getSessionContext();
      const callerSessionId = context.sessionId;
      if (!callerSessionId && context.hostCaller?.kind !== 'plugin') return errorPayload('NO_SESSION_CONTEXT', '当前调用未绑定任务');
      if (input.provider_device_id !== undefined && input.agent_device_id !== undefined
        && input.provider_device_id !== input.agent_device_id) {
        return errorPayload('INVALID_ARGS', 'provider_device_id 与 agent_device_id 同时提供时必须一致。');
      }
      const rawDevice = input.provider_device_id ?? input.agent_device_id;
      const agentDeviceId = rawDevice === undefined ? undefined : rawDevice === 'local' ? null : rawDevice;
      const result = await deps.callbacks.models!({
        callerSessionId,
        ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
      });
      return result.ok ? okPayload({
        current: result.current,
        ...(result.location !== undefined ? { provider_device_id: result.location ?? 'local' } : {}),
        ...(result.locations !== undefined ? {
          locations: result.locations.map((loc) => ({
            provider_device_id: loc.agentDeviceId,
            agent_device_id: loc.agentDeviceId,
            name: loc.name,
          })),
        } : {}),
        available: result.available,
        ...(result.pluginEngineCatalogUnavailable ? { plugin_engine_catalog_unavailable: true } : {}),
      }) : errorPayload(result.errorCode, result.message);
    },
  });
  if (deps.callbacks.setDefaultModel) registry.register({
    name: 'set_app_default_model', category: deps.category ?? 'bots',
    description: '用户明确要求更换应用默认模型时，使用 get_app_default_model 返回的可用自定义路由 id（model-group:<routeId>）或具体型号 id（含本机或远程/分享的内置模型与 ACP 插件引擎）保存并读回确认。作用于以后新建的普通任务；伙伴默认链与此独立，不覆盖已有任务、伙伴单独配置的模型或全局伙伴模型链。仅换当前伙伴时不要改这个全局默认值。失败后重新查询，不得声称已修改。',
    inputShape: {
      id: z.string().min(1).max(2048),
      effort: z.string().max(64).optional().describe('仅具体型号可指定。选择自定义路由时省略，沿用路由及来源的推理强度。'),
      fastMode: z.union([z.boolean(), z.literal('ultrafast')]).optional().describe('只有所选型号声明支持时可开启（ACP 插件引擎不支持 Fast）；省略保留该型号偏好。'),
    },
    handler: async (input) => {
      const context = deps.getSessionContext();
      const callerSessionId = context.sessionId;
      if (!callerSessionId && context.hostCaller?.kind !== 'plugin') return errorPayload('NO_SESSION_CONTEXT', '当前调用未绑定任务');
      const result = await deps.callbacks.setDefaultModel!({ ...input, callerSessionId });
      return result.ok ? okPayload({ current: result.current, effective: 'new-tasks-and-following-bots', overridesPreserved: true }) : errorPayload(result.errorCode, result.message);
    },
  });
}
