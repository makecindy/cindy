/**
 * Pure Settings route mapping for setup-migration checklist items.
 * Kept separate from `checklistTargets.ts` (which imports `@/router`) so components inside
 * RouterProvider (like FirstRunGuide) and lightweight UI fixtures do not pull in the full router graph.
 */
import { BUILTIN_SECRET_NAMES, type SetupMigrationChecklistItem } from '../../../shared/setupMigration';

const BUILTIN_KEY_TABS: Record<string, string> = {
  // Brave, Tavily and Mivo keys now live inside their plugins (cindy-web-search / xd-mivo).
  brave: 'ghosts',
  tavily: 'ghosts',
  mivo: 'ghosts',
  'voice-asr': 'voice-input',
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
      return item.ref === 'slack' || item.ref === 'x'
        ? '/settings?tab=im-bot&imGroup=cindy'
        : '/settings?tab=im-bot&imGroup=personal';
    case 'computer-use':
    case 'android-automation':
      return '/settings?tab=computer-use';
    case 'remote-desktop':
      return '/settings?tab=remote-control';
    case 'ssh':
    case 'ssh-host':
      // Expand the SSH collapsible subsection on arrival instead of leaving it collapsed below the fold.
      return '/settings?tab=remote-control&section=remoteControl.ssh';
    default:
      return '/settings';
  }
}

/** Display names for presence-only hints; ids come from the other computer. */
export const BUILTIN_KEY_NAMES: Readonly<Record<string, string>> = BUILTIN_SECRET_NAMES;
