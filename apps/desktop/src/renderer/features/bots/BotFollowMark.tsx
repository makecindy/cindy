import { Tip } from '@/components/ui/tooltip';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';
import { BotAvatar } from './BotAvatar';
import { isLiveBlackCatAvatar } from './botAvatarIdentity';
import { CindyCatPawMark } from './CindyCatPawMark';
import type { TaskBotIdentity } from './botFollowScopes';

export { useSessionFollowers } from './botFollowScopes';

export function BotFollowMark({ followers }: { followers: readonly TaskBotIdentity[] }) {
  const { t, i18n } = useTranslation();
  const first = followers[0];
  if (!first) return null;
  const formatter = new Intl.ListFormat(i18n.language, { style: 'long', type: 'conjunction' });
  const creators = followers.filter(bot => bot.taskRelation === 'created');
  const owners = followers.filter(bot => bot.taskRelation === 'owned');
  const responsible = followers.filter(bot => !bot.taskRelation);
  const label = [
    owners.length ? t('bots.workbench.ownedMark', { names: formatter.format(owners.map(bot => bot.name)) }) : '',
    creators.length ? t('bots.workbench.createdMark', { names: formatter.format(creators.map(bot => bot.name)) }) : '',
    responsible.length ? t('bots.workbench.followingMark', { names: formatter.format(responsible.map(bot => bot.name)) }) : '',
  ].filter(Boolean).join('\n');
  const showPawMark = isLiveBlackCatAvatar(first.avatar);
  return (
    <Tip text={label}>
      <span role="img" aria-label={label} className="inline-flex shrink-0 items-center justify-center" data-testid="bot-follow-mark">
        {showPawMark ? (
          <CindyCatPawMark size={14} className="text-[var(--text-primary)] opacity-80" />
        ) : (
          <BotAvatar bot={first} size="xs" className="h-3.5 w-3.5 text-10" />
        )}
      </span>
    </Tip>
  );
}
