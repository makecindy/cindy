import { deviceDisplayName } from '@/lib/deviceName';
import type { CompanionCloudSnapshot } from '../../../shared/companionCloud';
import type { BotProfile } from './botStore';
import { remoteBotUnread, taskBotKey, type RemoteBot } from './remoteBotRoster';
import { withoutCloudCompanions } from './companionCloudPresentation';

export type CindyDeviceBot = BotProfile | RemoteBot;

export interface CindyDeviceOption {
  key: string;
  bot: CindyDeviceBot;
  label: string;
  deviceName: string;
  online: boolean;
  unread: boolean;
  unreadCount?: number;
  route: string;
}

export function isCindyDeviceBot(bot: { id: string; templateId?: string }): boolean {
  return bot.templateId === 'cindy' || bot.id === 'cindy-default';
}

export function taskCreatorFilterKey(
  bot: { id: string; deviceId?: string; templateId?: string; filterKey?: string },
  cloud?: CompanionCloudSnapshot,
): string {
  if (bot.filterKey) return bot.filterKey;
  if (isCindyDeviceBot(bot)) return JSON.stringify(['teammate', 'cindy']);
  if (cloud?.enabled && cloud.actors.some(actor => actor.externalId === bot.id)) return JSON.stringify(['companion', bot.id]);
  return taskBotKey(bot);
}

export function cindyDeviceKey(bot: { id: string; deviceId?: string }): string {
  return JSON.stringify([bot.deviceId ?? null, bot.id]);
}

function legacyRemoteBots(
  cloud: CompanionCloudSnapshot, remoteBots: readonly RemoteBot[], isRetainedCloudBuddy: (bot: CindyDeviceBot) => boolean,
): RemoteBot[] {
  const disabledHomes = new Set(cloud.enabled ? cloud.disabledRemoteHomes?.map(home =>
    cindyDeviceKey({ id: home.botId, deviceId: home.deviceId })) : []);
  return withoutCloudCompanions(remoteBots, cloud).filter(bot => !disabledHomes.has(cindyDeviceKey(bot)) && !isRetainedCloudBuddy(bot));
}

function legacyLocalBots(
  cloud: CompanionCloudSnapshot, bots: readonly BotProfile[], isRetainedCloudBuddy: (bot: CindyDeviceBot) => boolean,
): BotProfile[] {
  return withoutCloudCompanions(bots, cloud).filter(bot => !isRetainedCloudBuddy(bot));
}

export function legacyCindyDeviceOptions(
  cloud: CompanionCloudSnapshot,
  bots: readonly BotProfile[],
  remoteBots: readonly RemoteBot[],
  isRetainedCloudBuddy: (bot: CindyDeviceBot) => boolean,
  devices: Parameters<typeof cindyDeviceOptions>[2] = [],
  unreadByBotId: Readonly<Record<string, number>> = {},
  localLabel = '',
): CindyDeviceOption[] {
  return cindyDeviceOptions(legacyLocalBots(cloud, bots, isRetainedCloudBuddy), legacyRemoteBots(cloud, remoteBots, isRetainedCloudBuddy),
    devices, unreadByBotId, localLabel);
}

export function legacyCindyMemberKeys(
  cloud: CompanionCloudSnapshot,
  bots: readonly BotProfile[],
  remoteBots: readonly RemoteBot[],
  isRetainedCloudBuddy: (bot: CindyDeviceBot) => boolean,
): string[] {
  const local = legacyLocalBots(cloud, bots, isRetainedCloudBuddy).filter(bot =>
    isCindyDeviceBot(bot) && bot.status !== 'archived' && bot.status !== 'deleting');
  const remote = legacyRemoteBots(cloud, remoteBots, isRetainedCloudBuddy).filter(isCindyDeviceBot);
  return [...new Set([...local, ...remote].map(cindyDeviceKey))].sort();
}

export function cindyDeviceOptions(
  bots: readonly BotProfile[],
  remoteBots: readonly RemoteBot[],
  devices: readonly { deviceId: string; name: string; isSelf?: boolean }[],
  unreadByBotId: Readonly<Record<string, number>>,
  localLabel: string,
): CindyDeviceOption[] {
  const self = devices.find((device) => device.isSelf);
  const remoteCindys = remoteBots.filter(isCindyDeviceBot);
  const peers = remoteCindys.map((bot) => ({ deviceId: bot.deviceId, name: bot.deviceName }));
  const local = bots
    .filter(
      (bot) =>
        isCindyDeviceBot(bot) &&
        bot.status !== 'archived' &&
        bot.status !== 'deleting' &&
        !bot.hiddenAt,
    )
    .map((bot) => ({
      key: cindyDeviceKey(bot),
      bot,
      label: localLabel,
      deviceName: self?.name.trim() || localLabel,
      online: true,
      unread: (unreadByBotId[bot.id] ?? 0) > 0,
      unreadCount: unreadByBotId[bot.id] ?? 0,
      route: `/bots/${encodeURIComponent(bot.id)}`,
    }));
  const remote = remoteCindys
    .map((bot) => {
      const name = deviceDisplayName(bot.deviceId, bot.deviceName, peers);
      const { unread, count } = remoteBotUnread(bot);
      return {
        key: cindyDeviceKey(bot),
        bot,
        label: name,
        deviceName: name,
        online: bot.online,
        unread,
        unreadCount: count,
        route: `/bots/remote/${encodeURIComponent(bot.deviceId)}/${encodeURIComponent(bot.id)}`,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
  return [...local, ...remote];
}
