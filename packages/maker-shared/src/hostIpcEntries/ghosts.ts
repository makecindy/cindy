import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const GHOST_CONTROL_POINT_ID_ENUM = [
  'will-schedule-run',
  'will-routine-run',
  'will-start-task',
  'will-start-turn',
  'will-model-request',
  'will-compose-context',
  'will-search-memory',
  'system-prompt',
  'will-tool-call',
  'did-tool-result',
] as const;

const GHOST_CONTROL_POINT_ACTION_ENUM = [
  'allow',
  'skip',
  'block',
  'route',
  'transform',
  'context',
  'memories',
  'tool',
] as const;

const GHOST_CONTROL_POINT_INFO_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', enum: GHOST_CONTROL_POINT_ID_ENUM },
    actions: { type: 'array', items: { type: 'string', enum: GHOST_CONTROL_POINT_ACTION_ENUM } },
    timeoutMs: { type: 'number' },
    declared: { type: 'boolean' },
    active: { type: 'boolean' },
  },
};

const GHOST_CONTROL_POINT_CANDIDATE_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    pluginId: { type: 'string', nonBlank: true },
    name: { type: 'string' },
  },
};

const GHOST_EVENT_SOURCE_EVENT_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    name: { type: 'string' },
    fields: { type: 'array', items: { type: 'string' } },
  },
};

const GHOST_EVENT_SOURCE_CANDIDATE_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    plugin: { type: 'string', nonBlank: true },
    name: { type: 'string' },
    state: { type: 'string', enum: ['listening', 'disconnected', 'error', 'stopped', 'unknown'] },
    events: { type: 'array', items: GHOST_EVENT_SOURCE_EVENT_SCHEMA },
  },
};

const GHOST_PICKER_MODEL_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    pluginId: { type: 'string', nonBlank: true },
    pluginName: { type: 'string' },
    pluginIcon: { type: 'string', optional: true },
    id: { type: 'string', nonBlank: true },
    name: { type: 'string' },
    description: { type: 'string', optional: true },
  },
};

const GHOST_README_CONTENT_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', nonBlank: true },
    markdown: { type: 'string' },
    images: { type: 'record', values: { type: 'string' } },
  },
};

const GHOST_SETUP_STATUS_ITEM_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    ref: { type: 'string', nonBlank: true },
    label: { type: 'string' },
    kind: { type: 'string', enum: ['key', 'oauth', 'connection', 'kv'] },
  },
};

const GHOST_SETUP_STATUS_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    ready: { type: 'boolean' },
    missingGroups: { type: 'array', items: { type: 'array', items: GHOST_SETUP_STATUS_ITEM_SCHEMA } },
    reauth: { type: 'array', items: GHOST_SETUP_STATUS_ITEM_SCHEMA },
  },
};

const GHOST_UI_PROMPT_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', nonBlank: true },
    name: { type: 'string' },
    version: { type: 'string' },
  },
};

const PLUGIN_TASK_CONFIG_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    agentKind: { type: 'string', enum: ['cc', 'codex', 'pi', 'acp'], optional: true },
    model: { type: 'string', maxLength: 128, optional: true },
    effort: {
      type: 'string',
      enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
      optional: true,
    },
    fastMode: {
      type: 'oneOf',
      optional: true,
      variants: [
        { type: 'boolean' },
        { type: 'string', enum: ['ultrafast'] },
      ],
    },
    providerId: { type: 'string', maxLength: 128, optional: true },
    agentDeviceId: { type: 'string', maxLength: 128, optional: true, nullable: true },
    modelGroup: { type: 'string', maxLength: 128, optional: true },
    permissionMode: {
      type: 'string',
      enum: ['ask', 'auto', 'bypassPermissions', 'plan', 'acceptEdits'],
      optional: true,
    },
    workingDir: { type: 'string', maxLength: 1024, optional: true },
  },
};

export const GHOSTS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'ghosts:activate-browser',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-main-shell-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
    result: { type: 'object', properties: { ok: { type: 'boolean' } } },
  },
  {
    channel: 'ghosts:background-tasks:list', contractVersion: 1, nativeOnly: true,
    audience: ['local'], access: 'read', sender: 'trusted-app-renderer', params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
    result: { type: 'object', properties: { items: { type: 'array', maxItems: 1000, items: { type: 'object', properties: {
      taskId: { type: 'string' }, title: { type: 'string' }, status: { type: 'string', enum: ['active', 'archived'] },
      updatedAt: { type: 'number' }, running: { type: 'boolean' },
    } } } } },
  },
  {
    channel: 'ghosts:background-tasks:reveal', contractVersion: 1, nativeOnly: true,
    audience: ['local'], access: 'write', sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 256 }, { type: 'string', nonBlank: true, maxLength: 256 }],
    result: { type: 'object', properties: { ok: { type: 'boolean', literal: true } } },
  },
  {
    channel: 'ghosts:call-records:list', contractVersion: 1, nativeOnly:true,
    audience:['local'], access:'read', sender:'trusted-app-renderer',
    params:[{type:'object',properties:{
      sessionId:{type:'string',nonBlank:true,maxLength:256}, offset:{type:'number',integer:true,optional:true},
      ghostId:{type:'string',optional:true,maxLength:512},toolName:{type:'string',optional:true,maxLength:512},
      toolUseId:{type:'string',optional:true,maxLength:512},
    }}],
    result:{type:'object',properties:{next:{type:'number',nullable:true},records:{type:'array',maxItems:100,
      items:{type:'object',properties:{
        callId: { type: 'string' },
        sessionId: { type: 'string' },
        ghostId: { type: 'string' },
        logicalGhostId: { type: 'string' },
        pluginName: { type: 'string' },
        toolName: { type: 'string' },
        toolUseId: { type: 'string', nullable: true },
        status: { type: 'string' },
        executionId: { type: 'string', nullable: true },
        errorCode: { type: 'string', nullable: true },
        createdAt: { type: 'number' },
        dispatchedAt: { type: 'number', nullable: true },
        acceptedAt: { type: 'number', nullable: true },
        cancelledAt: { type: 'number', nullable: true },
        settledAt: { type: 'number', nullable: true },
        updatedAt: { type: 'number' }
      }}}}},
  },
  {
    channel:'ghosts:call-records:stop',contractVersion:1,nativeOnly:true,
    audience:['local'],access:'write',sender:'trusted-app-renderer',
    params:[{type:'object',properties:{sessionId:{type:'string',nonBlank:true,maxLength:256},callId:{type:'string',nonBlank:true,maxLength:128}}}],
    result:{type:'object',properties:{status:{type:'string'}}},
  },
  {
    channel: 'ghosts:card:report-height',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 128 }, { type: 'number' }],
    result: { type: 'object', properties: { ok: { type: 'boolean', literal: true } } },
  },
  {
    channel: 'ghosts:clear-unread',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', nonBlank: true, maxLength: 256 },
      { type: 'number', optional: true },
    ],
    result: { type: 'object', properties: { ok: { type: 'boolean', literal: true } } },
  },
  {
    channel: 'ghosts:control-points:candidates',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', enum: GHOST_CONTROL_POINT_ID_ENUM }],
    result: { type: 'array', items: GHOST_CONTROL_POINT_CANDIDATE_SCHEMA },
  },
  {
    channel: 'ghosts:control-points:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
    result: { type: 'array', items: GHOST_CONTROL_POINT_INFO_SCHEMA },
  },
  {
    channel: 'ghosts:errand-prefs:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', nonBlank: true, maxLength: 256 },
      { ...PLUGIN_TASK_CONFIG_SCHEMA, nullable: true },
    ],
    result: { type: 'object', properties: { config: PLUGIN_TASK_CONFIG_SCHEMA } },
  },
  {
    channel: 'ghosts:event-sources',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'array', items: GHOST_EVENT_SOURCE_CANDIDATE_SCHEMA },
  },
  {
    channel: 'ghosts:file-opener:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
    result: {
      type: 'object',
      properties: {
        declared: { type: 'boolean' },
        enabled: { type: 'boolean' },
      },
    },
  },
  {
    channel: 'ghosts:file-opener:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', nonBlank: true, maxLength: 256 },
      { type: 'boolean' },
    ],
    result: {
      type: 'object',
      properties: {
        declared: { type: 'boolean' },
        enabled: { type: 'boolean' },
      },
    },
  },
  {
    channel: 'ghosts:handoff-folder', contractVersion: 1, nativeOnly: true,
    audience: ['local'], access: 'read', sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 256 }, { type: 'string', nonBlank: true, maxLength: 256 },
      { type: 'string', nonBlank: true, maxLength: 256 }],
    result: { type: 'string', nullable: true },
  },
  {
    channel: 'ghosts:mark-used',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
    result: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    channel: 'ghosts:models:list',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'array', items: GHOST_PICKER_MODEL_SCHEMA },
  },
  {
    channel: 'ghosts:readme',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', nonBlank: true, maxLength: 256 },
      { type: 'string', maxLength: 32, optional: true, nullable: true },
    ],
    result: { ...GHOST_README_CONTENT_SCHEMA, nullable: true },
  },
  {
    channel: 'ghosts:reload',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
    result: { type: 'object', properties: { state: { type: 'string', nonBlank: true } } },
    timeoutMs: 60_000,
  },
  {
    channel: 'ghosts:reusable-accounts', contractVersion: 1, nativeOnly: true,
    audience: ['local'], access: 'read', sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
    result: { type: 'array', items: { type: 'object', properties: {
      key: { type: 'string' }, label: { type: 'string' },
      options: { type: 'array', items: { type: 'object', properties: {
        instanceKey: { type: 'string' }, secretKey: { type: 'string' }, accountId: { type: 'string' },
        kind: { type: 'string', enum: ['connection', 'secret'], optional: true },
        pluginName: { type: 'string' }, label: { type: 'string', nullable: true }, scopes: { type: 'array', items: { type: 'string' } },
      } } },
      accounts: { type: 'array', items: { type: 'object', properties: {
        id: { type: 'string' }, label: { type: 'string', nullable: true }, status: { type: 'string', enum: ['connected', 'expired'] },
      } } },
    } } },
  },
  {
    channel: 'ghosts:session-focused',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    ipcKind: 'event',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 128, nullable: true, optional: true }],
    result: { type: 'void' },
  },
  {
    channel: 'ghosts:setup-status',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
    result: GHOST_SETUP_STATUS_SCHEMA,
  },
  {
    channel: 'ghosts:task-archive-status', contractVersion: 1, nativeOnly: true,
    audience: ['local'], access: 'read', sender: 'trusted-app-renderer', params: [{ type: 'string', nonBlank: true, maxLength: 128 }],
    result: { type: 'object', properties: {
      status: { type: 'string', enum: ['disabled', 'waiting', 'ready'] },
      optedOut: { type: 'boolean', optional: true }, hasUnmergedPr: { type: 'boolean', optional: true },
      humanRevision: { type: 'string', optional: true },
    } },
  },
  {
    channel: 'ghosts:ui-prompts',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'array', items: GHOST_UI_PROMPT_SCHEMA },
  },
  {
    channel: 'ghosts:usage-history', contractVersion: 1, nativeOnly: true,
    audience: ['local'], access: 'read', sender: 'trusted-app-renderer', params: [],
    result: { type: 'array', items: { type: 'object', properties: {
      subjectId: { type: 'string' }, ghostId: { type: 'string' }, displayName: { type: 'string' }, sourceKind: { type: 'string' },
    } } },
  },
  {
    channel: 'ghosts:usage-history-summary', contractVersion: 1, nativeOnly: true,
    audience: ['local'], access: 'read', sender: 'trusted-app-renderer', params: [{ type: 'string', maxLength: 36 }],
    result: { type: 'object', nullable: true, properties: {
      subjectId: { type: 'string' }, deviceName: { type: 'string' }, until: { type: 'number' },
      recordingStartedAt: { type: 'number' }, lastUsedAt: { type: 'number', nullable: true },
      totalCalls: { type: 'number' }, callsLast7Days: { type: 'number' },
      recentTasks: { type: 'array', maxItems: 3, items: { type: 'object', properties: {
        sessionId: { type: 'string' }, title: { type: 'string' }, lastUsedAt: { type: 'number' },
      } } },
    } },
  },
  {
    channel: 'ghosts:workdir-prefs',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 32_768 }],
    result: {
      type: 'object',
      properties: {
        disabled: { type: 'array', items: { type: 'string' } },
        workdirKey: { type: 'string' },
      },
    },
  },
  {
    channel: 'ghosts:workdir-prefs:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', nonBlank: true, maxLength: 32_768 },
      { type: 'string', nonBlank: true, maxLength: 256 },
      { type: 'boolean' },
    ],
    result: {
      type: 'object',
      properties: {
        disabled: { type: 'array', items: { type: 'string' } },
      },
    },
  },
];
