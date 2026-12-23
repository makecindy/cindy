import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import type { TeammateCapabilityKind, TeammateVoiceRequest } from './bot_capabilities.js';
import { errorPayload, okPayload } from './_payload.js';

const teammateIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe('目标伙伴的精确 ID（来自 list_agents 或 list_teammates，不带设备前缀）。');

const modelRouteSelectionSchema = z.strictObject({
  id: z.string().min(1).max(2048).describe('get_app_default_model 返回的已启用 route id（具体模型或自定义路由）。'),
  effort: z.string().max(64).optional().describe('仅具体模型可填；自定义路由请省略。'),
  fastMode: z.union([z.boolean(), z.literal('ultrafast')]).optional(),
});

const wallpaperUpdateSchema = z.union([
  z.strictObject({
    follow_app: z.literal(true).describe('恢复跟随应用全局壁纸。'),
  }),
  z.strictObject({
    wallpaper_id: z.string().min(1).max(128).nullable().optional().describe('内置壁纸 ID，或 null 恢复跟随应用。'),
    wallpaper_overlay: z.number().finite().min(0).max(1).optional(),
    wallpaper_visibility: z.number().finite().min(0).max(1).nullable().optional(),
    desktop_visibility: z.number().finite().min(0).max(1).nullable().optional(),
    wallpaper_blur: z.number().finite().min(0).max(40).nullable().optional(),
    wallpaper_motion: z.enum(['static', 'dynamic']).optional(),
  }).refine(
    (value) =>
      value.wallpaper_id !== undefined ||
      value.wallpaper_overlay !== undefined ||
      value.wallpaper_visibility !== undefined ||
      value.desktop_visibility !== undefined ||
      value.wallpaper_blur !== undefined ||
      value.wallpaper_motion !== undefined,
    '至少指定一项壁纸设置。',
  ),
]);

export const teammateControlOperationSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('pause') }),
  z.strictObject({ action: z.literal('resume') }),
  z.strictObject({ action: z.literal('restart') }),
  z.strictObject({ action: z.literal('retry_invitation') }),
  z.strictObject({
    action: z.literal('set_cloud_sync'),
    enabled: z.boolean().describe('true 开启云端同步；false 关闭云端同步（仅保留本机）。'),
    clear_cloud: z.boolean().optional().describe('仅在 enabled=false 时生效：true 同时清除云端历史与副本。'),
  }),
  z.strictObject({
    action: z.literal('project_repository'),
    retry: z.boolean().optional().describe('省略或 false 为只读检查伙伴项目 Git 仓库状态；true 尝试重新初始化。'),
  }),
]);

export const teammateProfileOperationSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get') }),
  z
    .strictObject({
      action: z.literal('update'),
      expected_version: z.number().int().positive().describe('先调用 action="get" 读取当前 profile.version，提交时传入防止覆盖并发修改。'),
      name: z.string().trim().min(1).max(200).optional(),
      description: z.string().max(12000).optional(),
      identity_source: z.string().max(12000).optional(),
      user_context_source: z.string().max(12000).optional(),
      avatar: z.string().min(1).max(256).optional(),
      avatar_color: z.string().min(1).max(64).optional(),
      expected_avatar: z.string().max(256).optional(),
      model_chain: z
        .array(modelRouteSelectionSchema)
        .min(1)
        .max(5)
        .nullable()
        .optional()
        .describe('伙伴模型：传 1 项路由对象覆盖默认模型，或传 null 清空覆盖并跟随伙伴默认模型。'),
      memory_enabled: z.boolean().optional().describe('开关该伙伴的长期记忆。'),
      input_handoff: z.boolean().optional().describe('允许/禁止该伙伴在必要时请求本机登录与保密输入代填。'),
      wallpaper: wallpaperUpdateSchema.optional().describe('设置伙伴专属壁纸或恢复跟随应用壁纸。'),
    })
    .refine(
      (value) =>
        value.name !== undefined ||
        value.description !== undefined ||
        value.identity_source !== undefined ||
        value.user_context_source !== undefined ||
        value.avatar !== undefined ||
        value.avatar_color !== undefined ||
        value.model_chain !== undefined ||
        value.memory_enabled !== undefined ||
        value.input_handoff !== undefined ||
        value.wallpaper !== undefined,
      '至少指定一项要修改的资料或设置。',
    ),
]);

const capabilityKindSchema = z.enum(['skill', 'mcp', 'toolset', 'feature']);
const skillSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

export const teammateCapabilityOperationSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('list_capabilities'),
    kind: capabilityKindSchema,
    query: z.string().max(200).optional(),
  }),
  z.strictObject({
    action: z.literal('set_capability'),
    kind: capabilityKindSchema,
    id: z.string().min(1).max(512),
    joined: z.boolean(),
  }),
  z.strictObject({ action: z.literal('list_skills') }),
  z.strictObject({ action: z.literal('read_skill'), slug: skillSlugSchema }),
  z.strictObject({
    action: z.literal('save_skill'),
    slug: skillSlugSchema,
    name: z.string().trim().min(1).max(64),
    description: z.string().trim().min(1).max(280),
    body: z.string().min(1).max(64 * 1024),
    expected_updated_at: z.string().max(64).optional(),
  }),
  z.strictObject({
    action: z.literal('set_skill_enabled'),
    slug: skillSlugSchema,
    enabled: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('delete_skill'),
    slug: skillSlugSchema,
  }),
  z.strictObject({ action: z.literal('restore_standard_skills') }),
  z.strictObject({
    action: z.literal('list_projects'),
    include_available: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('set_project'),
    project_id: z.string().regex(/^[a-f0-9]{64}$/),
    linked: z.boolean(),
  }),
]);

export const teammateMemoryOperationSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), query: z.string().max(200).optional() }),
  z.strictObject({ action: z.literal('read'), filename: z.string().min(1).max(256) }),
  z.strictObject({
    action: z.literal('update'),
    filename: z.string().min(1).max(256),
    title: z.string().max(1000),
    body: z.string().max(40_000),
    expected_updated_at: z.string().min(1).max(64),
  }),
  z.strictObject({
    action: z.literal('delete'),
    filename: z.string().min(1).max(256),
    expected_updated_at: z.string().min(1).max(64),
  }),
]);

const speechRouteSchema = z.strictObject({
  modelId: z.string().min(1).max(256),
  providerId: z.string().max(256).optional(),
  agent: z.enum(['claude-code', 'codex', 'pi']).optional(),
  protocol: z.enum(['openai', 'elevenlabs', 'minimax', 'qwen-tts', 'dashscope-tts']).optional(),
});

export const teammateVoiceOperationSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('inspect') }),
  z.strictObject({ action: z.literal('voices'), route: speechRouteSchema }),
  z
    .strictObject({
      action: z.literal('apply'),
      revision: z.string().length(64),
      selection: speechRouteSchema
        .extend({ voice: z.string().min(1).max(256), speed: z.number().positive().optional() })
        .nullable()
        .optional(),
      sentence_playback: z.boolean().nullable().optional(),
    })
    .refine(
      (value) => value.selection !== undefined || value.sentence_playback !== undefined,
      '请提供 selection 或 sentence_playback。',
    ),
]);

const discordChannelAccessSchema = z.strictObject({
  channels: z.array(
    z.strictObject({
      guildId: z.string().min(1).max(128),
      channelId: z.string().min(1).max(128),
      allowMembers: z.boolean().optional(),
    }),
  ),
  guilds: z
    .array(
      z.strictObject({
        guildId: z.string().min(1).max(128),
        enabled: z.boolean(),
        mode: z.enum(['all', 'selected']),
        allowMembers: z.boolean().optional(),
        savedChannels: z
          .array(
            z.strictObject({
              channelId: z.string().min(1).max(128),
              allowMembers: z.boolean().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

export const teammateChannelOperationSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('list_groups'), connection_id: z.string().min(1).max(200) }),
  z.strictObject({
    action: z.literal('set_group_activation'),
    connection_id: z.string().min(1).max(200),
    chat_id: z.string().min(1).max(256),
    mode: z.enum(['mention', 'always']),
  }),
  z.strictObject({ action: z.literal('list_discord_channels'), connection_id: z.string().min(1).max(200) }),
  z.strictObject({
    action: z.literal('set_discord_channel_access'),
    connection_id: z.string().min(1).max(200),
    access: discordChannelAccessSchema,
  }),
  z.strictObject({ action: z.literal('list_lanes'), connection_id: z.string().min(1).max(200) }),
  z.strictObject({
    action: z.literal('reset_lane'),
    connection_id: z.string().min(1).max(200),
    session_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),
  }),
  z.strictObject({
    action: z.literal('adopt_personal_bot'),
    channel: z.enum(['telegram', 'feishu', 'wecom', 'dingtalk', 'discord', 'imessage']),
  }),
  z.strictObject({ action: z.literal('remove_connection'), connection_id: z.string().min(1).max(200) }),
  z.strictObject({ action: z.literal('set_wechat_companion'), assigned: z.boolean() }),
  z.strictObject({
    action: z.literal('set_x_companion'),
    assigned: z.boolean(),
    expected_bot_id: z.string().max(200).nullable().optional(),
  }),
]);

export type TeammateControlOperation = z.infer<typeof teammateControlOperationSchema>;
export type TeammateProfileOperation = z.infer<typeof teammateProfileOperationSchema>;
export type TeammateCapabilityOperation = z.infer<typeof teammateCapabilityOperationSchema>;
export type TeammateMemoryOperation = z.infer<typeof teammateMemoryOperationSchema>;
export type TeammateVoiceOperation = z.infer<typeof teammateVoiceOperationSchema>;
export type TeammateChannelOperation = z.infer<typeof teammateChannelOperationSchema>;

export interface TeammateManagementCaller {
  callerSessionId: string;
  callerSessionInstanceId?: string;
  teammateId: string;
}

export interface TeammateManagementCallbacks {
  deleteTeammate(
    params: TeammateManagementCaller & {
      confirmName: string;
      keepLocalProject: boolean;
    },
  ): Promise<ControlResult<Record<string, unknown>, string>>;
  controlTeammate(
    params: TeammateManagementCaller & {
      operation: TeammateControlOperation;
    },
  ): Promise<ControlResult<Record<string, unknown>, string>>;
  manageProfile(
    params: TeammateManagementCaller & {
      operation: TeammateProfileOperation;
    },
  ): Promise<ControlResult<Record<string, unknown>, string>>;
  manageCapabilities(
    params: TeammateManagementCaller & {
      operation: TeammateCapabilityOperation;
    },
  ): Promise<ControlResult<Record<string, unknown>, string>>;
  manageMemory(
    params: TeammateManagementCaller & {
      operation: TeammateMemoryOperation;
    },
  ): Promise<ControlResult<Record<string, unknown>, string>>;
  manageVoice(
    params: TeammateManagementCaller & {
      request: TeammateVoiceRequest;
    },
  ): Promise<ControlResult<Record<string, unknown>, string>>;
  manageChannels(
    params: TeammateManagementCaller & {
      operation: TeammateChannelOperation;
    },
  ): Promise<ControlResult<Record<string, unknown>, string>>;
}

export const TEAMMATE_MANAGEMENT_TOOL_NAMES = [
  'delete_teammate',
  'control_teammate',
  'manage_teammate_profile',
  'manage_teammate_capabilities',
  'manage_teammate_memory',
  'manage_teammate_voice',
  'manage_teammate_channels',
] as const;

const READ_ACTIONS_BY_TOOL: Record<string, ReadonlySet<string>> = {
  manage_teammate_profile: new Set(['get']),
  manage_teammate_capabilities: new Set(['list_capabilities', 'list_skills', 'read_skill', 'list_projects']),
  manage_teammate_memory: new Set(['list', 'read']),
  manage_teammate_voice: new Set(['inspect', 'voices']),
  manage_teammate_channels: new Set(['list', 'list_groups', 'list_discord_channels', 'list_lanes']),
};

export function isTeammateManagementWriteAction(tool: string | undefined, args: unknown): boolean {
  if (!tool) return false;
  if (tool === 'delete_teammate') return true;
  if (tool === 'control_teammate') {
    const operation =
      args && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, unknown>).operation
        : undefined;
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) return true;
    const op = operation as Record<string, unknown>;
    return !(op.action === 'project_repository' && op.retry !== true);
  }
  const readActions = READ_ACTIONS_BY_TOOL[tool];
  if (!readActions) return false;
  const operation =
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>).operation
      : undefined;
  const action =
    operation && typeof operation === 'object' && !Array.isArray(operation)
      ? (operation as Record<string, unknown>).action
      : undefined;
  return typeof action !== 'string' || !readActions.has(action);
}

function requireLocalTask(context: LiziMcpSessionContext): {
  callerSessionId: string;
  callerSessionInstanceId?: string;
} | null {
  if (!context.sessionId || context.remoteHostId) return null;
  return {
    callerSessionId: context.sessionId,
    ...(context.sessionInstanceId ? { callerSessionInstanceId: context.sessionInstanceId } : {}),
  };
}

function unavailableCaller(context: LiziMcpSessionContext) {
  if (context.remoteHostId) {
    return errorPayload('LOCAL_SESSION_REQUIRED', '伙伴管理仅支持在本机 Cindy 任务中调用，不支持 SSH 远端任务。');
  }
  return errorPayload('NO_SESSION_CONTEXT', '当前调用未绑定有效的本机 Cindy 任务。');
}

export function registerTeammateManagementTools(
  registry: XdtHelperToolRegistry,
  deps: {
    getSessionContext: () => LiziMcpSessionContext;
    callbacks: Partial<TeammateManagementCallbacks>;
  },
): void {
  const { getSessionContext, callbacks } = deps;

  if (callbacks.deleteTeammate) registry.register({
    name: 'delete_teammate',
    category: 'bots',
    description:
      '永久删除指定的伙伴（支持本机伙伴及云端离线伙伴），与设置页删除流程一致。'
      + '先用 list_agents 或 list_teammates 核对 teammate_id 和当前显示名并填入 confirm_name；'
      + 'keep_local_project=true 保留该伙伴的工作区为普通本地项目与任务历史，默认 false 同时清理工作区与任务历史并回收 worktree。'
      + '不能删除当前调用任务自身绑定的伙伴。删除风险固定为逐次确认，不可恢复。',
    inputShape: {
      teammate_id: teammateIdSchema,
      confirm_name: z.string().trim().min(1).max(200).describe('待删除伙伴的当前完整显示名，用于防误删校验。'),
      keep_local_project: z.boolean().optional().describe('是否将伙伴工作区保留为普通本地项目并保留任务历史；默认 false。'),
    },
    handler: async ({ teammate_id, confirm_name, keep_local_project }) => {
      const ctx = getSessionContext();
      const caller = requireLocalTask(ctx);
      if (!caller) return unavailableCaller(ctx);
      const result = await callbacks.deleteTeammate!({
        ...caller,
        teammateId: teammate_id,
        confirmName: confirm_name,
        keepLocalProject: keep_local_project === true,
      });
      return result.ok ? okPayload(result) : errorPayload(result.errorCode, result.message);
    },
  });

  if (callbacks.controlTeammate) registry.register({
    name: 'control_teammate',
    category: 'bots',
    description:
      '控制指定伙伴的生命周期、云同步与项目仓库：pause（暂停）、resume（恢复）、restart（重启运行态）、retry_invitation（重试入职/欢迎）、'
      + 'set_cloud_sync（开关云同步，关闭时可选 clear_cloud=true 清除云端副本）、project_repository（检查或 retry=true 重新初始化伙伴项目 Git 仓库）。'
      + '不能暂停或重启当前调用任务自身绑定的伙伴。所有变更操作均需逐次确认。',
    inputShape: {
      teammate_id: teammateIdSchema,
      operation: teammateControlOperationSchema,
    },
    handler: async ({ teammate_id, operation }) => {
      const ctx = getSessionContext();
      const caller = requireLocalTask(ctx);
      if (!caller) return unavailableCaller(ctx);
      const result = await callbacks.controlTeammate!({
        ...caller,
        teammateId: teammate_id,
        operation,
      });
      return result.ok ? okPayload(result) : errorPayload(result.errorCode, result.message);
    },
  });

  if (callbacks.manageProfile) registry.register({
    name: 'manage_teammate_profile',
    category: 'bots',
    description:
      '读取或修改任意指定伙伴的资料、人设、关于我、头像、模型选择、记忆开关、本机保密输入代填开关与伙伴壁纸。'
      + 'action="get" 只读返回当前状态与 profile.version；action="update" 需携带 expected_version。'
      + '修改 model_chain 前先调用 get_app_default_model 获取可用 route id，传 1 项路由对象或 null 恢复跟随伙伴默认模型。写操作需逐次确认。',
    inputShape: {
      teammate_id: teammateIdSchema,
      operation: teammateProfileOperationSchema,
    },
    handler: async ({ teammate_id, operation }) => {
      const ctx = getSessionContext();
      const caller = requireLocalTask(ctx);
      if (!caller) return unavailableCaller(ctx);
      const result = await callbacks.manageProfile!({
        ...caller,
        teammateId: teammate_id,
        operation,
      });
      return result.ok ? okPayload(result) : errorPayload(result.errorCode, result.message);
    },
  });

  if (callbacks.manageCapabilities) registry.register({
    name: 'manage_teammate_capabilities',
    category: 'bots',
    description:
      '管理任意指定伙伴的能力（skill/mcp/toolset/feature）、个人技能（list_skills / read_skill / save_skill / set_skill_enabled / delete_skill / restore_standard_skills）与关联项目（list_projects / set_project）。'
      + '读操作自动放行，所有写/删/启停操作均需逐次确认。',
    inputShape: {
      teammate_id: teammateIdSchema,
      operation: teammateCapabilityOperationSchema,
    },
    handler: async ({ teammate_id, operation }) => {
      const ctx = getSessionContext();
      const caller = requireLocalTask(ctx);
      if (!caller) return unavailableCaller(ctx);
      const result = await callbacks.manageCapabilities!({
        ...caller,
        teammateId: teammate_id,
        operation,
      });
      return result.ok ? okPayload(result) : errorPayload(result.errorCode, result.message);
    },
  });

  if (callbacks.manageMemory) registry.register({
    name: 'manage_teammate_memory',
    category: 'bots',
    description:
      '查看、编辑或删除任意指定伙伴的长期记忆条目（list / read / update / delete）。'
      + 'update 与 delete 须传入从 read 获取的 expected_updated_at，防止覆盖并发修改，且均需逐次确认。',
    inputShape: {
      teammate_id: teammateIdSchema,
      operation: teammateMemoryOperationSchema,
    },
    handler: async ({ teammate_id, operation }) => {
      const ctx = getSessionContext();
      const caller = requireLocalTask(ctx);
      if (!caller) return unavailableCaller(ctx);
      const result = await callbacks.manageMemory!({
        ...caller,
        teammateId: teammate_id,
        operation,
      });
      return result.ok ? okPayload(result) : errorPayload(result.errorCode, result.message);
    },
  });

  if (callbacks.manageVoice) registry.register({
    name: 'manage_teammate_voice',
    category: 'bots',
    description:
      '查看或配置任意指定伙伴的语音模型、音色与逐句朗读设置（inspect / voices / apply）。'
      + 'apply 需传入 inspect 返回的 revision，且需逐次确认。',
    inputShape: {
      teammate_id: teammateIdSchema,
      operation: teammateVoiceOperationSchema,
    },
    handler: async ({ teammate_id, operation }) => {
      const ctx = getSessionContext();
      const caller = requireLocalTask(ctx);
      if (!caller) return unavailableCaller(ctx);
      const request: TeammateVoiceRequest =
        operation.action === 'apply'
          ? {
              action: 'apply',
              revision: operation.revision,
              ...(operation.selection !== undefined ? { selection: operation.selection } : {}),
              ...(operation.sentence_playback !== undefined ? { sentencePlayback: operation.sentence_playback } : {}),
            }
          : operation;
      const result = await callbacks.manageVoice!({
        ...caller,
        teammateId: teammate_id,
        request,
      });
      return result.ok ? okPayload(result) : errorPayload(result.errorCode, result.message);
    },
  });

  if (callbacks.manageChannels) registry.register({
    name: 'manage_teammate_channels',
    category: 'bots',
    description:
      '查看或管理任意指定伙伴的消息平台渠道绑定（飞书、企业微信、钉钉、Telegram、Discord、iMessage、个人微信与 X）：'
      + '支持查看连接/群组/Discord 频道/活跃会话通道，以及修改群触发模式、Discord 频道访问、重置会话通道、认领已有个人机器人、解绑连接、切换微信/X 绑定伙伴。'
      + '不读取也不接受明文 Token/AppSecret 或扫码凭证；所有变更操作均需逐次确认。',
    inputShape: {
      teammate_id: teammateIdSchema,
      operation: teammateChannelOperationSchema,
    },
    handler: async ({ teammate_id, operation }) => {
      const ctx = getSessionContext();
      const caller = requireLocalTask(ctx);
      if (!caller) return unavailableCaller(ctx);
      const result = await callbacks.manageChannels!({
        ...caller,
        teammateId: teammate_id,
        operation,
      });
      return result.ok ? okPayload(result) : errorPayload(result.errorCode, result.message);
    },
  });
}

export type { TeammateCapabilityKind };
