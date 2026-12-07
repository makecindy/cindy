import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { additionalSettings } from './AdditionalSettings.settings-search';
import { StorageDirectoryRow, useOwnerScopedDirectory } from './StorageDirectoryRow';
import { useSettingDefinition } from './useSettingDefinition';

export function DialogueDirectorySection() {
  const setting = useSettingDefinition(additionalSettings.dialogueDirectory);
  const { t } = useTranslation();
  const api = window.electronAPI.dialogueWorkspace;
  const { state, busy, update } = useOwnerScopedDirectory(api, (error) => {
    toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.dialogueDirectoryFailed' })));
  });

  const openDirectory = async () => {
    if (!api || !state) return;
    try {
      const result = await api.open();
      if (!result.success) toast.error(t('ccAgent.common.openFolderFailed'));
    } catch {
      toast.error(t('ccAgent.common.openFolderFailed'));
    }
  };

  if (!api) return null;
  return (
    <StorageDirectoryRow
      anchorProps={setting.anchorProps}
      controlProps={setting.controlProps}
      title={setting.title}
      description={setting.description}
      badge={
        state
          ? {
              label: t(
                state.isCustomized
                  ? 'settings.defaults.customizedBadge'
                  : 'settings.about.storage.dialogueDirectoryDefault',
              ),
            }
          : null
      }
      pathDisplay={
        state
          ? {
              mode: 'breadcrumb',
              directory: state.directory,
              details: t('settings.about.storage.dialogueDirectoryDetails'),
            }
          : null
      }
      busy={busy}
      canReset={Boolean(state?.isCustomized)}
      resetLabel={t('settings.about.storage.dialogueDirectoryReset')}
      onReset={() => void update('reset')}
      onOpen={() => void openDirectory()}
      openLabel={t('settings.about.storage.dialogueDirectoryOpen')}
      openDisabled={!state}
      chooseLabel={t('settings.about.storage.dialogueDirectoryChoose')}
      onChoose={() => void update('choose')}
    />
  );
}
