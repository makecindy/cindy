import { useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { WorkerFormFields, type WorkerFormFieldsProps } from './WorkerFormFields';
import type { WorkerDraftValues, WorkerMemberDraft } from './workerFormDraft';

export interface WorkerTeamEditorProps {
  member: WorkerMemberDraft;
  onChange: Dispatch<SetStateAction<WorkerDraftValues>>;
}

interface WorkerTeamMemberFieldsProps extends WorkerTeamEditorProps {
  permission: WorkerFormFieldsProps['permission'];
  model: WorkerFormFieldsProps['model'];
  moreSettings: Omit<NonNullable<WorkerFormFieldsProps['moreSettings']>, 'moreSettingsExpanded' | 'onExpandedChange'> | null;
  feedback?: WorkerFormFieldsProps['feedback'];
}

export function WorkerTeamMemberFields({
  member, onChange, permission, model, moreSettings, feedback,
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

  return (
    <WorkerFormFields
      value={member.values}
      member={null}
      role={null}
      task={{
        companionLaunchContext: null,
        companionHasContext: false,
        taskInputRef,
        taskVoice,
        isSubmitting: false,
        submittingVoice: false,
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
