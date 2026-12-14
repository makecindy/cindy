import { useImperativeHandle, useRef, type Dispatch, type Ref, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { VendorSegmentedSwitcher } from '@/components/new-chat/VendorSegmentedSwitcher';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { ExecutionDeviceField, WorkerMemberField, WorkerModelField, WorkerPermissionField, WorkerTaskField, type SelectableCompanion, type WorkerFormFieldsProps } from './WorkerFormFields';
import { WorkerProjectField } from './WorkerProjectField';
import type { WorkerDraftValues, WorkerMemberDraft } from './workerFormDraft';

export interface WorkerTeamEditorProps {
  member: WorkerMemberDraft;
  onChange: Dispatch<SetStateAction<WorkerDraftValues>>;
  voiceRef: Ref<WorkerTeamTaskVoice>;
  settlingVoice: boolean;
  inactive?: boolean;
  singleDevice?: boolean;
  companionChoices?: readonly SelectableCompanion[];
}

export type WorkerTeamTaskVoice = Pick<ReturnType<typeof useFieldVoiceInput>, 'getState' | 'stop' | 'cancel'>;

interface WorkerTeamMemberFieldsProps extends WorkerTeamEditorProps {
  identity: WorkerFormFieldsProps['member'];
  permission: WorkerFormFieldsProps['permission'];
  model: WorkerFormFieldsProps['model'];
  moreSettings: Pick<NonNullable<WorkerFormFieldsProps['moreSettings']>, 'project' | 'execution'> | null;
  feedback?: WorkerFormFieldsProps['feedback'];
  companionLaunchContext?: NonNullable<WorkerFormFieldsProps['task']>['companionLaunchContext'];
  suggestedTask?: string;
}

export function WorkerTeamMemberFields({
  member, onChange, voiceRef, settlingVoice, identity, permission, model, moreSettings, feedback, companionLaunchContext, singleDevice, suggestedTask,
}: WorkerTeamMemberFieldsProps) {
  const { t } = useTranslation();
  const taskInputRef = useRef<HTMLTextAreaElement>(null);
  const onTaskChange = (initialTask: string) => onChange((current) => ({ ...current, initialTask }));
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
  const suggestionLabel = suggestedTask && t('orca.teamView.fillInitialTask', { task: suggestedTask });

  return (
    <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      {identity && <WorkerMemberField {...identity} wrapCompanionNames />}
      <div className="min-w-0">
        <WorkerTaskField
          panel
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
          <button
            type="button"
            className="mt-1.5 block max-w-full truncate rounded-sm text-left text-12 text-[var(--text-secondary)] outline-none enabled:hover:underline focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]"
            disabled={taskVoice.isBusy || settlingVoice}
            title={suggestionLabel}
            onClick={() => {
              onChange((current) => {
                const task = current.initialTask.trim();
                if (task.includes(normalizedSuggestion)) return current;
                return {
                  ...current,
                  initialTask: task ? [current.initialTask, suggestedTask].join('\n') : suggestedTask,
                };
              });
              taskInputRef.current?.focus();
            }}
          >
            {suggestionLabel}
          </button>
        )}
      </div>
      {model.vendorSwitch && <VendorSegmentedSwitcher {...model.vendorSwitch} />}
      <WorkerModelField {...model} panel />
      {permission && <WorkerPermissionField {...permission} panel />}
      {feedback}
      {moreSettings?.project && <WorkerProjectField {...moreSettings.project} panel />}
      {singleDevice ? (
        <dl data-testid="worker-execution-device">
          <dt className="mb-1 text-12 text-[var(--text-secondary)]">{t('orca.createWorker.executionDeviceLabel')}</dt>
          <dd className="text-13">{t('orca.createWorker.thisComputer')}</dd>
        </dl>
      ) : moreSettings?.execution && <ExecutionDeviceField {...moreSettings.execution} panel />}
    </div>
  );
}
