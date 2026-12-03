/**
 * Visibility audience editor: all members, or specific departments / members / emails.
 * Shared by the publish confirmation screen and the team plugin detail (#1541).
 */
import { Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { cn } from '@/lib/utils';
import type { AuthorDepartment, PluginAuthorRendererApi } from '../../../../shared/pluginAuthor';
import type { PublisherAudienceUnresolved } from '../../../../shared/pluginPublisher';
import { audienceOf, audienceOverLimit, draftItemCount, type AudienceDraft } from './audienceDraft';
import { AudienceSelectionSummary } from './AudienceSelectionSummary';
import { PluginAudiencePicker } from './PluginAudiencePicker';
import { useOwnedRead, type OwnedRead } from '../team/useOwnedRead';

const copy = 'settings.ghosts.audience';

export function AudienceEditor({
  draft,
  onChange,
  unresolved = [],
  api,
  disabled = false,
  hideLegend = false,
  departments: ownerDepartments,
  onNeedsDepartmentsChange,
}: {
  draft: AudienceDraft;
  onChange: (draft: AudienceDraft) => void;
  /** Names from the conversation that could not be matched to one department or member. */
  unresolved?: readonly PublisherAudienceUnresolved[];
  api: Pick<PluginAuthorRendererApi, 'departments' | 'departmentMembers' | 'searchColleagues'>;
  disabled?: boolean;
  /** The surrounding dialog already names the field (修改可见范围): keep the legend for screen readers only. */
  hideLegend?: boolean;
  /**
   * The department list owned by the surrounding page (the team detail). The editor then only reads
   * its data / status and asks it to load; it keeps no copy, failure or request of its own. Without
   * it (the confirmation screen) the editor owns the list itself.
   */
  departments?: OwnedRead<AuthorDepartment[]>;
  /** Tells that owner whether this editor needs the list now (its recovery only runs while needed). */
  onNeedsDepartmentsChange?: (needed: boolean) => void;
}) {
  const { t } = useTranslation();
  const radioName = useId();
  const [pickerOpen, setPickerOpen] = useState(false);
  // Department names are only needed once something department-related is on screen: the picker is
  // open or the draft has departments. The first read is asked of the owner then, and a failure
  // only recovers while this holds (a cancelled picker leaves the failure without reading).
  const needsDepartments = pickerOpen || draft.departmentIds.length > 0;
  // One owner for the department list: the surrounding page's, or this editor's own (which then
  // reads, recovers and retries exactly like any other owner; it never reads when a page owns it).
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
  // Closing the dialog (unmounting the editor) ends its need.
  useEffect(() => () => reportNeed.current?.(false), []);
  useEffect(() => {
    if (needsDepartments && source.status === 'idle') loadDepartments();
  }, [needsDepartments, source.status, loadDepartments]);

  // The draft replaced from outside while the picker is open (the team detail took a change made
  // elsewhere as its new base): close the picker so its copy of the old draft cannot come back as
  // a change; the dialog says the audience changed and the picker reopens on the latest one
  // (Greptile r4750583744). Edits made in the picker only reach the draft once it closes.
  const draftAtOpen = useRef(draft);
  useEffect(() => {
    if (!pickerOpen) {
      draftAtOpen.current = draft;
      return;
    }
    if (draft !== draftAtOpen.current) setPickerOpen(false);
  }, [draft, pickerOpen]);

  const complete = audienceOf(draft) !== null;
  const overLimit = audienceOverLimit(draft);
  const empty = draftItemCount(draft) === 0;
  // Choosing 指定部门和成员 with nothing selected only opens the picker (product prototype): the
  // choice switches when the picker confirms, so no empty-selection error flashes behind the opening
  // picker and cancelling keeps 全部成员.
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
                    {t(`${copy}.tooMany`, { kind: t(`${copy}.picker.${overLimit.kind}`), max: overLimit.max, count: overLimit.count })}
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
