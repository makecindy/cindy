import { z } from 'zod';

export const CLOUD_IM_SETTINGS_CHANNEL = 'cloud:im-settings:v1';

export const CLOUD_WECHAT_WORKING_DIR_SET = 'cloud:wechat:working-dir-set';
export const CLOUD_HOOK_PROVIDER_ACTION_URL = 'cloud:hook:provider-action-url';

export const CLOUD_IM_SETTINGS_CALLS = [
  'maker:hook-control:get',
  'maker:hook-control:set-lifecycle-announcement',
  'maker:hook-control:add-project',
  'maker:hook-control:remove-project',
  'maker:hook-control:set-provider-default-workspace',
  'maker:hook-control:shared-prefs-get',
  'maker:hook-control:shared-prefs-set',
  'maker:hook-control:workspace-provider-source-get',
  'maker:hook-control:workspace-provider-source-set',
  'maker:hook-control:telegram-behavior-get',
  'maker:hook-control:telegram-behavior-set',
  'maker:hook-control:telegram-groups-list',
  'maker:hook-control:telegram-group-activation-set',
  CLOUD_HOOK_PROVIDER_ACTION_URL,
  'maker:hook-control:set-enabled',
  'maker:hook-control:set-provider-enabled',
  'maker:hook-control:set-slack-communications',
  'maker:hook-control:revoke-team',
  'maker:hook-control:cancel-pending-bind',
  'maker:hook-control:provider-bind-cancel',
  'maker:hook-control:provider-bind-revoke',
  'maker:hook-control:provider-bind-select',
  'maker:im-default-settings:get',
  'telegramBot:get-persona',
  'telegramBot:set-persona',
  'telegramBot:get-behavior',
  'telegramBot:set-behavior',
  'telegramBot:list-groups',
  'telegramBot:set-group-activation',
  'wechatBot:get-channel-settings',
  'wechatBot:reset-working-directory',
  CLOUD_WECHAT_WORKING_DIR_SET,
  'telegramBot:set-online',
  'telegramBot:get-status',
  'discordBot:get-status',
  'wecomBot:get-status',
  'feishuBot:get-state',
  'dingtalkBot:get-state',
] as const;
export type CloudImSettingsCall = (typeof CLOUD_IM_SETTINGS_CALLS)[number];
export const CLOUD_IM_SETTINGS_READS: ReadonlySet<CloudImSettingsCall> = new Set([
  'maker:hook-control:get',
  'maker:hook-control:shared-prefs-get',
  'maker:hook-control:workspace-provider-source-get',
  'maker:hook-control:telegram-behavior-get',
  'maker:hook-control:telegram-groups-list',
  CLOUD_HOOK_PROVIDER_ACTION_URL,
  'maker:im-default-settings:get',
  'telegramBot:get-persona',
  'telegramBot:get-behavior',
  'telegramBot:list-groups',
  'wechatBot:get-channel-settings',
  'telegramBot:get-status',
  'discordBot:get-status',
  'wecomBot:get-status',
  'feishuBot:get-state',
  'dingtalkBot:get-state',
]);

export const CLOUD_IM_SETTINGS_MAX_BYTES = 512 * 1024;

export const cloudImSettingsRequestSchema = z
  .strictObject({
    call: z.enum(CLOUD_IM_SETTINGS_CALLS),
    args: z.array(z.unknown()).max(4).default([]),
  });

export const cloudImSettingsReplySchema = z
  .strictObject({ ownerGeneration: z.number().int().nonnegative(), result: z.unknown() });
export type CloudImSettingsReply = z.infer<typeof cloudImSettingsReplySchema>;
