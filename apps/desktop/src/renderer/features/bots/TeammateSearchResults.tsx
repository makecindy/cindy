import { companionDragProps } from './companionDragProps';
import {
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { Users } from 'lucide-react';
import { useMemo, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { BotAvatar } from './BotAvatar';
import { useBotGroupList } from './botGroupStore';
import { botDeviceLabel, filterBotRoster, partitionRemoteBotRoster, sortBotRoster } from './botRosterDisplay';
import { hasLoadedBotProfiles, useBotProfiles } from './botStore';
import { legacyCindyDeviceOptions, legacyCindyMemberKeys } from './cindyDeviceRoster';
import { useCompanionCloud } from './companionCloudStore';
import { cloudRemoteBots, withoutShadowedBots } from './companionCloudPresentation';
import { useRemoteBots } from './useRemoteBots';
import { Badge } from '@/components/ui/badge';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { hasTeammateOrganization, LEGACY_CINDY_ORGANIZATION_KEY, mergedCindyOrganizationKey, singletonCindyKey, teammateFolderPath } from './teammateOrganization';
import { useHiddenRemoteBotKeys } from './teammatesSectionPrefs';
import { useTeammateOrganization } from './useTeammateOrganization';

export interface TeammateSearchMatch {
  key: string;
  kind: 'bot' | 'group';
  name: string;
  archived?: boolean;
  detail: string;
  route: string;
  avatar: Parameters<typeof BotAvatar>[0]['bot'] | null;
}

export function useTeammateSearchMatches(
  rawQuery: string,
  lockedSessionGroupName: string | null,
): TeammateSearchMatch[] {
  const cloud = useCompanionCloud();
  const { dataOwnerId } = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const hiddenRemoteKeys = useHiddenRemoteBotKeys(dataOwnerId);
  const allBots = useBotProfiles();
  const rosterRemoteBots = useRemoteBots();
  const bots = useMemo(() => withoutShadowedBots(allBots, cloud), [allBots, cloud]);
  const remoteBots = useMemo(() => cloudRemoteBots(cloud, rosterRemoteBots), [rosterRemoteBots, cloud]);
  const { organization, buddyOrganizationKey, isRetainedCloudBuddy } = useTeammateOrganization(
    dataOwnerId, hasLoadedBotProfiles() ? singletonCindyKey(allBots, [...rosterRemoteBots, ...remoteBots]) : undefined,
  );
  const { groups } = useBotGroupList();
  const { t } = useTranslation();
  return useMemo(() => {
    const query = rawQuery.trim().toLocaleLowerCase();
    if (!query || lockedSessionGroupName !== null) return [];
    const includes = (...values: Array<string | null | undefined>) =>
      values.some((value) => Boolean(value) && value!.toLocaleLowerCase().includes(query));
    const visibleRemote = partitionRemoteBotRoster(remoteBots, new Set(hiddenRemoteKeys)).visible;
    const hasAggregatePreferences = hasTeammateOrganization(organization, LEGACY_CINDY_ORGANIZATION_KEY);
    const aggregateMembers = hasAggregatePreferences ? organization.aggregateCindyMemberKeys : undefined;
    const legacyOptions = legacyCindyDeviceOptions(cloud, bots, visibleRemote, isRetainedCloudBuddy)
      .filter(option => !aggregateMembers || aggregateMembers.includes(option.key));
    const mergedKey = mergedCindyOrganizationKey(organization, legacyOptions.map(option => buddyOrganizationKey(option.bot)));
    const retainsAggregate = legacyOptions.length === 1 && hasAggregatePreferences &&
      (aggregateMembers !== undefined || legacyCindyMemberKeys(cloud, bots, remoteBots, isRetainedCloudBuddy).length > 1);
    const mergedMembers = new Set(legacyOptions.length > 1 || retainsAggregate ? legacyOptions.map(option => option.bot) : []);
    const folderPathFor = (bot: (typeof bots)[number] | (typeof remoteBots)[number]) =>
      teammateFolderPath(organization.folders, organization.membership[mergedMembers.has(bot) ? mergedKey : buddyOrganizationKey(bot)])
        .map(folder => folder.name).join(' / ');
    const localBots = sortBotRoster(bots.filter(bot => bot.status !== 'archived'));
    const localMatches = new Set(filterBotRoster(localBots, query));
    const local = localBots.flatMap((bot): TeammateSearchMatch[] => {
      const path = folderPathFor(bot);
      if (!localMatches.has(bot) && !includes(path)) return [];
      const device = remoteBots.some(remote => remote.name === bot.name) ? t('bots.devicePicker.local') : '';
      return [{
        key: 'bot:' + bot.id, kind: 'bot', name: bot.name,
        detail: [device, path || bot.description].filter(Boolean).join(' · '),
        route: '/bots/' + encodeURIComponent(bot.id), avatar: bot,
      }];
    });
    const deviceNames = remoteBots.map(bot => ({ deviceId: bot.deviceId, name: bot.deviceName }));
    const remote = remoteBots.flatMap((bot): TeammateSearchMatch[] => {
      const path = folderPathFor(bot);
      if (!includes(bot.name, bot.description, bot.deviceName, path)) return [];
      return [{
        key: 'remote:' + JSON.stringify([bot.deviceId, bot.id]), kind: 'bot', name: bot.name,
        detail: [botDeviceLabel({ deviceId: bot.deviceId, name: bot.deviceName }, deviceNames), path].filter(Boolean).join(' · '),
        route: '/bots/remote/' + encodeURIComponent(bot.deviceId) + '/' + encodeURIComponent(bot.id), avatar: bot,
      }];
    });
    const groupMatches = groups
      .filter((group) => includes(group.name, ...group.members.map((member) => member.name)))
      .map((group): TeammateSearchMatch => ({
        key: `group:${group.id}`,
        kind: 'group',
        name: group.name,
        archived: Boolean(group.archived),
        detail: group.members.map((member) => member.name).join(t('commonUi.listSeparator')),
        route: `/bots/groups/${encodeURIComponent(group.id)}`,
        avatar: group.avatarUrl ? group : group.members[0] ?? null,
      }));
    return [...local, ...remote, ...groupMatches];
  }, [bots, remoteBots, groups, rawQuery, lockedSessionGroupName, t, organization, buddyOrganizationKey, isRetainedCloudBuddy, cloud, hiddenRemoteKeys]);
}

export function TeammateSearchResults({
  matches,
  onSelected,
}: {
  matches: readonly TeammateSearchMatch[];
  onSelected?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  if (matches.length === 0) return null;
  return (
    <div data-teammate-search-results>
      {matches.map((match) => (
        <button
          key={match.key}
          type="button" {...companionDragProps(match.route, match.name)}
          onMouseDown={preventMiddleClickAutoscroll}
          onClick={(event) => {
            if (isSidebarNewWindowActivation(event)) {
              event.preventDefault();
              void openTargetInNewWindow(match.route);
              onSelected?.();
              return;
            }
            navigate(match.route);
            onSelected?.();
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            event.stopPropagation();
            void openTargetInNewWindow(match.route);
            onSelected?.();
          }}
          className="flex w-full items-start gap-2.5 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-[var(--cmd-palette-item-hover)]"
        >
          {match.avatar ? (
            <BotAvatar bot={match.avatar} size="xs" className="mt-0.5" />
          ) : (
            <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--cmd-palette-item-icon)]">
              <Users size={13} />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-13 font-medium text-[var(--text-primary)]">{match.name}</span>
              {match.archived ? (
                <span className="shrink-0 text-10 leading-none text-[var(--text-tertiary)]">{t('bots.archived')}</span>
              ) : null}
              <Badge size="xs">
                {match.kind === 'group' ? t('bots.groupChat.sidebar.title') : t('bots.title')}
              </Badge>
            </span>
            {match.detail ? (
              <span className="mt-1 block truncate text-11 leading-none text-[var(--text-tertiary)]" title={match.detail}>{match.detail}</span>
            ) : null}
          </span>
        </button>
      ))}
    </div>
  );
}
