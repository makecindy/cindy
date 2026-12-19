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
        target: { deviceId: 'fixture', name: ctx.case.startsWith('file-') ? 'Windows PC' :
          ['saved-unlock', 'multi-display'].includes(ctx.case) ? 'Mac' : 'Linux computer' },
      }),
      onActive: subscription,
      onLocale: subscription,
      onCloseRequested: subscription,
      onHidden: subscription,
      onChannelRequest: undefined,
      preferences: async () => ctx.case.startsWith('file-') ? { privacyScreen: false } : {},
      safety: ctx.case.startsWith('file-') ? async () => ({
        privacyActive: false, notice: null, clipboardProgress: null,
        ...(ctx.case === 'file-progress' ? { fileProgress: 0.45 } : { filePaused: 0.45 }),
      }) : undefined,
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
        if (ctx.case === 'multi-display' || ctx.case.startsWith('file-')) {
          const transfer = ctx.case.startsWith('file-');
          const displays = transfer ? [{ id: 'one', name: 'Display', width: 1920, height: 1080 }] : [
            { id: 'one', name: 'Studio Display', width: 3008, height: 1692 },
            { id: 'two', name: 'MacBook Pro', width: 1736, height: 1133 },
          ];
          if (request.op === 'capabilities')
            return { version: 1, enabled: true, canControl: true, displays, ...(transfer
              ? { platform: 'win32', desktopFiles: true, desktopFileStream: true }
              : { platform: 'darwin', windowDisplay: true }) };
          if (request.op === 'start') return { lease: 'fixture', display: displays[0], controlling: true };
          if (request.op === 'heartbeat' || request.op === 'control') return { controlling: true };
          if (request.op === 'offer') throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
          if (request.op === 'frame') {
            const frame = document.createElement('canvas');
            frame.width = 320;
            frame.height = 180;
            return { jpeg: frame.toDataURL('image/jpeg').split(',')[1] };
          }
        }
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
