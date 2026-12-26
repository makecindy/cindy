import { isDeepLinkImBotApp } from '../../../shared/deepLinkSchemes';
import { voiceInputSettings } from '@/components/settings/VoiceInputSection.settings-search';
import { remoteControlSettings } from '@/components/settings/RemoteControlSection.settings-search';
import { computerUseSettings } from '@/components/settings/ComputerUseSection.settings-search';
import { settingPath } from '@/components/settings/settingsSearchTypes';
import { BUILTIN_SECRET_NAMES, type SetupMigrationChecklistItem } from '../../../shared/setupMigration';

const BUILTIN_KEY_TABS: Record<string, string> = {
  brave: 'ghosts',
  tavily: 'ghosts',
  mivo: 'ghosts',
};

const BUILTIN_KEY_PROVIDER_CONNECT: Record<string, string> = {
  gemini: 'gemini',
  'openai-images': 'openai',
};

export function checklistRoute(item: SetupMigrationChecklistItem): string {
  switch (item.kind) {
    case 'plugin-setup':
      return item.ref ? `/settings?tab=ghosts&ghost=${encodeURIComponent(item.ref)}` : '/settings?tab=ghosts';
    case 'plugin-manual':
    case 'market-source':
      return '/settings?tab=ghosts';
    case 'skill-manual':
      return '/skillhub/local?tab=local';
    case 'provider-key':
    case 'provider-connection':
    case 'provider-sign-in':
    case 'local-model':
      return item.ref
        ? `/settings?tab=providers&connect=${encodeURIComponent(item.ref)}`
        : '/settings?tab=providers';
    case 'mcp-token':
    case 'local-mcp':
      return '/settings?tab=builtin-tools';
    case 'builtin-key': {
      if (item.ref === 'voice-asr') return settingPath(voiceInputSettings.serviceSource);
      const tab = BUILTIN_KEY_TABS[item.ref ?? ''] ?? 'providers';
      if (tab === 'providers' && item.ref) {
        const connectId = BUILTIN_KEY_PROVIDER_CONNECT[item.ref];
        return connectId
          ? `/settings?tab=providers&connect=${encodeURIComponent(connectId)}`
          : '/settings?tab=providers';
      }
      return `/settings?tab=${tab}`;
    }
    case 'im-channel':
      return isDeepLinkImBotApp(item.ref) ? `/settings?tab=im-bot&imApp=${item.ref}` : '/settings?tab=im-bot';
    case 'computer-use':
      return settingPath(computerUseSettings.directControlTitle);
    case 'android-automation':
      return settingPath(computerUseSettings.androidTitle);
    case 'remote-desktop':
      return settingPath(remoteControlSettings.desktop);
    case 'ssh':
    case 'ssh-host':
      return '/settings?tab=remote-control&section=remoteControl.ssh';
    default:
      return '/settings';
  }
}

export const BUILTIN_KEY_NAMES: Readonly<Record<string, string>> = BUILTIN_SECRET_NAMES;
