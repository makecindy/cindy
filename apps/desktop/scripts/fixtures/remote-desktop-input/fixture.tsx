import '../../../src/renderer/features/remote-desktop/viewerWindow.css';
import { RemoteDesktopViewerWindow } from '../../../src/renderer/features/remote-desktop/RemoteDesktopViewerWindow';
import { mountPage } from '../../ui-page/harness';

const windowsHost = (scenario: string) => scenario.startsWith('file-') || scenario.startsWith('privacy-');
const noop = async () => {};
const subscription = () => () => {};
void mountPage({
  host: (ctx) => ({
    remoteDesktopViewer: {
      state: async () => ({
        generation: 1,
        active: true,
        target: { deviceId: 'fixture', name: windowsHost(ctx.case) ? 'Windows PC' :
          ['saved-unlock', 'multi-display', 'floating'].includes(ctx.case) ? 'Mac' : 'Linux computer' },
      }),
      onActive: subscription,
      onLocale: subscription,
      onCloseRequested: subscription,
      onHidden: subscription,
      onChannelRequest: undefined,
      preferences: async () => windowsHost(ctx.case) ? { privacyScreen: ctx.case === 'privacy-active' } : {},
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
      floating: noop,
      resize: noop,
      request: async (_generation: number, request: { op: string }) => {
        if (ctx.case === 'multi-display' || ctx.case === 'floating' || windowsHost(ctx.case)) {
          const privacy = ctx.case.startsWith('privacy-');
          const displays = windowsHost(ctx.case) ? [{ id: 'one', name: 'Display', width: 1920, height: 1080 }] : [
            { id: 'one', name: 'Studio Display', width: 3008, height: 1692 },
            { id: 'two', name: 'MacBook Pro', width: 1736, height: 1133 },
          ];
          if (request.op === 'capabilities')
            return { version: 1, enabled: true, canControl: true, displays, ...(privacy
              ? { platform: 'win32', privacyScreen: true, autoControl: true, privacyScreenOnStart: ctx.case === 'privacy-active' }
              : windowsHost(ctx.case)
              ? { platform: 'win32', desktopFiles: true, desktopFileStream: true }
              : { platform: 'darwin', windowDisplay: true }) };
          if (request.op === 'start') return {
            lease: 'fixture', display: displays[0], controlling: true,
            ...(ctx.case === 'privacy-active' && { privacyActive: true }),
          };
          if (request.op === 'heartbeat' || request.op === 'control') return { controlling: true };
          if (request.op === 'offer') throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
          if (request.op === 'frame') {
            const frame = document.createElement('canvas');
            frame.width = 320;
            frame.height = 180;
            if (ctx.case === 'floating') {
              const drawing = frame.getContext('2d')!;
              const style = getComputedStyle(document.documentElement);
              drawing.fillStyle = style.getPropertyValue('--surface-hover');
              drawing.fillRect(0, 0, 320, 180);
              drawing.fillStyle = style.getPropertyValue('--surface');
              drawing.fillRect(38, 22, 244, 136);
              drawing.fillStyle = style.getPropertyValue('--text-primary');
              drawing.font = 'bold 13px system-ui';
              drawing.fillText('Cindy', 55, 48);
              drawing.fillStyle = style.getPropertyValue('--border-default');
              for (const [i, width] of [152, 195, 117, 164].entries()) drawing.fillRect(55, 64 + i * 12, width, 5);
              drawing.fillStyle = style.getPropertyValue('--status-success');
              drawing.fillRect(55, 130, 126, 4);
            }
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
