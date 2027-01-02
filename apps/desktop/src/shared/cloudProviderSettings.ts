import { z } from 'zod';

export const CLOUD_PROVIDER_SETTINGS_CHANNEL = 'cloud:provider-settings:v1';
export const CLOUD_PROVIDER_SETTINGS_MAX_BYTES = 2 * 1024 * 1024;

export const CLOUD_PROVIDER_SETTINGS_OPS = [
  'list',
  'visibility-set',
  'visibility-reset',
  'model-disable',
  'order',
  'presentation',
  'remote-access',
  'refresh',
  'rediscover',
  'model-call',
  'image-input',
  'effort',
  'model-edit',
  'cli-scan',
  'share',
  'presets',
  'provider-view',
  'custom-create',
  'custom-update',
  'custom-delete',
  'models-fetch',
  'test-connection',
  'detect',
  'setup-stage',
  'setup-result',
  'xd',
  'byok',
  'codex-limits',
  'codex-reset',
  'account-usage',
] as const;
export type CloudProviderSettingsOp = (typeof CLOUD_PROVIDER_SETTINGS_OPS)[number];

export const CLOUD_MODEL_CALLS = {
  'context-get': 'maker:model-context-limit:get',
  'context-set': 'maker:model-context-limit:set',
  'context-reset': 'maker:model-context-limit:reset',
  'compaction-set': 'maker:model-compaction:set',
  'price-get': 'maker:model-price-override:get',
  'price-set': 'maker:model-price-override:set',
  'price-reset': 'maker:model-price-override:reset',
  'image-input-get': 'maker:model-image-input:get',
  'image-input-set': 'maker:model-image-input:set',
} as const;
export type CloudModelCall = keyof typeof CLOUD_MODEL_CALLS;

export const CLOUD_PROVIDER_SETUP_ITEM = 'setup:apply';
export const CLOUD_PROVIDER_SETUP_KINDS = [
  'models-fetch',
  'test-connection',
  'detect',
  'custom-create',
  'custom-update',
  'builtin-key',
  'oauth-login',
  'native-login',
] as const;
export type CloudProviderSetupKind = (typeof CLOUD_PROVIDER_SETUP_KINDS)[number];
export interface CloudProviderSetupSecrets {
  apiKey?: string;
  headers?: Record<string, string>;
  keys?: Partial<Record<'claude-code' | 'codex' | 'pi', string>>;
  runtimeHeaders?: Partial<Record<'claude-code' | 'codex' | 'pi', Record<string, string>>>;
}

const id = z.string().min(1).max(256);
const agent = z.enum(['claude-code', 'codex', 'pi']);
const modelTarget = z.strictObject({ providerId: id, agent, modelId: id });
const ownerGeneration = z.number().int().nonnegative();
const json = z.record(z.string(), z.unknown());
const updateOptions = z
  .strictObject({
    source: z.literal('manual-settings').optional(),
    codexImageGenerationRestartPolicy: z.literal('interrupt').optional(),
  });
const targets = z
  .array(z.strictObject({ agent: z.string().min(1).max(64), modelId: id }))
  .min(1)
  .max(512);

export const cloudProviderSettingsRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z
    .strictObject({
      op: z.literal('visibility-set'),
      ownerGeneration,
      revision: z.string().min(1).max(256),
      providerId: id,
      targets,
      enabled: z.boolean(),
    }),
  z
    .strictObject({
      op: z.literal('visibility-reset'),
      ownerGeneration,
      revision: z.string().min(1).max(256),
      providerId: id,
      targets,
    }),
  z
    .strictObject({
      op: z.literal('model-disable'),
      ownerGeneration,
      providerId: id,
      kind: z.enum(['model', 'provider', 'reset']),
      disabled: z.boolean().optional(),
      modelIds: z.array(id).min(1).max(512).optional(),
    }),
  z
    .strictObject({ op: z.literal('order'), ownerGeneration, providerIds: z.array(id).min(1).max(256) }),
  z
    .strictObject({
      op: z.literal('presentation'),
      ownerGeneration,
      providerId: id,
      action: z.enum(['rename', 'remove', 'restore']),
      name: z.string().min(1).max(128).optional(),
    }),
  z
    .strictObject({
      op: z.literal('remote-access'),
      ownerGeneration,
      providerId: id,
      enabled: z.boolean(),
    }),
  z.strictObject({ op: z.literal('refresh'), ownerGeneration, providerId: id }),
  z.strictObject({ op: z.literal('rediscover'), ownerGeneration, providerId: id }),
  z
    .strictObject({
      op: z.literal('model-call'),
      ownerGeneration,
      call: z.enum(Object.keys(CLOUD_MODEL_CALLS) as [CloudModelCall, ...CloudModelCall[]]),
      target: modelTarget
        .extend({ relatedTargets: z.array(modelTarget).max(2).optional() })
        .strict(),
      value: z
        .union([
          z.number().finite().nullable(),
          z.boolean(),
          z
            .strictObject({
              currency: z.enum(['CNY', 'USD']),
              inputPerMtok: z.number().finite(),
              outputPerMtok: z.number().finite(),
              cacheReadPerMtok: z.number().finite().nullable().optional(),
              cacheCreatePerMtok: z.number().finite().nullable().optional(),
              timeOfUse: z
                .strictObject({
                  schedule: z.literal('deepseek-official'),
                  offPeak: z.strictObject({
                    inputPerMtok: z.number().finite().min(0),
                    outputPerMtok: z.number().finite().min(0),
                    cacheReadPerMtok: z.number().finite().min(0).nullable().optional(),
                    cacheCreatePerMtok: z.number().finite().min(0).nullable().optional(),
                  }),
                })
                .nullable()
                .optional(),
            }),
        ])
        .optional(),
    }),
  z
    .strictObject({
      op: z.literal('effort'),
      ownerGeneration,
      agent,
      providerId: id,
      modelId: id,
      effort: z.string().min(1).max(32).nullable(),
    }),
  z
    .strictObject({
      op: z.literal('model-edit'),
      ownerGeneration,
      providerId: id,
      agent,
      modelId: id,
      edit: z.discriminatedUnion('kind', [
        z
          .strictObject({
            kind: z.literal('interface'),
            api: z.string().min(1).max(128),
            profile: z.boolean(),
          }),
        z
          .strictObject({
            kind: z.literal('capability'),
            media: z.enum(['image', 'video']),
            value: z.enum(['default', 'generate', 'edit']),
          }),
      ]),
    }),
  z.strictObject({ op: z.literal('cli-scan'), ownerGeneration }),
  z.strictObject({ op: z.literal('presets'), ownerGeneration }),
  z.strictObject({ op: z.literal('provider-view'), ownerGeneration, providerId: id }),
  z
    .strictObject({
      op: z.enum(['custom-create', 'custom-update']),
      ownerGeneration,
      config: json,
      options: updateOptions.optional(),
    }),
  z.strictObject({ op: z.literal('custom-delete'), ownerGeneration, providerId: id }),
  z
    .strictObject({
      op: z.enum(['models-fetch', 'test-connection', 'detect']),
      ownerGeneration,
      request: json,
    }),
  z
    .strictObject({
      op: z.literal('setup-stage'),
      ownerGeneration,
      kind: z.enum(CLOUD_PROVIDER_SETUP_KINDS),
      request: json,
    }),
  z.strictObject({ op: z.literal('setup-result'), ownerGeneration, stageId: z.string().uuid() }),
  z
    .strictObject({
      op: z.literal('xd'),
      ownerGeneration,
      action: z.enum(['status', 'retry', 'rotate', 'disconnect']),
    }),
  z.strictObject({ op: z.literal('byok'), ownerGeneration, action: z.enum(['status', 'retry']) }),
  z.strictObject({ op: z.literal('codex-limits'), ownerGeneration, providerId: id.optional() }),
  z
    .strictObject({
      op: z.literal('codex-reset'),
      ownerGeneration,
      idempotencyKey: z.string().uuid(),
      providerId: id.optional(),
    }),
  z
    .strictObject({
      op: z.literal('account-usage'),
      ownerGeneration,
      providerId: id,
      forceRefresh: z.boolean().optional(),
    }),
  z
    .strictObject({
      op: z.literal('share'),
      ownerGeneration,
      command: z.discriminatedUnion('action', [
        z.strictObject({ action: z.literal('received') }),
        z.strictObject({ action: z.literal('get-credential-consent'), shareId: id }),
        z
          .strictObject({ action: z.literal('set-credential-consent'), shareId: id, skip: z.boolean() }),
        z.strictObject({ action: z.literal('leave'), memberId: id }),
        z.strictObject({ action: z.literal('insights'), shareId: id, includeUsage: z.boolean() }),
      ]),
    }),
]);
export type CloudProviderSettingsRequest = z.infer<typeof cloudProviderSettingsRequestSchema>;

export interface CloudProviderVisibilityState {
  status: 'ready' | 'pending-migration' | 'unavailable' | 'unreadable';
  revision: string | null;
  overrides: Record<string, boolean>;
}

export interface CloudProviderSettingsList {
  version: 1;
  ownerGeneration: number;
  providers: unknown[];
  providerOrder: string[];
  visibility: CloudProviderVisibilityState;
  efforts?: Record<string, Record<string, string>>;
  supportedOps: CloudProviderSettingsOp[];
  shareActions?: CloudProviderShareAction[];
}

export type CloudProviderShareAction = Extract<
  CloudProviderSettingsRequest,
  { op: 'share' }
>['command']['action'];
export const CLOUD_PROVIDER_SHARE_ACTIONS: readonly CloudProviderShareAction[] = [
  'received',
  'get-credential-consent',
  'set-credential-consent',
  'leave',
  'insights',
];

export interface CloudProviderSettingsWriteReceipt {
  ok: true;
  ownerGeneration: number;
  visibility?: CloudProviderVisibilityState;
  catalogChanged: boolean;
  value?: unknown;
}
