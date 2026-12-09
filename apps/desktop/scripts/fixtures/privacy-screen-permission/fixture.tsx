import { MemoryRouter } from 'react-router-dom';
import { AwayFromComputerSection } from '../../../src/renderer/components/settings/AwayFromComputerSection';
import type { AwayGuardState } from '../../../src/shared/awayGuard';
import { mountPage, subscription } from '../../ui-page/harness';

const state: AwayGuardState = {
  available: true,
  enabled: false,
  delaySeconds: null,
  permission: 'missing',
  permissionAppPath: '/Applications/Cindy Personal.app',
};

subscription('systemGrant')(() => { state.permission = 'granted'; });

void mountPage({
  cases: ['default', 'shortcut', 'shortcut-permission'],
  host: (ctx) => {
    if (ctx.case === 'shortcut') Object.assign(state, { enabled: true, permission: 'granted' });
    if (ctx.case === 'shortcut-permission') Object.assign(state, { shortcutNeedsPermission: true });
    return {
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
    };
  },
  render: () => (
    <MemoryRouter>
      <main className="p-6"><AwayFromComputerSection /></main>
    </MemoryRouter>
  ),
});
