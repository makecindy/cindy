import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { StorageDirectoryRow, useOwnerScopedDirectory } from './StorageDirectoryRow';
import { storageManagementCardSettings } from './StorageManagementCard.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

/** Where Agent task exports are saved without asking. Unset keeps the save dialog. */
export function TaskExportDirectorySection() {
  const { t } = useTranslation();
  const setting = useSettingDefinition(storageManagementCardSettings.taskExportDirectory);
  const api = window.electronAPI.taskExportDirectory;
  const { state, busy, update } = useOwnerScopedDirectory(api, (error) => {
    toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.taskExportDirectoryFailed' })));
  });

  if (!api) return null;
  // Unreadable or missing folders need attention; exports fail until the owner fixes them.
  const warning = Boolean(state && (state.unreadable || (state.path && !state.exists)));
  const badgeLabel = state
    ? state.unreadable
      ? t('settings.about.storage.taskExportDirectoryUnreadable')
      : !state.path
        ? t('settings.about.storage.taskExportDirectoryUnset')
        : !state.exists
          ? t('settings.about.storage.taskExportDirectoryMissing')
          : null
    : null;

  return (
    <StorageDirectoryRow
      anchorProps={setting.anchorProps}
      controlProps={setting.controlProps}
      title={setting.title}
      description={setting.description}
      badge={badgeLabel ? { label: badgeLabel, warning } : null}
      pathDisplay={
        state?.path
          ? { mode: 'plain', path: state.path }
          : setting.description
            ? { mode: 'unset', label: setting.description }
            : null
      }
      busy={busy}
      canReset={Boolean(state && (state.unreadable || state.path))}
      resetLabel={t('settings.about.storage.taskExportDirectoryReset')}
      resetActionLabel="Ask for a location on each session export"
      onReset={() => void update('reset')}
      chooseLabel={t('settings.about.storage.taskExportDirectoryChoose')}
      onChoose={() => void update('choose')}
    />
  );
}
