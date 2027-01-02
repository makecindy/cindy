import { ChevronRight } from 'lucide-react';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { SettingsBlock, SETTINGS_HINT } from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import type { CindyMemoryChange, CindyMemoryChangeEntry, CindyMemoryTidyStatus } from '../../../shared/cindyMemoryTidy';

const FAILURE_KEYS = {
  'no-model': 'settings.memory.cindyTidy.noModel',
  timeout: 'settings.memory.tidy.history.reasons.timeout',
  failed: 'settings.memory.cindyTidy.failed',
} as const;

const STATUS_KEYS = {
  applying: 'settings.memory.cindyTidy.interrupted',
  done: 'settings.memory.cindyTidy.done',
  undone: 'settings.memory.tidy.history.undoneBadge',
} as const;

interface UndoProps {
  undoingId: string | null;
  disabled: boolean;
  onUndo: (id: string) => void;
}

export function CindyMemoryTidyRecord({ status, ...undo }: UndoProps & { status: CindyMemoryTidyStatus }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const failure = status.enabled ? status.failure : null;
  if (status.changes.length === 0 && !failure) return null;
  return (
    <SettingsBlock className="flex flex-col gap-3">
      {failure && <p className={SETTINGS_HINT} role="status">{t(FAILURE_KEYS[failure])}</p>}
      {status.changes.length > 0 && (
        <div className="flex flex-col">
          <Button
            data-settings-search-action="Expand or collapse the Cindy memory tidying record"
            variant="secondary"
            tone="quiet"
            size="xs"
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            className="-ml-1 self-start gap-1 px-1 text-left"
            onClick={() => setOpen(!open)}
          >
            <ChevronRight
              size={12}
              aria-hidden
              className={cn('shrink-0 transition-transform motion-reduce:transition-none', open && 'rotate-90')}
            />
            {t('settings.memory.cindyTidy.record')}
          </Button>
          <div id={listId} inert={!open}>
            <Collapse open={open}>
              <ul className="flex flex-col gap-3 pt-2">
                {status.changes.map((change) => <ChangeRow key={change.id} change={change} {...undo} />)}
              </ul>
            </Collapse>
          </div>
        </div>
      )}
    </SettingsBlock>
  );
}

function ChangeRow({ change, undoingId, disabled, onUndo }: UndoProps & { change: CindyMemoryChange }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const contentId = useId();
  return (
    <li className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-start justify-end gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-60 flex-col gap-1">
          <span className="text-13 text-[var(--text-primary)] [overflow-wrap:anywhere]">
            {(change.after ?? change.before[0])?.title}
          </span>
          <span className={cn(SETTINGS_HINT, '[overflow-wrap:anywhere]')}>
            {t(STATUS_KEYS[change.status])}{' · '}{change.reason}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2">
          <Button
            data-settings-search-action="Show or hide what one memory tidying change did"
            variant="secondary"
            tone="quiet"
            size="xs"
            type="button"
            aria-expanded={open}
            aria-controls={contentId}
            onClick={() => setOpen(!open)}
          >
            {t(open ? 'settings.memory.cindyTidy.hide' : 'settings.memory.cindyTidy.view')}
          </Button>
          {change.status !== 'undone' && (
            <Button
              data-settings-search-action="Undo one memory tidying change"
              variant="secondary"
              size="xs"
              type="button"
              disabled={disabled || undoingId !== null}
              onClick={() => onUndo(change.id)}
            >
              {undoingId === change.id ? <Spinner size={12} /> : null}
              {t('settings.memory.tidy.history.undo')}
            </Button>
          )}
        </div>
      </div>
      <div id={contentId} inert={!open}>
        <Collapse open={open}>
          <div className="flex min-w-0 flex-col gap-2.5">
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className={SETTINGS_HINT}>{t('settings.memory.cindyTidy.before')}</span>
              {change.before.map((entry, index) => <EntryText key={index} entry={entry} />)}
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className={SETTINGS_HINT}>{t('settings.memory.cindyTidy.after')}</span>
              {change.after
                ? <EntryText entry={change.after} />
                : <p className="text-13 text-[var(--text-secondary)]">{t('settings.memory.cindyTidy.removed')}</p>}
            </div>
          </div>
        </Collapse>
      </div>
    </li>
  );
}

function EntryText({ entry }: { entry: CindyMemoryChangeEntry }) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 select-text flex-col gap-1 rounded-lg bg-[var(--surface)] px-2.5 py-2 text-13 [overflow-wrap:anywhere]">
      <span className="text-[var(--text-primary)]">{entry.title}</span>
      <span className={SETTINGS_HINT}>{entry.scopeName ?? t('settings.memory.entries.userScope')}</span>
      <p className="max-h-64 overflow-y-auto whitespace-pre-wrap text-[var(--text-secondary)]">{entry.body.trim()}</p>
    </div>
  );
}
