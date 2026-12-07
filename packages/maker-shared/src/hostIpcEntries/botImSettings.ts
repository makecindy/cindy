/**
 * Host IPC registry entries for the bot-im-settings family:
 * - local-db:bots:model-chain-settings-{get,set,reset}
 * - local-db:bots:read-state:{get,update} (+ local-db:bots:read-state:changed push)
 * - maker:im-default-settings:{get,set,reset}
 *
 * Shapes mirror the desktop handlers (localDb/ipc/bots.ts, maker-ipc/botReadStateIpc.ts,
 * bootstrap-electron.ts), so a window on older or newer builds keeps a stable contract.
 * Explicit literals keep the channel-coverage scan exact.
 */
import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

/** Persisted route as the store returns it: every field normalized, no length cap on stored text. */
export const BOT_MODEL_ROUTE: HostIpcSchema = {
  type: 'object',
  properties: {
    harness: { type: 'string', enum: ['claude', 'codex', 'pi', 'acp'] },
    model: { type: 'string', nonBlank: true },
    providerId: { type: 'string', nullable: true },
    effort: { type: 'string' },
    fastMode: { type: 'oneOf', variants: [{ type: 'boolean' }, { type: 'string', enum: ['ultrafast'] }] },
    agentDeviceId: { type: 'string', maxLength: 128, nullable: true, optional: true },
    modelGroup: { type: 'string', maxLength: 64, optional: true },
  },
};

/**
 * Submitted route, as normalizeBotModelChain accepts it from older peers: only a non-blank model is
 * required; harness, provider, effort and fastMode are filled by normalization.
 */
const BOT_MODEL_ROUTE_INPUT: HostIpcSchema = {
  type: 'object',
  properties: {
    harness: { type: 'string', enum: ['claude', 'codex', 'pi', 'acp'], optional: true },
    model: { type: 'string', nonBlank: true },
    providerId: { type: 'string', nullable: true, optional: true },
    effort: { type: 'string', optional: true },
    fastMode: {
      type: 'oneOf',
      variants: [{ type: 'boolean' }, { type: 'string', enum: ['ultrafast'] }],
      optional: true,
    },
    agentDeviceId: { type: 'string', maxLength: 128, nullable: true, optional: true },
    modelGroup: { type: 'string', maxLength: 64, nullable: true, optional: true },
  },
};

const BOT_MODEL_CHAIN_STATE: HostIpcSchema = {
  type: 'object',
  properties: {
    modelChain: { type: 'array', items: BOT_MODEL_ROUTE, maxItems: 5 },
    isCustomized: { type: 'boolean' },
  },
};

const BOT_READ_POSITIONS: HostIpcSchema = {
  type: 'record',
  values: { type: 'number' },
  maxEntries: 4096,
  maxKeyLength: 200,
};

const BOT_READ_STATE: HostIpcSchema = {
  type: 'object',
  properties: {
    ownerId: { type: 'string', maxLength: 256, nullable: true },
    positions: BOT_READ_POSITIONS,
    acknowledgedPositions: BOT_READ_POSITIONS,
  },
};

/**
 * Prune ids are filtered by the ledger (first 5,000, non-empty, at most 160 chars) instead of being
 * rejected wholesale; one stale long id must not drop the whole report. Validation therefore does
 * not run on the items: the ledger keeps the valid prefix, exactly as the desktop handler does.
 */
const ID_LIST: HostIpcSchema = {
  type: 'array',
  items: { type: 'string' },
  checkedItems: 0,
};

const BOT_READ_STATE_UPDATE: HostIpcSchema = {
  type: 'object',
  properties: {
    ownerId: { type: 'string', maxLength: 256, nullable: true, optional: true },
    mark: { ...BOT_READ_POSITIONS, optional: true },
    seed: { ...BOT_READ_POSITIONS, optional: true },
    prune: {
      type: 'object',
      optional: true,
      properties: {
        botIds: { ...ID_LIST, optional: true },
        groupIds: { ...ID_LIST, optional: true },
      },
    },
  },
};

const IM_EFFORT: HostIpcSchema = {
  type: 'string',
  enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
};

const IM_PERMISSION_MODE: HostIpcSchema = {
  type: 'string',
  enum: ['ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
};

const IM_AGENT_SETTINGS: HostIpcSchema = {
  type: 'object',
  properties: {
    agentDeviceId: { type: 'string', maxLength: 128, nullable: true, optional: true },
    providerId: { type: 'string', nullable: true },
    model: { type: 'string' },
    effort: IM_EFFORT,
  },
};

const IM_PLUGIN_ENGINE_SETTINGS: HostIpcSchema = {
  type: 'object',
  properties: {
    agentDeviceId: { type: 'string', maxLength: 128, nullable: true, optional: true },
    providerId: { type: 'string', nullable: true },
    model: { type: 'string' },
    effort: { type: 'string', enum: ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  },
};

const IM_AGENTS: HostIpcSchema = {
  type: 'object',
  properties: {
    'claude-code': IM_AGENT_SETTINGS,
    codex: IM_AGENT_SETTINGS,
    pi: IM_AGENT_SETTINGS,
    acp: { ...IM_PLUGIN_ENGINE_SETTINGS, optional: true },
  },
};

const IM_SETTINGS: HostIpcSchema = {
  type: 'object',
  properties: {
    agentKind: { type: 'string', enum: ['claude-code', 'codex', 'pi', 'acp'] },
    permissionMode: IM_PERMISSION_MODE,
    groupPermissionMode: IM_PERMISSION_MODE,
    modelGroup: { type: 'string', maxLength: 128, nullable: true, optional: true },
    agents: IM_AGENTS,
  },
};

const IM_DEFAULT_SETTINGS_WIRE: HostIpcSchema = {
  type: 'object',
  properties: {
    ...IM_SETTINGS.properties,
    automaticModel: { type: 'boolean' },
    isCustomized: { type: 'boolean' },
    customizedKeys: { type: 'array', items: { type: 'string', maxLength: 64 }, maxItems: 32 },
    defaults: IM_SETTINGS,
  },
};

const IM_CHANNEL: HostIpcSchema = {
  type: 'string',
  enum: ['feishu', 'slack', 'discord', 'wechat', 'telegram', 'dingtalk', 'wecom', 'imessage'],
  nullable: true,
  optional: true,
};

const IM_AGENT_PATCH: HostIpcSchema = {
  type: 'object',
  properties: {
    agentDeviceId: { type: 'string', maxLength: 128, nullable: true, optional: true },
    providerId: { type: 'string', nullable: true, optional: true },
    model: { type: 'string', optional: true },
    effort: { ...IM_EFFORT, optional: true },
  },
};

const IM_PLUGIN_ENGINE_PATCH: HostIpcSchema = {
  type: 'object',
  properties: {
    agentDeviceId: { type: 'string', maxLength: 128, nullable: true, optional: true },
    providerId: { type: 'string', nullable: true, optional: true },
    model: { type: 'string', optional: true },
    // '' selects the plugin engine's own default effort; only acp accepts it.
    effort: {
      type: 'string',
      enum: ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      optional: true,
    },
  },
};

const IM_SETTINGS_PATCH: HostIpcSchema = {
  type: 'object',
  properties: {
    agentKind: { type: 'string', enum: ['claude-code', 'codex', 'pi', 'acp'], optional: true },
    permissionMode: { ...IM_PERMISSION_MODE, optional: true },
    groupPermissionMode: { ...IM_PERMISSION_MODE, optional: true },
    modelGroup: { type: 'string', maxLength: 128, nullable: true, optional: true },
    agents: {
      type: 'object',
      optional: true,
      properties: {
        'claude-code': { ...IM_AGENT_PATCH, optional: true },
        codex: { ...IM_AGENT_PATCH, optional: true },
        pi: { ...IM_AGENT_PATCH, optional: true },
        acp: { ...IM_PLUGIN_ENGINE_PATCH, optional: true },
      },
    },
    // Old flat patch fields, applied by parseImDefaultSettingsPatch to the selected harness.
    agentDeviceId: { type: 'string', maxLength: 128, nullable: true, optional: true },
    providerId: { type: 'string', nullable: true, optional: true },
    model: { type: 'string', optional: true },
    effort: {
      type: 'string',
      enum: ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      optional: true,
    },
  },
};

export const BOT_IM_SETTINGS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'local-db:bots:model-chain-settings-get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: BOT_MODEL_CHAIN_STATE,
  },
  {
    channel: 'local-db:bots:model-chain-settings-reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [],
    result: BOT_MODEL_CHAIN_STATE,
  },
  {
    channel: 'local-db:bots:model-chain-settings-set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{
      type: 'object',
      properties: { modelChain: { type: 'array', items: BOT_MODEL_ROUTE_INPUT, maxItems: 5 } },
    }],
    result: BOT_MODEL_CHAIN_STATE,
  },
  {
    channel: 'local-db:bots:read-state:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: BOT_READ_STATE,
  },
  {
    channel: 'local-db:bots:read-state:update',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [BOT_READ_STATE_UPDATE],
    result: BOT_READ_STATE,
  },
  {
    channel: 'maker:im-default-settings:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [IM_CHANNEL],
    result: IM_DEFAULT_SETTINGS_WIRE,
  },
  {
    channel: 'maker:im-default-settings:reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [IM_CHANNEL],
    result: IM_DEFAULT_SETTINGS_WIRE,
  },
  {
    channel: 'maker:im-default-settings:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [IM_SETTINGS_PATCH, IM_CHANNEL],
    result: IM_DEFAULT_SETTINGS_WIRE,
  },
];
