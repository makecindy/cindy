import { RemoteDesktopSetting } from '../../../src/renderer/components/settings/RemoteDesktopSetting';
import { RemoteDesktopHost } from '../../../src/renderer/features/remote-desktop/RemoteDesktopHost';
import type { LocalDesktopPermissions } from '../../../src/shared/remoteDesktop';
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
    permissions.permissionAppName =
      ctx.locale === 'zh-CN'
        ? 'Cindy 远程桌面'
        : ctx.locale === 'zh-TW'
          ? 'Cindy 遠端桌面'
          : 'Cindy Remote Desktop';
    if (ctx.case === 'retry') permissions.separateWindowRetries = ['screenRecording'];
    return {
      platform: 'darwin',
      osRelease: ctx.case === 'retry' ? '26.4.0' : '27.3.0',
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
    ctx.case === 'settings' ? (
      <main className="p-4">
        <RemoteDesktopSetting />
      </main>
    ) : (
      <RemoteDesktopHost />
    ),
});
