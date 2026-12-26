import type { VisibleSettingsTab } from '@/lib/tabLabels';
import type { WaylandPortalUnavailableReason } from '../../../shared/waylandGlobalShortcuts';
import type { ImBotIdentity } from './imBotVisibility';

export interface SettingsSearchContext extends ImBotIdentity {
  platform: string;
  linuxX11?: boolean;
  osRelease?: string;
  locale?: string;
  supportsBetaUpdateChannel?: boolean;
  hostClientMode?: boolean;
  unattendedService?: 'available' | 'active';
  linuxTrayCardAvailable?: boolean;
  officialWecomVisible?: boolean;
  officialDingtalkVisible?: boolean;
  voiceInput?: { serviceMode: 'cindy' | 'byok'; asrProvider: string };
  voiceRefinementEnabled?: boolean;
  voiceGlobalShortcutSupported?: boolean;
  waylandGlobalShortcuts?: {
    isWayland: boolean;
    portalAvailable: boolean;
    unavailableReason?: WaylandPortalUnavailableReason;
    isHyprland?: boolean;
  };
  speakerFilter?: { supported: boolean; enrolled: boolean };
  agentIsland?: {
    supported: boolean; enabled: boolean; soundEnabled?: boolean; liveActivitySupported?: boolean; liveActivity?: boolean;
  };
  wallpaperMotionAvailable?: boolean;
  canAccessCloudInstances?: boolean;
  managedCloudInstance?: boolean;
}

export interface SettingsSearchEntry {
  id: string;
  tab: VisibleSettingsTab;
  targetId: string;
  fallbackTargetId?: string;
  titleKey: string;
  sectionKey: string;
  descriptionKey?: string;
  descriptionKeyForContext?: (context: SettingsSearchContext) => string | undefined;
  textValues?: (context?: SettingsSearchContext) => Record<string, string>;
  keywordKeys?: readonly string[];
  options?: readonly {
    value: string;
    labelKey: string;
    descriptionKey?: string;
    isVisible?: (context: SettingsSearchContext) => boolean;
  }[];
  aliases?: readonly string[];
  isVisible?: (context: SettingsSearchContext) => boolean;
}

export function settingPath({ tab, id }: SettingsSearchEntry): string {
  return `/settings?${new URLSearchParams({ tab, section: id })}`;
}

export function defineSettings<const T extends Record<string, SettingsSearchEntry>>(definitions: T): T {
  return definitions;
}

export interface SettingsSearchModule {
  id: string;
  order: number;
  entries: readonly SettingsSearchEntry[];
}
