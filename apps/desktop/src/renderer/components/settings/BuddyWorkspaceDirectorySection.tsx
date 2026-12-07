import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { additionalSettings } from './AdditionalSettings.settings-search';
import { StorageDirectoryRow, useOwnerScopedDirectory } from './StorageDirectoryRow';
import { useSettingDefinition } from './useSettingDefinition';

/** Default parent folder for brand-new buddies' workspaces (decoupled from Cindy's app data). */
export function BuddyWorkspaceDirectorySection() {
  const setting = useSettingDefinition(additionalSettings.buddyWorkspaceDirectory);
  const { t } = useTranslation();
  const api = window.electronAPI.buddyWorkspace;
  const { state, busy, update } = useOwnerScopedDirectory(api, (error) => {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('TARGET_OVERLAPS_CINDY_DATA')) {
      toast.error(t('bots.homeFolder.workspaceLocation.errors.overlapsCindyData'));
    } else if (message.includes('LOCAL_DISK_REQUIRED')) {
      toast.error(t('bots.homeFolder.workspaceLocation.errors.localDiskRequired'));
    } else {
      toast.error(
        t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.buddyWorkspaceDirectoryFailed' })),
      );
    }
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
              details: t('settings.about.storage.buddyWorkspaceDirectoryDetails'),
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
      chooseLabel={t('settings.about.storage.buddyWorkspaceDirectoryChoose')}
      onChoose={() => void update('choose')}
    />
  );
}
