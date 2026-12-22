import { useId, useState, type ComponentProps, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, Check, ChevronDown, CircleAlert, Folder, MessageCircle, Plus, X } from 'lucide-react';
import { BotAvatar } from '@/features/bots/BotAvatar';
import type { BotProfile } from '@/features/bots/botStore';
import type { RemoteBot } from '@/features/bots/remoteBotRoster';
import { FastModeToggle } from '@/components/new-chat/FastModeToggle';
import { ModelSelector, type ModelSelectorBaseProps, type RemoteAgentSelectorOptions } from '@/components/new-chat/ModelSelector';
import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import { VendorSegmentedSwitcher } from '@/components/new-chat/VendorSegmentedSwitcher';
import { FolderPickerPopover, type FolderPickerOption, type FolderPickerDeviceScope } from '@/components/new-chat/FolderPickerPopover';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Tip } from '@/components/ui/tooltip';
import type { useDeviceLinkProjects } from '@/hooks/useDeviceLinkProjects';
import { getProjectPickerDisplayName, useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import { cn } from '@/lib/utils';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import type { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';
import {
  ORCA_WORKER_PERMISSION_MODES,
  type OrcaWorkerPermissionMode,
} from '../../../shared/orca-worker-permission-mode';
import { WorkerProjectField } from './WorkerProjectField';
import type { ExecutionDeviceOption, WorkerDraftValues } from './workerFormDraft';

const AUTO_ONLY_WORKER_PERMISSION_MODES = ['auto'] as const;

export type SelectableCompanion =
  | {
      key: string;
      kind: 'local';
      id: string;
      name: string;
      description: string;
      deviceId: null;
      deviceName: null;
      supported: true;
      bot: BotProfile;
    }
  | {
      key: string;
      kind: 'remote';
      id: string;
      name: string;
      description: string;
      deviceId: string;
      deviceName: string;
      supported: boolean;
      bot: RemoteBot;
    };

export interface WorkerMemberFieldProps {
  eligibleCompanions: readonly SelectableCompanion[];
  selectedCompanionKey: string | null;
  selectCompanion: (choice: SelectableCompanion | null) => void;
  wrapCompanionNames?: boolean;
  companionPending?: boolean;
}

export function WorkerMemberField({ eligibleCompanions, selectedCompanionKey, selectCompanion, wrapCompanionNames = false, companionPending }: WorkerMemberFieldProps) {
  const { t } = useTranslation();
  const memberLabelId = useId();
  if (!eligibleCompanions.length && selectedCompanionKey === null) return null;
  const selectedCompanion = eligibleCompanions.find((item) => item.key === selectedCompanionKey);
  return (
    <div className="mb-4">
      <div
        id={memberLabelId}
        className="mb-2 text-12 font-medium text-[var(--text-tertiary)]"
      >
        {t('orca.createWorker.memberLabel')}
      </div>
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-labelledby={memberLabelId}>
        <button
          type="button"
          role="radio"
          aria-checked={selectedCompanionKey === null}
          className={cn(
            choiceChipClass(selectedCompanionKey === null),
            'inline-flex max-w-full items-center gap-1.5 pl-1.5 pr-3',
          )}
          onClick={() => selectCompanion(null)}
        >
          <span
            aria-hidden
            className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)]"
          >
            <Bot size={12} />
          </span>
          <span className="min-w-0 truncate">{t('orca.createWorker.plainWorker')}</span>
        </button>
        {eligibleCompanions.map((item) => {
          const active = selectedCompanionKey === item.key;
          const button = (
            <button
              key={item.key}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={!item.supported}
              className={cn(
                choiceChipClass(active),
                'inline-flex max-w-full items-center gap-1.5 pl-1.5 pr-3',
                !item.supported && 'cursor-not-allowed opacity-55',
              )}
              onClick={() => selectCompanion(item)}
            >
              <BotAvatar bot={item.bot} size="xs" className="h-[18px] w-[18px] text-10" />
              <span title={wrapCompanionNames ? item.name : undefined} className={cn('min-w-0', wrapCompanionNames ? 'text-left leading-snug [overflow-wrap:anywhere]' : 'truncate')}>{item.name}</span>
              {item.kind === 'remote' ? (
                <span className="shrink-0 truncate text-10 font-normal opacity-70">
                  · {item.deviceName}
                  {!item.supported ? ` (${t('orca.createWorker.companionNeedsUpdate')})` : ''}
                </span>
              ) : null}
            </button>
          );
          if (!item.supported && item.kind === 'remote') {
            return (
              <Tip
                key={item.key}
                text={t('orca.createWorker.companionNeedsUpdateTip', { device: item.deviceName })}
              >
                <span tabIndex={0} className="inline-flex max-w-full">{button}</span>
              </Tip>
            );
          }
          return button;
        })}
      </div>
      {selectedCompanionKey !== null && !companionPending && !selectedCompanion?.supported && (
        <p role="status" className="mt-2 text-12 text-[var(--warning-fg)]">{t('orca.teamView.companionUnavailable')}</p>
      )}
      {selectedCompanion && (
        <div className="mt-2 space-y-1 break-words text-12 leading-snug text-[var(--text-secondary)]">
          <p>{selectedCompanion.description.trim() || t('orca.createWorker.companionHint')}</p>
          {selectedCompanion.kind === 'remote' && (
            <p>{t('orca.createWorker.remoteCompanionHint', { device: selectedCompanion.deviceName })}</p>
          )}
        </div>
      )}
    </div>
  );
}

export interface WorkerRoleFieldProps {
  listedRoles: readonly string[];
  displayName: (role: string) => string;
  selectedRole: string | null;
  customRole: string;
  rolesEditable: boolean;
  isSubmitting: boolean;
  roleInputRef: Ref<HTMLInputElement>;
  selectRole: (role: string | null) => void;
  removeRole: (role: string) => void | Promise<void>;
  onCustomRoleChange: (role: string) => void;
  onConfirmCustomRole?: () => void;
}

export function WorkerRoleField({
  listedRoles, displayName, selectedRole, customRole, rolesEditable, isSubmitting,
  roleInputRef, selectRole, removeRole, onCustomRoleChange, onConfirmCustomRole,
}: WorkerRoleFieldProps) {
  const { t } = useTranslation();
  const templateLabelId = useId();
  return (
    <div className="mb-4">
      <div
        id={templateLabelId}
        className="mb-2 text-12 font-medium text-[var(--text-tertiary)]"
      >
        {t('orca.createWorker.templateLabel')}
      </div>
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-labelledby={templateLabelId}>
        {listedRoles.map((role) => {
          const name = displayName(role);
          const removeLabel = t('orca.createWorker.removePreset', { role: name });
          return (
            <span key={role} className="group relative inline-flex max-w-full">
              <button
                type="button"
                role="radio"
                aria-checked={selectedRole === role}
                className={cn(choiceChipClass(selectedRole === role), 'max-w-full truncate')}
                onClick={() => selectRole(role)}
              >
                {name}
              </button>
              {rolesEditable ? <Tip text={removeLabel} side="top">
                <button
                  type="button"
                  aria-label={removeLabel}
                  disabled={isSubmitting}
                  className={cn(
                    'absolute -right-1.5 -top-1.5 inline-flex h-[18px] w-[18px] items-center justify-center rounded-full p-0',
                    'border border-[var(--border-default)] bg-[var(--confirm-bg)] text-[var(--text-secondary)] outline-none',
                    'pointer-events-none opacity-0 transition-opacity duration-[var(--motion-fast)]',
                    'group-hover:pointer-events-auto group-hover:opacity-100',
                    'group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100',
                    'hover:border-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    'focus-visible:border-[var(--text-secondary)] focus-visible:text-[var(--text-primary)]',
                  )}
                  onClick={() => void removeRole(role)}
                >
                  <X size={10} strokeWidth={2.25} aria-hidden />
                </button>
              </Tip> : null}
            </span>
          );
        })}
        {selectedRole === null ? (
          <div className="flex max-w-full flex-wrap items-center gap-2">
            <input
              ref={roleInputRef}
              type="text"
              aria-label={t('orca.createWorker.roleLabel')}
              className="h-8 w-[168px] max-w-full rounded-full border border-[var(--text-secondary)] bg-transparent px-3 text-13 leading-none text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] outline-none"
              placeholder={t('orca.createWorker.roleLabel')}
              value={customRole}
              maxLength={32}
              onChange={(e) => onCustomRoleChange(e.target.value)}
              onKeyDown={onConfirmCustomRole && ((event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                onConfirmCustomRole();
              })}
            />
            {onConfirmCustomRole && (
              <Button type="button" size="sm" variant="secondary" disabled={isSubmitting || !customRole.trim()} onClick={onConfirmCustomRole}>
                {t('orca.createWorker.useCustomRole')}
              </Button>
            )}
          </div>
        ) : (
          <Tip text={t('orca.createWorker.addRole')} side="top">
            <button
              type="button"
              aria-label={t('orca.createWorker.addRole')}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border-default)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-chip)]"
              onClick={() => selectRole(null)}
            >
              <Plus size={14} aria-hidden />
            </button>
          </Tip>
        )}
      </div>
    </div>
  );
}

export interface WorkerTaskFieldProps {
  taskPlaceholder?: string;
  companionLaunchContext: { companionName: string; messageCount: number } | null | undefined;
  companionHasContext: boolean;
  carrySourceContext: boolean;
  taskInputRef: Ref<HTMLTextAreaElement>;
  taskVoice: Pick<ReturnType<typeof useFieldVoiceInput>, 'displayText' | 'isBusy' | 'buttonProps' | 'noticeProps'>;
  isSubmitting: boolean;
  submittingVoice: boolean;
  onCarrySourceContextChange: (carry: boolean) => void;
  onTaskChange: (task: string) => void;
}

export function WorkerTaskField({
  companionLaunchContext, companionHasContext, carrySourceContext, taskInputRef, taskVoice, taskPlaceholder,
  isSubmitting, submittingVoice, onCarrySourceContextChange, onTaskChange, permission, model, panel = false,
}: WorkerTaskFieldProps & { permission?: WorkerPermissionFieldProps | null; model?: WorkerModelFieldProps; panel?: boolean }) {
  const { t } = useTranslation();
  const taskId = useId();
  const taskLabel = t(companionLaunchContext ? 'orca.createWorker.companionGoalLabel' : 'orca.createWorker.initialTaskLabel');
  const placeholder = companionLaunchContext
    ? t(companionHasContext && carrySourceContext
      ? 'orca.createWorker.companionGoalPlaceholderWithContext' : 'orca.createWorker.companionGoalPlaceholderNoContext', {
      name: companionLaunchContext.companionName,
    })
    : taskPlaceholder ?? t('orca.createWorker.initialTaskPlaceholder');
  const voiceButton = <VoiceInputButton {...taskVoice.buttonProps} disabled={isSubmitting || submittingVoice} testId="collab-task-voice" />;
  return (
    <>
      {companionLaunchContext && (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-12 font-medium text-[var(--text-tertiary)]">
            {t('orca.createWorker.companionGoalLabel')}
          </span>
          {companionHasContext ? (
            <button
              type="button"
              role="checkbox"
              aria-checked={carrySourceContext}
              onClick={() => onCarrySourceContextChange(!carrySourceContext)}
              className={cn(
                'inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-11 leading-none transition-colors outline-none',
                carrySourceContext
                  ? 'border-[var(--text-secondary)] bg-[var(--surface-chip)] text-[var(--text-primary)]'
                  : 'border-[var(--border-default)] bg-transparent text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]',
              )}
            >
              <span
                className={cn(
                  'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors',
                  carrySourceContext
                    ? 'border-[var(--text-primary)] bg-[var(--text-primary)] text-[var(--confirm-bg)]'
                    : 'border-[var(--border-default)] bg-transparent',
                )}
                aria-hidden
              >
                {carrySourceContext ? <Check size={10} strokeWidth={2.75} /> : null}
              </span>
              <span className="truncate">
                {t('orca.createWorker.carrySourceContext', {
                  name: companionLaunchContext.companionName,
                  count: companionLaunchContext.messageCount,
                })}
              </span>
            </button>
          ) : null}
        </div>
      )}
      {panel ? (
        <div>
          {!companionLaunchContext && <label htmlFor={taskId} className="mb-1.5 block text-12 text-[var(--text-secondary)]">{taskLabel}</label>}
          <div className="relative">
            <Textarea id={taskId} textareaRef={taskInputRef} aria-label={taskLabel} placeholder={placeholder}
              className="block min-h-[88px] resize-y pb-9" value={taskVoice.displayText}
              readOnly={taskVoice.isBusy || submittingVoice} onChange={onTaskChange} />
            <div className="absolute bottom-1 right-1">{voiceButton}</div>
          </div>
          <FieldVoiceInputNotice {...taskVoice.noticeProps} className="mt-1" />
        </div>
      ) : (
        <>
          <div className="worker-task-field mb-4 rounded-xl border border-[var(--border-default)] transition-colors has-[textarea:focus]:border-[var(--text-secondary)]">
            <textarea
              ref={taskInputRef}
              aria-label={taskLabel}
              className="block h-[96px] w-full resize-none bg-transparent px-3.5 pb-1 pt-3 text-13 leading-snug text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] outline-none"
              placeholder={placeholder}
              value={taskVoice.displayText}
              readOnly={taskVoice.isBusy || submittingVoice}
              onChange={(e) => onTaskChange(e.target.value)}
            />
            <div className="flex min-w-0 items-center gap-1 px-1.5 pb-1.5">
              {permission && <WorkerPermissionField {...permission} />}
              <div className="ml-auto flex min-w-0 items-center justify-end gap-1.5">
                {model && <WorkerModelField {...model} />}
                {voiceButton}
              </div>
            </div>
          </div>
          <FieldVoiceInputNotice {...taskVoice.noticeProps} className="-mt-2 mb-4" />
        </>
      )}
    </>
  );
}

export interface WorkerPermissionFieldProps {
  effectivePermission: OrcaWorkerPermissionMode;
  resettingPermission: boolean;
  permissionState: { defaultMode: OrcaWorkerPermissionMode } | null;
  followingPermission: boolean;
  restoreDefaultPermission: () => Promise<void>;
  updateWorkerPermissionMode: (mode: OrcaWorkerPermissionMode) => void;
  vendorKey: ComponentProps<typeof PermissionSelector>['vendorKey'];
  leadDeviceId?: string;
  supportsWorkerPermissionModeSelection: boolean;
  pluginEngineModes: ComponentProps<typeof PermissionSelector>['pluginEngineModes'];
}

export function WorkerPermissionField({
  effectivePermission, resettingPermission, permissionState, followingPermission, restoreDefaultPermission,
  updateWorkerPermissionMode, vendorKey, leadDeviceId, supportsWorkerPermissionModeSelection, pluginEngineModes, panel = false, labelEnd,
}: WorkerPermissionFieldProps & { panel?: boolean; labelEnd?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div data-testid="worker-permission-mode" className={panel ? 'grid min-w-0 gap-1.5' : 'flex min-w-0 shrink-0 items-center'}>
      {panel && <WorkerPanelFieldLabel label={t('orca.teamView.permission')} end={labelEnd} />}
      <PermissionSelector
        permissionMode={effectivePermission}
        disabled={resettingPermission}
        footer={permissionState ? (close) => (
          followingPermission ? (
            <p className="px-3 py-2 text-12 text-[var(--text-secondary-mid)]">
              {t('orca.createWorker.permissionFollowingDefault', {
                mode: t(`newChat.permissionSelector.modes.codex.${permissionState.defaultMode}.label`),
              })}
            </p>
          ) : (
            <Button type="button" variant="secondary" tone="quiet" size="sm" onClick={() => {
              close();
              void restoreDefaultPermission();
            }}>
              {t('orca.createWorker.permissionRestoreDefault', {
                mode: t(`newChat.permissionSelector.modes.codex.${permissionState.defaultMode}.label`),
              })}
            </Button>
          )
        ) : undefined}
        onPermissionModeChange={(mode) =>
          void updateWorkerPermissionMode(mode as OrcaWorkerPermissionMode)
        }
        vendorKey={vendorKey}
        deviceId={leadDeviceId}
        useMorphPopover={false}
        triggerVariant={panel ? 'field' : 'chip'}
        dense
        ariaContext={t('orca.createWorker.permissionLabel')}
        allowedModes={
          supportsWorkerPermissionModeSelection
            ? ORCA_WORKER_PERMISSION_MODES
            : AUTO_ONLY_WORKER_PERMISSION_MODES
        }
        pluginEngineModes={pluginEngineModes}
      />
    </div>
  );
}

export interface WorkerModelFieldProps {
  selector: (Omit<ModelSelectorBaseProps, 'purpose'> & { remoteAgent: RemoteAgentSelectorOptions | undefined }) | null;
  vendorSwitch?: ComponentProps<typeof VendorSegmentedSwitcher>;
  fastToggle?: ComponentProps<typeof FastModeToggle>;
  savedModelUnavailable: boolean;
}

function WorkerPanelFieldLabel({ label, end }: { label: string; end?: ReactNode }) {
  return <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-12 text-[var(--text-secondary)]">
    <span>{label}</span>
    {end}
  </div>;
}

export function WorkerModelField({
  selector, fastToggle, savedModelUnavailable, panel = false, labelEnd,
}: WorkerModelFieldProps & { panel?: boolean; labelEnd?: ReactNode }) {
  const { t } = useTranslation();
  const control = selector ? (
    <ModelSelector {...selector} purpose="task-config"
      {...(panel ? { triggerVariant: 'field', engineIconOnly: true, ariaContext: t('orca.teamView.engineAndModel') } : {})} />
  ) : (
    <Button type="button" size="sm" variant="secondary" disabled>
      {t('settings.remote.deviceUnavailable')}
    </Button>
  );
  return (
    <>
      {fastToggle && <FastModeToggle {...fastToggle} />}
      {savedModelUnavailable ? (
        <CircleAlert size={14} className="shrink-0 text-[var(--error-fg)]" aria-hidden />
      ) : null}
      {panel ? (
        <div className="grid min-w-0 gap-1.5">
          <WorkerPanelFieldLabel label={t('orca.rolePill.modelLabel')} end={labelEnd} />
          {control}
        </div>
      ) : control}
    </>
  );
}

export interface WorkerMoreSettingsProps {
  moreSettingsExpanded: boolean;
  moreSettingsSummary: string;
  onExpandedChange: (expanded: boolean) => void;
  project: ComponentProps<typeof WorkerProjectField> | null;
  execution: ExecutionDeviceFieldProps | null;
}

export function WorkerMoreSettings({
  moreSettingsExpanded, moreSettingsSummary, onExpandedChange, project, execution,
}: WorkerMoreSettingsProps) {
  const { t } = useTranslation();
  const moreSettingsId = useId();
  return (
    <div className={cn('flex flex-col', moreSettingsExpanded ? 'mb-1' : 'mb-4')}>
      <button
        type="button"
        className="flex min-h-8 max-w-full items-center gap-1 self-start rounded-full text-13 font-medium text-[var(--settings-section-title)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        aria-expanded={moreSettingsExpanded}
        aria-controls={moreSettingsId}
        onClick={() => onExpandedChange(!moreSettingsExpanded)}
      >
        <ChevronDown
          size={14}
          aria-hidden
          className={cn('shrink-0 transition-transform', moreSettingsExpanded && 'rotate-180')}
        />
        <span className="shrink-0">{t('orca.createWorker.moreSettings')}</span>
        {!moreSettingsExpanded && moreSettingsSummary ? (
          <span
            className="min-w-0 truncate pl-1 font-normal text-[var(--text-tertiary)]"
            title={moreSettingsSummary}
          >
            {moreSettingsSummary}
          </span>
        ) : null}
      </button>
      {moreSettingsExpanded ? (
        <div id={moreSettingsId} className="pl-5 pt-2">
          {project && <WorkerProjectField {...project} />}
          {execution && <ExecutionDeviceField {...execution} />}
        </div>
      ) : null}
    </div>
  );
}

export interface WorkerFormFieldsProps {
  value: WorkerDraftValues;
  member: WorkerMemberFieldProps | null;
  role: Omit<WorkerRoleFieldProps, 'selectedRole' | 'customRole'> | null;
  task: Omit<WorkerTaskFieldProps, 'carrySourceContext'>;
  permission: WorkerPermissionFieldProps | null;
  model: WorkerModelFieldProps;
  moreSettings: WorkerMoreSettingsProps | null;
  feedback?: ReactNode;
}

export function WorkerFormFields({ value, member, role, task, permission, model, moreSettings, feedback }: WorkerFormFieldsProps) {
  return (
    <>
      {member && <WorkerMemberField {...member} />}
      {role && !member?.selectedCompanionKey && <WorkerRoleField {...role} selectedRole={value.selectedRole} customRole={value.customRole} />}
      {model.vendorSwitch && <div className="mb-3"><VendorSegmentedSwitcher {...model.vendorSwitch} /></div>}
      <WorkerTaskField {...task} carrySourceContext={value.carrySourceContext} permission={permission} model={model} />
      {feedback}
      {moreSettings && <WorkerMoreSettings {...moreSettings} />}
    </>
  );
}

const FIELD_LABEL_CLASS =
  'mb-2 text-12 font-medium uppercase tracking-[0.5px] text-[var(--text-tertiary)]';
const NAMED_FIELD_LABEL_CLASS = 'mb-2 text-12 font-medium text-[var(--text-tertiary)]';

function choiceChipClass(checked: boolean): string {
  return cn(
    'min-h-8 rounded-full border px-3 py-1.5 text-13 leading-none transition-colors',
    checked
      ? 'border-[var(--text-secondary)] bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
      : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--surface-chip)]',
  );
}

interface ExecutionDeviceFieldProps {
  devices: ExecutionDeviceOption[];
  leadComputerLabel: string;
  deviceLabel: (device: ExecutionDeviceOption) => string;
  canReadDevice: (id: string) => boolean;
  selectedId: string | null;
  onSelect: (deviceId: string | null) => void;
  dirMode: 'dialogue' | 'path';
  executionRunsHere: boolean;
  allowDirectoryPath: boolean;
  onDirModeChange: (mode: 'dialogue' | 'path') => void;
  dir: string;
  onPickDirectory: (initialMode?: 'existing' | 'browse') => void;
  onSelectProject: (path: string, option?: FolderPickerOption) => void;
  projects: ExecutionProjectRead;
  dirInvalid: boolean;
}

export function ExecutionDeviceField({
  devices,
  leadComputerLabel,
  deviceLabel,
  canReadDevice,
  selectedId,
  onSelect,
  dirMode,
  executionRunsHere,
  allowDirectoryPath,
  onDirModeChange,
  dir,
  onPickDirectory,
  onSelectProject,
  projects,
  dirInvalid,
  panel = false,
}: ExecutionDeviceFieldProps & { panel?: boolean }) {
  const { t } = useTranslation();
  const selected = devices.find((d) => d.deviceId === selectedId) ?? null;
  const pathAllowed = selected?.supported && canReadDevice(selected.deviceId) && allowDirectoryPath;
  const localProjectsAvailable = pathAllowed && executionRunsHere
    && !!window.electronAPI.localDb?.recentWorkdirs?.list
    && !!window.electronAPI.localDb?.projectAliases?.list
    && !!window.electronAPI.localDb?.projectAliases?.onChanged;
  const remoteProjectsAvailable = pathAllowed && !executionRunsHere
    && (projects.status === 'loading' || projects.status === 'ready');
  const pickerProps = { dir, dirMode, dirInvalid, onSelectProject, deviceName: selected?.name ?? '' };
  return (
    <div className={cn('grid gap-3', !panel && 'mb-4')} data-testid="worker-execution-device">
      {selected && localProjectsAvailable ? (
        <LocalExecutionProjectPicker key={selected.deviceId} {...pickerProps} />
      ) : selected && remoteProjectsAvailable ? (
        <ExecutionProjectPicker
          key={selected.deviceId}
          {...pickerProps}
          options={projects.projects}
          deviceScope={{
            deviceId: selected.deviceId,
            deviceName: selected.name,
            status: projects.status === 'loading' ? 'loading' : 'ready',
          }}
          onBrowse={() => onPickDirectory('browse')}
        />
      ) : selected ? (
        <div>
          <div className={NAMED_FIELD_LABEL_CLASS}>
            {t('orca.createWorker.remoteDirLabel', { device: selected.name })}
          </div>
          <div
            className="flex flex-wrap gap-2"
            role="radiogroup"
            aria-label={t('orca.createWorker.remoteDirLabel', { device: selected.name })}
          >
            <button
              type="button"
              role="radio"
              disabled={!canReadDevice(selected.deviceId)}
              aria-checked={dirMode === 'dialogue'}
              className={choiceChipClass(dirMode === 'dialogue')}
              onClick={() => onDirModeChange('dialogue')}
            >
              {t('orca.createWorker.remoteDirChat')}
            </button>
            {allowDirectoryPath ? <button
              type="button"
              role="radio"
              disabled={!canReadDevice(selected.deviceId)}
              aria-checked={dirMode === 'path'}
              className={choiceChipClass(dirMode === 'path')}
              onClick={() => onDirModeChange('path')}
            >
              {t('orca.createWorker.remoteDirPath')}
            </button> : null}
          </div>
          {allowDirectoryPath && dirMode === 'path' ? (
            <button
              type="button"
              className={cn(
                'mt-2 flex min-h-9 w-full items-center gap-2 rounded-full border bg-transparent px-3 py-2 text-left text-13 leading-snug text-[var(--text-primary)] outline-none hover:bg-[var(--surface-chip)]',
                dirInvalid
                  ? 'border-[var(--error-fg)]'
                  : 'border-[var(--border-default)] focus:border-[var(--text-secondary)]',
              )}
              aria-label={t('orca.createWorker.remoteDirLabel', { device: selected.name })}
              title={dir || undefined}
              disabled={!canReadDevice(selected.deviceId)}
              aria-invalid={dirInvalid}
              onClick={() => onPickDirectory()}
            >
              <Folder size={16} className="shrink-0 text-[var(--text-secondary)]" />
              <span className="min-w-0 truncate">{dir || t('newChat.folderPicker.selectFolder')}</span>
            </button>
          ) : null}
          {(!executionRunsHere || dirMode !== 'path' || dirInvalid) && <p
            className={cn(
              'mt-1.5 text-11 leading-snug',
              dirInvalid ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]',
            )}
            role={dirInvalid ? 'status' : undefined}
          >
            {dirInvalid
              ? t('orca.createWorker.remoteDirInvalid', { device: selected.name })
              : dirMode === 'dialogue'
                ? t('orca.createWorker.remoteDirChatHint', { device: selected.name })
                : t('orca.createWorker.remoteDirPathHint', { device: selected.name })}
          </p>}
        </div>
      ) : null}
      <div>
        <div className={panel ? NAMED_FIELD_LABEL_CLASS : FIELD_LABEL_CLASS}>{t('orca.createWorker.executionDeviceLabel')}</div>
        <Select
          className="w-full"
          size={panel ? 'compact' : 'default'}
          label={t('orca.createWorker.executionDeviceLabel')}
          value={selected?.deviceId ?? '__this_computer__'}
          truncateOptions
          options={[
            { value: '__this_computer__', label: leadComputerLabel },
            ...devices.map((device) => ({
              value: device.deviceId,
              label: deviceLabel(device),
              disabled: !device.supported || !canReadDevice(device.deviceId),
              endAdornment: (
                <span className="text-11 font-normal text-[var(--text-secondary)]">
                  {!device.supported
                    ? t('orca.createWorker.deviceNeedsUpdate')
                    : canReadDevice(device.deviceId)
                      ? t('orca.createWorker.deviceOnline')
                      : t('settings.remote.deviceUnavailable')}
                </span>
              ),
            })),
          ]}
          onValueChange={(value) => onSelect(value === '__this_computer__' ? null : value)}
        />
        <p className="mt-1.5 text-11 leading-snug text-[var(--text-secondary)]">
          {selected
            ? !canReadDevice(selected.deviceId)
              ? t('settings.remote.deviceUnavailable')
              : t('orca.createWorker.executionDeviceRemoteHint', { device: selected.name })
            : t('orca.createWorker.executionDeviceHint')}
        </p>
      </div>
    </div>
  );
}

type ExecutionProjectPickerProps = {
  dir: string;
  deviceName: string;
  dirMode: 'dialogue' | 'path';
  dirInvalid: boolean;
  onSelectProject: (path: string, option?: FolderPickerOption) => void;
  options: readonly FolderPickerOption[];
  deviceScope?: FolderPickerDeviceScope;
  onBrowse?: () => void;
};

function LocalExecutionProjectPicker(props: Omit<ExecutionProjectPickerProps, 'options'>) {
  const options = useProjectPickerOptions();
  return <ExecutionProjectPicker {...props} options={options} />;
}

function ExecutionProjectPicker({
  dir, deviceName, dirMode, dirInvalid, onSelectProject, options, deviceScope, onBrowse,
}: ExecutionProjectPickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const Icon = dirMode === 'dialogue' ? MessageCircle : Folder;
  const label = dirMode === 'dialogue'
    ? t('newChat.folderPicker.dialogue')
    : getProjectPickerDisplayName(dir, options, deviceScope?.deviceId) ?? t('newChat.folderPicker.selectFolder');
  return (
    <div>
      <div className={NAMED_FIELD_LABEL_CLASS}>{t('orca.workerProject.label')}</div>
      <FolderPickerPopover
        open={open}
        onOpenChange={setOpen}
        onSelect={(path, _source, option) => onSelectProject(path, option)}
        projectOptions={options}
        deviceScope={deviceScope}
        allowDialogue
        allowRemove={false}
        staticProjectIcons
        alwaysShowProjectSearch
        onAddRemoteProject={onBrowse}
        align="start"
      >
        <button
          type="button"
          aria-label={t('orca.workerProject.label')}
          aria-invalid={dirInvalid}
          title={label}
          className={cn(
            'flex min-h-8 max-w-full items-center gap-2 rounded-full border px-3 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]',
            dirInvalid ? 'border-[var(--error-fg)]' : 'border-[var(--border-default)]',
          )}
        >
          <Icon size={14} className="shrink-0" />
          <span className="truncate">{label}</span>
          <ChevronDown size={12} className="shrink-0" />
        </button>
      </FolderPickerPopover>
      <p role={dirInvalid ? 'status' : undefined} className={cn('mt-1.5 text-12 leading-snug', dirInvalid ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}>
        {dirInvalid
          ? t('orca.createWorker.remoteDirInvalid', { device: deviceName })
          : dirMode === 'dialogue'
            ? t('orca.createWorker.remoteDirChatHint', { device: deviceName })
            : t('orca.createWorker.remoteDirProjectHint', { device: deviceName, project: label })}
      </p>
    </div>
  );
}

export type ExecutionProjectRead = Pick<ReturnType<typeof useDeviceLinkProjects>, 'projects' | 'status' | 'loading'>;
