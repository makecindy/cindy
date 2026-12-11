import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

export const subagentModelSettings = defineSettings({
  subagentModelsSmartRoutingLabel: {
    id: 'settings.subagentModels.smartRouting.label',
    fallbackTargetId: 'settings-search-target-personalization-subagents',
    tab: 'model-groups',
    targetId: 'settings-search-settings-subagentModels-smartRouting-label',
    titleKey: 'settings.subagentModels.smartRouting.label',
    sectionKey: 'settings.sections.subagentModels',
  },
});

export default {
  id: 'SubagentModelSection',
  order: 30,
  entries: Object.values(subagentModelSettings),
} satisfies SettingsSearchModule;
