import { withoutBotHiddenLanes } from './botGroupLane';
import { botGroupActivityAt } from './botGroupPresentation';
import type { BotProfile } from './botStore';
import type { CindyDeviceOption } from './cindyDeviceRoster';
import { remoteBotKey, type RemoteBot } from './remoteBotRoster';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import type { CompanionCloudSnapshot } from '../../../shared/companionCloud';
import { deviceDisplayName } from '@/lib/deviceName';

export function botDeviceLabel(
  device: { deviceId: string; name: string },
  devices: readonly { deviceId: string; name: string }[],
): string {
  return deviceDisplayName(device.deviceId, device.name, devices);
}

function finiteTimestamp(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function botRosterActivityAt(bot: BotProfile): number {
  return Math.max(
    finiteTimestamp(bot.createdAt),
    finiteTimestamp(bot.lastMessageAt),
    ...withoutBotHiddenLanes(bot.sessions).map((session) => finiteTimestamp(session.updatedAt)),
  );
}

export function sortBotRoster(bots: readonly BotProfile[]): BotProfile[] {
  return [...bots].sort((left, right) => {
    const leftPinned = finiteTimestamp(left.pinnedAt) > 0 ? 1 : 0;
    const rightPinned = finiteTimestamp(right.pinnedAt) > 0 ? 1 : 0;
    if (leftPinned !== rightPinned) return rightPinned - leftPinned;
    const activity = botRosterActivityAt(right) - botRosterActivityAt(left);
    return activity || left.id.localeCompare(right.id);
  });
}

export function filterBotRoster(
  bots: readonly BotProfile[],
  rawQuery: string,
): BotProfile[] {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) return [...bots];
  return bots.filter((bot) =>
    [bot.name, bot.description, ...bot.skills]
      .filter(Boolean)
      .some((value) => value.toLocaleLowerCase().includes(query)),
  );
}

export function partitionBotRoster(
  bots: readonly BotProfile[],
  input: { query: string; showHidden: boolean },
): {
  visible: BotProfile[];
  hidden: BotProfile[];
  showHiddenSection: boolean;
  showHiddenRows: boolean;
} {
  const sorted = sortBotRoster(bots);
  const visible = filterBotRoster(
    sorted.filter((bot) => !bot.hiddenAt),
    input.query,
  );
  const hidden = filterBotRoster(
    sorted.filter((bot) => !!bot.hiddenAt),
    input.query,
  );
  const searching = input.query.trim().length > 0;
  return {
    visible,
    hidden,
    showHiddenSection: hidden.length > 0,
    showHiddenRows: input.showHidden || searching,
  };
}

export function partitionRemoteBotRoster<T extends Pick<RemoteBot, 'deviceId' | 'id' | 'activityAt'>>(
  remoteBots: readonly T[],
  hiddenKeys: ReadonlySet<string>,
): {
  visible: T[];
  hidden: T[];
} {
  const visible: T[] = [];
  const hidden: T[] = [];
  for (const bot of remoteBots) {
    if (hiddenKeys.has(remoteBotKey(bot))) hidden.push(bot);
    else visible.push(bot);
  }
  hidden.sort(
    (left, right) =>
      finiteTimestamp(right.activityAt) - finiteTimestamp(left.activityAt) ||
      remoteBotKey(left).localeCompare(remoteBotKey(right)),
  );
  return { visible, hidden };
}

export function pruneHiddenRemoteBotKeys(
  hiddenKeys: readonly string[],
  input: {
    remoteBots: readonly Pick<RemoteBot, 'deviceId' | 'id'>[];
    localBots: readonly Pick<BotProfile, 'id'>[];
    cloud: Pick<CompanionCloudSnapshot, 'enabled' | 'selfDeviceId' | 'actors' | 'demotedBotIds'>;
  },
): string[] {
  if (hiddenKeys.length === 0) return [];
  const presentRemoteKeys = new Set(input.remoteBots.map((bot) => remoteBotKey(bot)));
  const localBotIds = new Set(input.localBots.map((bot) => bot.id));
  const demotedIds = new Set(input.cloud.demotedBotIds);
  const homedHereIds = new Set(
    input.cloud.enabled && input.cloud.selfDeviceId
      ? input.cloud.actors.flatMap((actor) =>
          actor.homeDeviceId === input.cloud.selfDeviceId && !demotedIds.has(actor.externalId)
            ? [actor.externalId]
            : [],
        )
      : [],
  );
  return hiddenKeys.filter((key) => {
    if (presentRemoteKeys.has(key)) return true;
    const sep = key.lastIndexOf(':');
    if (sep <= 0 || sep === key.length - 1) return false;
    const botId = key.slice(sep + 1);
    if (homedHereIds.has(botId) && localBotIds.has(botId)) return false;
    return true;
  });
}

export type VisibleTeammateChatEntry =
  | {
      kind: 'bot';
      bot: BotProfile | RemoteBot;
      pinned: boolean;
      localPinnedAt: number;
      pinTieKey: string;
      activityAt: number;
    }
  | {
      kind: 'group';
      group: BotGroupSummary;
      pinned: boolean;
      localPinnedAt: number;
      pinTieKey: string;
      activityAt: number;
    }
  | {
      kind: 'cindy';
      pinned: boolean;
      localPinnedAt: number;
      pinTieKey: string;
      activityAt: number;
    };

export function buildVisibleTeammateChats(input: {
  visibleBots: readonly (BotProfile | RemoteBot)[];
  visibleGroups: readonly BotGroupSummary[];
  pinnedGroups: Readonly<Record<string, number>>;
  cindyOptions: readonly CindyDeviceOption[];
  showCindy: boolean;
}): VisibleTeammateChatEntry[] {
  const visibleChats: VisibleTeammateChatEntry[] = [
    ...input.visibleBots.map((bot) => ({
      kind: 'bot' as const,
      bot,
      pinned: 'pinnedAt' in bot && Boolean(bot.pinnedAt),
      localPinnedAt: 'deviceId' in bot ? 0 : bot.pinnedAt ?? 0,
      pinTieKey: bot.id,
      activityAt: 'activityAt' in bot ? bot.activityAt : bot.lastMessageAt ?? bot.createdAt,
    })),
    ...input.visibleGroups.map((group) => {
      const groupPinnedAt = input.pinnedGroups[group.id] ?? 0;
      return {
        kind: 'group' as const,
        group,
        pinned: groupPinnedAt > 0,
        localPinnedAt: groupPinnedAt,
        pinTieKey: group.id,
        activityAt: botGroupActivityAt(group),
      };
    }),
    ...(input.showCindy && input.cindyOptions.length > 0
      ? [
          {
            kind: 'cindy' as const,
            pinned: input.cindyOptions.some(
              (option) => 'pinnedAt' in option.bot && Boolean(option.bot.pinnedAt),
            ),
            localPinnedAt: 0,
            pinTieKey: 'cindy-devices',
            activityAt: Math.max(
              ...input.cindyOptions.map((option) =>
                'activityAt' in option.bot
                  ? option.bot.activityAt
                  : option.bot.lastMessageAt ?? option.bot.createdAt,
              ),
            ),
          },
        ]
      : []),
  ].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.activityAt - a.activityAt);

  const localPinnedChats = visibleChats
    .filter((entry) => entry.localPinnedAt > 0)
    .sort(
      (a, b) =>
        b.localPinnedAt - a.localPinnedAt ||
        a.pinTieKey.localeCompare(b.pinTieKey) ||
        a.kind.localeCompare(b.kind),
    );
  let localPinnedIndex = 0;
  visibleChats.forEach((entry, index) => {
    if (entry.localPinnedAt > 0) {
      visibleChats[index] = localPinnedChats[localPinnedIndex++]!;
    }
  });

  return visibleChats;
}
