import { z } from 'zod';
import { settingsEditableValueSchema } from './settingsEditableCatalog.js';
import { SETTINGS_WEB_MAX_CHOICES, settingsWebReadResultSchema } from './settingsWeb.js';

export const CLOUD_SETTINGS_GROUPS = {
  general: [
    'desktopGeneral',
    'collaboration',
    'agentResource',
    'gitSafety',
    'gitSafetyMode',
    'lsp',
  ],
  personalization: [
    'personalization',
    'memory',
    'codexCompaction',
    'subagentModel',
    'auxiliaryModel',
    'chatEmbedding',
    'silentEncryptedRetry',
    'terminal',
  ],
  providers: [],
  'im-bot': [
    'imFeishu',
    'imDiscord',
    'imWechat',
    'imTelegram',
    'imDingtalk',
    'imWecom',
    'telegramBehavior',
    'telegramGroups',
    'wecomNotifications',
    'desktopNotifications',
  ],
  ghosts: [],
  'builtin-tools': ['builtinTools', 'browserTools'],
  'computer-use': ['browserTools', 'browserBackend', 'computerTools', 'androidTools'],
  storage: ['databaseWarning'],
  about: ['privacy', 'desktopNotifications', 'diagnostics'],
} as const;
export type CloudSettingsTab = keyof typeof CLOUD_SETTINGS_GROUPS;
export const CLOUD_SETTINGS_DOMAINS = [...new Set(Object.values(CLOUD_SETTINGS_GROUPS).flat())];
export type CloudSettingsDomain = (typeof CLOUD_SETTINGS_DOMAINS)[number];
export const cloudSettingsDomainSchema = z.enum(
  CLOUD_SETTINGS_DOMAINS as [CloudSettingsDomain, ...CloudSettingsDomain[]],
);
export interface CloudSettingsCapabilities {
  version: 1;
  deviceId: string;
  runtimeId: string;
  ownerGeneration: number;
  runtimeKind?: 'desktop' | 'host';
  providerAuthorization?: 1;
  botAuthorization?: 1;
  mcpAuthorization?: 1;
  cpuCount?: number;
  domains: CloudSettingsDomain[];
}
const values = z.record(z.string(), settingsEditableValueSchema);
export const cloudSettingsReadErrorCodeSchema = z.enum([
  'SETTINGS_REQUEST_FAILED',
  'SETTINGS_RESPONSE_TOO_LARGE',
  'MODEL_CATALOG_TOO_LARGE',
  'UNREADABLE',
]);
export const cloudSettingsStateSchema = z
  .strictObject({
    domain: cloudSettingsDomainSchema,
    status: z.enum(['ready', 'unavailable', 'unreadable']),
    readErrorCode: cloudSettingsReadErrorCodeSchema.optional(),
    revision: z.string().min(1).max(128).nullable(),
    operationId: z.string().uuid().optional(),
    value: values.optional(),
    defaults: values.optional(),
    customizedKeys: z.array(z.string()).max(16).optional(),
    isCustomized: z.boolean().optional(),
    choices: z
      .record(
        z.string(),
        z
          .array(
            z
              .strictObject({
                value: settingsEditableValueSchema,
                label: z.string().max(512),
                efforts: z
                  .array(z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']))
                  .max(8)
                  .optional(),
                supportsFast: z.boolean().optional(),
              }),
          )
          .max(SETTINGS_WEB_MAX_CHOICES),
      )
      .optional(),
  })
  .superRefine(({ readErrorCode, ...state }, ctx) => {
    if (readErrorCode && state.status !== 'unreadable')
      ctx.addIssue({ code: 'custom', message: 'read error requires unreadable state' });
    if (state.domain !== 'personalization') {
      if (!settingsWebReadResultSchema.safeParse({ ok: true, settings: state }).success)
        ctx.addIssue({ code: 'custom', message: 'invalid cloud settings state' });
      return;
    }
    if (state.status !== 'ready') {
      if (state.revision !== null || state.value || state.defaults || state.operationId)
        ctx.addIssue({ code: 'custom', message: 'invalid unavailable state' });
      return;
    }
    const schema = z.strictObject({ userPrompt: z.string().max(8000) });
    if (
      !state.revision ||
      !state.operationId ||
      !schema.safeParse(state.value).success ||
      !schema.safeParse(state.defaults).success ||
      !state.customizedKeys ||
      state.customizedKeys.some((key) => !Object.hasOwn(schema.shape, key)) ||
      new Set(state.customizedKeys).size !== state.customizedKeys.length ||
      state.isCustomized !== state.customizedKeys.length > 0
    )
      ctx.addIssue({ code: 'custom', message: 'invalid cloud settings state' });
  });
export type CloudSettingsState = z.infer<typeof cloudSettingsStateSchema>;
