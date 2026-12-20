import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import type { CompanionCloudSnapshot } from '../../../shared/companionCloud';
import { botGroupActivityAt } from './botGroupPresentation';
import { botOpenRoute } from './botNavigation';
import { partitionBotRoster } from './botRosterDisplay';
import { canonicalBotSessionId, type BotProfile } from './botStore';
import { cloudRemoteBots, withoutShadowedBots } from './companionCloudPresentation';
import { isRemoteBotUnread, remoteBotKey, type RemoteBot } from './remoteBotRoster';
import { localTeammateStatus } from './teammateRosterStatus';

type CompanionRoute = {
  key: string;
  to: string;
  activityAt: number;
  localPinnedAt: number;
  pinned: boolean;
  pinTieKey: string;
};
export type CompanionTarget = CompanionRoute &
  (
    | {
        kind: 'local-bot';
        bot: BotProfile;
        canonicalSessionId: string | null;
        state?: ReturnType<typeof botOpenRoute>['state'];
      }
    | { kind: 'remote-bot'; bot: RemoteBot }
    | { kind: 'group'; group: BotGroupSummary }
  );

export interface CompanionTargetsInput {
  bots: readonly BotProfile[];
  remoteBots: readonly RemoteBot[];
  groups: readonly BotGroupSummary[];
  cloud: CompanionCloudSnapshot;
  hiddenRemoteKeys: ReadonlySet<string>;
  pinnedGroups: Readonly<Record<string, number>>;
}

export interface CompanionAttentionInput extends CompanionTargetsInput {
  unreadByBotId: Readonly<Record<string, number>>;
  unreadGroupIds: ReadonlySet<string>;
  islandActivity: ReadonlyMap<string, AgentIslandSessionActivity>;
}

export function visibleCompanionTargets(input: CompanionTargetsInput): CompanionTarget[] {
  const bots = partitionBotRoster(
    withoutShadowedBots(input.bots, input.cloud).filter(
      (bot) => bot.status !== 'archived' && bot.status !== 'deleting',
    ),
    { query: '', showHidden: false },
  ).visible;
  const targets: CompanionTarget[] = [
    ...bots.map((bot): CompanionTarget => ({
      kind: 'local-bot',
      bot,
      key: 'local:' + bot.id,
      ...botOpenRoute(bot),
      canonicalSessionId: canonicalBotSessionId(bot) ?? null,
      activityAt: bot.lastMessageAt ?? bot.createdAt,
      pinned: Boolean(bot.pinnedAt),
      localPinnedAt: bot.pinnedAt ?? 0,
      pinTieKey: bot.id,
    })),
    ...cloudRemoteBots(input.cloud, input.remoteBots)
      .filter(
        (bot) =>
          bot.status !== 'archived' &&
          bot.status !== 'deleting' &&
          !input.hiddenRemoteKeys.has(remoteBotKey(bot)),
      )
      .map((bot): CompanionTarget => ({
        kind: 'remote-bot',
        bot,
        key: 'remote:' + remoteBotKey(bot),
        to: '/bots/remote/' + encodeURIComponent(bot.deviceId) + '/' + encodeURIComponent(bot.id),
        activityAt: bot.activityAt,
        pinned: bot.pinned === true,
        localPinnedAt: bot.pinned === true ? (bot.pinnedAt ?? 0) : 0,
        pinTieKey: remoteBotKey(bot),
      })),
    ...input.groups
      .filter((group) => !group.archived && !group.dissolvedAt)
      .map((group): CompanionTarget => ({
        kind: 'group',
        group,
        key: 'group:' + group.id,
        to: '/bots/groups/' + encodeURIComponent(group.id),
        activityAt: botGroupActivityAt(group),
        pinned: (input.pinnedGroups[group.id] ?? 0) > 0,
        localPinnedAt: input.pinnedGroups[group.id] ?? 0,
        pinTieKey: group.id,
      })),
  ];
  const seen = new Set<string>();
  const visible = targets
    .filter((target) => {
      if (seen.has(target.key)) return false;
      seen.add(target.key);
      return true;
    })
    .sort(
      (left, right) =>
        Number(right.pinned) - Number(left.pinned) || right.activityAt - left.activityAt,
    );
  const pinned = visible
    .filter((target) => target.localPinnedAt > 0)
    .sort(
      (left, right) =>
        right.localPinnedAt - left.localPinnedAt ||
        left.pinTieKey.localeCompare(right.pinTieKey) ||
        left.kind.localeCompare(right.kind),
    );
  let pinnedIndex = 0;
  return visible.map((target) => (target.localPinnedAt > 0 ? pinned[pinnedIndex++]! : target));
}

export function companionAttentionTargets(input: CompanionAttentionInput): CompanionTarget[] {
  return visibleCompanionTargets(input).filter((target) => {
    if (target.kind === 'local-bot') {
      const unread = (input.unreadByBotId[target.bot.id] ?? 0) > 0;
      const status = localTeammateStatus(target.bot, input.islandActivity, unread);
      return unread || target.bot.hasPendingChoice === true || status === 'awaiting' || status === 'error';
    }
    if (target.kind === 'remote-bot') {
      return (
        isRemoteBotUnread(target.bot) ||
        target.bot.hasPendingChoice === true ||
        target.bot.needsAttention === true ||
        target.bot.teammateActivity?.phase === 'needs-interaction' ||
        target.bot.teammateActivity?.phase === 'error'
      );
    }
    const group = target.group;
    if (group.notificationMode === 'none') return false;
    const unread = input.unreadGroupIds.has(group.id);
    return (
      unread && (group.notificationMode !== 'mentions' || group.serverUnread?.mentioned === true)
    );
  });
}
