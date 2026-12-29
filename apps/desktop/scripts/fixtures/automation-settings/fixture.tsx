import { ComputerUseSection } from '../../../src/renderer/components/settings/ComputerUseSection';
import { mountPage, subscription } from '../../ui-page/harness';

const customExecutable = '/opt/Test browsers/Chromium Developer Edition.app/Contents/MacOS/Chromium';

void mountPage({
  route: '/settings',
  host: (ctx) => ({
    hostClientMode: ctx.case === 'host-client',
    ...(ctx.case === 'mac-control-permission' && {
      platform: 'darwin',
      osRelease: '27.3.0',
      openExternal: async (url: string) => {
        document.documentElement.dataset.openedSettings = url;
        return { success: true };
      },
    }),
    maker: {
      plugins: {
        getState: async (id: string) => {
          if (ctx.case === 'loading' && id === 'computer') return new Promise(() => {});
          return { effectiveEnabled: id === 'browser' };
        },
      },
      browser: {
        status: async () => {
          if (ctx.case === 'loading') return new Promise(() => {});
          if (ctx.case === 'custom-browser-missing') return { detected: false, browserKind: null, executablePath: null };
          if (ctx.case === 'custom-browser') return { detected: true, browserKind: 'custom', executablePath: customExecutable };
          return { detected: true, browserKind: 'chrome', executablePath: '/chrome' };
        },
      },
      computer: {
        status: async () => {
          if (['driver-rate-limited', 'driver-auto-updated', 'mac-control-permission'].includes(ctx.case)) {
            const control = ctx.case === 'mac-control-permission' ? 'missing' : 'granted';
            return {
              installed: true,
              executablePath: '/Applications/CuaDriver.app',
              version: '0.28.2',
              daemonRunning: true,
              installCommand: 'noop',
              docsUrl: 'https://example.invalid/docs',
              permissionState: {
                platform: 'macos',
                required: true,
                canGrant: true,
                status: control,
                accessibility: control,
                screenRecording: 'granted',
                screenRecordingCapturable: 'granted',
              },
            };
          }
          return {
            installed: false,
            executablePath: null,
            version: null,
            daemonRunning: false,
          };
        },
        grantPermissions: async () => ({ ok: false, status: await window.electronAPI.maker.computer.status() }),
        checkUpdate: async () => {
          if (ctx.case === 'driver-auto-updated') {
            return {
              currentVersion: '0.28.2',
              latestVersion: '0.28.2',
              updateAvailable: false,
              updating: false,
              checkStatus: 'ok',
              checkedAt: Date.now(),
              autoUpdated: { fromVersion: '0.27.0', version: '0.28.2', at: Date.now(), permissionsNeedAttention: false },
            };
          }
          return ctx.case === 'driver-rate-limited'
            ? {
                currentVersion: '0.28.2',
                latestVersion: null,
                updateAvailable: false,
                updating: false,
                checkStatus: 'error',
                checkError: { kind: 'rate_limited' },
                checkedAt: Date.now(),
              }
            : {
                currentVersion: null,
                latestVersion: null,
                updateAvailable: false,
                updating: false,
              };
        },
        updateDriver: async () => {
          throw new Error('updateDriver is not wired in the automation-settings fixture');
        },
        onPermissionGuideStatusChanged: subscription('permissionStatus'),
        onPermissionGuideCancelled: subscription('permissionCancelled'),
        onUpdateProgress: subscription('updateProgress'),
      },
      android: {
        getConfig: async () => ({
          value: { defaultDeviceSerial: null, adbPathOverride: null },
        }),
      },
    },
    browserBackend: {
      pickCustomBrowser: async () => ({ canceled: true }),
      getState: async () => {
        if (ctx.case === 'error') throw new Error('Configuration unavailable');
        if (ctx.case.startsWith('custom-browser')) return {
          active: 'external', useRealProfile: false, customBrowser: { executablePath: customExecutable },
        };
        return (ctx.case.startsWith('my-browser') || ['browser-updating', 'browser-selection'].includes(ctx.case))
          ? { active: 'user-browser', useRealProfile: true }
          : { active: 'external', useRealProfile: false };
      },
      getHealth: async () => ({
        active: (ctx.case.startsWith('my-browser') || ['browser-updating', 'browser-selection'].includes(ctx.case)) ? 'user-browser' : 'external',
        status: ctx.case.startsWith('browser-') || ['my-browser-disconnected', 'my-browser-probe-failed', 'my-browser-no-chrome'].includes(ctx.case) ? 'error' : 'ready',
        ...(ctx.case === 'my-browser-disconnected' ? { reason: 'extension-disconnected' } : {}),
        ...(ctx.case === 'my-browser-no-chrome' ? { reason: 'browser-missing' } : {}),
        ...(ctx.case === 'my-browser-probe-failed' ? { reason: 'status-failed' } : {}),
        ...(ctx.case === 'browser-updating' ? { reason: 'plugin-updating' } : {}),
        ...(ctx.case === 'browser-selection' ? { reason: 'plugin-selection-required' } : {}),
        canRecover: false,
      }),
    },
  }),
  render: (ctx) => (
    <div className="p-4">
      <ComputerUseSection workingDir={ctx.case === 'local-default' ? undefined : '/project'} />
    </div>
  ),
});
