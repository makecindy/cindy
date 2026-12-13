import type { CompanionCloudActor, CompanionCloudSnapshot } from '../../../shared/companionCloud';
import type { RemoteBot } from './remoteBotRoster';

export function isKeptLocal(cloud: CompanionCloudSnapshot, botId: string): boolean {
  return !!cloud.localOnly?.some((entry) => entry.botId === botId);
}

export function withoutShadowedBots<T extends { id: string }>(bots: readonly T[], cloud: CompanionCloudSnapshot): T[] {
  const shadowed = new Set(cloud.demotedBotIds);
  const elsewhere = new Set(cloud.enabled && cloud.selfDeviceId ? cloud.actors.flatMap((actor) =>
    actor.homeDeviceId && actor.homeDeviceId !== cloud.selfDeviceId ? [actor.externalId] : []) : []);
  if (shadowed.size === 0 && elsewhere.size === 0) return [...bots];
  return bots.filter((bot) => !shadowed.has(bot.id) && !elsewhere.has(bot.id));
}

export function withoutCloudCompanions<T extends { id: string }>(bots: readonly T[], cloud: CompanionCloudSnapshot): T[] {
  if (!cloud.enabled) return [...bots];
  const homed = new Set(cloud.actors.flatMap((actor) => actor.homeDeviceId ? [actor.externalId] : []));
  return bots.filter((bot) => !homed.has(bot.id));
}

export function cloudCompanionAt(cloud: CompanionCloudSnapshot, deviceId: string | undefined, botId: string | undefined): CompanionCloudActor | null {
  if (!cloud.enabled || !deviceId || !botId) return null;
  return cloud.actors.find((actor) => actor.externalId === botId && actor.homeDeviceId === deviceId) ?? null;
}

export function localCompanionNeedsRecovery(cloud: CompanionCloudSnapshot, botId: string | undefined): boolean {
  const actor = cloudCompanionAt(cloud, cloud.selfDeviceId ?? undefined, botId);
  return !!actor && (cloud.demotedBotIds.includes(actor.externalId) || !!actor.profileFailure);
}

export function isCloudCompanionRemote(cloud: CompanionCloudSnapshot, bot: Pick<RemoteBot, 'id' | 'deviceId'>): boolean {
  const actor = cloudCompanionAt(cloud, bot.deviceId, bot.id);
  return !!actor && (actor.homeDeviceId !== cloud.selfDeviceId || localCompanionNeedsRecovery(cloud, bot.id));
}

export function cloudOnlyRemoteBots(cloud: CompanionCloudSnapshot, remoteBots: readonly RemoteBot[]): RemoteBot[] {
  if (!cloud.enabled) return [];
  return cloud.actors.flatMap((actor) => {
    const home = actor.homeDeviceId;
    if (!home || (home === cloud.selfDeviceId && !localCompanionNeedsRecovery(cloud, actor.externalId))) return [];
    if (remoteBots.some((bot) => bot.deviceId === home && bot.id === actor.externalId)) return [];
    return [{
      id: actor.externalId,
      deviceId: home,
      deviceName: actor.homeDevice?.name ?? '',
      name: actor.name,
      avatar: actor.avatar ?? '',
      avatarColor: 'violet',
      description: '',
      preview: '',
      activityAt: 0,
      sessionId: null,
      online: false,
      connectionKnown: true,
    }];
  });
}

export function dedupeMigratedRemoteBots(remoteBots: readonly RemoteBot[]): RemoteBot[] {
  const onlineKeys = new Set<string>();
  for (const bot of remoteBots) {
    if (bot.online && bot.sessionId) onlineKeys.add(`${bot.id}\u0000${bot.sessionId}`);
  }
  if (onlineKeys.size === 0) return [...remoteBots];
  return remoteBots.filter((bot) => bot.online || !bot.sessionId || !onlineKeys.has(`${bot.id}\u0000${bot.sessionId}`));
}

export function cloudRemoteBots(cloud: CompanionCloudSnapshot, remoteBots: readonly RemoteBot[]): RemoteBot[] {
  if (!cloud.enabled) return dedupeMigratedRemoteBots(remoteBots);
  const homes = new Map(cloud.actors.flatMap((actor) => actor.homeDeviceId ? [[actor.externalId, actor.homeDeviceId] as const] : []));
  const listed = dedupeMigratedRemoteBots(
    remoteBots.filter((bot) => { const home = homes.get(bot.id); return !home || home === bot.deviceId; }),
  );
  return [...listed, ...cloudOnlyRemoteBots(cloud, listed)];
}

export function homeDeviceName(cloud: CompanionCloudSnapshot, botId: string, fallback: string): string {
  const actor = cloud.actors.find((candidate) => candidate.externalId === botId);
  return actor?.homeDevice?.name?.trim() || fallback;
}

export function companionRunsHere(cloud: CompanionCloudSnapshot, localBotIds: readonly string[], botId: string): boolean {
  if (!localBotIds.includes(botId) || cloud.demotedBotIds.includes(botId)) return false;
  const home = cloud.enabled ? cloud.actors.find((actor) => actor.externalId === botId)?.homeDeviceId : undefined;
  return !home || home === cloud.selfDeviceId;
}

export function homeControlOff(
  actor: CompanionCloudActor | undefined,
  devices: ReadonlyArray<{ deviceId: string; online: boolean; remoteControlEnabled: boolean }> | null,
): boolean {
  if (!actor?.homeDeviceId) return false;
  const live = devices?.find((device) => device.deviceId === actor.homeDeviceId);
  if (live) return live.online && live.remoteControlEnabled === false;
  return actor.homeDevice?.online === true && actor.homeDevice.remoteControlEnabled === false;
}
