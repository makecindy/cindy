import { Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { cn } from '@/lib/utils';
import type { AuthorDepartment, PluginAuthorRendererApi } from '../../../../shared/pluginAuthor';
import type { PublisherAudienceUnresolved } from '../../../../shared/pluginPublisher';
import { audienceOf, draftItemCount, type AudienceDraft, type AudienceLimit } from '@cindy/plugin-protocol/audience-draft';
import { AudienceSelectionSummary } from './AudienceSelectionSummary';
import { PluginAudiencePicker } from './PluginAudiencePicker';
import { useOwnedRead, type OwnedRead } from '../team/useOwnedRead';

const copy = 'settings.ghosts.audience';

export function AudienceEditor({
  draft,
  overLimit,
  onChange,
  unresolved = [],
  api,
  disabled = false,
  hideLegend = false,
  departments: ownerDepartments,
  onNeedsDepartmentsChange,
}: {
  draft: AudienceDraft;
  overLimit: AudienceLimit | null;
  onChange: (draft: AudienceDraft) => void;
  unresolved?: readonly PublisherAudienceUnresolved[];
  api: Pick<PluginAuthorRendererApi, 'departments' | 'departmentMembers' | 'searchColleagues'>;
  disabled?: boolean;
  hideLegend?: boolean;
  departments?: OwnedRead<AuthorDepartment[]>;
  onNeedsDepartmentsChange?: (needed: boolean) => void;
}) {
  const { t } = useTranslation();
  const radioName = useId();
  const [pickerOpen, setPickerOpen] = useState(false);
  const needsDepartments = pickerOpen || draft.departmentIds.length > 0;
  const ownDepartments = useOwnedRead(() => api.departments(), useWindowShown(), !ownerDepartments && needsDepartments);
  const source = ownerDepartments ?? ownDepartments;
  const departments = source.data;
  const departmentsFailed = source.status === 'failed';
  const loadDepartments = source.load;
  const reportNeed = useRef(onNeedsDepartmentsChange);
  reportNeed.current = onNeedsDepartmentsChange;
  useEffect(() => {
    reportNeed.current?.(needsDepartments);
  }, [needsDepartments]);
  useEffect(() => () => reportNeed.current?.(false), []);
  useEffect(() => {
    if (needsDepartments && source.status === 'idle') loadDepartments();
  }, [needsDepartments, source.status, loadDepartments]);

  const draftAtOpen = useRef(draft);
  useEffect(() => {
    if (!pickerOpen) {
      draftAtOpen.current = draft;
      return;
    }
    if (draft !== draftAtOpen.current) setPickerOpen(false);
  }, [draft, pickerOpen]);

  const complete = audienceOf(draft) !== null;
  const empty = draftItemCount(draft) === 0;
  const choose = (mode: AudienceDraft['mode']) => {
    if (mode === draft.mode) return;
    if (mode === 'matchAny' && empty) setPickerOpen(true);
    else onChange({ ...draft, mode });
  };
  const closePicker = (next?: AudienceDraft) => {
    setPickerOpen(false);
    if (next) onChange(next);
  };

  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2">
      <legend className={hideLegend ? 'sr-only' : 'mb-2 text-13 text-[var(--text-secondary)]'}>{t(`${copy}.title`)}</legend>
      <div className="overflow-hidden rounded-xl border border-[var(--border-default)]">
        {(['all', 'matchAny'] as const).map((mode) => (
          <div key={mode} className={mode === 'matchAny' ? 'border-t border-[var(--border-default)]' : undefined}>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 px-3 py-2.5 text-14 text-[var(--text-primary)]">
              <input type="radio" name={radioName} checked={draft.mode === mode} onChange={() => choose(mode)}
                className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--text-primary)]" />
              {t(mode === 'all' ? `${copy}.all` : `${copy}.specified`)}
            </label>
            {mode === 'matchAny' && draft.mode === 'matchAny' ? (
              <div className="space-y-1.5 pb-3 pl-9 pr-3">
                <div className={cn('flex min-h-10 flex-wrap items-center gap-1.5 rounded-xl border px-2 py-1.5',
                  complete ? 'border-[var(--border-default)]' : 'border-[var(--error-border)]')}>
                  <AudienceSelectionSummary draft={draft} departments={departments} onChange={onChange} />
                  <Button size="sm" variant="secondary" tone="quiet" compact onClick={() => setPickerOpen(true)}>
                    <Plus size={14} aria-hidden="true" />{t(empty ? `${copy}.choose` : `${copy}.add`)}
                  </Button>
                </div>
                {!complete ? (
                  <p role="status" className="text-12 leading-[1.667] text-[var(--error-fg)]">{t(`${copy}.requireOne`)}</p>
                ) : null}
                {unresolved.length > 0 ? (
                  <ul aria-label={t(`${copy}.unresolvedLabel`)} className="space-y-1 text-13 leading-[1.54]">
                    {unresolved.map((item) => (
                      <li key={`${item.kind}:${item.text}`} className="flex flex-wrap gap-x-2">
                        <span className="text-[var(--text-primary)]">{item.text}</span>
                        <span className="text-[var(--text-secondary)]">
                          {t(item.reason === 'ambiguous' ? `${copy}.ambiguous` : `${copy}.notFound`)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {overLimit ? (
                  <p role="alert" className="text-12 leading-[1.667] text-[var(--text-secondary)]">
                    {overLimit.kind === 'payload' ? t(`${copy}.payloadTooLarge`)
                      : t(`${copy}.tooMany`, { kind: t(`${copy}.picker.${overLimit.kind}`), max: overLimit.max, count: overLimit.count })}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ))}
      </div>
      <PluginAudiencePicker
        open={pickerOpen}
        initial={draft}
        departments={departments}
        departmentsFailed={departmentsFailed}
        onRetryDepartments={loadDepartments}
        api={api}
        onCancel={() => closePicker()}
        onDone={(next) => closePicker(next)}
      />
    </fieldset>
  );
}
