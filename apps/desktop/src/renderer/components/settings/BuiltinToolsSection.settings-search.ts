import { TAB_LABEL_KEY } from '@/lib/tabLabels';
import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

export const builtinToolsSettings = defineSettings({
  builtinTools: {
    id: 'builtinTools',
    tab: 'builtin-tools',
    targetId: 'settings-panel-builtin-tools',
    titleKey: TAB_LABEL_KEY['builtin-tools'],
    sectionKey: 'settings.sections.mcpServers',
  },
  title: {
    id: 'settings.builtinTools.title',
    fallbackTargetId: 'settings-panel-builtin-tools',
    tab: 'builtin-tools',
    targetId: 'settings-search-settings-builtinTools-title',
    titleKey: 'settings.builtinTools.title',
    sectionKey: 'settings.tabs.builtinTools',
    descriptionKey: 'settings.builtinTools.description',
  },
});

const toolPrefix = 'builtinTools.tool.';

export function builtinToolSetting(id: string) {
  return {
    ...builtinToolsSettings.title,
    id: toolPrefix + id,
    targetId: 'settings-builtin-tool-' + id,
    fallbackTargetId: builtinToolsSettings.title.targetId,
  };
}

export function resolveBuiltinToolSetting(section: string) {
  const id = section.startsWith(toolPrefix) ? section.slice(toolPrefix.length) : '';
  return id ? builtinToolSetting(id) : null;
}

export default {
  id: 'builtin-tools',
  order: 8,
  entries: Object.values(builtinToolsSettings),
} satisfies SettingsSearchModule;
