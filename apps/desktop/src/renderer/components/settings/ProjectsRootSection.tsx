import { getProjectsRootSettingsApi } from '@/lib/projectsRootSettingsApi';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import type { ProjectsRootState } from '../../../shared/projectsRoot';
import { StorageDirectoryRow, useOwnerScopedDirectory } from './StorageDirectoryRow';
import { storageManagementCardSettings } from './StorageManagementCard.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

const SOURCE_BADGE_KEYS: Record<ProjectsRootState['source'], string> = {
  setting: 'settings.defaults.customizedBadge',
  inferred: 'settings.about.storage.projectsRootInferred',
  default: 'settings.about.storage.projectsRootDefault',
};

export function ProjectsRootSection() {
  const { t } = useTranslation();
  const setting = useSettingDefinition(storageManagementCardSettings.projectsRoot);
  const api = getProjectsRootSettingsApi();
  const { state, busy, update } = useOwnerScopedDirectory(api, (error) => {
    toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.projectsRootFailed' })));
  });

  if (!api) return null;
  return (
    <StorageDirectoryRow
      {...setting.anchorProps}
      controlProps={setting.controlProps}
      title={setting.title}
      description={setting.description}
      badge={state ? { label: t(SOURCE_BADGE_KEYS[state.source]) } : null}
      pathDisplay={state ? { mode: 'plain', path: state.path } : null}
      busy={busy}
      canReset={state?.source === 'setting'}
      resetLabel={t('settings.about.storage.projectsRootReset')}
      onReset={() => void update('reset')}
      chooseLabel={t('settings.about.storage.projectsRootChoose')}
      onChoose={() => void update('choose')}
    />
  );
}
