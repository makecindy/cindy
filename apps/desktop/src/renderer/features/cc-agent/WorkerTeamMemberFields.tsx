import { useImperativeHandle, useRef, type Dispatch, type Ref, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { VendorSegmentedSwitcher } from '@/components/new-chat/VendorSegmentedSwitcher';
import { Tip } from '@/components/ui/tooltip';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { ExecutionDeviceField, WorkerMemberField, WorkerModelField, WorkerPermissionField, WorkerTaskField, type SelectableCompanion, type WorkerFormFieldsProps } from './WorkerFormFields';
import { WorkerProjectField } from './WorkerProjectField';
import type { TeamRoleEdit, WorkerDraftValues, WorkerMemberDraft } from './workerFormDraft';

export interface WorkerTeamEditorProps {
  member: WorkerMemberDraft;
  onChange: Dispatch<SetStateAction<WorkerDraftValues>>;
  voiceRef: Ref<WorkerTeamTaskVoice>;
  settlingVoice: boolean;
  inactive?: boolean;
  singleDevice?: boolean;
  companionChoices?: readonly SelectableCompanion[];
  companionPending?: boolean;
}

export type WorkerTeamTaskVoice = Pick<ReturnType<typeof useFieldVoiceInput>, 'getState' | 'stop' | 'cancel'>;

interface WorkerTeamMemberFieldsProps extends WorkerTeamEditorProps {
  identity: WorkerFormFieldsProps['member'];
  permission: WorkerFormFieldsProps['permission'];
  model: WorkerFormFieldsProps['model'];
  moreSettings: Pick<NonNullable<WorkerFormFieldsProps['moreSettings']>, 'project' | 'execution'> | null;
  feedback?: WorkerFormFieldsProps['feedback'];
  companionLaunchContext?: NonNullable<WorkerFormFieldsProps['task']>['companionLaunchContext'];
  taskPlaceholder?: string;
  suggestedTask?: string;
  teamRoleSources?: readonly TeamRoleEdit[];
}

export function WorkerTeamMemberFields({
  member, onChange, voiceRef, settlingVoice, identity, companionPending, permission, model, moreSettings, feedback, companionLaunchContext,
  taskPlaceholder, suggestedTask, teamRoleSources,
}: WorkerTeamMemberFieldsProps) {
  const { t } = useTranslation();
  const taskInputRef = useRef<HTMLTextAreaElement>(null);
  const onTaskChange = (initialTask: string) => onChange((current) => ({ ...current, initialTask, initialTaskEdited: true }));
  const taskVoice = useFieldVoiceInput({
    draftKey: member.id,
    inputRef: taskInputRef,
    value: member.values.initialTask,
    onChange: onTaskChange,
    active: true,
  });
  useImperativeHandle(voiceRef, () => ({
    getState: taskVoice.getState,
    stop: taskVoice.stop,
    cancel: taskVoice.cancel,
  }), [taskVoice.getState, taskVoice.stop, taskVoice.cancel]);
  const normalizedSuggestion = suggestedTask?.trim();
  const inheritedLabels = {
    model: t('orca.rolePill.modelLabel'),
    effort: t('orca.createWorker.effortLabel'),
    fast: t('newChat.modelSelector.speed.label'),
    permission: t('orca.teamView.permission'),
  };
  const inherited = teamRoleSources?.length ? (
    <Tip text={<ul>{teamRoleSources.map(field => <li key={field}>{inheritedLabels[field]}</li>)}</ul>}>
      <span tabIndex={0} className="max-w-full rounded-sm text-11 font-normal text-[var(--text-secondary)] outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
        {t('orca.teamView.inheritedRoleSettings')}
      </span>
    </Tip>
  ) : null;
  const inheritedModel = teamRoleSources?.some(field => field !== 'permission');

  return (
    <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      {identity && <WorkerMemberField {...identity} companionPending={companionPending} wrapCompanionNames />}
      <div className="min-w-0">
        <WorkerTaskField
          panel
          taskPlaceholder={taskPlaceholder}
          companionLaunchContext={companionLaunchContext}
          companionHasContext={Boolean(companionLaunchContext && companionLaunchContext.messageCount > 0)}
          carrySourceContext={member.values.carrySourceContext}
          taskInputRef={taskInputRef}
          taskVoice={taskVoice}
          isSubmitting={false}
          submittingVoice={settlingVoice}
          onCarrySourceContextChange={(carrySourceContext) => onChange((current) => ({ ...current, carrySourceContext }))}
          onTaskChange={onTaskChange}
        />
        {suggestedTask && normalizedSuggestion && !taskVoice.displayText.trim().includes(normalizedSuggestion) && (
          <Tip
            text={suggestedTask}
            side="bottom"
            align="start"
            contentClassName="max-w-[min(420px,calc(100vw-32px))] break-normal whitespace-pre-wrap [overflow-wrap:anywhere]"
          >
            <button
              type="button"
              className="mt-1.5 block max-w-full rounded-sm text-left text-12 text-[var(--text-secondary)] outline-none enabled:hover:text-[var(--text-primary)] enabled:hover:underline focus-visible:text-[var(--text-primary)] focus-visible:underline focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]"
              disabled={taskVoice.isBusy || settlingVoice}
              onClick={() => {
                onChange((current) => {
                  const task = current.initialTask.trim();
                  if (task.includes(normalizedSuggestion)) return current;
                  return {
                    ...current,
                    initialTask: task ? [current.initialTask, suggestedTask].join('\n') : suggestedTask,
                    initialTaskEdited: true,
                  };
                });
                taskInputRef.current?.focus();
              }}
            >
              {t(taskVoice.displayText.trim() ? 'orca.teamView.appendInitialTask' : 'orca.teamView.fillInitialTask')}
            </button>
          </Tip>
        )}
      </div>
      {model.vendorSwitch && <VendorSegmentedSwitcher {...model.vendorSwitch} />}
      <WorkerModelField {...model} panel labelEnd={inheritedModel ? inherited : undefined} />
      {permission && <WorkerPermissionField {...permission} panel labelEnd={inheritedModel ? undefined : inherited} />}
      {feedback}
      {moreSettings?.project && <WorkerProjectField {...moreSettings.project} panel />}
      {moreSettings?.execution && <ExecutionDeviceField {...moreSettings.execution} panel />}
    </div>
  );
}
