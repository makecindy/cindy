import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useLayoutEffect, useState, type RefObject } from 'react';
import { INBOX_CLEARED_MOODS } from '@cindy/maker-shared/inbox-cleared-mood';
import { useTranslation } from 'react-i18next';
import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import './inboxCleared.css';

export { randomClearedMood } from '@cindy/maker-shared/inbox-cleared-mood';

const ARTWORK_URLS = import.meta.glob<string>('../../../../../../../packages/maker-shared/inbox-art/*.webp', {
  eager: true,
  query: '?url',
  import: 'default',
});

export function TaskInboxClearedState({ moodId, entryPlayed }: { moodId: string; entryPlayed?: RefObject<boolean> }) {
  const { t } = useTranslation();
  const mood = INBOX_CLEARED_MOODS.find(item => item.id === moodId) ?? INBOX_CLEARED_MOODS[0];
  const mode = useIsDarkMode() ? 'dark' : 'light';
  const reduced = useReducedMotion();
  const [entryTheme, setEntryTheme] = useState(() => !entryPlayed?.current && !reduced ? mode : null);
  const animate = entryTheme === mode && !reduced;
  useLayoutEffect(() => {
    if (entryPlayed) entryPlayed.current = true;
  }, [entryPlayed]);
  useLayoutEffect(() => {
    if (!animate) setEntryTheme(null);
  }, [animate]);
  const variant = animate ? 'entry' : 'still';
  const artwork = ARTWORK_URLS[`../../../../../../../packages/maker-shared/inbox-art/${mood.id}-${mode}-${variant}.webp`];
  return (
    <div data-inbox-cleared={mood.id} data-inbox-entry={animate || undefined} className="flex flex-col items-center gap-2 px-4 pt-4 pb-5 text-center">
      <span className="relative size-12" aria-hidden="true">
        <img className="inbox-cleared-art" alt="" src={artwork} />
      </span>
      <p className="mt-1 text-sm font-medium text-foreground">{t(`ccAgent.sidebar.inbox.cleared.${mood.id}.title`)}</p>
      <p className="max-w-[220px] text-xs leading-relaxed text-[var(--sidebar-list-muted)]">
        {t(`ccAgent.sidebar.inbox.cleared.${mood.id}.body`)}
      </p>
    </div>
  );
}
