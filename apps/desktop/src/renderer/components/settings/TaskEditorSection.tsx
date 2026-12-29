import { useTranslation } from 'react-i18next';

import { Select } from '@/components/ui/select';
import { toast } from '@/lib/toast';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { TASK_EDITORS, isTaskEditor } from '../../../shared/openPathResult';
import { setTaskEditor, useTaskEditor } from '@/state/taskEditor';
import { generalSettings } from './GeneralSettings.settings-search';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useSettingDefinition } from './useSettingDefinition';

const OFF_VALUE = '__off__';

export function TaskEditorSection({ ownerId }: { ownerId: string | null }) {
  const { t } = useTranslation();
  const setting = useSettingDefinition(generalSettings.taskEditor);
  const editor = useTaskEditor(ownerId);

  const update = (value: string) => {
    if (!ownerId || getDataOwnerGeneration().dataOwnerId !== ownerId) return;
    try {
      if (value === OFF_VALUE || value === '') {
        setTaskEditor(ownerId, null);
        return;
      }
      if (!isTaskEditor(value)) return;
      setTaskEditor(ownerId, value);
    } catch {
      toast.error(t('settings.taskEditor.saveFailed'));
    }
  };

  return (
    <SettingsSection title={setting.title}>
      <SettingsCard>
        <SettingsRow
          wrap
          title={t('settings.taskEditor.label')}
          hint={t('settings.taskEditor.hint')}
          trailing={(
            <div className="w-full min-w-0 sm:w-auto">
              <Select
                {...setting.controlProps}
                label={t('settings.taskEditor.label')}
                placeholder={t('settings.taskEditor.off')}
                value={editor ?? OFF_VALUE}
                options={[
                  { value: OFF_VALUE, label: t('settings.taskEditor.off') },
                  ...Object.entries(TASK_EDITORS).map(([value, label]) => ({ value, label })),
                ]}
                onValueChange={update}
                disabled={!ownerId}
                width="sm"
              />
            </div>
          )}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
