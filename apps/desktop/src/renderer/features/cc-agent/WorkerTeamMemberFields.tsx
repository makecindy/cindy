import { useImperativeHandle, useRef, type Dispatch, type Ref, type SetStateAction } from 'react';
import { VendorSegmentedSwitcher } from '@/components/new-chat/VendorSegmentedSwitcher';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { ExecutionDeviceField, WorkerModelField, WorkerPermissionField, WorkerTaskField, type WorkerFormFieldsProps } from './WorkerFormFields';
import { WorkerProjectField } from './WorkerProjectField';
import type { WorkerDraftValues, WorkerMemberDraft } from './workerFormDraft';

export interface WorkerTeamEditorProps {
  member: WorkerMemberDraft;
  onChange: Dispatch<SetStateAction<WorkerDraftValues>>;
  voiceRef: Ref<WorkerTeamTaskVoice>;
  settlingVoice: boolean;
  inactive?: boolean;
}

export type WorkerTeamTaskVoice = Pick<ReturnType<typeof useFieldVoiceInput>, 'getState' | 'stop' | 'cancel'>;

interface WorkerTeamMemberFieldsProps extends WorkerTeamEditorProps {
  permission: WorkerFormFieldsProps['permission'];
  model: WorkerFormFieldsProps['model'];
  moreSettings: Pick<NonNullable<WorkerFormFieldsProps['moreSettings']>, 'project' | 'execution'> | null;
  feedback?: WorkerFormFieldsProps['feedback'];
  companionLaunchContext?: NonNullable<WorkerFormFieldsProps['task']>['companionLaunchContext'];
}

export function WorkerTeamMemberFields({
  member, onChange, voiceRef, settlingVoice, permission, model, moreSettings, feedback, companionLaunchContext,
}: WorkerTeamMemberFieldsProps) {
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

  return (
    <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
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
      {model.vendorSwitch && <VendorSegmentedSwitcher {...model.vendorSwitch} />}
      <WorkerModelField {...model} panel />
      {permission && <WorkerPermissionField {...permission} panel />}
      {feedback}
      {moreSettings?.project && <WorkerProjectField {...moreSettings.project} panel />}
      {moreSettings?.execution && <ExecutionDeviceField {...moreSettings.execution} panel />}
    </div>
  );
}
