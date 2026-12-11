import { companionDragProps } from './companionDragProps';
import {
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { Users } from 'lucide-react';
import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { BotAvatar } from './BotAvatar';
import { useBotGroupList } from './botGroupStore';
import { filterBotRoster, sortBotRoster } from './botRosterDisplay';
import { useBotProfiles } from './botStore';
import { useCompanionCloud } from './companionCloudStore';
import { cloudRemoteBots, withoutShadowedBots } from './companionCloudPresentation';
import { useRemoteBots } from './useRemoteBots';
import { Badge } from '@/components/ui/badge';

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
  const allBots = useBotProfiles();
  const rosterRemoteBots = useRemoteBots();
  const bots = useMemo(() => withoutShadowedBots(allBots, cloud), [allBots, cloud]);
  const remoteBots = useMemo(() => cloudRemoteBots(cloud, rosterRemoteBots), [rosterRemoteBots, cloud]);
  const { groups } = useBotGroupList();
  const { t } = useTranslation();
  return useMemo(() => {
    const query = rawQuery.trim().toLocaleLowerCase();
    if (!query || lockedSessionGroupName !== null) return [];
    const includes = (...values: Array<string | null | undefined>) =>
      values.some((value) => Boolean(value) && value!.toLocaleLowerCase().includes(query));
    const local = filterBotRoster(
      sortBotRoster(bots.filter((bot) => bot.status !== 'archived')),
      query,
    ).map((bot): TeammateSearchMatch => ({
      key: `bot:${bot.id}`,
      kind: 'bot',
      name: bot.name,
      detail: bot.description,
      route: `/bots/${bot.id}`,
      avatar: bot,
    }));
    const remote = remoteBots
      .filter((bot) => includes(bot.name, bot.description, bot.deviceName))
      .map((bot): TeammateSearchMatch => ({
        key: `remote:${bot.deviceId}:${bot.id}`,
        kind: 'bot',
        name: bot.name,
        detail: bot.deviceName,
        route: `/bots/remote/${encodeURIComponent(bot.deviceId)}/${encodeURIComponent(bot.id)}`,
        avatar: bot,
      }));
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
  }, [bots, remoteBots, groups, rawQuery, lockedSessionGroupName, t]);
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
              <span className="mt-1 block truncate text-11 leading-none text-[var(--text-tertiary)]">{match.detail}</span>
            ) : null}
          </span>
        </button>
      ))}
    </div>
  );
}
