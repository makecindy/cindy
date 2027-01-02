import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const AGENT_KIND: HostIpcSchema = { type: 'string', enum: ['claude-code', 'codex', 'pi'] };
const MONEY_CURRENCY: HostIpcSchema = { type: 'string', enum: ['USD', 'CNY'] };
const TIME_OF_USE_SCHEDULE: HostIpcSchema = { type: 'string', enum: ['deepseek-official'] };

const OWNER_STAMP: HostIpcSchema = {
  type: 'object',
  properties: {
    dataOwnerId: { type: 'string', nullable: true },
    ownerGeneration: { type: 'number', integer: true },
  },
};

const MODEL_TARGET: HostIpcSchema = {
  type: 'object',
  properties: {
    providerId: { type: 'string', nonBlank: true, maxLength: 256 },
    agent: AGENT_KIND,
    modelId: { type: 'string', nonBlank: true, maxLength: 256 },
  },
};

const IMAGE_INPUT_TARGET: HostIpcSchema = {
  type: 'object',
  properties: {
    providerId: { type: 'string', nonBlank: true, maxLength: 256 },
    agent: AGENT_KIND,
    modelId: { type: 'string', nonBlank: true, maxLength: 256 },
    relatedTargets: { type: 'array', items: MODEL_TARGET, maxItems: 2, optional: true },
  },
};

const IMAGE_INPUT_VIEW: HostIpcSchema = {
  type: 'object',
  properties: {
    value: { type: 'boolean', nullable: true },
    mixed: { type: 'boolean' },
  },
};

const INPUT_TOKEN_PRICE_BAND: HostIpcSchema = {
  type: 'object',
  properties: {
    minInputTokens: { type: 'number' },
    maxInputTokens: { type: 'number', optional: true },
    inputPerMtok: { type: 'number', optional: true },
    outputPerMtok: { type: 'number', optional: true },
    cacheReadPerMtok: { type: 'number', optional: true },
    cacheCreatePerMtok: { type: 'number', optional: true },
    cacheCreate1hPerMtok: { type: 'number', optional: true },
  },
};

const MODEL_PRICE_TIME_OF_USE_TARIFF: HostIpcSchema = {
  type: 'object',
  properties: {
    inputPerMtok: { type: 'number' },
    outputPerMtok: { type: 'number' },
    cacheReadPerMtok: { type: 'number', optional: true },
    cacheCreatePerMtok: { type: 'number', optional: true },
    cacheCreate1hPerMtok: { type: 'number', optional: true },
  },
};

const MODEL_PRICE_TIME_OF_USE: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    schedule: TIME_OF_USE_SCHEDULE,
    offPeak: MODEL_PRICE_TIME_OF_USE_TARIFF,
  },
};

const MODEL_PRICE_OVERRIDE_TIME_OF_USE_OFF_PEAK: HostIpcSchema = {
  type: 'object',
  properties: {
    inputPerMtok: { type: 'number' },
    outputPerMtok: { type: 'number' },
    cacheReadPerMtok: { type: 'number', optional: true, nullable: true },
    cacheCreatePerMtok: { type: 'number', optional: true, nullable: true },
  },
};

const MODEL_PRICE_OVERRIDE_TIME_OF_USE: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    schedule: TIME_OF_USE_SCHEDULE,
    offPeak: MODEL_PRICE_OVERRIDE_TIME_OF_USE_OFF_PEAK,
  },
};

const modelPriceQuote = (withTimeOfUse: boolean): HostIpcSchema => ({
  type: 'object',
  nullable: true,
  properties: {
    providerId: { type: 'string' },
    modelId: { type: 'string' },
    currency: MONEY_CURRENCY,
    source: {
      type: 'string',
      enum: ['gateway', 'provider-reference', 'subscription-reference', 'user-override'],
    },
    approximate: { type: 'boolean' },
    inputPerMtok: { type: 'number' },
    outputPerMtok: { type: 'number' },
    cacheReadPerMtok: { type: 'number', optional: true },
    cacheCreatePerMtok: { type: 'number', optional: true },
    cacheCreate1hPerMtok: { type: 'number', optional: true },
    priority: {
      type: 'object',
      optional: true,
      properties: {
        inputPerMtok: { type: 'number', optional: true },
        outputPerMtok: { type: 'number', optional: true },
        cacheReadPerMtok: { type: 'number', optional: true },
        cacheCreatePerMtok: { type: 'number', optional: true },
        cacheCreate1hPerMtok: { type: 'number', optional: true },
        inputTokenPriceBands: { type: 'array', items: INPUT_TOKEN_PRICE_BAND, optional: true },
      },
    },
    inputTokenPriceBands: { type: 'array', items: INPUT_TOKEN_PRICE_BAND, optional: true },
    ...(withTimeOfUse ? { timeOfUse: MODEL_PRICE_TIME_OF_USE } : {}),
    costDiscount: { type: 'number', optional: true },
    currencyInferred: { type: 'boolean', optional: true },
  },
});

const modelPriceOverrideValues = (withTimeOfUse: boolean): HostIpcSchema => ({
  type: 'object',
  nullable: true,
  properties: {
    currency: { type: 'string', enum: ['USD', 'CNY'], optional: true },
    inputPerMtok: { type: 'number', optional: true },
    outputPerMtok: { type: 'number', optional: true },
    cacheReadPerMtok: { type: 'number', optional: true, nullable: true },
    cacheCreatePerMtok: { type: 'number', optional: true, nullable: true },
    ...(withTimeOfUse ? { timeOfUse: MODEL_PRICE_OVERRIDE_TIME_OF_USE } : {}),
  },
});

const modelPriceOverrideDesired = (withTimeOfUse: boolean): HostIpcSchema => ({
  type: 'object',
  properties: {
    currency: MONEY_CURRENCY,
    inputPerMtok: { type: 'number' },
    outputPerMtok: { type: 'number' },
    cacheReadPerMtok: { type: 'number', optional: true, nullable: true },
    cacheCreatePerMtok: { type: 'number', optional: true, nullable: true },
    ...(withTimeOfUse ? { timeOfUse: { ...MODEL_PRICE_OVERRIDE_TIME_OF_USE, nullable: true } } : {}),
  },
});

const modelPriceOverrideView = (withTimeOfUse: boolean): HostIpcSchema => ({
  type: 'object',
  properties: {
    target: MODEL_TARGET,
    editable: { type: 'boolean' },
    reference: modelPriceQuote(withTimeOfUse),
    effective: modelPriceQuote(withTimeOfUse),
    override: modelPriceOverrideValues(withTimeOfUse),
    conflict: { type: 'boolean' },
    registryUpdatedAt: { type: 'string', nullable: true },
    allowedCurrencies: { type: 'array', items: MONEY_CURRENCY },
    ...(withTimeOfUse ? { timeOfUseSchedule: { ...TIME_OF_USE_SCHEDULE, optional: true } } : {}),
  },
});

const MODEL_PRICE_OVERRIDE_DESIRED = modelPriceOverrideDesired(false);
const MODEL_PRICE_OVERRIDE_DESIRED_V2 = modelPriceOverrideDesired(true);
const MODEL_PRICE_OVERRIDE_VIEW = modelPriceOverrideView(false);
const MODEL_PRICE_OVERRIDE_VIEW_V2 = modelPriceOverrideView(true);

const MODEL_DISABLE_INPUT: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['model'] },
        providerId: { type: 'string', nonBlank: true, maxLength: 256 },
        modelIds: {
          type: 'array',
          items: { type: 'string', nonBlank: true, maxLength: 256 },
          maxItems: 512,
        },
        disabled: { type: 'boolean' },
      },
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['provider'] },
        providerId: { type: 'string', nonBlank: true, maxLength: 256 },
        disabled: { type: 'boolean' },
        remoteDeviceId: { type: 'string', nonBlank: true, maxLength: 256, optional: true },
      },
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['provider-hidden'] },
        providerId: { type: 'string', nonBlank: true, maxLength: 256 },
        hidden: { type: 'boolean' },
        remoteDeviceId: { type: 'string', nonBlank: true, maxLength: 256, optional: true },
      },
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['reset'] },
        providerId: { type: 'string', nonBlank: true, maxLength: 256 },
      },
    },
  ],
};

const MODEL_VISIBILITY_POLICY: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    fallback: { type: 'boolean', literal: false, optional: true },
    pending: { type: 'boolean', literal: true, optional: true },
    followCatalogKeys: {
      type: 'array',
      items: { type: 'string', maxLength: 512 },
      maxItems: 16_384,
      optional: true,
    },
  },
};

const SUBAGENT_SETTINGS_DEFAULTS: HostIpcSchema = {
  type: 'object',
  properties: {
    claudeCode: { type: 'string', nullable: true },
    claudeCodeProviderId: { type: 'string', nullable: true },
    codexSmartSubagentRouting: { type: 'boolean' },
  },
};

const SUBAGENT_SETTINGS_STATE: HostIpcSchema = {
  type: 'object',
  properties: {
    claudeCode: { type: 'string', nullable: true },
    claudeCodeProviderId: { type: 'string', nullable: true },
    codexSmartSubagentRouting: { type: 'boolean' },
    isCustomized: { type: 'boolean' },
    customizedKeys: { type: 'array', items: { type: 'string' } },
    defaults: SUBAGENT_SETTINGS_DEFAULTS,
  },
};

const SUBAGENT_SETTINGS_WRITE_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    claudeCode: { type: 'string', nullable: true },
    claudeCodeProviderId: { type: 'string', nullable: true },
    codexSmartSubagentRouting: { type: 'boolean' },
    isCustomized: { type: 'boolean' },
    customizedKeys: { type: 'array', items: { type: 'string' } },
    defaults: SUBAGENT_SETTINGS_DEFAULTS,
    codexRestartDeferred: { type: 'boolean' },
  },
};

const SUBAGENT_SETTINGS_PATCH: HostIpcSchema = {
  type: 'object',
  properties: {
    claudeCode: { type: 'string', maxLength: 256, optional: true, nullable: true },
    claudeCodeProviderId: { type: 'string', maxLength: 256, optional: true, nullable: true },
    codexSmartSubagentRouting: { type: 'boolean', optional: true },
  },
};

const OK_TRUE: HostIpcSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', literal: true },
  },
};

export const MAKER_MODEL_SETTINGS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:model-disable:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [MODEL_DISABLE_INPUT],
    result: OK_TRUE,
  },
  {
    channel: 'maker:model-image-input:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [IMAGE_INPUT_TARGET],
    result: IMAGE_INPUT_VIEW,
  },
  {
    channel: 'maker:model-image-input:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [IMAGE_INPUT_TARGET, { type: 'boolean', nullable: true }, OWNER_STAMP],
    result: IMAGE_INPUT_VIEW,
  },
  {
    channel: 'maker:model-price-override:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [MODEL_TARGET],
    result: MODEL_PRICE_OVERRIDE_VIEW,
  },
  {
    channel: 'maker:model-price-override:get:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [MODEL_TARGET],
    result: MODEL_PRICE_OVERRIDE_VIEW_V2,
  },
  {
    channel: 'maker:model-price-override:reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [MODEL_TARGET],
    result: MODEL_PRICE_OVERRIDE_VIEW,
  },
  {
    channel: 'maker:model-price-override:reset:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [MODEL_TARGET],
    result: MODEL_PRICE_OVERRIDE_VIEW_V2,
  },
  {
    channel: 'maker:model-price-override:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [MODEL_TARGET, MODEL_PRICE_OVERRIDE_DESIRED],
    result: MODEL_PRICE_OVERRIDE_VIEW,
  },
  {
    channel: 'maker:model-price-override:set:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [MODEL_TARGET, MODEL_PRICE_OVERRIDE_DESIRED_V2],
    result: MODEL_PRICE_OVERRIDE_VIEW_V2,
  },
  {
    channel: 'maker:model-reasoning:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [IMAGE_INPUT_TARGET, { type: 'string', enum: ['low-high', 'low-medium-high', 'omit'], nullable: true }, OWNER_STAMP],
    result: OK_TRUE,
  },
  {
    channel: 'maker:model-reasoning:set:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [IMAGE_INPUT_TARGET, { type: 'string', enum: ['low-high', 'low-medium-high', 'low-medium-high-xhigh-max', 'omit'], nullable: true }, OWNER_STAMP],
    result: OK_TRUE,
  },
  {
    channel: 'maker:model-visibility:sync',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', nullable: true },
      { type: 'number', integer: true },
      { type: 'record', values: { type: 'boolean' }, maxEntries: 16_384, maxKeyLength: 512 },
      MODEL_VISIBILITY_POLICY,
    ],
    result: { type: 'void' },
  },
  {
    channel: 'maker:provider:order:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{
      type: 'object',
      properties: {
        dataOwnerId: { type: 'string', nullable: true },
        ownerGeneration: { type: 'number', integer: true },
        providerIds: {
          type: 'array',
          items: { type: 'string', nonBlank: true, maxLength: 256 },
          maxItems: 512,
        },
      },
    }],
    result: OK_TRUE,
  },
  {
    channel: 'maker:provider:presentation:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{
      type: 'object',
      properties: {
        providerId: { type: 'string', nonBlank: true, maxLength: 256, optional: true },
        action: { type: 'string', enum: ['rename', 'resetName', 'remove', 'restore', 'appearance'] },
        name: { type: 'string', maxLength: 256, optional: true },
        icon: { type: 'string', maxLength: 16_384, optional: true, nullable: true },
        dataOwnerId: { type: 'string', nullable: true },
        ownerGeneration: { type: 'number', integer: true },
      },
    }],
    result: { type: 'void' },
  },
  {
    channel: 'maker:provider:remote-access:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{
      type: 'object',
      properties: {
        providerId: { type: 'string', nonBlank: true, maxLength: 256 },
        enabled: { type: 'boolean' },
      },
    }],
    result: {
      type: 'object',
      properties: {
        ok: { type: 'boolean', literal: true },
        enabled: { type: 'boolean' },
      },
    },
  },
  {
    channel: 'maker:provider:run-location:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{
      type: 'object',
      properties: {
        providerId: { type: 'string', nonBlank: true, maxLength: 256 },
        location: { type: 'string', nonBlank: true, maxLength: 256, nullable: true },
      },
    }],
    result: OK_TRUE,
  },
  {
    channel: 'maker:subagent-model-settings:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: SUBAGENT_SETTINGS_STATE,
  },
  {
    channel: 'maker:subagent-model-settings:reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [],
    result: SUBAGENT_SETTINGS_WRITE_RESULT,
  },
  {
    channel: 'maker:subagent-model-settings:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [SUBAGENT_SETTINGS_PATCH],
    result: SUBAGENT_SETTINGS_WRITE_RESULT,
  },
];
