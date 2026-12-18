import { useId, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, LockKeyhole, UserCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { Tip } from '@/components/ui/tooltip';
import { formatWorkerTeamName } from './workerLabel';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';
import { workerIdentityFields, validateWorkerIdentityEdit } from './workerIdentityEdit';
import { ExistingWorkerRuntimeFields, useWorkerRuntimeFields } from './ExistingWorkerRuntimeFields';
import type { ExistingWorkerRuntimeState } from './useExistingWorkerRuntime';
import type { WorkerTeamExistingMember } from './workerTeamDraft';

type Fields = ReturnType<typeof workerIdentityFields>;

function Detail({ label, children }: { label: string; children?: ReactNode }) {
  return <>
    <dt className="text-[var(--text-secondary)]">{label}</dt>
    <dd className="min-w-0 [overflow-wrap:anywhere]">{children || '—'}</dd>
  </>;
}

export function ExistingWorkerEditor({
  member, fields, onChange, onSave, onDiscard, busy, dirty, error, saved, canSave, leadDeviceId, deviceName, headingRef, onReturn, blocked, name, runtimeEditor, confirm, identityReadOnlyReason,
}: {
  member: WorkerTeamExistingMember;
  fields: Fields | null;
  onChange: (fields: Fields) => void;
  onSave: () => void;
  onDiscard: () => void;
  busy: boolean;
  blocked: boolean;
  runtimeEditor: ExistingWorkerRuntimeState;
  name: string;
  confirm?: (options: ConfirmOptions) => Promise<boolean>;
  identityReadOnlyReason?: string;
  dirty: boolean;
  error?: string;
  saved: boolean;
  canSave: boolean;
  leadDeviceId?: string;
  deviceName: string;
  headingRef: Ref<HTMLDivElement>;
  onReturn: () => void;
}) {
  const { t } = useTranslation();
  const inputId = useId();
  const controls = useWorkerRuntimeFields(member, runtimeEditor, leadDeviceId);
  const readOnly = !fields && !controls.modelEditable && !controls.permissionEditable
    && !controls.modelLoading && !controls.permissionLoading;
  const unsaved = dirty || runtimeEditor.runtimeDirty || runtimeEditor.permissionDirty;
  const validation = fields && member.identity ? validateWorkerIdentityEdit(fields, member.identity) : null;
  const inputStyle = 'h-9 min-w-0 w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 text-13 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';
  return (
    <section className="grid content-start gap-4">
      <div ref={headingRef}>
        <div className="flex items-start gap-2">
          <Tip text={t('orca.teamView.returnToCanvas')}>
            <Button type="button" size="sm" variant="secondary" tone="quiet" className="size-7 shrink-0 px-0 min-[720px]:hidden"
              aria-label={t('orca.teamView.returnToCanvas')} onClick={onReturn}>
              <ArrowUp size={15} aria-hidden />
            </Button>
          </Tip>
          <h2 className="min-w-0 flex-1 text-16 font-semibold">{t(readOnly ? 'orca.teamView.existingEdit.details' : 'orca.teamView.existingEdit.title')}</h2>
          {(readOnly || unsaved) && <span className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 text-[var(--text-secondary)]">
            {t(readOnly ? 'orca.teamView.existingEdit.readOnly' : 'orca.teamView.existingEdit.unsaved')}
          </span>}
        </div>
        <p className="mt-1 flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
          <UserCheck size={13} aria-hidden />
          {t('orca.teamView.alreadyOnTeam')}{member.status ? ` · ${t(`orca.rolePill.status.${member.status}`)}` : ''}
        </p>
      </div>
      {fields ? <>
        <div className="grid grid-cols-2 items-start gap-2 text-12">
          <label className="grid gap-1.5">
            {t('orca.createWorker.roleLabel')}
            <select className={inputStyle} disabled={blocked} value={fields.role} onChange={(event) =>
              onChange({ ...fields, role: event.target.value, customRole: event.target.value ? '' : fields.customRole })}>
              <option value="">{t('orca.createWorker.customRolePlaceholder')}</option>
              {BUILTIN_WORKER_ROLES.map(role => <option key={role} value={role}>{t(`orca.createWorker.templates.${role}.name`)}</option>)}
            </select>
          </label>
          <label className="grid gap-1.5">
            {t('orca.editWorker.labelLabel')}
            <input className={inputStyle} disabled={blocked} maxLength={32} value={fields.label} spellCheck={false} autoCapitalize="none"
              aria-invalid={validation?.invalidLabel || undefined}
              aria-describedby={validation?.invalidLabel ? `${inputId}-label-error` : undefined}
              onChange={event => onChange({ ...fields, label: event.target.value })} />
          </label>
          {fields.role === '' && <input className={`${inputStyle} col-span-2`} disabled={blocked} maxLength={32} value={fields.customRole}
            aria-label={t('orca.createWorker.customRolePlaceholder')} placeholder={t('orca.createWorker.customRolePlaceholder')}
            aria-invalid={validation?.reservedRole || undefined}
            onChange={event => onChange({ ...fields, customRole: event.target.value })} />}
          {validation?.reservedRole && <p className="col-span-2 text-[var(--error-fg)]">{t('orca.createWorker.customRolePredefinedError')}</p>}
          {validation?.invalidLabel && <p id={`${inputId}-label-error`} className="col-span-2 text-[var(--error-fg)]">{t('orca.editWorker.labelInvalid')}</p>}
        </div>
        {member.identity?.bot && <p className="text-12 text-[var(--text-secondary)]">{t('orca.teamView.existingEdit.companionHint')}</p>}
      </> : <p className="text-12 text-[var(--text-secondary)]">{identityReadOnlyReason ?? t('orca.teamView.existingEdit.leadReadOnly')}</p>}
      {!fields && <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-13">
        <Detail label={t('orca.createWorker.roleLabel')}>{member.identity ? formatWorkerTeamName({ ...member.identity, bot: undefined }, t) : member.name}</Detail>
        <Detail label={t('orca.editWorker.labelLabel')}>{member.identity?.label ? `#${member.identity.label}` : null}</Detail>
      </dl>}
      {fields && <>
        {saved && !dirty && <p role="status" className="text-12 text-[var(--text-secondary)]">{t('orca.teamView.existingEdit.effective')}</p>}
        {error && <p role="alert" className="text-12 text-[var(--error-fg)]">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          {dirty && <Button type="button" size="sm" variant="secondary" tone="quiet" disabled={blocked} onClick={onDiscard}>{t('orca.teamView.existingEdit.discard')}</Button>}
          <Button type="button" size="sm" variant="secondary" loading={busy} disabled={!canSave} onClick={onSave}>{t('orca.teamView.existingEdit.save')}</Button>
        </div>
      </>}
      <ExistingWorkerRuntimeFields member={member} editor={runtimeEditor} controls={controls} name={name} blocked={blocked} leadDeviceId={leadDeviceId} confirm={confirm} />
      <div className="grid gap-2 border-t border-[var(--border-default)] pt-3">
        <h3 className="flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
          <LockKeyhole size={13} aria-hidden />{t('orca.teamView.existingEdit.fixed')}
        </h3>
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-13">
          <Detail label={t('orca.workerProject.label')}>{member.projectPath ?? member.projectLabel}</Detail>
          <Detail label={t('orca.teamView.existingEdit.worktree')}>{member.worktreeBranch}</Detail>
          <Detail label={t('orca.rolePill.deviceLabel')}>{deviceName}</Detail>
          <Detail label={t('orca.createWorker.initialTaskLabel')}>{t('orca.teamView.existingEdit.readOnly')}</Detail>
        </dl>
      </div>
    </section>
  );
}
