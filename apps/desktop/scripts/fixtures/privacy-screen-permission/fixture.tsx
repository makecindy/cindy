import { MemoryRouter } from 'react-router-dom';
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
  cases: ['off', 'default', 'shortcut', 'battery'],
  host: (ctx) => {
    if (ctx.case === 'shortcut') Object.assign(state, { enabled: true, permission: 'granted' });
    return {
      platform: 'darwin',
      osRelease: '27.3.0',
      deviceLink: {
        getState: async () => ({ keepAwake: ctx.case === 'battery', keepAwakeOnBattery: false, hasBattery: ctx.case === 'battery' }),
        setKeepAwake: async () => {},
        onKeepAwakeChanged: () => () => {},
      },
      windowBehavior: {
        getAwayGuardState: async () => ({ ...state }),
        setAwayGuardEnabled: async (enabled: boolean) => {
          state.enabled = enabled;
          return { ...state };
        },
        setAwayGuardDelay: async (delaySeconds: AwayGuardState['delaySeconds']) => {
          state.delaySeconds = delaySeconds;
          return { ...state };
        },
        setAwayGuardExternalRemote: async (enabled: boolean) => {
          state.externalRemoteEnabled = enabled;
          return { ...state };
        },
        previewAwayGuard: async () => ({ ok: false, reason: 'permission' }),
      },
      openExternal: async (url: string) => {
        if (url.endsWith('Privacy_Accessibility')) document.documentElement.dataset.openedPermission = 'accessibility';
        return { success: true };
      },
      showItemInFolder: async () => ({ success: true }),
    };
  },
  render: () => (
    <MemoryRouter>
      <main className="p-6"><AwayFromComputerSection /></main>
    </MemoryRouter>
  ),
});
