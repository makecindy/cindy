import { RemoteDesktopSetting } from '../../../src/renderer/components/settings/RemoteDesktopSetting';
import { RemoteDesktopHost } from '../../../src/renderer/features/remote-desktop/RemoteDesktopHost';
import type { LocalDesktopPermissions } from '../../../src/shared/remoteDesktop';
import appIcon from '../../../src/renderer/assets/system-settings/remote-desktop.png';
import { mountPage, subscription } from '../../ui-page/harness';

const permissions: LocalDesktopPermissions = {
  appBundlePath: '/fixture/CindyRemoteDaemon.app',
  screenRecording: 'missing',
  accessibility: 'missing',
};

subscription('systemGrant')((permission) => {
  if (permission === 'screenRecording' || permission === 'accessibility')
    permissions[permission] = 'granted';
});

void mountPage({
  host: (ctx) => {
    if (ctx.data.windows) {
      let windowsSupport = ctx.data.windows;
      return {
        platform: 'win32',
        remoteDesktop: {
          state: async () => ({
            enabled: ctx.data.enabled !== false,
            ...(ctx.data.enabled === false
              ? { windowsRegistration: windowsSupport }
              : { windowsSupport, windowsPersistentApproval: true }),
          }),
          windowsSupport: async (install: boolean) => {
            windowsSupport = install ? 'ready' : 'missing';
          },
        },
      };
    }
    const localized =
      ctx.locale === 'zh-CN'
        ? 'Cindy 远程桌面'
        : ctx.locale === 'zh-TW'
          ? 'Cindy 遠端桌面'
          : 'Cindy Remote Desktop';
    permissions.permissionAppName =
      ctx.data.appName ?? (ctx.data.flow ? localized : 'CindyRemoteDaemon');
    permissions.permissionAppIcon = ctx.data.icon === false ? undefined : appIcon;
    permissions.macSystemVersion = ctx.data.macSystemVersion;
    permissions.screenRecording = ctx.data.screenRecording ?? 'missing';
    permissions.accessibility = ctx.data.accessibility ?? 'missing';
    permissions.accessibilityChosenAppsOnly = ctx.data.chosenAppsOnly === true;
    if (ctx.case === 'retry') permissions.separateWindowRetries = ['screenRecording'];
    return {
      platform: 'darwin',
      osRelease: ctx.data.osRelease ?? '25.1.0',
      macPermissionAppName: 'Cindy',
      showItemInFolder: async () => ({ success: true }),
      remoteDesktop: {
        state: async () => ({ enabled: true, permissionGuide: true, backgroundService: true }),
        onPermissionGuideChanged: subscription('guideChanged'),
        permissions: async () => ({ ...permissions }),
        openPermission: async (key: string) => {
          document.documentElement.dataset.permission = key;
        },
        dismissPermissionGuide: async () => {},
      },
    };
  },
  render: (ctx) =>
    !ctx.data.modal ? (
      <main
        className="min-h-screen bg-[var(--surface)] p-4"
        data-testid="remote-desktop-permissions"
      >
        <RemoteDesktopSetting />
      </main>
    ) : (
      <RemoteDesktopHost />
    ),
});
