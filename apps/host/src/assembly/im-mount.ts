import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostFamilyAssembly } from './context.js';
import type { ImServices } from './wiring/im.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';

type Runtime = NonNullable<ImServices['telegram']>;
type Open = (ctx: HostIpcHandlerContext) => {
  discord(input: Record<string, unknown>): ReturnType<Runtime['discordControl']>;
  feishu(input: Record<string, unknown>): ReturnType<Runtime['feishuControl']>;
  assertDelivery(): void;
};
declare module './family-ports.js' {
  interface HostFamilySources { readonly personalIm?: Open; }
  interface HostFamilyPorts { readonly personalIm: Open | undefined; }
}

const getChannelAccessFields = {
  'result': { channels: 'required', guilds: 'optional', allowedBotUserIds: 'optional' },
  'result.channels[]': { guildId: 'required', channelId: 'required', allowMembers: 'optional' },
  'result.guilds[]': { guildId: 'required', enabled: 'required', mode: 'required', allowMembers: 'optional', savedChannels: 'optional' },
  'result.guilds[].savedChannels[]': { channelId: 'required', allowMembers: 'optional' },
} as const;
const listChannelsFields = {
  'result': { status: 'required', guilds: 'required' },
  'result.status': { kind: 'required', appId: 'optional', reason: 'optional' },
  'result.guilds[]': { id: 'required', name: 'required', channels: 'required' },
  'result.guilds[].channels[]': { id: 'required', name: 'required', permissions: 'required' },
  'result.guilds[].channels[].permissions': { view: 'required', send: 'required', readHistory: 'required', embed: 'required', attachFiles: 'required', sendInThreads: 'required' },
} as const;
const verdictFields = { result: { verdict: 'required' } } as const;
const IM_FIELDS = {
  'feishuBot:save': verdictFields,
  'feishuBot:reconnect': verdictFields,
  'discordBot:get-channel-access': getChannelAccessFields,
  'discordBot:list-channels': listChannelsFields,
  'discordBot:set-channel-access': getChannelAccessFields,
};

export const imMountFamily = {
  family: 'im-mount',
  ports: { personalIm: 'eager' },
  resultFields: IM_FIELDS,
  bind(ctx) {
    function open(caller: HostIpcHandlerContext) {
      const endpoint = ctx.personalIm?.(caller);
      if (!endpoint) throwIpcError('PRECONDITION_FAILED', 'Personal IM control is unavailable');
      caller.registerReplyCheck?.(() => { endpoint.assertDelivery(); return true; });
      return endpoint;
    }
    const feishu = (action: 'connect' | 'reconnect'): HostIpcBinding => async ([payload], caller) => {
      const endpoint = open(caller);
      const { appId, appSecret, service } = (payload ?? {}) as Record<string, unknown>;
      const result = await endpoint.feishu(action === 'connect' ? { action, appId, appSecret, service } : { action });
      endpoint.assertDelivery();
      if (!('verdict' in result)) throwIpcError('PRECONDITION_FAILED', 'Feishu connection verdict unavailable');
      return { verdict: result.verdict };
    };
    const handle = (action: 'channel-access' | 'channels' | 'set-channel-access'): HostIpcBinding =>
      async ([access], caller) => {
        const endpoint = open(caller);
        const result = await endpoint.discord(action === 'set-channel-access' ? { action, access } : { action });
        endpoint.assertDelivery();
        if (action !== 'channels') return result;
        if (!('guilds' in result) || !('status' in result)) throwIpcError('PRECONDITION_FAILED', 'Discord listing unavailable');
        return { status: { ...result.status, ...('appId' in result && result.appId ? { appId: result.appId } : {}) }, guilds: result.guilds };
      };
    return {
      'feishuBot:save': feishu('connect'),
      'feishuBot:reconnect': feishu('reconnect'),
      'discordBot:get-channel-access': handle('channel-access'),
      'discordBot:list-channels': handle('channels'),
      'discordBot:set-channel-access': handle('set-channel-access'),
    };
  },
} satisfies HostFamilyAssembly;
