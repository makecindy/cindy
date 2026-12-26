import { useId, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, ArrowUpRight, ChevronDown, ChevronRight, LockKeyhole, UserCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Tip } from '@/components/ui/tooltip';
import { formatWorkerTeamName } from './workerLabel';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';
import { workerIdentityFields } from './workerIdentityEdit';
import { ExistingWorkerRuntimeFields, useWorkerRuntimeFields } from './ExistingWorkerRuntimeFields';
import type { ExistingWorkerRuntimeState } from './useExistingWorkerRuntime';
import { useTeamMemberLiveStatus } from './teamMemberLiveStatus';
import type { WorkerTeamExistingMember } from './workerTeamDraft';

type Fields = ReturnType<typeof workerIdentityFields>;

function Detail({ label, children }: { label: string; children?: ReactNode }) {
  return <>
    <dt className="text-[var(--text-secondary)]">{label}</dt>
    <dd className="min-w-0 [overflow-wrap:anywhere]">{children || '—'}</dd>
  </>;
}

export function ExistingWorkerEditor({
  member, name, fields, identityDirty, onChange, error, roleError, labelError, saved, saveBar,
  leadDeviceId, deviceName, headingRef, onReturn, blocked, runtimeEditor, controls, identityReadOnlyReason,
  liveLeadSessionId, onOpenSession,
}: {
  member: WorkerTeamExistingMember;
  name: string;
  fields: Fields | null;
  identityDirty: boolean;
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
  liveLeadSessionId?: string;
  onOpenSession?: () => void;
}) {
  const { t } = useTranslation();
  const inputId = useId();
  const [expandedMemberId, setExpandedMemberId] = useState<string>();
  const mustExpand = Boolean(identityDirty || roleError || labelError || error);
  const expanded = mustExpand || expandedMemberId === member.id;
  const status = useTeamMemberLiveStatus(liveLeadSessionId, member.id, leadDeviceId)?.status ?? member.status;
  const readOnly = !fields && !controls.modelEditable && !controls.permissionEditable
    && !controls.modelLoading && !controls.permissionLoading;
  const inputStyle = 'h-9 min-w-0 w-full rounded-[calc(var(--radius-xl)-var(--radius-offset-sm))] border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-13 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';
  return (
    <section className="flex flex-1 flex-col gap-5">
      <div ref={headingRef}>
        <div className="flex items-start gap-2">
          <Tip text={t('orca.teamView.returnToCanvas')}>
            <Button type="button" size="sm" variant="secondary" tone="quiet" className="size-7 shrink-0 px-0 min-[720px]:hidden"
              aria-label={t('orca.teamView.returnToCanvas')} onClick={onReturn}>
              <ArrowUp size={15} aria-hidden />
            </Button>
          </Tip>
          <h2 className="min-w-0 flex-1 text-16 font-semibold [overflow-wrap:anywhere]">{name}</h2>
          {onOpenSession && <Button type="button" size="xs" variant="secondary" className="shrink-0 gap-1 rounded-full ps-3 pe-2.5 text-12"
            aria-label={t('orca.teamView.existingEdit.openSessionAria', { name })} disabled={blocked} onClick={onOpenSession}>
            {t('orca.teamView.existingEdit.openSession')}
            <ArrowUpRight size={13} className="text-[var(--text-secondary)]" aria-hidden />
          </Button>}
        </div>
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-12 text-[var(--text-secondary)]">
          <UserCheck size={13} aria-hidden />
          <span>{t('orca.teamView.alreadyOnTeam')}{status ? ` · ${t(`orca.rolePill.status.${status}`)}` : ''}</span>
          {(readOnly || saved) && <span role={saved ? 'status' : undefined}
            className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 text-[var(--text-secondary)]">
            {t(readOnly ? 'orca.teamView.existingEdit.readOnly' : 'orca.teamView.existingEdit.saved')}
          </span>}
        </p>
      </div>
      <ExistingWorkerRuntimeFields member={member} editor={runtimeEditor} controls={controls} blocked={blocked} leadDeviceId={leadDeviceId} />
      <section aria-labelledby={`${inputId}-identity`} className="grid gap-2.5 border-t border-[var(--border-default)] pt-4">
        <h3 id={`${inputId}-identity`} className="col-start-1 row-start-1 self-center pr-8 text-13 font-medium">
          {t('orca.teamView.existingEdit.identity')}
        </h3>
        {fields && !mustExpand && (
          <Button type="button" variant="secondary" tone={expanded ? 'quiet' : 'default'}
            aria-expanded={expanded} aria-label={expanded ? t('orca.teamView.existingEdit.identity') : undefined}
            className={expanded
              ? 'col-start-1 row-start-1 size-7 justify-self-end px-0'
              : 'h-auto min-w-0 justify-between whitespace-normal rounded-[calc(var(--radius-xl)-var(--radius-offset-sm))] px-3 py-2 text-left enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--surface-hover)]'}
            onClick={() => setExpandedMemberId(expanded ? undefined : member.id)}>
            {expanded ? <ChevronDown size={14} aria-hidden /> : <>
              <span className="grid min-w-0 gap-0.5">
                <span className="truncate text-13 font-medium">
                  {fields.role ? t(`orca.createWorker.templates.${fields.role}.name`) : fields.customRole || t('orca.teamView.existingEdit.customRole')}
                </span>
                {fields.label && <span className="truncate text-12 font-normal text-[var(--text-secondary)]">#{fields.label}</span>}
              </span>
              <ChevronRight size={14} className="text-[var(--text-secondary)]" aria-hidden />
            </>}
          </Button>
        )}
        {fields && expanded && <>
          <div data-existing-identity className="grid gap-3 text-13">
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
            {fields.role === '' && <label className="grid gap-1.5 font-medium">
              {t('orca.teamView.existingEdit.roleName')}
              <input className={`${inputStyle} font-normal`} disabled={blocked} maxLength={32} value={fields.customRole}
                placeholder={t('orca.teamView.existingEdit.roleName')}
                aria-invalid={!!roleError || undefined}
                aria-describedby={roleError ? `${inputId}-role-error` : undefined}
                onChange={event => onChange('role', { ...fields, customRole: event.target.value })} />
              {roleError && <span id={`${inputId}-role-error`} role="alert" className="text-12 font-normal text-[var(--error-fg)]">{roleError}</span>}
            </label>}
            <label className="grid min-w-0 gap-1.5 font-medium">
              {t('orca.editWorker.labelLabel')}
              <input className={`${inputStyle} font-normal`} disabled={blocked} maxLength={32} value={fields.label} spellCheck={false} autoCapitalize="none"
                aria-invalid={!!labelError || undefined}
                aria-describedby={labelError ? `${inputId}-label-error` : undefined}
                onChange={event => onChange('label', { ...fields, label: event.target.value })} />
              {labelError && <span id={`${inputId}-label-error`} role="alert" className="text-12 font-normal text-[var(--error-fg)]">{labelError}</span>}
            </label>
          </div>
          {member.identity?.bot && <p className="text-12 text-[var(--text-secondary)]">{t('orca.teamView.existingEdit.companionHint')}</p>}
        </>}
        {!fields && <>
          <p className="text-12 text-[var(--text-secondary)]">{identityReadOnlyReason ?? t('orca.teamView.existingEdit.leadReadOnly')}</p>
          <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-13">
            <Detail label={t('orca.createWorker.roleLabel')}>{member.identity ? formatWorkerTeamName({ ...member.identity, bot: undefined }, t) : member.name}</Detail>
            <Detail label={t('orca.editWorker.labelLabel')}>{member.identity?.label ? `#${member.identity.label}` : null}</Detail>
          </dl>
        </>}
        {error && <p role="alert" className="text-12 text-[var(--error-fg)]">{error}</p>}
      </section>
      <div className="grid gap-2.5 border-t border-[var(--border-default)] pt-4">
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
