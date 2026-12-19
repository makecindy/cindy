import { RemoteDesktopSetting } from '../../../src/renderer/components/settings/RemoteDesktopSetting';
import { mountPage, subscription } from '../../ui-page/harness';
import appIcon from '../../../resources/icon.png';

const bundle = '/Users/demo/Library/Application Support/Cindy/remote-desktop-service/state/CindyRemoteDaemon.app';

void mountPage({
  host: (ctx) => ({
    platform: 'darwin',
    osRelease: ctx.data.osRelease ?? '25.1.0',
    macPermissionAppName: 'Cindy',
    showItemInFolder: async () => ({ success: true }),
    remoteDesktop: {
      state: async () => ({ enabled: true, backgroundService: true }),
      onPermissionGuideChanged: subscription('guide'),
      permissions: async () => ({
        screenRecording: ctx.data.screenRecording ?? 'missing',
        accessibility: ctx.data.accessibility ?? 'missing',
        appBundlePath: bundle,
        permissionAppName: ctx.data.appName ?? 'CindyRemoteDaemon',
        ...(ctx.data.icon === false ? {} : { permissionAppIcon: appIcon }),
        ...(ctx.data.chosenAppsOnly ? { accessibilityChosenAppsOnly: true } : {}),
      }),
      openPermission: async (permission: string) => {
        document.documentElement.dataset.openedPermission = permission;
      },
    },
  }),
  render: () => (
    <main className="min-h-screen bg-[var(--surface)] p-4">
      <div className="max-w-[560px]" data-testid="remote-desktop-permissions">
        <RemoteDesktopSetting />
      </div>
    </main>
  ),
});
