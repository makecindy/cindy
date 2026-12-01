import { AwayFromComputerSection } from '../../../src/renderer/components/settings/AwayFromComputerSection';
import type { AwayGuardState } from '../../../src/shared/awayGuard';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

const artwork = ctx.case === 'artwork';
const state: AwayGuardState = {
  available: true,
  enabled: artwork,
  delaySeconds: artwork ? 60 : null,
  permission: artwork ? 'granted' : 'missing',
  permissionAppPath: '/Applications/Cindy Personal.app',
  image: artwork ? { kind: 'wallpaper', id: 'cindy-whisper' } : { kind: 'default' },
};

// Simulate the owner's separate decision in System Settings. Opening the pane
// alone must leave the preview failure visible, even with the preference off.
subscription('systemGrant')(() => { state.permission = 'granted'; });

void mountPage({
  host: {
    platform: 'darwin',
    osRelease: '27.3.0',
    deviceLink: { getState: async () => ({ keepAwake: false }) },
    windowBehavior: {
      getAwayGuardState: async () => ({ ...state }),
      previewAwayGuard: async () => ({ ok: false, reason: 'permission' }),
    },
    remoteDesktop: {
      openPermission: async (permission: string) => {
        document.documentElement.dataset.openedPermission = permission;
      },
    },
  },
  render: () => <main className="p-6"><AwayFromComputerSection /></main>,
});
