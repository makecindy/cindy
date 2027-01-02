export type ImDefaultBuiltinAgentKind = 'claude-code' | 'codex' | 'pi';
export type ImDefaultAgentKind = ImDefaultBuiltinAgentKind | 'acp';
export type ImDefaultPermissionMode =
  'ask' | 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
export type ImDefaultEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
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
  'persistent',
]);
const PERMISSION_MODES = new Set<ImDefaultPermissionMode>([
  'ask',
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
]);

export const WECHAT_UNSUPPORTED_PERMISSION_MODES: readonly ImDefaultPermissionMode[] = [
  'acceptEdits',
];

export const UNCONDITIONAL_TURN_POLICY_CHANNELS: readonly ImDefaultSettingsChannel[] = [];

export const OWNER_BYPASS_OPTIONAL_TURN_POLICY_CHANNELS: readonly ImDefaultSettingsChannel[] = [
  'wechat',
];

export function isUnconditionalTurnPolicyChannel(channel: ImDefaultSettingsChannel): boolean {
  return UNCONDITIONAL_TURN_POLICY_CHANNELS.includes(channel);
}

export function channelEnforcesTurnPolicyForMode(
  channel: ImDefaultSettingsChannel,
  permissionMode?: ImDefaultPermissionMode,
): boolean {
  if (isUnconditionalTurnPolicyChannel(channel)) return true;
  return (
    OWNER_BYPASS_OPTIONAL_TURN_POLICY_CHANNELS.includes(channel) &&
    permissionMode !== 'bypassPermissions'
  );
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
