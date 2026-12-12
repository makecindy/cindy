export type ImDefaultBuiltinAgentKind = 'claude-code' | 'codex' | 'pi';
export type ImDefaultAgentKind = ImDefaultBuiltinAgentKind | 'acp';
export type ImDefaultPermissionMode =
  'ask' | 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
/**
 * 回答形态。card = 流式卡片(现状); text = 纯文本, 整段一次性发送, 不带过程记录。
 * 当前只有飞书消费这个字段。
 */
export type ImReplyFormat = 'card' | 'text';
export type ImDefaultEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type ImDefaultSettingsChannel =
  'feishu' | 'slack' | 'discord' | 'wechat' | 'telegram' | 'dingtalk' | 'wecom' | 'imessage';

export interface ImDefaultAgentSettings {
  agentDeviceId?: string | null;
  providerId: string | null;
  model: string;
  effort: ImDefaultEffort;
}

export interface ImDefaultPluginEngineSettings {
  agentDeviceId?: string | null;
  providerId: string | null;
  model: string;
  effort: ImDefaultEffort | '';
}

export type ImDefaultAgentSettingsMap = Record<ImDefaultBuiltinAgentKind, ImDefaultAgentSettings> & {
  acp?: ImDefaultPluginEngineSettings;
};

export const IM_DEFAULT_PLUGIN_ENGINE_SETTINGS: ImDefaultPluginEngineSettings = {
  providerId: null,
  model: '',
  effort: '',
};

export interface ImDefaultSettings {
  agentKind: ImDefaultAgentKind;
  permissionMode: ImDefaultPermissionMode;
  /**
   * 回答形态(当前仅 feishu 消费)。缺省 'card', 存量用户升级后行为不变。
   *
   * 'text' 走纯文本消息: 回答一次性整段发出、超长按平台上限切片; 工具进度不进
   * 聊天, 也不出现「过程记录」。授权 / 命令等交互卡片不受影响。
   */
  replyFormat: ImReplyFormat;
  groupPermissionMode: ImDefaultPermissionMode;
  modelGroup?: string | null;
  agents: ImDefaultAgentSettingsMap;
}

export type ImDefaultSettingsPatch = Omit<Partial<ImDefaultSettings>, 'agents'> & {
  agents?: Partial<ImDefaultAgentSettingsMap>;
};

export interface ImDefaultSettingsState extends ImDefaultSettings {
  automaticModel?: boolean;
  isCustomized: boolean;
  customizedKeys: string[];
  defaults: ImDefaultSettings;
}

export const IM_DEFAULT_SETTINGS: ImDefaultSettings & { agentKind: ImDefaultBuiltinAgentKind } = {
  agentKind: 'claude-code',
  permissionMode: 'auto',
  replyFormat: 'card',
  groupPermissionMode: 'auto',
  agents: {
    'claude-code': {
      providerId: null,
      model: '',
      effort: 'high',
    },
    codex: {
      providerId: null,
      model: '',
      effort: 'high',
    },
    pi: {
      providerId: null,
      model: '',
      effort: 'high',
    },
  },
};

export const IM_DEFAULT_SETTINGS_CHANNELS: readonly ImDefaultSettingsChannel[] = [
  'feishu',
  'slack',
  'discord',
  'wechat',
  'telegram',
  'dingtalk',
  'wecom',
  'imessage',
];

export const IM_DEFAULT_EFFORT_OVERRIDES: Readonly<Partial<Record<string, ImDefaultEffort>>> = {
  'claude-opus-4-8': 'xhigh',
  'codex/gpt-5.5': 'high',
};

const BUILTIN_AGENT_KINDS = new Set<ImDefaultBuiltinAgentKind>(['claude-code', 'codex', 'pi']);
const AGENT_KINDS = new Set<ImDefaultAgentKind>(['claude-code', 'codex', 'pi', 'acp']);
const EFFORTS = new Set<ImDefaultEffort>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);
const PERMISSION_MODES = new Set<ImDefaultPermissionMode>([
  'ask',
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
]);

const REPLY_FORMATS = new Set<ImReplyFormat>(['card', 'text']);

export const WECHAT_UNSUPPORTED_PERMISSION_MODES: readonly ImDefaultPermissionMode[] = [
  'acceptEdits',
  'bypassPermissions',
];

export const UNCONDITIONAL_TURN_POLICY_CHANNELS: readonly ImDefaultSettingsChannel[] = ['wechat'];

export function isUnconditionalTurnPolicyChannel(channel: ImDefaultSettingsChannel): boolean {
  return UNCONDITIONAL_TURN_POLICY_CHANNELS.includes(channel);
}

export function isImDefaultBuiltinAgentKind(value: unknown): value is ImDefaultBuiltinAgentKind {
  return typeof value === 'string' && BUILTIN_AGENT_KINDS.has(value as ImDefaultBuiltinAgentKind);
}

export function isImDefaultAgentKind(value: unknown): value is ImDefaultAgentKind {
  return typeof value === 'string' && AGENT_KINDS.has(value as ImDefaultAgentKind);
}

export function isImDefaultEffort(value: unknown): value is ImDefaultEffort {
  return typeof value === 'string' && EFFORTS.has(value as ImDefaultEffort);
}

export function isImDefaultPluginEngineEffort(value: unknown): value is ImDefaultEffort | '' {
  return value === '' || isImDefaultEffort(value);
}

export function activeImDefaultAgentSettings(
  settings: ImDefaultSettings,
): ImDefaultAgentSettings | ImDefaultPluginEngineSettings {
  if (settings.agentKind === 'acp') {
    return settings.agents.acp ?? IM_DEFAULT_PLUGIN_ENGINE_SETTINGS;
  }
  return settings.agents[settings.agentKind];
}

export function isImDefaultPermissionMode(value: unknown): value is ImDefaultPermissionMode {
  return typeof value === 'string' && PERMISSION_MODES.has(value as ImDefaultPermissionMode);
}

export function isImReplyFormat(value: unknown): value is ImReplyFormat {
  return typeof value === 'string' && REPLY_FORMATS.has(value as ImReplyFormat);
}

export function isWechatUnsupportedPermissionMode(
  value: unknown,
): value is ImDefaultPermissionMode {
  return isImDefaultPermissionMode(value) && WECHAT_UNSUPPORTED_PERMISSION_MODES.includes(value);
}

export function isImDefaultSettingsChannel(value: unknown): value is ImDefaultSettingsChannel {
  return (
    typeof value === 'string' &&
    IM_DEFAULT_SETTINGS_CHANNELS.includes(value as ImDefaultSettingsChannel)
  );
}
