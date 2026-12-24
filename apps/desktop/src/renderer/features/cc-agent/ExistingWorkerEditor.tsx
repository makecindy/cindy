import { useId, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, LockKeyhole, UserCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Tip } from '@/components/ui/tooltip';
import { formatWorkerTeamName } from './workerLabel';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';
import { workerIdentityFields } from './workerIdentityEdit';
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
  member, name, fields, onChange, error, roleError, labelError, saved, saveBar,
  leadDeviceId, deviceName, headingRef, onReturn, blocked, runtimeEditor, controls, identityReadOnlyReason,
}: {
  member: WorkerTeamExistingMember;
  name: string;
  fields: Fields | null;
  onChange: (field: 'role' | 'label', fields: Fields) => void;
  blocked: boolean;
  runtimeEditor: ExistingWorkerRuntimeState;
  controls: ReturnType<typeof useWorkerRuntimeFields>;
  identityReadOnlyReason?: string;
  error?: string;
  roleError?: string;
  labelError?: string;
  saved: boolean;
  saveBar?: ReactNode;
  leadDeviceId?: string;
  deviceName: string;
  headingRef: Ref<HTMLDivElement>;
  onReturn: () => void;
}) {
  const { t } = useTranslation();
  const inputId = useId();
  const readOnly = !fields && !controls.modelEditable && !controls.permissionEditable
    && !controls.modelLoading && !controls.permissionLoading;
  const inputStyle = 'h-9 min-w-0 w-full rounded-[calc(var(--radius-xl)-var(--radius-offset-sm))] border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-13 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';
  return (
    <section className="flex flex-1 flex-col gap-4">
      <div ref={headingRef}>
        <div className="flex items-start gap-2">
          <Tip text={t('orca.teamView.returnToCanvas')}>
            <Button type="button" size="sm" variant="secondary" tone="quiet" className="size-7 shrink-0 px-0 min-[720px]:hidden"
              aria-label={t('orca.teamView.returnToCanvas')} onClick={onReturn}>
              <ArrowUp size={15} aria-hidden />
            </Button>
          </Tip>
          <h2 className="min-w-0 flex-1 text-16 font-semibold">{name}</h2>
          {(readOnly || saved) && <span role={saved ? 'status' : undefined}
            className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 text-[var(--text-secondary)]">
            {t(readOnly ? 'orca.teamView.existingEdit.readOnly' : 'orca.teamView.existingEdit.saved')}
          </span>}
        </div>
        <p className="mt-1 flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
          <UserCheck size={13} aria-hidden />
          {t('orca.teamView.alreadyOnTeam')}{member.status ? ` · ${t(`orca.rolePill.status.${member.status}`)}` : ''}
        </p>
      </div>
      {fields ? <>
        <div data-existing-identity className="grid grid-cols-2 items-start gap-2 text-13">
          <div className="grid min-w-0 gap-1.5">
            <label className="font-medium" htmlFor={`${inputId}-role`}>{t('orca.createWorker.roleLabel')}</label>
            <Select id={`${inputId}-role`} label={t('orca.createWorker.roleLabel')}
              disabled={blocked} value={fields.role || '__custom__'} width="full" truncateOptions
              aria-invalid={!!roleError && fields.role !== '' || undefined}
              contentClassName="z-modal-popover-nested"
              options={[
                ...BUILTIN_WORKER_ROLES.map(role => ({ value: role, label: t(`orca.createWorker.templates.${role}.name`) })),
                { value: '__custom__', label: t('orca.teamView.existingEdit.customRole') },
              ]}
              onValueChange={value => onChange('role', { ...fields, role: value === '__custom__' ? '' : value, customRole: '' })} />
            {fields.role !== '' && roleError && <p role="alert" className="text-12 text-[var(--error-fg)]">{roleError}</p>}
          </div>
          <label className="grid min-w-0 gap-1.5 font-medium">
            {t('orca.editWorker.labelLabel')}
            <input className={`${inputStyle} font-normal`} disabled={blocked} maxLength={32} value={fields.label} spellCheck={false} autoCapitalize="none"
              aria-invalid={!!labelError || undefined}
              aria-describedby={labelError ? `${inputId}-label-error` : undefined}
              onChange={event => onChange('label', { ...fields, label: event.target.value })} />
            {labelError && <span id={`${inputId}-label-error`} role="alert" className="text-12 font-normal text-[var(--error-fg)]">{labelError}</span>}
          </label>
          {fields.role === '' && <label className="col-span-2 grid gap-1.5 font-medium">
            {t('orca.teamView.existingEdit.roleName')}
            <input className={`${inputStyle} font-normal`} disabled={blocked} maxLength={32} value={fields.customRole}
              placeholder={t('orca.teamView.existingEdit.roleName')}
              aria-invalid={!!roleError || undefined}
              aria-describedby={roleError ? `${inputId}-role-error` : undefined}
              onChange={event => onChange('role', { ...fields, customRole: event.target.value })} />
            {roleError && <span id={`${inputId}-role-error`} role="alert" className="text-12 font-normal text-[var(--error-fg)]">{roleError}</span>}
          </label>}
        </div>
        {member.identity?.bot && <p className="text-12 text-[var(--text-secondary)]">{t('orca.teamView.existingEdit.companionHint')}</p>}
      </> : <p className="text-12 text-[var(--text-secondary)]">{identityReadOnlyReason ?? t('orca.teamView.existingEdit.leadReadOnly')}</p>}
      {!fields && <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-13">
        <Detail label={t('orca.createWorker.roleLabel')}>{member.identity ? formatWorkerTeamName({ ...member.identity, bot: undefined }, t) : member.name}</Detail>
        <Detail label={t('orca.editWorker.labelLabel')}>{member.identity?.label ? `#${member.identity.label}` : null}</Detail>
      </dl>}
      {error && <p role="alert" className="text-12 text-[var(--error-fg)]">{error}</p>}
      <ExistingWorkerRuntimeFields member={member} editor={runtimeEditor} controls={controls} blocked={blocked} leadDeviceId={leadDeviceId} />
      <div className="grid gap-2 border-t border-[var(--border-default)] pt-3">
        <h3 className="flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
          <LockKeyhole size={13} aria-hidden />{t('orca.teamView.existingEdit.fixed')}
        </h3>
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-13">
          <Detail label={t('orca.workerProject.label')}>
            {member.projectLabel ? <span title={member.projectPath}>{member.projectLabel}</span> : member.projectPath}
          </Detail>
          <Detail label={t('orca.teamView.existingEdit.worktree')}>
            {member.worktreeBranch ? <span title={member.worktreePath}>{member.worktreeBranch}</span> : null}
          </Detail>
          <Detail label={t('orca.rolePill.deviceLabel')}>{deviceName}</Detail>
        </dl>
      </div>
      {saveBar}
    </section>
  );
}
