import { isSettingsTab, TAB_IDS, type VisibleSettingsTab } from '@/lib/tabLabels';
import type { SettingsSearchEntry } from '@/components/settings/settingsSearchTypes';
import { cloudSearchEntryHomeTab } from './search';
import {
  CLOUD_SETTINGS_GROUPS,
  type CloudSettingsDomain,
  type CloudSettingsTab,
} from '../../../shared/cloudSettings';

export interface CloudSettingsVisibility {
  tabs: readonly CloudSettingsTab[];
  domains: Partial<Record<CloudSettingsTab, readonly CloudSettingsDomain[]>>;
  instance: boolean;
  more: boolean;
  memoryAgentRows: boolean;
}

export const CLOUD_SETTINGS_VISIBILITY: CloudSettingsVisibility = {
  tabs: TAB_IDS.filter((tab): tab is CloudSettingsTab => tab in CLOUD_SETTINGS_GROUPS),
  domains: {},
  instance: false,
  more: true,
  memoryAgentRows: true,
};

export const CLOUD_SETTINGS_ALL_SECTIONS: CloudSettingsVisibility = {
  tabs: TAB_IDS.filter((tab): tab is CloudSettingsTab => tab in CLOUD_SETTINGS_GROUPS),
  domains: {},
  instance: true,
  more: false,
  memoryAgentRows: true,
};

export type CloudSettingsPageTab = CloudSettingsTab | 'instance' | 'schedules' | 'more';

export const cloudTabDomains = (
  visibility: CloudSettingsVisibility,
  tab: CloudSettingsPageTab,
): readonly CloudSettingsDomain[] =>
  tab === 'instance' || tab === 'schedules' || tab === 'more'
    ? []
    : (visibility.domains[tab] ?? CLOUD_SETTINGS_GROUPS[tab]);

export const cloudLinkOpensDeviceCard = (
  visibility: CloudSettingsVisibility,
  tab: string | null,
  section: string | null,
) =>
  !visibility.instance && (section === 'maintenance' || tab === 'instance');

export function cloudTabFromLink(
  visibility: CloudSettingsVisibility,
  tab: string | null,
): CloudSettingsTab | 'more' | undefined {
  if ((visibility.tabs as readonly (string | null)[]).includes(tab)) return tab as CloudSettingsTab;
  if (tab === 'more' && visibility.more) return 'more';
  if (tab === 'general' && visibility.tabs.includes('personalization')) return 'personalization';
  return visibility.more && isSettingsTab(tab) ? 'more' : undefined;
}

export function cloudSearchEntryTab(
  visibility: CloudSettingsVisibility,
  entry: SettingsSearchEntry,
): CloudSettingsTab | null {
  const tab = cloudSearchEntryHomeTab(entry);
  return tab && visibility.tabs.includes(tab) ? tab : null;
}

export function cloudSearchTabIds(
  tabs: readonly CloudSettingsTab[],
  visibility: CloudSettingsVisibility,
): VisibleSettingsTab[] {
  return [
    ...tabs,
    ...(visibility.tabs.includes('general') ? [] : (['general'] as const)),
    ...(tabs.includes('personalization') ? (['model-groups'] as const) : []),
  ];
}
