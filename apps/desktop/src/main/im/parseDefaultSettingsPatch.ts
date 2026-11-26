import {
  IM_DEFAULT_PLUGIN_ENGINE_SETTINGS,
  IM_DEFAULT_SETTINGS,
  isImDefaultAgentKind,
  isImDefaultEffort,
  isImDefaultPermissionMode,
  isImDefaultPluginEngineEffort,
  isImReplyFormat,
  type ImDefaultBuiltinAgentKind,
  type ImDefaultAgentSettings,
  type ImDefaultPluginEngineSettings,
  type ImDefaultSettingsPatch,
} from '../../shared/imDefaultSettings.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function parseImDefaultSettingsPatch(raw: unknown): ImDefaultSettingsPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', 'im default settings patch required (object)');
  }
  const input = raw as Record<string, unknown>;
  const patch: ImDefaultSettingsPatch = {};
  if ('agentKind' in input) {
    if (!isImDefaultAgentKind(input.agentKind)) {
      throwIpcError('INVALID_PARAMS', 'im default agentKind invalid');
    }
    patch.agentKind = input.agentKind;
  }
  if ('permissionMode' in input) {
    if (!isImDefaultPermissionMode(input.permissionMode)) {
      throwIpcError('INVALID_PARAMS', 'im default permissionMode invalid');
    }
    patch.permissionMode = input.permissionMode;
  }
  if ('groupPermissionMode' in input) {
    if (!isImDefaultPermissionMode(input.groupPermissionMode)) {
      throwIpcError('INVALID_PARAMS', 'im default groupPermissionMode invalid');
    }
    patch.groupPermissionMode = input.groupPermissionMode;
  }
  // 飞书回答形态(card / text)。漏解析 = 开关切了没反应, 与上面两条同理。
  if ('replyFormat' in input) {
    if (!isImReplyFormat(input.replyFormat)) {
      throwIpcError('INVALID_PARAMS', 'im default replyFormat invalid');
    }
    patch.replyFormat = input.replyFormat;
  }
  if ('modelGroup' in input) {
    if (input.modelGroup === null) {
      patch.modelGroup = null;
    } else if (typeof input.modelGroup === 'string') {
      const trimmed = input.modelGroup.trim();
      if (!trimmed || trimmed.length > 128) {
        throwIpcError('INVALID_PARAMS', 'im default modelGroup invalid');
      }
      patch.modelGroup = trimmed;
    } else {
      throwIpcError('INVALID_PARAMS', 'im default modelGroup must be string or null');
    }
  }
  if ('agents' in input) {
    if (!input.agents || typeof input.agents !== 'object' || Array.isArray(input.agents)) {
      throwIpcError('INVALID_PARAMS', 'im default agents must be object');
    }
    const agentInput = input.agents as Record<string, unknown>;
    const agentsPatch: NonNullable<ImDefaultSettingsPatch['agents']> = {};
    for (const kind of ['claude-code', 'codex', 'pi'] as const) {
      if (kind in agentInput) {
        agentsPatch[kind] = parseImDefaultAgentSettings(kind, agentInput[kind]);
      }
    }
    if ('acp' in agentInput) {
      agentsPatch.acp = parseImDefaultPluginEngineSettings(agentInput.acp);
    }
    patch.agents = agentsPatch;
  }
  if ('providerId' in input || 'model' in input || 'effort' in input) {
    const legacyAgentKind = patch.agentKind ?? IM_DEFAULT_SETTINGS.agentKind;
    if (legacyAgentKind === 'acp') {
      patch.agents = {
        ...patch.agents,
        acp: parseImDefaultPluginEngineSettings(input),
      };
    } else {
      patch.agents = {
        ...patch.agents,
        [legacyAgentKind]: parseImDefaultAgentSettings(legacyAgentKind, input),
      };
    }
  }
  return patch;
}

function parseImDefaultPluginEngineSettings(raw: unknown): ImDefaultPluginEngineSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...IM_DEFAULT_PLUGIN_ENGINE_SETTINGS };
  }
  const input = raw as Record<string, unknown>;
  let agentDeviceId: string | null = null;
  if ('agentDeviceId' in input && input.agentDeviceId !== null && input.agentDeviceId !== undefined) {
    if (typeof input.agentDeviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.agentDeviceId)) {
      throwIpcError('INVALID_PARAMS', 'im default agentDeviceId invalid');
    }
    agentDeviceId = input.agentDeviceId.trim();
  }
  let providerId: string | null = null;
  if ('providerId' in input) {
    if (input.providerId !== null && typeof input.providerId !== 'string') {
      throwIpcError('INVALID_PARAMS', 'im default providerId must be string or null');
    }
    providerId =
      typeof input.providerId === 'string' && input.providerId.trim()
        ? input.providerId.trim()
        : null;
  }
  let model = '';
  if ('model' in input) {
    if (typeof input.model !== 'string' || (input.model.length > 0 && !input.model.trim())) {
      throwIpcError('INVALID_PARAMS', 'im default model required (string)');
    }
    model = input.model.trim();
  }
  let effort: ImDefaultPluginEngineSettings['effort'] = '';
  if ('effort' in input && input.effort !== undefined && input.effort !== null) {
    if (!isImDefaultPluginEngineEffort(input.effort)) {
      throwIpcError('INVALID_PARAMS', 'im default effort invalid');
    }
    effort = input.effort;
  }
  if (!providerId && !model) {
    return { ...IM_DEFAULT_PLUGIN_ENGINE_SETTINGS };
  }
  if (!pluginEngineKeyFromProviderId(providerId)) {
    throwIpcError('INVALID_PARAMS', 'im default acp providerId must be acp-plugin:<plugin>:<harness>');
  }
  if (!model) {
    throwIpcError('INVALID_PARAMS', 'im default acp model required');
  }
  return { providerId, model, effort, ...(agentDeviceId ? { agentDeviceId } : {}) };
}

function parseImDefaultAgentSettings(
  agentKind: ImDefaultBuiltinAgentKind,
  raw: unknown,
): ImDefaultAgentSettings {
  const defaults = IM_DEFAULT_SETTINGS.agents[agentKind];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...defaults };
  }
  const input = raw as Record<string, unknown>;
  let providerId = defaults.providerId;
  let agentDeviceId: string | null = null;
  if ('agentDeviceId' in input && input.agentDeviceId !== null) {
    if (typeof input.agentDeviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.agentDeviceId)) {
      throwIpcError('INVALID_PARAMS', 'im default agentDeviceId invalid');
    }
    agentDeviceId = input.agentDeviceId.trim();
  }
  let model = defaults.model;
  let effort = defaults.effort;
  if ('providerId' in input) {
    if (input.providerId !== null && typeof input.providerId !== 'string') {
      throwIpcError('INVALID_PARAMS', 'im default providerId must be string or null');
    }
    providerId =
      typeof input.providerId === 'string' && input.providerId.trim()
        ? input.providerId.trim()
        : null;
  }
  if ('model' in input) {
    if (typeof input.model !== 'string' || (input.model.length > 0 && !input.model.trim())) {
      throwIpcError('INVALID_PARAMS', 'im default model required (string)');
    }
    model = input.model.trim();
  }
  if ('effort' in input) {
    if (!isImDefaultEffort(input.effort)) {
      throwIpcError('INVALID_PARAMS', 'im default effort invalid');
    }
    effort = input.effort;
  }
  if (agentDeviceId && !providerId) throwIpcError('INVALID_PARAMS', 'remote providerId required');
  if (agentDeviceId && !model) throwIpcError('INVALID_PARAMS', 'remote model required');
  return { providerId, model, effort, ...(agentDeviceId ? { agentDeviceId } : {}) };
}
