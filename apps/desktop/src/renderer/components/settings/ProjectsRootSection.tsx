import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import type { ProjectsRootState } from '../../../shared/projectsRoot';
import { StorageDirectoryRow, useOwnerScopedDirectory } from './StorageDirectoryRow';

const SOURCE_BADGE_KEYS: Record<ProjectsRootState['source'], string> = {
  setting: 'settings.defaults.customizedBadge',
  inferred: 'settings.about.storage.projectsRootInferred',
  default: 'settings.about.storage.projectsRootDefault',
};

/** Where "New project…" puts project folders. Unset follows the suggestion; nothing default is stored. */
export function ProjectsRootSection() {
  const { t } = useTranslation();
  const api = window.electronAPI.projectsRoot;
  const { state, busy, update } = useOwnerScopedDirectory(api, (error) => {
    toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.about.storage.projectsRootFailed' })));
  });

  if (!api) return null;
  return (
    <StorageDirectoryRow
      title={t('settings.about.storage.projectsRootTitle')}
      description={t('settings.about.storage.projectsRootDescription')}
      badge={state ? { label: t(SOURCE_BADGE_KEYS[state.source]) } : null}
      pathDisplay={state ? { mode: 'plain', path: state.path } : null}
      busy={busy}
      canReset={state?.source === 'setting'}
      resetLabel={t('settings.about.storage.projectsRootReset')}
      resetActionLabel="Restore the suggested projects folder"
      onReset={() => void update('reset')}
      chooseLabel={t('settings.about.storage.projectsRootChoose')}
      onChoose={() => void update('choose')}
    />
  );
}
