import { useMemo, useState, type CSSProperties } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ErrorNotice } from '@/components/ui/error-notice';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useIdleSkills, type IdleSkillEntry } from '../hooks/useIdleSkills';
import { setSkillsEnabled } from '../lib/setSkillsEnabled';

const NO_DRAG = { WebkitAppRegion: 'no-drag' } as CSSProperties;
const UNDO_TOAST_MS = 8000;

export function IdleSkillsReminder({ active }: { active: boolean }) {
  const { t } = useTranslation();
  const { entries, windowDays, dismiss } = useIdleSkills(active);
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;
  return (
    <>
      <ErrorNotice
        role="status"
        tone="neutral"
        message={t('skillhub.idle.notice', { count: entries.length })}
        description={t('skillhub.idle.noticeDescription', { days: windowDays })}
        actions={(
          <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
            {t('skillhub.idle.review')}
          </Button>
        )}
        onDismiss={dismiss}
        dismissLabel={t('skillhub.idle.dismiss')}
      />
      {open && <IdleSkillsDialog entries={entries} windowDays={windowDays} onClose={() => setOpen(false)} />}
    </>
  );
}

function IdleSkillsDialog({ entries, windowDays, onClose }: {
  entries: IdleSkillEntry[];
  windowDays: number;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const dates = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }), [locale]);
  const chosen = entries.filter(({ skill }) => selected.has(skill.id)).map(({ skill }) => skill);
  const allChosen = chosen.length === entries.length;

  const toggle = (id: string) => setSelected((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const undo = async (skills: SkillhubSkill[]) => {
    const { failed } = await setSkillsEnabled(skills, true);
    if (failed.length > 0) toast.error(t('skillhub.idle.enableFailed', { count: failed.length }));
  };

  const disableChosen = async () => {
    setSaving(true);
    const { changed, failed } = await setSkillsEnabled(chosen, false);
    if (failed.length > 0) toast.error(t('skillhub.idle.disableFailed', { count: failed.length }));
    if (changed.length > 0) {
      toast.success(t('skillhub.idle.disabled', { count: changed.length }), {
        duration: UNDO_TOAST_MS,
        action: { label: t('skillhub.idle.undo'), onClick: () => { void undo(changed); } },
      });
    }
    onClose();
  };

  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next && !saving) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={NO_DRAG} />
        <Dialog.Content
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal -translate-x-1/2 -translate-y-1/2',
            'flex max-h-[85vh] w-[calc(100vw-32px)] max-w-[520px] flex-col',
          )}
          style={NO_DRAG}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <div className="flex items-start justify-between gap-3 px-5 pt-5">
            <div className="flex min-w-0 flex-col gap-1">
              <Dialog.Title className="text-lg font-medium text-[var(--text-primary)]">
                {t('skillhub.idle.title')}
              </Dialog.Title>
              <Dialog.Description className="text-12 leading-[1.667] text-[var(--text-secondary)]">
                {t('skillhub.idle.description', { days: windowDays })}
              </Dialog.Description>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              aria-label={t('skillhub.publishDialog.closeAria')}
              className="flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)]"
            >
              <X size={15} />
            </button>
          </div>

          <ul className="mt-3 flex min-h-0 flex-1 flex-col overflow-y-auto px-3">
            {entries.map(({ skill, lastUsedAt }) => (
              <li key={skill.id}>
                <label className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 hover:bg-[var(--surface-hover)]">
                  <Checkbox
                    checked={selected.has(skill.id)}
                    disabled={saving}
                    aria-label={skill.name}
                    onChange={() => toggle(skill.id)}
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span title={skill.name} className="truncate text-13 font-medium text-[var(--text-primary)]">{skill.name}</span>
                    {skill.description && (
                      <span title={skill.description} className="truncate text-12 text-[var(--text-secondary)]">{skill.description}</span>
                    )}
                  </span>
                  <span className="shrink-0 text-12 tabular-nums text-[var(--text-secondary)]">
                    {lastUsedAt === null
                      ? t('skillhub.idle.noRecord', { days: windowDays })
                      : t('skillhub.idle.lastUsed', { date: dates.format(lastUsedAt) })}
                  </span>
                </label>
              </li>
            ))}
          </ul>

          <div className="flex items-center justify-between gap-2 p-4 pl-5">
            <label className="flex cursor-pointer items-center gap-3 text-13 text-[var(--text-secondary)]">
              <Checkbox
                checked={allChosen}
                indeterminate={chosen.length > 0 && !allChosen}
                disabled={saving}
                onChange={() => setSelected(new Set(allChosen ? [] : entries.map(({ skill }) => skill.id)))}
              />
              {t('skillhub.idle.selectAll')}
            </label>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="md" compact type="button" disabled={saving} onClick={onClose}>
                {t('skillhub.publishDialog.cancel')}
              </Button>
              <Button
                variant="cta"
                size="md"
                compact
                type="button"
                loading={saving}
                disabled={saving || chosen.length === 0}
                onClick={() => void disableChosen()}
              >
                {chosen.length === 0 ? t('skillhub.idle.disable') : t('skillhub.idle.disableSelected', { count: chosen.length })}
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
