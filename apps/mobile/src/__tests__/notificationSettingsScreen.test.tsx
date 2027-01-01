// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appStateListeners: new Set<(state: string) => void>(),
  getPermissions: vi.fn<() => Promise<{ status: string; granted?: boolean; canAskAgain?: boolean }>>(),
  readPushEnabled: vi.fn<() => Promise<boolean>>(),
  readPushPreviewEnabled: vi.fn<() => Promise<boolean>>(),
  writePushEnabled: vi.fn<(enabled: boolean) => Promise<void>>(),
  writePushPreviewEnabled: vi.fn<(enabled: boolean) => Promise<void>>(),
  enablePushNotifications: vi.fn(),
  syncPushRegistration: vi.fn(async () => 'registered'),
  readChatBackgroundMode: vi.fn<() => Promise<'auto' | 'on' | 'off'>>(),
  writeChatBackgroundMode: vi.fn<(mode: 'auto' | 'on' | 'off') => Promise<void>>(),
  onSelectBackground: null as ((value: string) => void) | null,
}));

vi.mock('@/notifications/nativeNotifications', () => ({ default: { getPermissionsAsync: () => mocks.getPermissions() } }));

vi.mock('react-native', () => ({
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mocks.appStateListeners.add(listener);
      return {
        remove: () => {
          mocks.appStateListeners.delete(listener);
        },
      };
    },
  },
  Linking: { openSettings: vi.fn(async () => undefined) },
  Platform: { OS: 'android' },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('@/device-link/remoteStatus', () => ({
  formatRemoteError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ apiFetch: vi.fn() }),
}));

vi.mock('@/device-link/selfHostedRelay', () => ({
  useSelfHostedRelay: () => null,
}));

vi.mock('@/notifications/chatBackground', () => ({
  CHAT_BACKGROUND_MODES: ['auto', 'on', 'off'] as const,
  isChatBackgroundSupported: () => true,
  readChatBackgroundMode: () => mocks.readChatBackgroundMode(),
  writeChatBackgroundMode: (mode: 'auto' | 'on' | 'off') => mocks.writeChatBackgroundMode(mode),
}));

vi.mock('@/notifications/pushNotifications', () => ({
  enablePushNotifications: (...args: unknown[]) => mocks.enablePushNotifications(...args),
  isPushSupported: () => true,
  readPushEnabled: () => mocks.readPushEnabled(),
  readPushPreviewEnabled: () => mocks.readPushPreviewEnabled(),
  syncPushRegistration: () => mocks.syncPushRegistration(),
  writePushEnabled: (enabled: boolean) => mocks.writePushEnabled(enabled),
  writePushPreviewEnabled: (enabled: boolean) => mocks.writePushPreviewEnabled(enabled),
}));

vi.mock('@/platform/AdaptiveWindowContext', () => ({
  usePaneViewport: () => ({ width: 390, height: 844 }),
}));

vi.mock('@/settings/SettingsSubpage', () => ({
  SettingsSubpage: ({ children, overlays }: { children?: ReactNode; overlays?: ReactNode }) => (
    <div>
      {children}
      {overlays}
    </div>
  ),
}));

vi.mock('@/session/contextSheetModel', () => ({
  computeContextSheetSnapHeights: () => ({ half: 400, full: 700 }),
}));

vi.mock('@/session/SheetModal', () => ({
  SheetModal: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/session/SheetSurface', () => ({
  SheetSurface: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/session/MobileChoicePickerList', () => ({
  MobileChoicePickerList: ({
    activeId,
    onSelect,
  }: {
    activeId: string;
    onSelect: (value: string) => void;
  }) => {
    mocks.onSelectBackground = onSelect;
    return <output data-testid="background.active">{activeId}</output>;
  },
}));

vi.mock('@/session/SettingsGroupRows', () => ({
  SettingsGroup: ({ children, messages }: { children?: ReactNode; messages?: Array<{ text: string } | null> }) => <div>{children}{messages?.map((message, i) => message && <span key={i}>{message.text}</span>)}</div>,
  SettingsSwitchRow: ({
    accessibilityLabel,
    value,
    onValueChange,
    disabled,
  }: {
    accessibilityLabel?: string;
    value: boolean;
    onValueChange: (next: boolean) => void;
    disabled?: boolean;
  }) => (
    <button
      data-testid={accessibilityLabel}
      data-value={String(value)}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    />
  ),
  ChoicePickerRow: ({
    value,
    onPress,
    testID,
  }: {
    value: string;
    onPress: () => void;
    testID?: string;
  }) => (
    <button data-testid={testID} data-value={value} onClick={onPress} />
  ),
}));

vi.mock('@/widgets/agentActivityPush', () => ({
  agentActivityNative: null,
}));

vi.mock('@/widgets/liveActivityPreference', () => ({
  saveLiveActivityPreference: vi.fn(),
  useLiveActivityPreference: () => ({ enabled: false, ready: true }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import NotificationSettingsScreen from '../../app/settings/notifications';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('NotificationSettingsScreen stale-read protection', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.appStateListeners.clear();
    mocks.getPermissions.mockReset().mockResolvedValue({ status: 'granted' });
    mocks.onSelectBackground = null;
    mocks.readPushEnabled.mockResolvedValue(true);
    mocks.readPushPreviewEnabled.mockResolvedValue(true);
    mocks.writePushEnabled.mockResolvedValue(undefined);
    mocks.writePushPreviewEnabled.mockResolvedValue(undefined);
    mocks.readChatBackgroundMode.mockResolvedValue('auto');
    mocks.writeChatBackgroundMode.mockResolvedValue(undefined);
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  const permissionHint = () => container.textContent?.includes('settings.notifications.permissionDenied') ?? false;
  const foreground = async () => act(async () => { for (const listener of mocks.appStateListeners) listener('active'); });
  const pushButton = () => container.querySelector<HTMLButtonElement>('[data-testid="settings.notifications.taskDone"]')!;

  it.each([
    ['denied', true, true], ['denied', false, false], ['granted', true, false], ['undetermined', true, false],
  ])('reflects %s permission with preference %s', async (status, enabled, expected) => {
    mocks.readPushEnabled.mockResolvedValue(enabled);
    mocks.getPermissions.mockResolvedValue({ status, granted: true, canAskAgain: true });
    await act(async () => root.render(<NotificationSettingsScreen />));
    expect(permissionHint()).toBe(expected);
    expect(pushButton().dataset.value).toBe(String(enabled));
  });

  it('preserves the last permission result when refresh fails', async () => {
    mocks.getPermissions.mockResolvedValueOnce({ status: 'denied' }).mockRejectedValueOnce(new Error('read failed'));
    await act(async () => root.render(<NotificationSettingsScreen />));
    expect(permissionHint()).toBe(true);
    await foreground();
    expect(permissionHint()).toBe(true);
  });

  it('keeps an enable rejection until a later granted result', async () => {
    mocks.readPushEnabled.mockResolvedValue(false);
    mocks.getPermissions.mockResolvedValue({ status: 'denied' });
    mocks.enablePushNotifications.mockResolvedValueOnce('permission-denied');
    await act(async () => root.render(<NotificationSettingsScreen />));
    await act(async () => pushButton().click());
    expect(permissionHint()).toBe(true);
    mocks.getPermissions.mockResolvedValue({ status: 'undetermined' });
    await foreground();
    expect(permissionHint()).toBe(true);
    mocks.getPermissions.mockResolvedValue({ status: 'granted' });
    await foreground();
    expect(permissionHint()).toBe(false);
    expect(pushButton().dataset.value).toBe('false');
  });

  it('ignores a slower permission read after a newer foreground result', async () => {
    const slow = deferred<{ status: string }>();
    mocks.getPermissions.mockReturnValueOnce(slow.promise).mockResolvedValue({ status: 'denied' });
    await act(async () => root.render(<NotificationSettingsScreen />));
    await foreground();
    expect(permissionHint()).toBe(true);
    await act(async () => slow.resolve({ status: 'granted' }));
    expect(permissionHint()).toBe(true);
  });

  it.each(['pending', 'already denied'])( 'invalidates the %s read as soon as enabling starts', async (initial) => {
    const slow = deferred<{ status: string }>();
    const registration = deferred<string>();
    mocks.readPushEnabled.mockResolvedValue(false);
    mocks.getPermissions.mockResolvedValue({ status: 'granted' });
    if (initial === 'pending') mocks.getPermissions.mockReturnValueOnce(slow.promise);
    else mocks.getPermissions.mockResolvedValueOnce({ status: 'denied' });
    mocks.enablePushNotifications.mockImplementationOnce(({ onEnabled }: { onEnabled: () => void }) => { onEnabled(); return registration.promise; });
    await act(async () => root.render(<NotificationSettingsScreen />));
    await act(async () => pushButton().click());
    if (initial === 'pending') await act(async () => slow.resolve({ status: 'denied' }));
    expect(pushButton().dataset.value).toBe('true');
    expect(permissionHint()).toBe(false);
    await act(async () => registration.resolve('registered'));
    expect(permissionHint()).toBe(false);
  });
  it('keeps the selected chat background mode when an earlier mount read resolves late', async () => {
    const slowRead = deferred<'auto' | 'on' | 'off'>();
    mocks.readChatBackgroundMode.mockReturnValueOnce(slowRead.promise);

    await act(async () => {
      root.render(<NotificationSettingsScreen />);
    });
    await act(async () => {
      mocks.onSelectBackground?.('on');
    });
    expect(container.querySelector('[data-testid="background.active"]')?.textContent).toBe('on');

    await act(async () => {
      slowRead.resolve('auto');
    });
    expect(container.querySelector('[data-testid="background.active"]')?.textContent).toBe('on');
  });

  it('keeps the selected chat background mode when a foreground refresh read resolves after a newer choice', async () => {
    await act(async () => {
      root.render(<NotificationSettingsScreen />);
    });

    const slowForegroundRead = deferred<'auto' | 'on' | 'off'>();
    mocks.readChatBackgroundMode.mockReturnValueOnce(slowForegroundRead.promise);
    await act(async () => {
      for (const listener of mocks.appStateListeners) listener('active');
    });

    await act(async () => {
      mocks.onSelectBackground?.('off');
    });
    expect(container.querySelector('[data-testid="background.active"]')?.textContent).toBe('off');

    await act(async () => {
      slowForegroundRead.resolve('auto');
    });
    expect(container.querySelector('[data-testid="background.active"]')?.textContent).toBe('off');
  });

  it('keeps the toggled preview preference when an earlier mount read resolves late', async () => {
    const slowPreviewRead = deferred<boolean>();
    mocks.readPushPreviewEnabled.mockReturnValueOnce(slowPreviewRead.promise);

    await act(async () => {
      root.render(<NotificationSettingsScreen />);
    });

    const previewButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings.notifications.preview"]',
    )!;
    expect(previewButton.dataset.value).toBe('true');

    await act(async () => {
      previewButton.click();
    });
    expect(previewButton.dataset.value).toBe('false');

    await act(async () => {
      slowPreviewRead.resolve(true);
    });
    expect(previewButton.dataset.value).toBe('false');
  });

  it('still applies the initial saved preview preference when an early preview write fails', async () => {
    const slowPreviewRead = deferred<boolean>();
    mocks.readPushPreviewEnabled.mockReturnValueOnce(slowPreviewRead.promise);
    mocks.writePushPreviewEnabled.mockRejectedValueOnce(new Error('storage unavailable'));

    await act(async () => {
      root.render(<NotificationSettingsScreen />);
    });

    const previewButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings.notifications.preview"]',
    )!;
    expect(previewButton.dataset.value).toBe('true');

    await act(async () => {
      previewButton.click();
    });
    expect(previewButton.dataset.value).toBe('true');

    await act(async () => {
      slowPreviewRead.resolve(false);
    });
    expect(previewButton.dataset.value).toBe('false');
  });

  it('reconciles the displayed chat background mode when a newer write fails after an earlier write succeeded', async () => {
    await act(async () => {
      root.render(<NotificationSettingsScreen />);
    });

    const firstWrite = deferred<void>();
    let rejectSecond!: (error: Error) => void;
    const secondWrite = new Promise<void>((_resolve, reject) => {
      rejectSecond = reject;
    });
    mocks.writeChatBackgroundMode
      .mockReturnValueOnce(firstWrite.promise)
      .mockReturnValueOnce(secondWrite);
    mocks.readChatBackgroundMode.mockResolvedValue('on');

    await act(async () => {
      mocks.onSelectBackground?.('on');
    });
    await act(async () => {
      mocks.onSelectBackground?.('off');
    });
    await act(async () => {
      firstWrite.resolve();
      rejectSecond(new Error('storage write failed'));
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="background.active"]')?.textContent).toBe('on');
    });
  });

  it('logs a failed background write even when superseded by a newer choice or after unmount', async () => {
    const events: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => {
      events.push({ level, scope, args });
    });
    try {
      await act(async () => {
        root.render(<NotificationSettingsScreen />);
      });

      let rejectFirst!: (error: Error) => void;
      const firstWrite = new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });
      mocks.writeChatBackgroundMode
        .mockReturnValueOnce(firstWrite)
        .mockResolvedValueOnce(undefined);

      await act(async () => {
        mocks.onSelectBackground?.('on');
      });
      await act(async () => {
        mocks.onSelectBackground?.('off');
      });
      const err = new Error('superseded write failed');
      await act(async () => {
        rejectFirst(err);
      });

      expect(events).toContainEqual({
        level: 'warn',
        scope: 'lifecycle',
        args: ['chat background write failed', err],
      });
      expect(container.querySelector('[data-testid="background.active"]')?.textContent).toBe('off');
    } finally {
      setMobileDebugSink(undefined);
    }
  });

  it('still applies the initial saved push state when an early enable attempt fails before writing', async () => {
    const slowPushRead = deferred<boolean>();
    mocks.readPushEnabled.mockReturnValueOnce(slowPushRead.promise);
    mocks.enablePushNotifications.mockRejectedValueOnce(new Error('registration unavailable'));

    await act(async () => {
      root.render(<NotificationSettingsScreen />);
    });

    const pushButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings.notifications.taskDone"]',
    )!;
    expect(pushButton.dataset.value).toBe('false');

    await act(async () => {
      pushButton.click();
    });
    expect(pushButton.dataset.value).toBe('false');

    await act(async () => {
      slowPushRead.resolve(true);
    });
    expect(pushButton.dataset.value).toBe('true');
  });
});
