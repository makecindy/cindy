/** Team publishes started from the UI that are in progress or finished but not yet dismissed. */
import { CircleAlert, CircleCheck, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { useTeamPublishProgress } from '@/contexts/TeamPublishProgressContext';

const copy = 'settings.ghosts.publish.progress';

export function TeamPublishResults() {
  const { t } = useTranslation();
  const { entries, dismiss } = useTeamPublishProgress();
  if (entries.length === 0) return null;
  return (
    <section aria-label={t(`${copy}.title`)} className="mb-5">
      <ul className="space-y-1">
        {entries.map((entry) => {
          const Icon = entry.state === 'succeeded' ? CircleCheck : CircleAlert;
          return (
            <li key={entry.transferId} role="status"
              className="flex min-w-0 items-center gap-2 text-13 leading-[1.54] text-[var(--text-secondary)]">
              {entry.state === 'active'
                ? <Spinner size={14} aria-hidden="true" data-testid="team-publish-spinner" className="text-[var(--text-tertiary)]" />
                : <span aria-hidden="true" className="inline-flex shrink-0 text-[var(--text-tertiary)]"><Icon size={14} /></span>}
              <span className="min-w-0 flex-1 break-words">{t(`${copy}.${entry.messageKey}`, entry.args)}</span>
              {entry.state === 'active' ? null : (
                <Tip text={t(`${copy}.dismiss`)}>
                  <Button size="sm" variant="secondary" tone="quiet" className="w-7 shrink-0 px-0"
                    aria-label={t(`${copy}.dismiss`)} onClick={() => dismiss(entry.transferId)}>
                    <X size={12} aria-hidden="true" />
                  </Button>
                </Tip>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
