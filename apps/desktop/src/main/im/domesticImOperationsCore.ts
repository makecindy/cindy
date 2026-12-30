import { AsyncLocalStorage } from 'node:async_hooks';
import type { WecomGroupNotificationService } from '../wecomGroupNotification.js';
import type { IMHost } from '@cindy/im';
import type { DomesticImScope, DomesticPlatform } from './domesticImOwnershipCore.js';

export const domesticImChannels = {
  'wecomBot:get-status': 'wecom',
  'wecomBot:set-config': 'wecom',
  'wecomBot:reconnect': 'wecom',
  'wecomBot:disconnect': 'wecom',
  'wecomBot:set-lifecycle-announcement': 'wecom',
  'wecomBot:registration-begin': 'wecom',
  'wecomBot:registration-cancel': 'wecom',
  'dingtalkBot:get-state': 'dingtalk',
  'dingtalkBot:save': 'dingtalk',
  'dingtalkBot:clear': 'dingtalk',
  'dingtalkBot:reconnect': 'dingtalk',
  'wechatBot:get-state': 'wechat',
  'wechatBot:authorize': 'wechat',
  'wechatBot:cancel-authorization': 'wechat',
  'wechatBot:unbind': 'wechat',
  'wechatBot:set-companion': 'wechat',
  'wechatBot:set-sync-desktop-replies': 'wechat',
  'wechatBot:set-long-task-processing-notice': 'wechat',
  'wechatBot:reset-working-directory': 'wechat',
  'wechatBot:set-working-directory': 'wechat',
  'wecomGroupNotification:get-state': 'wecom',
  'wecomGroupNotification:save-and-test': 'wecom',
  'wecomGroupNotification:test': 'wecom',
  'wecomGroupNotification:set-enabled': 'wecom',
  'wecomGroupNotification:clear': 'wecom',
} as const satisfies Record<string, DomesticPlatform>;

export type DomesticImChannel = keyof typeof domesticImChannels;
export type DomesticScreenOpener = (url: string) => Promise<void>;
export interface DomesticWechatPorts {
  state(): unknown;
  authorize(scope: DomesticImScope, opener: DomesticScreenOpener): Promise<unknown>;
  cancel(scope: DomesticImScope): void;
  unbind(scope: DomesticImScope): Promise<void>;
  setCompanion(botId: string | null, allowReassign: boolean, scope: DomesticImScope): Promise<unknown>;
  setSyncDesktopReplies(enabled: boolean, scope: DomesticImScope): unknown;
  setLongTaskProcessingNotice(enabled: boolean, scope: DomesticImScope): unknown;
  resetWorkingDirectory(scope: DomesticImScope): unknown;
  setWorkingDirectory(selected: string, scope: DomesticImScope): unknown;
}
export function createDomesticProviderCommands(
  platform: 'wecom' | 'dingtalk', host: IMHost,
  create: (host: IMHost, capture: (bot: string) => DomesticImScope) => { registerIpc(): void },
) {
  const requests = new AsyncLocalStorage<DomesticImScope>();
  const handlers = new Map<string, Parameters<IMHost['ipc']['handle']>[1]>();
  const provider = create({ ...host, ipc: { ...host.ipc, handle: (key, handler) => { handlers.set(key, handler); } } }, bot => {
    const scope = requests.getStore();
    if (!scope) throw new Error('[UNSUPPORTED_CAPABILITY] Domestic IM request unavailable');
    return scope.forBot(bot);
  });
  provider.registerIpc();
  return (channel: DomesticImChannel, args: readonly unknown[], scope: DomesticImScope) => {
    scope.assertCurrent();
    const handler = handlers.get(channel);
    if (scope.platform !== platform || !handler) throw new Error('[UNSUPPORTED_CAPABILITY] Domestic IM operation unavailable');
    return requests.run(scope, () => handler(args[0]));
  };
}

export interface DomesticImPorts {
  wechat?: DomesticWechatPorts;
  wecom: ReturnType<typeof createDomesticProviderCommands>;
  dingtalk: ReturnType<typeof createDomesticProviderCommands>;
  notifications?: Pick<WecomGroupNotificationService, 'getState' | 'saveAndTest' | 'test' | 'clear' | 'setEnabled'>;
  clearPersonalChannel(platform: DomesticPlatform, owner: string, assertCurrent: () => void): Promise<void>;
}

function required<T>(port: T | undefined): T {
  if (!port) throw new Error('[UNSUPPORTED_CAPABILITY] Domestic IM service unavailable');
  return port;
}

export async function runDomesticImOperation(
  ports: DomesticImPorts, scope: DomesticImScope, channel: DomesticImChannel, args: readonly unknown[],
  opener?: DomesticScreenOpener,
): Promise<unknown> {
  scope.assertCurrent();
  if (scope.platform !== domesticImChannels[channel]) throw new Error('[PERMISSION_DENIED] Wrong IM runtime');
  let result: unknown;
  switch (channel) {
    case 'wechatBot:get-state':
      result = required(ports.wechat).state();
      break;
    case 'wechatBot:authorize':
      if (!opener) throw new Error('[UNSUPPORTED_CAPABILITY] Requesting screen unavailable');
      result = await required(ports.wechat).authorize(scope, url => { scope.assertCurrent(); return opener(url); });
      break;
    case 'wechatBot:cancel-authorization':
      required(ports.wechat).cancel(scope);
      result = { ok: true };
      break;
    case 'wechatBot:unbind':
      await required(ports.wechat).unbind(scope);
      result = { ok: true };
      break;
    case 'wechatBot:set-companion': {
      const [botId, options] = args;
      if (botId !== null && (typeof botId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(botId)))
        throw new Error('[INVALID_ARGUMENT] Invalid buddy');
      const allowReassign = !!options && typeof options === 'object' && 'allowReassign' in options && options.allowReassign === true;
      result = await required(ports.wechat).setCompanion(botId, allowReassign, scope);
      break;
    }
    case 'wechatBot:set-sync-desktop-replies':
      if (typeof args[0] !== 'boolean') throw new Error('[INVALID_ARGUMENT] WECHAT_SYNC_DESKTOP_REPLIES_INVALID');
      result = required(ports.wechat).setSyncDesktopReplies(args[0], scope);
      break;
    case 'wechatBot:set-long-task-processing-notice':
      if (typeof args[0] !== 'boolean') throw new Error('[INVALID_ARGUMENT] WECHAT_LONG_TASK_PROCESSING_NOTICE_INVALID');
      result = required(ports.wechat).setLongTaskProcessingNotice(args[0], scope);
      break;
    case 'wechatBot:reset-working-directory':
      result = required(ports.wechat).resetWorkingDirectory(scope);
      break;
    case 'wechatBot:set-working-directory':
      if (typeof args[0] !== 'string' || !args[0] || args[0].length > 4096) throw new Error('[INVALID_ARGUMENT] WECHAT_WORKING_DIR_INVALID');
      result = await required(ports.wechat).setWorkingDirectory(args[0], scope);
      break;
    case 'wecomGroupNotification:get-state':
      result = required(ports.notifications).getState();
      break;
    case 'wecomGroupNotification:save-and-test':
      if (typeof args[0] !== 'string') throw new TypeError('webhookUrl must be a string');
      if (typeof args[1] !== 'string') throw new Error('WECOM_GROUP_TEST_MESSAGE_INVALID');
      result = await required(ports.notifications).saveAndTest(args[0], args[1], undefined, scope);
      break;
    case 'wecomGroupNotification:test':
      if (typeof args[0] !== 'string') throw new Error('WECOM_GROUP_TEST_MESSAGE_INVALID');
      await required(ports.notifications).test(args[0], undefined, scope);
      result = { ok: true };
      break;
    case 'wecomGroupNotification:set-enabled':
      if (typeof args[0] !== 'boolean') throw new TypeError('enabled must be a boolean');
      result = required(ports.notifications).setEnabled(args[0], scope);
      break;
    case 'wecomGroupNotification:clear':
      result = required(ports.notifications).clear(scope);
      break;
    default:
      result = await ports[domesticImChannels[channel]](channel, args, scope);
  }
  if (channel === 'wechatBot:unbind' || channel === 'dingtalkBot:clear' || channel === 'wecomBot:disconnect') {
    scope.assertCurrent();
    await ports.clearPersonalChannel(scope.platform, scope.owner, scope.assertCurrent);
  }
  (scope.assertDelivery ?? scope.assertCurrent).call(scope);
  return result;
}
