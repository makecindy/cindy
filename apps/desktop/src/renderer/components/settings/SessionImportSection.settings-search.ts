import { TAB_LABEL_KEY } from '@/lib/tabLabels';
import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

export const sessionImportSettings = defineSettings({
  import: {
    id: 'import',
    tab: 'import',
    targetId: 'settings-panel-import',
    titleKey: TAB_LABEL_KEY['import'],
    sectionKey: 'settings.sections.import',
  },
  originals: {
    id: 'import.originals',
    tab: 'import',
    targetId: 'settings-search-target-import-originals',
    fallbackTargetId: 'settings-panel-import',
    titleKey: 'settings.sessionImport.original.title',
    descriptionKey: 'settings.sessionImport.original.description',
    keywordKeys: ['settings.sessionImport.original.confirm.title'],
    sectionKey: 'settings.sections.import',
  },
});

export default {
  id: 'import',
  order: 11,
  entries: Object.values(sessionImportSettings),
} satisfies SettingsSearchModule;
