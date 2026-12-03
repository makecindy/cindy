import '../../../src/renderer/features/remote-desktop/viewerWindow.css';
import { RemoteDesktopViewerWindow } from '../../../src/renderer/features/remote-desktop/RemoteDesktopViewerWindow';
import { mountPage } from '../../ui-page/harness';

const noop = async () => {};
const subscription = () => () => {};
void mountPage({
  host: (ctx) => ({
    remoteDesktopViewer: {
      state: async () => ({
        generation: 1,
        active: true,
        target: { deviceId: 'fixture', name: ctx.case === 'saved-unlock' ? 'Mac' : 'Linux computer' },
      }),
      onActive: subscription,
      onLocale: subscription,
      onCloseRequested: subscription,
      onHidden: subscription,
      onChannelRequest: undefined,
      preferences: async () => ({}),
      resolution: undefined,
      credential: ctx.case === 'saved-unlock' ? async () => ({
        available: true, autoUnlock: true, biometricAvailable: true, biometricVerification: true,
      }) : undefined,
      ice: async () => [],
      rendererReady: noop,
      presentationReady: noop,
      inputFocus: noop,
      close: noop,
      fullscreen: noop,
      resize: noop,
      request: async (_generation: number, request: { op: string }) => {
        if (ctx.case === 'permission' && request.op === 'capabilities')
          throw new Error('[PRECONDITION_FAILED] DESKTOP_ACCESSIBILITY_REQUIRED');
        if (request.op === 'capabilities')
          return {
            version: 1,
            enabled: true,
            canControl: ctx.case === 'saved-unlock',
            platform: ctx.case === 'saved-unlock' ? 'darwin' : 'linux',
            displays: [{ id: 'one', width: 800, height: 600 }],
          };
        // Hold the lease request so the switches are checked before any frame can arrive.
        if (ctx.case === 'saved-unlock' && request.op === 'start') return new Promise(() => {});
        if (request.op === 'start')
          return {
            lease: 'fixture',
            display: { id: 'one', width: 800, height: 600 },
            controlling: false,
          };
        return {};
      },
    },
  }),
  render: () => <RemoteDesktopViewerWindow />,
});
