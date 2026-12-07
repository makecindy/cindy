import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const BUILTIN_AGENTS = ['claude-code', 'codex', 'pi'] as const;

const OWNER_STAMP_PARAM: HostIpcSchema = {
  type: 'object',
  properties: {
    dataOwnerId: { type: 'string', nullable: true },
    ownerGeneration: { type: 'number', integer: true },
  },
};

const RELATED_CONTEXT_TARGET_SCHEMA: HostIpcSchema = {
  type: 'object',
  properties: {
    agent: { type: 'string', enum: BUILTIN_AGENTS },
    modelId: { type: 'string', nonBlank: true, maxLength: 256 },
    providerId: { type: 'string', nonBlank: true, maxLength: 256 },
  },
};

const MODEL_CONTEXT_TARGET_PARAM: HostIpcSchema = {
  type: 'object',
  properties: {
    agent: { type: 'string', enum: BUILTIN_AGENTS },
    modelId: { type: 'string', nonBlank: true, maxLength: 256 },
    providerId: { type: 'string', nonBlank: true, maxLength: 256 },
    relatedTargets: { type: 'array', items: RELATED_CONTEXT_TARGET_SCHEMA, maxItems: 2, optional: true },
    sessionId: { type: 'string', maxLength: 200, optional: true, nullable: true },
  },
};

const MODEL_CONTEXT_LIMIT_VIEW_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    codexContext: {
      type: 'object',
      optional: true,
      nullable: true,
      properties: {
        autoCompactTokenLimit: { type: 'number', integer: true },
        contextWindow: { type: 'number', integer: true },
        fallbackModel: { type: 'boolean' },
        modelMaxContextWindow: { type: 'number', integer: true, nullable: true },
        pendingApply: { type: 'boolean', optional: true },
        source: { type: 'string', enum: ['runtime', 'config'] },
        usableContextWindow: { type: 'number', integer: true },
      },
    },
    compaction: {
      type: 'object',
      optional: true,
      properties: {
        isCustomized: { type: 'boolean' },
        pct: { type: 'number', integer: true },
        source: { type: 'string', enum: ['custom', 'global', 'default'], optional: true },
      },
    },
    isCustomized: { type: 'boolean' },
    limit: { type: 'number', integer: true, nullable: true },
    mixed: { type: 'boolean', optional: true },
  },
};

const SESSION_CONTEXT_WINDOW_BOUNDS_RESULT: HostIpcSchema = {
  type: 'object',
  nullable: true,
  properties: {
    budget: { type: 'number', integer: true, nullable: true },
    budgetCustomized: { type: 'boolean' },
    defaultEffectiveWindow: { type: 'number', integer: true, nullable: true },
    defaultWindow: { type: 'number', integer: true, nullable: true },
    effectiveWindowsReported: { type: 'boolean' },
    maxEffectiveWindow: { type: 'number', integer: true, nullable: true },
    maxWindow: { type: 'number', integer: true, nullable: true },
    modelLimit: { type: 'number', integer: true, nullable: true },
    providerId: { type: 'string', nullable: true },
  },
};

const GLOBAL_COMPACTION_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    pct: { type: 'number', integer: true },
    source: { type: 'string', enum: ['global', 'default'] },
  },
};

export const MAKER_CONTEXT_WINDOW_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:get-context-window-bounds',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string' },
      {
        type: 'object',
        optional: true,
        nullable: true,
        properties: {
          agent: { type: 'string', maxLength: 256, optional: true, nullable: true },
          model: { type: 'string', maxLength: 256, optional: true, nullable: true },
          providerId: { type: 'string', maxLength: 256, optional: true, nullable: true },
        },
      },
    ],
    result: SESSION_CONTEXT_WINDOW_BOUNDS_RESULT,
  },
  {
    channel: 'maker:model-compaction:global:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: GLOBAL_COMPACTION_RESULT,
  },
  {
    channel: 'maker:model-compaction:global:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'number', integer: true, nullable: true }, OWNER_STAMP_PARAM],
    result: { type: 'void' },
  },
  {
    channel: 'maker:model-compaction:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [MODEL_CONTEXT_TARGET_PARAM, { type: 'number', integer: true, nullable: true }, OWNER_STAMP_PARAM],
    result: MODEL_CONTEXT_LIMIT_VIEW_RESULT,
  },
  {
    channel: 'maker:model-context-limit:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [MODEL_CONTEXT_TARGET_PARAM],
    result: MODEL_CONTEXT_LIMIT_VIEW_RESULT,
  },
  {
    channel: 'maker:model-context-limit:reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [MODEL_CONTEXT_TARGET_PARAM, OWNER_STAMP_PARAM],
    result: MODEL_CONTEXT_LIMIT_VIEW_RESULT,
  },
  {
    channel: 'maker:model-context-limit:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [MODEL_CONTEXT_TARGET_PARAM, { type: 'number', integer: true, nullable: true }, OWNER_STAMP_PARAM],
    result: MODEL_CONTEXT_LIMIT_VIEW_RESULT,
  },
  {
    channel: 'maker:set-context-window-budget',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string' }, { type: 'number', integer: true, nullable: true }],
    result: { type: 'void' },
  },
];
