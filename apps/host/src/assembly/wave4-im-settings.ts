import type { HostFamilyAssembly } from './context.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { wireWave4ImSettings } from './wiring/wave4-im-settings.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Source = ReturnType<typeof wireWave4ImSettings>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

function personal(channel: string, result: unknown) {
  const state = result as { status: { kind: string; reason?: string; appId?: string; code?: string };
    appId?: string; ownerUserId?: string; botUsername?: string; saveErrorStatus?: object; saveTimedOut?: boolean };
  if (!state?.status?.kind) throwIpcError('PRECONDITION_FAILED', 'IM status unavailable');
  if (channel === 'feishuBot:clear') return { ok: true };
  const telegram = channel.startsWith('telegramBot:');
  const status = { ...state.status, ...(!telegram && state.appId && { appId: state.appId }) };
  return {
    status, ownerUserId: state.ownerUserId ?? null,
    ...(telegram ? { botUsername: state.botUsername ?? null } : { lifecycleAnnouncement: false }),
    ...(state.saveErrorStatus && { saveErrorStatus: state.saveErrorStatus }),
    ...(state.saveTimedOut && { saveTimedOut: true }),
  };
}

export const wave4ImSettingsFamily = {
  family: 'wave4-im-settings',
  ports: { imSettings: 'lazy' },
  nativeOwnerPushChannels: ['maker:hook-control:status-changed'],
  resultFields: {},
  bind(ctx) {
    const command = (channel: string): HostIpcBinding => async (args, caller) => {
      const result = await ctx.imSettings(caller, channel, args);
      return channel.startsWith('maker:hook-control:') ? result : personal(channel, result);
    };
    return {
      'discordBot:disconnect': command('discordBot:disconnect'),
      'discordBot:reconnect': command('discordBot:reconnect'),
      'discordBot:set-config': command('discordBot:set-config'),
      'feishuBot:clear': command('feishuBot:clear'),
      'maker:hook-control:add-binding': command('maker:hook-control:add-binding'),
      'maker:hook-control:add-project': command('maker:hook-control:add-project'),
      'maker:hook-control:get': command('maker:hook-control:get'),
      'maker:hook-control:provider-bind-revoke': command('maker:hook-control:provider-bind-revoke'),
      'maker:hook-control:rebind-team': command('maker:hook-control:rebind-team'),
      'maker:hook-control:revoke-team': command('maker:hook-control:revoke-team'),
      'maker:hook-control:set-enabled': command('maker:hook-control:set-enabled'),
      'maker:hook-control:set-provider-companion': command('maker:hook-control:set-provider-companion'),
      'maker:hook-control:set-provider-default-workspace': command('maker:hook-control:set-provider-default-workspace'),
      'maker:hook-control:set-provider-enabled': command('maker:hook-control:set-provider-enabled'),
      'telegramBot:disconnect': command('telegramBot:disconnect'),
      'telegramBot:set-config': command('telegramBot:set-config'),
      'telegramBot:set-online': command('telegramBot:set-online'),
    };
  },
} satisfies HostFamilyAssembly;
