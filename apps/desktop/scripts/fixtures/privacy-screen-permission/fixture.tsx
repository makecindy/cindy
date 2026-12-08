import { AwayFromComputerSection } from '../../../src/renderer/components/settings/AwayFromComputerSection';
import type { AwayGuardState } from '../../../src/shared/awayGuard';
import { mountPage, subscription } from '../../ui-page/harness';

const state: AwayGuardState = {
  available: true,
  enabled: false,
  delaySeconds: null,
  externalRemoteAvailable: true,
  externalRemoteEnabled: false,
  permission: 'missing',
  permissionAppPath: '/Applications/Cindy Personal.app',
};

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
