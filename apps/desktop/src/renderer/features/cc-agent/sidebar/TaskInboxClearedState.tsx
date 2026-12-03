import { INBOX_CLEARED_MOODS } from '@cindy/maker-shared/inbox-cleared-mood';
import { useTranslation } from 'react-i18next';
import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import './inboxCleared.css';

export { randomClearedMood } from '@cindy/maker-shared/inbox-cleared-mood';

export function TaskInboxClearedState({ moodId }: { moodId: string }) {
  const { t } = useTranslation();
  const mood = INBOX_CLEARED_MOODS.find(item => item.id === moodId) ?? INBOX_CLEARED_MOODS[0];
  const mode = useIsDarkMode() ? 'dark' : 'light';
  const asset = (variant: 'entry' | 'still') =>
    new URL(`../../../../../../../packages/maker-shared/inbox-art/${mood.id}-${mode}-${variant}.webp`, import.meta.url).href;
  return (
    <div data-inbox-cleared={mood.id} className="flex flex-col items-center gap-2 px-4 pt-4 pb-5 text-center">
      <picture className="relative size-12" aria-hidden="true">
        <source media="(prefers-reduced-motion: reduce)" srcSet={asset('still')} />
        <img className="inbox-cleared-art" alt="" src={asset('entry')} />
      </picture>
      <p className="mt-1 text-sm font-medium text-foreground">{t(`ccAgent.sidebar.inbox.cleared.${mood.id}.title`)}</p>
      <p className="max-w-[220px] text-xs leading-relaxed text-[var(--sidebar-list-muted)]">
        {t(`ccAgent.sidebar.inbox.cleared.${mood.id}.body`)}
      </p>
    </div>
  );
}
