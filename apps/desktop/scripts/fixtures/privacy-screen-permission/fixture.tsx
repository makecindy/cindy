import { MemoryRouter } from 'react-router-dom';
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

subscription('systemGrant')(() => { state.permission = 'granted'; });

void mountPage({
  cases: ['off', 'default', 'shortcut'],
  host: (ctx) => {
    if (ctx.case === 'shortcut') Object.assign(state, { enabled: true, permission: 'granted' });
    return {
      platform: 'darwin',
      osRelease: '27.3.0',
      deviceLink: { getState: async () => ({ keepAwake: false }), setKeepAwake: async () => {}, onKeepAwakeChanged: () => () => {} },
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
