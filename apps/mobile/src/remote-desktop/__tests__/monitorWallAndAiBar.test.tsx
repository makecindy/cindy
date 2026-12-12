// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_THUMBNAIL_CHANNEL, type DeviceView } from '@cindy/device-link';
import type { DeviceListItem } from '@cindy/maker-shared/device-list';

const fixture = vi.hoisted(() => {
  const appStateListeners = new Set<(state: string) => void>();
  return {
    appState: 'active',
    appStateListeners,
    auth: {
      isAuthenticated: true,
      user: { id: 'user-a' },
      accountGeneration: 1,
    },
    link: {
      status: 'online',
      connectionEpoch: 1,
      invoke: vi.fn(),
    },
    emitAppState(next: string) {
      fixture.appState = next;
      for (const listener of appStateListeners) listener(next);
    },
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-native', () => {
  const el =
    (tag: string) =>
    ({ children, testID, onPress, disabled, source }: any) =>
      createElement(
        tag,
        {
          'data-testid': testID,
          onClick: disabled ? undefined : onPress,
          disabled,
          ...(source?.uri ? { 'data-uri': source.uri } : {}),
        },
        children,
      );
  return {
    ActivityIndicator: el('span'),
    AppState: {
      get currentState() {
        return fixture.appState;
      },
      addEventListener: (_event: string, listener: (state: string) => void) => {
        fixture.appStateListeners.add(listener);
        return {
          remove: () => fixture.appStateListeners.delete(listener),
        };
      },
    },
    Image: el('img'),
    Pressable: el('button'),
    RefreshControl: () => null,
    ScrollView: el('div'),
    StyleSheet: {
      create: (styles: Record<string, unknown>) => styles,
      hairlineWidth: 1,
    },
    View: el('div'),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => fixture.auth,
}));

vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => fixture.link,
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: any) => createElement('span', { 'data-testid': testID }, children),
}));

vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowEmptyState: ({ title }: any) => createElement('div', { 'data-testid': 'empty' }, title),
}));

vi.mock('@/components/mobileInteractionStyles', () => ({
  mobileInteractionStyles: { pressed: {} },
}));

vi.mock('@/theme', () => ({
  fontWeight: { regular: '400', medium: '500' },
  iconSize: { sm: 14, md: 16, action: 20 },
  iconStroke: { regular: 1.75 },
  lineHeight: { caption: 16, bodySmall: 18 },
  radius: { micro: 4, control: 8, container: 12, pill: 9999 },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 },
  typeScale: { caption: 11, footnote: 12, bodySmall: 14 },
  useTheme: () => ({
    colors: {
      surface: '#fff',
      surfaceElevated: '#f5f5f5',
      border: '#ddd',
      textPrimary: '#111',
      textSecondary: '#666',
      textTertiary: '#999',
      cta: '#0F0F0F',
      ctaText: '#FFFFFF',
      statusAwaiting: '#19D2C1',
    },
  }),
  useThemedStyles: (make: (c: any) => any) =>
    make({
      surface: '#fff',
      surfaceElevated: '#f5f5f5',
      border: '#ddd',
      textPrimary: '#111',
      textSecondary: '#666',
      textTertiary: '#999',
      cta: '#0F0F0F',
      ctaText: '#FFFFFF',
      statusAwaiting: '#19D2C1',
    }),
}));

vi.mock('lucide-react-native', () => {
  const icon = (name: string) => () => createElement('span', { 'data-icon': name });
  return {
    ArrowUpCircle: icon('ArrowUpCircle'),
    Bell: icon('Bell'),
    Camera: icon('Camera'),
    CheckCircle2: icon('CheckCircle2'),
    EyeOff: icon('EyeOff'),
    Lock: icon('Lock'),
    Monitor: icon('Monitor'),
    MonitorOff: icon('MonitorOff'),
    ShieldAlert: icon('ShieldAlert'),
  };
});

import {
  clearRemoteDesktopHandBackInbox,
  drainComposerAnnotationSubmissions,
  drainRemoteDesktopHandBack,
} from '@/session/composerAttachmentInbox';
import { MobileMonitorWall } from '../MobileMonitorWall';
import { RemoteDesktopAiActionBar } from '../RemoteDesktopAiActionBar';

const SMALL_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

function row(deviceId: string, name: string, online = true): DeviceListItem<DeviceView> {
  return {
    device: {
      deviceId,
      name,
      platform: 'darwin',
      appVersion: '1.0.0',
      online,
      busy: false,
      remoteControlEnabled: true,
      isSelf: false,
      lastSeenAt: 1700000000000,
    },
    canOpen: online,
    state: online ? 'ready' : 'offline',
    statusDetail: '',
    statusLabel: online ? 'Online' : 'Offline',
  } as unknown as DeviceListItem<DeviceView>;
}

describe('MobileMonitorWall & RemoteDesktopAiActionBar', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    fixture.appState = 'active';
    fixture.auth = { isAuthenticated: true, user: { id: 'user-a' }, accountGeneration: 1 };
    fixture.link = { status: 'online', connectionEpoch: 1, invoke: vi.fn() };
    clearRemoteDesktopHandBackInbox();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('polls online desktops on foreground, wipes snapshots on AppState background, and opens desktop on tap', async () => {
    fixture.link.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      expect(channel).toBe(REMOTE_DESKTOP_THUMBNAIL_CHANNEL);
      if (deviceId === 'mac-1') {
        return {
          version: 1,
          status: 'ok',
          format: 'jpeg',
          dataBase64: SMALL_JPEG_B64,
          width: 640,
          height: 360,
          capturedAt: '2026-12-03T10:00:00.000Z',
          attention: { pendingHandoffCount: 1 },
        };
      }
      throw Object.assign(new Error('CHANNEL_NOT_ALLOWED'), { code: 'CHANNEL_NOT_ALLOWED' });
    });

    const onOpenDesktop = vi.fn();
    const rows = [row('mac-1', 'Studio Mac'), row('mac-legacy', 'Old Mac')];

    await act(async () => {
      root.render(
        createElement(MobileMonitorWall, {
          rows,
          active: true,
          onOpenDesktop,
        }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const img = host.querySelector('[data-testid="monitorWall.image.mac-1"]');
    expect(img?.getAttribute('data-uri')).toBe(`data:image/jpeg;base64,${SMALL_JPEG_B64}`);
    expect(host.querySelector('[data-testid="monitorWall.attention.mac-1"]')).not.toBeNull();
    expect(
      host.querySelector('[data-testid="monitorWall.card.mac-legacy"]')?.textContent,
    ).toContain('remoteDesktop.monitorWall.status.upgradeRequired');

    const card = host.querySelector<HTMLButtonElement>('[data-testid="monitorWall.card.mac-1"]')!;
    await act(async () => {
      card.click();
    });
    expect(onOpenDesktop).toHaveBeenCalledWith('mac-1', 'Studio Mac');

    const callsBeforeBg = fixture.link.invoke.mock.calls.length;
    await act(async () => {
      fixture.emitAppState('background');
    });
    expect(host.querySelector('[data-testid="monitorWall.image.mac-1"]')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(fixture.link.invoke.mock.calls.length).toBe(callsBeforeBg);
  });

  it('blocks frame capture during sensitive input-handoff and queues frame/hand-back cleanly otherwise', async () => {
    const invoke = vi.fn(async () => ({
      version: 1,
      status: 'ok',
      format: 'jpeg',
      dataBase64: SMALL_JPEG_B64,
      width: 640,
      height: 360,
      capturedAt: '2026-12-03T10:00:00.000Z',
    }));
    const onReturnToTask = vi.fn();
    const onNotice = vi.fn();

    await act(async () => {
      root.render(
        createElement(RemoteDesktopAiActionBar, {
          deviceId: 'mac-1',
          sessionId: 'sess-1',
          accountKey: 'user-a:1',
          ready: true,
          sensitiveHandoffActive: true,
          invoke,
          onReturnToTask,
          onNotice,
        }),
      );
    });
    const disabledSend = host.querySelector<HTMLButtonElement>('[data-testid="remoteDesktop.aiSendFrame"]')!;
    expect(disabledSend.disabled).toBe(true);
    await act(async () => {
      disabledSend.click();
    });
    expect(invoke).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        createElement(RemoteDesktopAiActionBar, {
          deviceId: 'mac-1',
          sessionId: 'sess-1',
          accountKey: 'user-a:1',
          ready: true,
          displayId: 'display-2',
          sensitiveHandoffActive: false,
          invoke,
          onReturnToTask,
          onNotice,
        }),
      );
    });
    const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="remoteDesktop.aiSendFrame"]')!;
    await act(async () => {
      sendBtn.click();
    });
    expect(invoke).toHaveBeenCalledWith('mac-1', REMOTE_DESKTOP_THUMBNAIL_CHANNEL, [
      { version: 1, maxWidth: 640, format: 'jpeg', displayId: 'display-2' },
    ]);
    expect(onReturnToTask).toHaveBeenCalledTimes(1);
    expect(drainComposerAnnotationSubmissions('sess-1', 'user-b:2')).toEqual([]);

    await act(async () => {
      sendBtn.click();
    });
    const submissions = drainComposerAnnotationSubmissions('sess-1', 'user-a:1');
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.displayUri).toBe(`data:image/jpeg;base64,${SMALL_JPEG_B64}`);
    expect(submissions[0]?.accountKey).toBe('user-a:1');

    invoke.mockClear();
    onReturnToTask.mockClear();
    await act(async () => {
      root.render(
        createElement(RemoteDesktopAiActionBar, {
          deviceId: 'mac-1',
          sessionId: 'sess-1',
          accountKey: 'user-a:1',
          ready: true,
          frameCaptureSupported: false,
          sensitiveHandoffActive: false,
          invoke,
          onReturnToTask,
          onNotice,
        }),
      );
    });
    expect(host.querySelector('[data-testid="remoteDesktop.aiSendFrame"]')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remoteDesktop.aiHandBack"]')!.click();
    });
    expect(onReturnToTask).toHaveBeenCalledTimes(1);
    drainRemoteDesktopHandBack('sess-1', 'user-a:1');

    let resolveLate!: (value: unknown) => void;
    const slowInvoke = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    );
    onReturnToTask.mockClear();
    await act(async () => {
      root.render(
        createElement(RemoteDesktopAiActionBar, {
          deviceId: 'mac-1',
          sessionId: 'sess-1',
          accountKey: 'user-a:1',
          ready: true,
          displayId: 'display-2',
          sensitiveHandoffActive: false,
          invoke: slowInvoke,
          onReturnToTask,
          onNotice,
        }),
      );
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remoteDesktop.aiSendFrame"]')!.click();
    });
    await act(async () => {
      root.render(
        createElement(RemoteDesktopAiActionBar, {
          deviceId: 'mac-1',
          sessionId: 'sess-1',
          accountKey: 'user-b:2',
          ready: true,
          displayId: 'display-2',
          sensitiveHandoffActive: false,
          invoke: slowInvoke,
          onReturnToTask,
          onNotice,
        }),
      );
    });
    await act(async () => {
      resolveLate({
        version: 1,
        status: 'ok',
        format: 'jpeg',
        dataBase64: SMALL_JPEG_B64,
        width: 640,
        height: 360,
        capturedAt: '2026-12-03T10:00:00.000Z',
      });
      await Promise.resolve();
    });
    expect(onReturnToTask).not.toHaveBeenCalled();
    expect(drainComposerAnnotationSubmissions('sess-1', 'user-a:1')).toEqual([]);
    expect(drainComposerAnnotationSubmissions('sess-1', 'user-b:2')).toEqual([]);

    const handBackBtn = host.querySelector<HTMLButtonElement>('[data-testid="remoteDesktop.aiHandBack"]')!;
    await act(async () => {
      handBackBtn.click();
    });
    expect(onReturnToTask).toHaveBeenCalledTimes(1);
    expect(drainRemoteDesktopHandBack('sess-1', 'user-a:1')).toBeNull();
  });

  it('keeps MobileMonitorWall live in-flight concurrency <=4 across unmount and immediate remount', async () => {
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    fixture.link.invoke.mockImplementation(() => {
      active += 1;
      peak = Math.max(peak, active);
      return new Promise((resolve) => {
        resolvers.push(() => {
          active -= 1;
          resolve({
            version: 1,
            status: 'ok',
            format: 'jpeg',
            dataBase64: SMALL_JPEG_B64,
            width: 640,
            height: 360,
            capturedAt: '2026-12-03T10:00:00.000Z',
          });
        });
      });
    });

    const rows = [
      { device: { deviceId: 'm1', name: 'Mac 1', online: true, isSelf: false, platform: 'darwin' }, canOpen: true },
      { device: { deviceId: 'm2', name: 'Mac 2', online: true, isSelf: false, platform: 'darwin' }, canOpen: true },
      { device: { deviceId: 'm3', name: 'Mac 3', online: true, isSelf: false, platform: 'darwin' }, canOpen: true },
      { device: { deviceId: 'm4', name: 'Mac 4', online: true, isSelf: false, platform: 'darwin' }, canOpen: true },
    ] as any[];

    await act(async () => {
      root.render(createElement(MobileMonitorWall, { active: true, rows, onOpenDesktop: vi.fn() }));
    });
    expect(active).toBe(4);
    expect(peak).toBe(4);

    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      root.render(createElement(MobileMonitorWall, { active: true, rows, onOpenDesktop: vi.fn() }));
      for (let i = 0; i < 4; i++) await Promise.resolve();
    });
    expect(active).toBe(4);
    expect(peak).toBe(4);
    expect(fixture.link.invoke).toHaveBeenCalledTimes(4);

    while (resolvers.length > 0) {
      await act(async () => {
        resolvers.shift()!();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(active).toBeLessThanOrEqual(4);
    }
    expect(peak).toBe(4);
    expect(fixture.link.invoke).toHaveBeenCalledTimes(8);
    expect(host.querySelector('[data-testid="monitorWall.image.m1"]')).not.toBeNull();
  });
});
