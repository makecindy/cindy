import type { DingTalkPublicState } from '@cindy/im';
import type { WechatBotState } from '../../../desktop/src/main/im/wechat/WechatIMCore.js';
import type { readWechatChannelSettings } from '../../../desktop/src/main/im/wechat/channelSettings.js';
import { legacyWechatChannelSettings } from '../../../desktop/src/main/savedSettingsProjections.js';
import type { WecomGroupNotificationState } from '../../../desktop/src/main/wecomGroupNotificationCore.js';
import type { RegionalImChannel } from '../agent/wave4/regionalChannelsCore.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import { createSavedSettingsReaders } from './saved-settings.js';
import type { HostFamilyAssembly } from './context.js';
import type { HostImRegionalProductionLifecycle } from './im-regional-production.js';

const imStatusFields = {
  kind: 'required',
  appId: 'optional',
  reason: 'optional',
  code: 'optional',
} as const;

const dingtalkStateFields = {
  result: {
    status: 'required',
    appKey: 'required',
    hasSecret: 'required',
    ownerUserId: 'required',
  } satisfies ResultFields<DingTalkPublicState>,
  'result.status': imStatusFields,
} as const;

const wechatStateFields = {
  result: {
    phase: 'required',
    bound: 'required',
    connectedAt: 'optional',
    lastInboundAt: 'optional',
    queuedTasks: 'required',
    errorCode: 'optional',
  } satisfies ResultFields<WechatBotState>,
} as const;

const wechatChannelSettingsFields = {
  result: {
    version: 'required',
    workingDir: 'required',
    companionBotId: 'optional',
    workingDirAvailable: 'required',
  } satisfies ResultFields<Omit<ReturnType<typeof readWechatChannelSettings>, 'syncDesktopReplies' | 'longTaskProcessingNotice'>>,
} as const;
const wechatChannelSettingsWithSyncFields = {
  result: {
    version: 'required',
    workingDir: 'required',
    companionBotId: 'optional',
    syncDesktopReplies: 'optional',
    workingDirAvailable: 'required',
  } satisfies ResultFields<Omit<ReturnType<typeof readWechatChannelSettings>, 'longTaskProcessingNotice'>>,
} as const;
const wechatChannelSettingsWithNoticeFields = {
  result: {
    ...wechatChannelSettingsWithSyncFields.result,
    longTaskProcessingNotice: 'optional',
  } satisfies ResultFields<ReturnType<typeof readWechatChannelSettings>>,
} as const;

const wecomNotificationStateFields = {
  result: {
    configured: 'required',
    enabled: 'required',
    maskedKey: 'optional',
  } satisfies ResultFields<WecomGroupNotificationState>,
} as const;

const okFields = {
  result: { ok: 'required' },
} as const;

const resultFields = {
  'dingtalkBot:clear': okFields,
  'dingtalkBot:get-state': dingtalkStateFields,
  'dingtalkBot:reconnect': dingtalkStateFields,
  'dingtalkBot:save': dingtalkStateFields,
  'wechatBot:get-state': wechatStateFields,
  'wechatBot:reset-working-directory': wechatChannelSettingsFields,
  'wechatBot:set-companion': wechatChannelSettingsFields,
  'wechatBot:set-sync-desktop-replies': wechatChannelSettingsWithSyncFields,
  'wechatBot:set-long-task-processing-notice': wechatChannelSettingsWithNoticeFields,
  'wechatBot:unbind': okFields,
  'wecomGroupNotification:clear': wecomNotificationStateFields,
  'wecomGroupNotification:get-state': wecomNotificationStateFields,
  'wecomGroupNotification:save-and-test': wecomNotificationStateFields,
  'wecomGroupNotification:set-enabled': wecomNotificationStateFields,
  'wecomGroupNotification:test': okFields,
} as const;

type Channel = keyof typeof resultFields & RegionalImChannel;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureRegionalImChannel: (request: HostIpcHandlerContext, channel: Channel) => (args: readonly unknown[]) => Promise<unknown>;
    readonly imRegionalProduction?: HostImRegionalProductionLifecycle;
    readonly publishWecomNotification: (markdown: string, check: () => void, beforeSend?: () => Promise<void>) => Promise<void>;
  }
}

export const wave4ImRegionalFamily = {
  family: 'wave4-im-regional',
  ports: { captureRegionalImChannel: 'lazy', imRegionalProduction: 'lazy', publishWecomNotification: 'lazy' },
  nativeOwnerPushChannels: [
    'dingtalkBot:owner-change',
    'dingtalkBot:status-change',
    'wechatBot:channel-settings-changed',
    'wechatBot:state-changed',
  ],
  resultFields,
  bind(ctx) {
    const { read, readWechatSettings } = createSavedSettingsReaders(ctx);
    const getSettings = read('owner', (root, _args, _owner, check) => readWechatSettings(root, check));
    const bind = (name: Channel): HostIpcBinding => async (args, request) => {
      getHostDocumentLifetime(request);
      const invoke = ctx.captureRegionalImChannel(request, name);
      if (name === 'wechatBot:set-long-task-processing-notice' && args.length === 0) return getSettings(args, request);
      const result = await invoke(args);
      if (name === 'wechatBot:set-sync-desktop-replies') {
        const { longTaskProcessingNotice: _notice, ...settings } = result as ReturnType<typeof readWechatChannelSettings>;
        return settings;
      }
      return name === 'wechatBot:set-companion' || name === 'wechatBot:reset-working-directory'
        ? legacyWechatChannelSettings(result as ReturnType<typeof readWechatChannelSettings>)
        : result;
    };
    return Object.fromEntries((Object.keys(resultFields) as Channel[]).map(name => [name, bind(name)]));
  },
} satisfies HostFamilyAssembly;
