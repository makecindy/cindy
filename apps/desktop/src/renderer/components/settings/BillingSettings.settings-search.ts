import { TAB_LABEL_KEY } from '@/lib/tabLabels';
import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

export const billingSettings = defineSettings({
  usage: {
    id: 'billing.usage',
    tab: 'billing',
    targetId: 'settings-billing-usage',
    fallbackTargetId: 'settings-panel-billing',
    titleKey: 'billing.usage.title',
    sectionKey: 'settings.sections.billing',
  },
  billing: {
    id: 'billing',
    tab: 'billing',
    targetId: 'settings-panel-billing',
    titleKey: TAB_LABEL_KEY['billing'],
    sectionKey: 'settings.sections.billing',
  },
});

export default {
  id: 'billing',
  order: 3,
  entries: Object.values(billingSettings),
} satisfies SettingsSearchModule;
