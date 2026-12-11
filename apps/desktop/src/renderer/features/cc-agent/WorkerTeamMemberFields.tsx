import { useImperativeHandle, useRef, useState, type Dispatch, type Ref, type SetStateAction } from 'react';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { WorkerFormFields, type WorkerFormFieldsProps } from './WorkerFormFields';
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
  moreSettings: Omit<NonNullable<WorkerFormFieldsProps['moreSettings']>, 'moreSettingsExpanded' | 'onExpandedChange'> | null;
  feedback?: WorkerFormFieldsProps['feedback'];
  companionLaunchContext?: NonNullable<WorkerFormFieldsProps['task']>['companionLaunchContext'];
}

export function WorkerTeamMemberFields({
  member, onChange, voiceRef, settlingVoice, permission, model, moreSettings, feedback, companionLaunchContext,
}: WorkerTeamMemberFieldsProps) {
  const taskInputRef = useRef<HTMLTextAreaElement>(null);
  const [expanded, setExpanded] = useState(true);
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
    <WorkerFormFields
      value={member.values}
      member={null}
      role={null}
      task={{
        companionLaunchContext,
        companionHasContext: Boolean(companionLaunchContext && companionLaunchContext.messageCount > 0),
        taskInputRef,
        taskVoice,
        isSubmitting: false,
        submittingVoice: settlingVoice,
        onCarrySourceContextChange: (carrySourceContext) => onChange((current) => ({ ...current, carrySourceContext })),
        onTaskChange,
      }}
      permission={permission}
      model={model}
      moreSettings={moreSettings ? {
        ...moreSettings,
        moreSettingsExpanded: expanded,
        onExpandedChange: setExpanded,
      } : null}
      feedback={feedback}
    />
  );
}
