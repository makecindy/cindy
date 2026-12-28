// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const { toDataURL } = vi.hoisted(() => ({
  toDataURL: vi.fn(async () => 'data:image/png;base64,mobile-download'),
}));
vi.mock('qrcode', () => ({ toDataURL }));

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('@/lib/toast', () => ({
  toast: { error: toastError, success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import {
  MobileDownloadDialog,
  resolveMobileRemotePresentation,
  resolveMobileDownloadUrl,
} from '@/components/sidebar/MobileDownloadDialog';

const source = readFileSync(
  resolve(__dirname, '..', 'components', 'sidebar', 'MobileDownloadDialog.tsx'),
  'utf8',
);
const globalStyles = readFileSync(resolve(__dirname, '..', 'styles', 'globals.css'), 'utf8');
const themeColors = readFileSync(resolve(__dirname, '..', 'themes', 'colors.ts'), 'utf8');

const openExternal = vi.fn(async () => ({ success: true }));
type DeviceLinkState = Awaited<ReturnType<ElectronAPI['deviceLink']['getState']>>;
const getState = vi.fn<() => Promise<DeviceLinkState>>(async () => ({
  remoteControlEnabled: true,
  keepAwake: false,
  linkStatus: 'online',
  connectionIssue: null,
  standby: false,
  controlledBy: [],
  revokedControllers: [],
  disabledControlDeviceIds: [],
  unresponsiveDeviceIds: [],
}));
const listDevices = vi.fn(async () => ({
  devices: [
    {
      deviceId: 'desktop-device-1',
      name: 'Studio Mac',
      platform: 'darwin',
      appVersion: '1.0.0',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: true,
    },
    {
      deviceId: 'mobile-device-1',
      name: 'My iPhone',
      platform: 'ios',
      appVersion: '1.0.0',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: false,
      controlEnabled: true,
      isSelf: false,
    },
  ],
}));
let presenceChangedHandler: (() => void) | undefined;
const onPresenceChanged = vi.fn((handler: () => void) => {
  presenceChangedHandler = handler;
  return vi.fn();
});
const onStatusChanged = vi.fn(() => vi.fn());
const onConnectionIssue = vi.fn(() => vi.fn());
const detachedTriggerRef = { current: null as HTMLButtonElement | null };

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  toDataURL.mockClear();
  toastError.mockClear();
  openExternal.mockClear();
  getState.mockClear();
  listDevices.mockClear();
  presenceChangedHandler = undefined;
  onPresenceChanged.mockClear();
  onStatusChanged.mockClear();
  onConnectionIssue.mockClear();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      clientEndpoints: { websiteUrl: 'https://cindy.cn' },
      openExternal,
      deviceLink: {
        getState,
        listDevices,
        onPresenceChanged,
        onStatusChanged,
        onConnectionIssue,
      },
    },
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  Object.defineProperty(window, 'requestAnimationFrame', {
    configurable: true,
    value: (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(window.performance.now()), 0),
  });
  Object.defineProperty(window, 'cancelAnimationFrame', {
    configurable: true,
    value: (frameId: number) => window.clearTimeout(frameId),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('resolveMobileDownloadUrl', () => {
  it('builds the download page from the regional website endpoint', () => {
    expect(resolveMobileDownloadUrl('https://cindy.cn')).toBe('https://cindy.cn/download/');
    expect(resolveMobileDownloadUrl('https://cindy.app')).toBe('https://cindy.app/download/');
  });

  it('maps the shipped endpoint hosts onto the canonical download pages', () => {
    const shipped = (configPath: string) =>
      JSON.parse(readFileSync(resolve(__dirname, configPath), 'utf8')).websiteUrl as string;

    expect(resolveMobileDownloadUrl(shipped('../../../../../config/endpoint.json'))).toBe(
      'https://cindy.cn/download/',
    );
    expect(resolveMobileDownloadUrl(shipped('../../../../../config/endpoint.global.json'))).toBe(
      'https://cindy.app/download/',
    );
  });

  it('accepts the loopback http endpoint used by the dev manifest', () => {
    expect(resolveMobileDownloadUrl('http://localhost:3000')).toBe(
      'http://localhost:3000/download/',
    );
    expect(resolveMobileDownloadUrl('http://127.0.0.1:5173')).toBe(
      'http://127.0.0.1:5173/download/',
    );
  });

  it.each(['', 'not-a-url', 'http://cindy.cn', 'https://user:pass@cindy.cn'])(
    'rejects an unsafe regional website endpoint: %s',
    (websiteUrl) => {
      expect(resolveMobileDownloadUrl(websiteUrl)).toBeNull();
    },
  );
});

describe('resolveMobileRemotePresentation', () => {
  const selfDevice = {
    deviceId: 'desktop-device-1',
    name: 'Studio Mac',
    platform: 'darwin',
    appVersion: null,
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: true,
  };

  it('keeps permission state separate from the mobile-linked layout', () => {
    expect(
      resolveMobileRemotePresentation({
        enabled: false,
        devices: [selfDevice],
      }),
    ).toMatchObject({
      layout: 'onboarding',
      remoteEnabled: false,
      linkedMobileCount: 0,
      otherDeviceCount: 0,
      selfDeviceName: 'Studio Mac',
    });
    expect(
      resolveMobileRemotePresentation({
        enabled: true,
        devices: [
          selfDevice,
          {
            ...selfDevice,
            deviceId: 'desktop-2',
            name: 'Other desktop',
            isSelf: false,
          },
        ],
      }),
    ).toMatchObject({
      layout: 'onboarding',
      remoteEnabled: true,
      linkedMobileCount: 0,
      otherDeviceCount: 1,
    });
    expect(
      resolveMobileRemotePresentation({
        enabled: true,
        devices: [
          selfDevice,
          {
            ...selfDevice,
            deviceId: 'mobile-1',
            name: 'My iPhone',
            platform: 'ios',
            isSelf: false,
          },
        ],
      }),
    ).toMatchObject({
      layout: 'linked',
      remoteEnabled: true,
      linkedMobileCount: 1,
      otherDeviceCount: 1,
      selfDeviceName: 'Studio Mac',
      linkedMobileName: 'My iPhone',
    });
  });

  it('orders the preview mobile-first and then by name, without relying on sort stability', () => {
    const other = (deviceId: string, name: string, platform: string) => ({
      ...selfDevice,
      deviceId,
      name,
      platform,
      isSelf: false,
    });

    expect(
      resolveMobileRemotePresentation({
        enabled: true,
        devices: [
          selfDevice,
          other('d-1', 'Zeta desktop', 'win32'),
          other('m-1', 'Zeta phone', 'ios'),
          other('d-2', 'Alpha desktop', 'linux'),
          other('m-2', 'Alpha phone', 'android'),
          other('m-3', 'Beta Harmony phone', 'harmonyos'),
        ],
      }).previewDevices.map((device) => device.deviceId),
    ).toEqual(['m-2', 'm-3', 'm-1']);
  });

  it('keeps an unavailable device list distinct from a confirmed empty list', () => {
    expect(
      resolveMobileRemotePresentation({
        enabled: true,
        devices: null,
      }),
    ).toMatchObject({
      layout: 'checking',
      remoteEnabled: true,
      selfDeviceName: null,
    });
  });
});

describe('MobileDownloadDialog', () => {
  it('warms the QR code and remote snapshot before the dialog opens', async () => {
    render(
      <MobileDownloadDialog
        open={false}
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );
    await waitFor(() => expect(toDataURL).toHaveBeenCalledTimes(1));
    const context = vi.mocked(HTMLCanvasElement.prototype.getContext);
    expect(context).toHaveBeenCalledWith('2d', { willReadFrequently: true });
    expect(toDataURL).toHaveBeenCalledWith(context.mock.contexts[0], 'https://cindy.cn/download/', {
      margin: 2,
      width: 234,
    });
    expect(getState).toHaveBeenCalledTimes(1);
  });

  it('generates the regional QR code and exposes an equivalent browser action', async () => {
    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );

    expect(await screen.findByAltText('sidebar.mobileDownload.qrAlt')).toBeTruthy();

    const openButton = screen.getByRole('button', {
      name: 'sidebar.mobileDownload.openPage',
    });
    await waitFor(() => expect(document.activeElement).toBe(openButton));
    fireEvent.click(openButton);
    expect(openExternal).toHaveBeenCalledWith('https://cindy.cn/download/');
  });

  it('reports a failed handoff to the system browser', async () => {
    openExternal.mockResolvedValueOnce({ success: false });
    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'sidebar.mobileDownload.openPage' }));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('sidebar.mobileDownload.openFailed'),
    );

    toastError.mockClear();
    openExternal.mockRejectedValueOnce(new Error('ipc down'));
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.mobileDownload.openPage' }));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('sidebar.mobileDownload.openFailed'),
    );
  });

  it.each(['canvas', 'encoder'])('retries QR generation on reopen after a %s failure', async (stage) => {
    window.electronAPI.clientEndpoints.websiteUrl = `https://qr-retry-${stage}.example.com`;
    if (stage === 'canvas') {
      vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementationOnce(() => {
        throw new Error('canvas busy');
      });
    } else {
      toDataURL.mockRejectedValueOnce(new Error('encoder busy'));
    }
    const props = {
      onOpenChange: vi.fn(),
      remoteAvailable: false,
      onOpenRemoteSettings: vi.fn(),
      onOpenDevices: vi.fn(),
      triggerRef: detachedTriggerRef,
    };
    const view = render(<MobileDownloadDialog open {...props} />);

    expect(await screen.findByText('sidebar.mobileDownload.error')).toBeTruthy();

    view.rerender(<MobileDownloadDialog open={false} {...props} />);
    view.rerender(<MobileDownloadDialog open {...props} />);

    expect(await screen.findByAltText('sidebar.mobileDownload.qrAlt')).toBeTruthy();
  });

  it('falls back to the download QR when the login code image cannot be generated', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    const authQrHandoffState = vi.fn(async () => ({ success: true as const, status: 'pending' as const }));
    Object.assign(window.electronAPI, {
      authQrHandoffCreate: vi.fn(async () => ({
        success: true as const,
        handoffId: 'handoff-render-fail',
        payload: 'https://cindy.cn/download/?cindy_login=render-fail',
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      })),
      authQrHandoffState,
      authQrHandoffDecide: vi.fn(async () => ({ success: true as const })),
    });
    toDataURL.mockImplementation(async (...args: unknown[]) => {
      if (String(args[0]).includes('cindy_login=')) throw new Error('canvas busy');
      return 'data:image/png;base64,mobile-download';
    });
    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );

    await waitFor(() =>
      expect(toDataURL).toHaveBeenCalledWith(
        'https://cindy.cn/download/?cindy_login=render-fail',
        expect.anything(),
      ),
    );
    const qr = await screen.findByAltText('sidebar.mobileDownload.qrAlt');
    expect(qr.getAttribute('src')).toBe('data:image/png;base64,mobile-download');
    expect(screen.queryByText('sidebar.mobileDownload.preparing')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(130_000);
    });
    expect(authQrHandoffState).not.toHaveBeenCalled();
    expect(screen.queryByText('sidebar.mobileDownload.qrExpired')).toBeNull();
    expect(screen.getByAltText('sidebar.mobileDownload.qrAlt').getAttribute('src')).toBe(
      'data:image/png;base64,mobile-download',
    );
    vi.useRealTimers();
    toDataURL.mockImplementation(async () => 'data:image/png;base64,mobile-download');
  });

  it('subscribes to Device Link pushes only while the dialog is open', async () => {
    const props = {
      onOpenChange: vi.fn(),
      remoteAvailable: true,
      onOpenRemoteSettings: vi.fn(),
      onOpenDevices: vi.fn(),
      triggerRef: detachedTriggerRef,
    };
    const view = render(<MobileDownloadDialog open={false} {...props} />);
    await waitFor(() => expect(getState).toHaveBeenCalledTimes(1));
    expect(onPresenceChanged).not.toHaveBeenCalled();

    view.rerender(<MobileDownloadDialog open {...props} />);
    expect(onPresenceChanged).toHaveBeenCalledTimes(1);
    expect(onStatusChanged).toHaveBeenCalledTimes(1);
    expect(onConnectionIssue).toHaveBeenCalledTimes(1);
  });

  it('re-reads the remote state every time the dialog reopens', async () => {
    const props = {
      onOpenChange: vi.fn(),
      remoteAvailable: true,
      onOpenRemoteSettings: vi.fn(),
      onOpenDevices: vi.fn(),
      triggerRef: detachedTriggerRef,
    };
    const view = render(<MobileDownloadDialog open={false} {...props} />);
    await waitFor(() => expect(getState).toHaveBeenCalledTimes(1));

    view.rerender(<MobileDownloadDialog open {...props} />);
    await waitFor(() => expect(getState).toHaveBeenCalledTimes(2));

    view.rerender(<MobileDownloadDialog open={false} {...props} />);
    view.rerender(<MobileDownloadDialog open {...props} />);
    await waitFor(() => expect(getState).toHaveBeenCalledTimes(3));
  });

  it('shows the compact QR, device preview, and separate settings actions when mobile is linked', async () => {
    const onOpenRemoteSettings = vi.fn();
    const onOpenDevices = vi.fn();
    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={onOpenRemoteSettings}
        onOpenDevices={onOpenDevices}
        triggerRef={detachedTriggerRef}
      />,
    );

    expect(await screen.findByText('sidebar.mobileDownload.myDevices')).toBeTruthy();
    expect(screen.getByText('My iPhone')).toBeTruthy();
    expect(screen.getByTitle('Studio Mac')).toBeTruthy();
    expect(screen.getByText('sidebar.mobileDownload.deviceName')).toBeTruthy();
    expect(screen.getByTestId('mobile-download-qr-card').dataset.compact).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /sidebar\.mobileDownload\.myDevices/ }));
    expect(onOpenDevices).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /sidebar\.mobileDownload\.allowControl/ }));
    expect(onOpenRemoteSettings).toHaveBeenCalledTimes(1);
  });

  it('keeps offering scan-to-login with the login code when a phone is already linked', async () => {
    Object.assign(window.electronAPI, {
      authQrHandoffCreate: vi.fn(async () => ({
        success: true as const,
        handoffId: 'handoff-linked',
        payload: 'https://cindy.cn/download/?cindy_login=linked',
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      })),
      authQrHandoffState: vi.fn(async () => ({ success: true as const, status: 'pending' as const })),
      authQrHandoffDecide: vi.fn(async () => ({ success: true as const })),
    });
    toDataURL.mockImplementation(async (...args: unknown[]) => {
      if (!String(args[0]).includes('cindy_login=')) return 'data:image/png;base64,mobile-download';
      await new Promise((resolve) => setTimeout(resolve, 50));
      return 'data:image/png;base64,login-code';
    });
    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );

    expect(await screen.findByText('sidebar.mobileDownload.scanAnotherToLogin', {}, { timeout: 5_000 })).toBeTruthy();
    expect(screen.getByText('sidebar.mobileDownload.scanToLogin')).toBeTruthy();
    expect(screen.queryByText('sidebar.mobileDownload.scanAnother')).toBeNull();
    expect(screen.getByTestId('mobile-download-qr-card').dataset.compact).toBe('true');
    await waitFor(
      () => expect(screen.getByAltText('sidebar.mobileDownload.qrAlt').getAttribute('src')).toBe('data:image/png;base64,login-code'),
      { timeout: 5_000 },
    );
    toDataURL.mockImplementation(async () => 'data:image/png;base64,mobile-download');
  });

  it('preserves the linked layout when a later device-list refresh fails', async () => {
    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('mobile-download-qr-card').dataset.compact).toBe('true'),
    );
    listDevices.mockRejectedValueOnce(new Error('temporary list failure'));
    await act(async () => {
      presenceChangedHandler?.();
    });
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('mobile-download-qr-card').dataset.compact).toBe('true');
    expect(screen.getByText('My iPhone')).toBeTruthy();
  });

  it('keeps the newest remote snapshot when event-driven refreshes resolve out of order', async () => {
    let resolveStaleState!: (state: Awaited<ReturnType<typeof getState>>) => void;
    const staleState = {
      remoteControlEnabled: false,
      keepAwake: false,
      linkStatus: 'connecting' as const,
      connectionIssue: null,
      standby: false,
      controlledBy: [],
      revokedControllers: [],
      disabledControlDeviceIds: [],
      unresponsiveDeviceIds: [],
    };
    getState
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleState = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ...staleState,
        remoteControlEnabled: true,
        linkStatus: 'online',
      });

    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );

    await waitFor(() => expect(presenceChangedHandler).toBeTypeOf('function'));
    await act(async () => {
      presenceChangedHandler?.();
    });
    expect(await screen.findByText('sidebar.mobileDownload.remoteAction.enabled')).toBeTruthy();

    await act(async () => {
      resolveStaleState(staleState);
    });
    await waitFor(() =>
      expect(screen.getByText('sidebar.mobileDownload.remoteAction.enabled')).toBeTruthy(),
    );
    expect(screen.queryByText('sidebar.mobileDownload.remoteAction.enable')).toBeNull();
  });

  it('keeps the settings path available when the remote state cannot be read', async () => {
    getState.mockRejectedValueOnce(new Error('state unavailable'));
    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );

    expect(await screen.findByText('sidebar.mobileDownload.remoteAction.unavailable')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /sidebar\.mobileDownload\.allowControl/ }),
    ).toBeTruthy();
  });

  it('drops the enabled dot once the remote state read fails', async () => {
    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );

    const readyDot = () =>
      screen
        .getByRole('button', { name: /sidebar\.mobileDownload\.allowControl/ })
        .querySelector('[class*="--remote-status-ready"]');

    expect(await screen.findByText('sidebar.mobileDownload.remoteAction.enabled')).toBeTruthy();
    expect(readyDot()).toBeTruthy();

    getState.mockRejectedValueOnce(new Error('state unavailable'));
    await waitFor(() => expect(presenceChangedHandler).toBeTypeOf('function'));
    await act(async () => {
      presenceChangedHandler?.();
    });

    expect(await screen.findByText('sidebar.mobileDownload.remoteAction.unavailable')).toBeTruthy();
    expect(readyDot()).toBeNull();
  });

  it('uses the official Cindy artwork and the shared dialog tokens', () => {
    expect(source).toContain('@/../../resources/icon.png?url');
    expect(source).toContain("t('sidebar.mobileDownload.title')");
    expect(source).toContain('<Smartphone');
    expect(source).toContain('<Monitor');
    expect(source).toContain("t('sidebar.mobileDownload.subtitle')");
    expect(source).toContain('modal-scrim');
    expect(source).toContain('modal-panel');
    expect(source).not.toMatch(/(?:linear|conic|radial)-gradient/);
    expect(source).not.toMatch(/#[0-9a-f]{3,8}|rgba?\(/i);
  });

  it('focuses a usable fallback when the download endpoint is invalid', async () => {
    window.electronAPI.clientEndpoints.websiteUrl = 'not-a-url';
    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );

    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: /sidebar\.mobileDownload\.allowControl/ }),
      ),
    );
  });

  it('returns focus to the sidebar trigger when the dialog closes', async () => {
    function FocusReturnHarness() {
      const [open, setOpen] = useState(true);
      const triggerRef = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={triggerRef} type="button">
            download trigger
          </button>
          <MobileDownloadDialog
            open={open}
            onOpenChange={setOpen}
            remoteAvailable
            onOpenRemoteSettings={vi.fn()}
            onOpenDevices={vi.fn()}
            triggerRef={triggerRef}
          />
        </>
      );
    }

    render(<FocusReturnHarness />);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'sidebar.mobileDownload.close',
      }),
    );

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'download trigger' })),
    );
  });

  it('keeps the QR card flat with no brand edge', () => {
    expect(source).not.toMatch(/perspective\(|scale3d\(|onPointerMove|requestAnimationFrame/);
    expect(source).not.toMatch(/mobile-download-qr-shadow/);
    expect(globalStyles).not.toMatch(/--mobile-download-qr-shadow/);
    expect(themeColors).not.toMatch(/mobile-download-qr-shadow/);
    expect(source).not.toMatch(/linear-gradient|conic-gradient|#[0-9a-fA-F]{3,8}\b/);

    expect(source).not.toMatch(/mobile-download-qr-edge/);
    expect(globalStyles).not.toMatch(
      /mobile-download-qr-edge|mobile-download-edge-turn|--mobile-download-edge-cycle/,
    );
    expect(source.match(/cindyIconUrl/g)).toHaveLength(2);

    const cardStart = globalStyles.indexOf('.mobile-download-qr-card {');
    const cardRule = globalStyles.slice(cardStart, globalStyles.indexOf('}', cardStart) + 1);
    expect(cardRule).not.toMatch(/box-shadow|animation:|transform:|border/);
    expect(cardRule).toMatch(
      /transition:\s*\n\s*width var\(--motion-base\) var\(--motion-ease-move\),/,
    );
    expect(cardRule).toMatch(/height var\(--motion-base\) var\(--motion-ease-move\);/);
  });

  it('renders the QR as the only image inside the card', async () => {
    render(
      <MobileDownloadDialog
        open
        onOpenChange={vi.fn()}
        remoteAvailable={false}
        onOpenRemoteSettings={vi.fn()}
        onOpenDevices={vi.fn()}
        triggerRef={detachedTriggerRef}
      />,
    );

    await screen.findByAltText('sidebar.mobileDownload.qrAlt');
    const card = screen.getByTestId('mobile-download-qr-card');
    expect(card.querySelector('.mobile-download-qr-edge')).toBeNull();
    const images = card.querySelectorAll('img');
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute('alt')).toBe('sidebar.mobileDownload.qrAlt');
  });

  it('skips listDevices when getState reports stopped and resets PERMISSION_DENIED suppression when reopened', async () => {
    getState.mockResolvedValueOnce({
      remoteControlEnabled: false,
      keepAwake: false,
      linkStatus: 'stopped',
      connectionIssue: null,
      standby: false,
      controlledBy: [],
      revokedControllers: [],
      disabledControlDeviceIds: [],
      unresponsiveDeviceIds: [],
    });
    const props = {
      onOpenChange: vi.fn(),
      remoteAvailable: true,
      onOpenRemoteSettings: vi.fn(),
      onOpenDevices: vi.fn(),
      triggerRef: detachedTriggerRef,
    };
    const view = render(<MobileDownloadDialog open {...props} />);
    await waitFor(() => expect(getState).toHaveBeenCalledTimes(1));
    expect(listDevices).not.toHaveBeenCalled();

    listDevices.mockRejectedValueOnce(new Error('[PERMISSION_DENIED] Device Link requires a Cindy account.'));
    await act(async () => {
      presenceChangedHandler?.();
    });
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(1));

    await act(async () => {
      presenceChangedHandler?.();
    });
    await waitFor(() => expect(getState).toHaveBeenCalledTimes(3));
    expect(listDevices).toHaveBeenCalledTimes(1);

    view.rerender(<MobileDownloadDialog open={false} {...props} />);
    view.rerender(<MobileDownloadDialog open {...props} />);
    await waitFor(() => expect(listDevices).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('My iPhone')).toBeTruthy();
  });
});
