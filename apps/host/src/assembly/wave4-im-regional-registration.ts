import type { WecomConfigState } from '@cindy/im';
import type { BotImWecomRegistrationBeginResult } from '../../../desktop/src/shared/botImConnection.js';
import {
  REGIONAL_REGISTRATION_PUSH_CHANNELS,
  type RegionalRegistrationChannel,
} from '../agent/wave4/regionalRegistrationCore.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { readWechatChannelSettings } from '../../../desktop/src/main/im/wechat/channelSettings.js';
import { legacyWechatChannelSettings } from '../../../desktop/src/main/savedSettingsProjections.js';
import type { HostFamilyAssembly } from './context.js';

const wecomConfigFields = {
  result: {
    status: 'required',
    botId: 'required',
    ownerUserId: 'required',
    lifecycleAnnouncement: 'required',
  } satisfies ResultFields<Omit<WecomConfigState, 'saveErrorStatus'>>,
  'result.status|0': { kind: 'required' },
  'result.status|1': { kind: 'required', appId: 'required' },
  'result.status|2': { kind: 'required', reason: 'required', code: 'optional' },
} as const;

const wecomSetConfigFields = {
  result: {
    status: 'required',
    saveErrorStatus: 'optional',
    botId: 'required',
    ownerUserId: 'required',
    lifecycleAnnouncement: 'required',
  } satisfies ResultFields<WecomConfigState>,
  'result.status|0': { kind: 'required' },
  'result.status|1': { kind: 'required', appId: 'required' },
  'result.status|2': { kind: 'required', reason: 'required', code: 'optional' },
  'result.saveErrorStatus|0': { kind: 'required' },
  'result.saveErrorStatus|1': { kind: 'required', appId: 'required' },
  'result.saveErrorStatus|2': { kind: 'required', reason: 'required', code: 'optional' },
} as const;

const wecomRegistrationBeginFields = {
  result: {
    ok: 'required',
    scode: 'optional',
    verificationUrl: 'optional',
    qrPageUrl: 'optional',
    expiresIn: 'optional',
    runId: 'optional',
    error: 'optional',
  } satisfies ResultFields<BotImWecomRegistrationBeginResult>,
} as const;

const okFields = {
  result: { ok: 'required' },
} as const;

const startedFields = {
  result: { started: 'required' },
} as const;

const lifecycleAnnouncementFields = {
  result: {
    ok: 'required',
    lifecycleAnnouncement: 'required',
  },
} as const;

const resultFields = {
  'botImConnection:wecom-registration-begin': wecomRegistrationBeginFields,
  'botImConnection:wecom-registration-cancel': okFields,
  'wechatBot:authorize': startedFields,
  'wechatBot:cancel-authorization': okFields,
  'wechatBot:set-working-directory': {
    result: {
      version: 'required',
      workingDir: 'required',
      companionBotId: 'optional',
      workingDirAvailable: 'required',
    } satisfies ResultFields<Omit<ReturnType<typeof readWechatChannelSettings>, 'syncDesktopReplies' | 'longTaskProcessingNotice'>>,
  },
  'wecomBot:disconnect': wecomConfigFields,
  'wecomBot:get-status': wecomConfigFields,
  'wecomBot:reconnect': wecomConfigFields,
  'wecomBot:registration-begin': wecomRegistrationBeginFields,
  'wecomBot:registration-cancel': okFields,
  'wecomBot:set-config': wecomSetConfigFields,
  'wecomBot:set-lifecycle-announcement': lifecycleAnnouncementFields,
} as const;

type Channel = keyof typeof resultFields & RegionalRegistrationChannel;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureRegionalRegistration: (
      request: HostIpcHandlerContext,
      channel: Channel,
    ) => (args: readonly unknown[]) => Promise<unknown>;
  }
}

export const wave4ImRegionalRegistrationFamily = {
  family: 'wave4-im-regional-registration',
  ports: {
    captureRegionalRegistration: 'lazy',
  },
  nativeOwnerPushChannels: [...REGIONAL_REGISTRATION_PUSH_CHANNELS],
  resultFields,
  bind(ctx) {
    const bind = (name: Channel): HostIpcBinding => async (args, request) => {
      getHostDocumentLifetime(request);
      const result = await ctx.captureRegionalRegistration(request, name)(args);
      return name === 'wechatBot:set-working-directory'
        ? legacyWechatChannelSettings(result as ReturnType<typeof readWechatChannelSettings>)
        : result;
    };
    return Object.fromEntries((Object.keys(resultFields) as Channel[]).map(name => [name, bind(name)]));
  },
} satisfies HostFamilyAssembly;
