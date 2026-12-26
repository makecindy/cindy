// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceView } from '@cindy/device-link';
import type { MobileUsageWidgetSnapshot as Snapshot } from '@cindy/maker-shared/device-link-contract';

const auth = vi.hoisted(() => ({
  isAuthenticated: true,
  accountGeneration: 1,
  user: { id: 'user-a', membershipKind: 'personal' },
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));

const native = vi.hoisted(() => ({
  readSnapshot: () => null,
  readPinnedDeviceIds: () => [],
  writeSnapshot: vi.fn(() => true),
  clearSnapshot: vi.fn(),
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => native }));

const deviceLink = vi.hoisted(() => ({
  invoke: vi.fn(),
  readDeviceList: vi.fn(async (): Promise<{ devices: DeviceView[]; accountDirectory: true }> => ({ devices: [], accountDirectory: true })),
  status: 'online' as 'online' | 'offline',
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => deviceLink }));

vi.mock('@/recap/RecapTicket', () => ({ RecapTicket: () => null }));
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: vi.fn(), canGoBack: () => true, replace: vi.fn() }),
  useIsFocused: () => true,
  Stack: { Toolbar: Object.assign(({ children }: { children?: ReactNode }) => children, { Button: () => null }) },
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/platform/chrome', () => ({
  SimpleStackHeader: ({ title }: { title: string }) => <header>{title}</header>,
  simpleScrollInsetProps: {},
  simpleScrollScreenSafeAreaEdges: () => ['top', 'bottom'],
}));
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({ AnchoredPullDownMenu: () => null }));
vi.mock('@/platform/chrome/NativePullDownMenu', async () => {
  const { useState, cloneElement } = await import('react');
  return {
    usesNativePullDownMenu: () => true,
    NativePullDownMenu: ({ actions, testID, onAction, children }: {
      actions: { id: string; title: string; state: string }[];
      testID: string;
      onAction(id: string): void;
      children: React.ReactElement<{ testID: string; onPress(): void }>;
    }) => {
      const [open, setOpen] = useState(false);
      return <>
        {cloneElement(children, { testID, onPress: () => setOpen(!open) })}
        {open && actions.map(action => <button key={action.id} data-testid={`usage.scope.${action.id}`}
          aria-selected={action.state === 'on'} onClick={() => { setOpen(false); onAction(action.id); }}>
          {action.title}
        </button>)}
      </>;
    },
  };
});
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/widgets/UsageWidgetGuide', () => ({ UsageWidgetGuide: () => null }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowEmptyState: ({ title, copy, testID, children }: { title: string; copy: string; testID?: string; children?: ReactNode }) => (
    <div data-testid={testID}><strong>{title}</strong><p>{copy}</p>{children}</div>
  ),
  MainWindowActionButton: ({ action }: { action: { label: string; onPress?: () => void; testID?: string; disabled?: boolean; busy?: boolean } }) => (
    <button type="button" data-testid={action.testID} disabled={action.disabled || action.busy} onClick={action.onPress}>{action.label}</button>
  ),
  MainWindowOptionButton: ({
    label,
    selected,
    onPress,
    testID,
  }: {
    label: string;
    selected?: boolean;
    onPress?: () => void;
    testID?: string;
  }) => (
    <button
      type="button"
      data-testid={testID}
      aria-selected={selected ? 'true' : 'false'}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));
vi.mock('@/components/ErrorNotice', async () => {
  const { createElement } = await import('react');
  return {
    ErrorNotice: ({ message, actions, testID }: { message: string; actions?: ReactNode; testID?: string }) =>
      createElement('div', { role: 'alert', 'data-testid': testID }, createElement('span', {}, message), actions),
  };
});
vi.mock('@/session/MobileProviderMark', () => ({
  MobileProviderMark: ({ logoKind }: { logoKind?: string }) =>
    logoKind ? <u data-logo-kind={logoKind} /> : null,
}));
vi.mock('@/hooks/useReduceMotion', () => ({ getCachedReduceMotionEnabled: () => true }));
vi.mock('react-native-reanimated', () => ({
  default: { createAnimatedComponent: (component: unknown) => component },
  useSharedValue: (value: unknown) => ({ value }),
  useAnimatedProps: (props: () => unknown) => props(),
  withTiming: (value: unknown) => value,
  cancelAnimation: () => {},
  Easing: { linear: null },
}));
vi.mock('react-native-svg', () => ({
  default: ({ opacity, children }: { opacity?: number; children?: ReactNode }) => <i data-tube-opacity={opacity}>{children}</i>,
  G: ({ children }: { children?: ReactNode }) => children,
  Rect: ({ fill }: { fill?: string }) => <b data-liquid={fill} />,
  Path: () => null,
  Defs: () => null,
  ClipPath: () => null,
  LinearGradient: () => null,
  Stop: () => null,
}));
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null, ChevronLeft: () => null, ChevronDown: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
}));
const appStateMock = vi.hoisted(() => ({
  currentState: 'active' as 'active' | 'background' | 'inactive',
  listeners: new Set<(state: 'active' | 'background' | 'inactive') => void>(),
}));
vi.mock('react-native', () => ({
  AppState: {
    get currentState() { return appStateMock.currentState; },
    addEventListener: (_event: string, listener: (state: 'active' | 'background' | 'inactive') => void) => {
      appStateMock.listeners.add(listener);
      return { remove: () => { appStateMock.listeners.delete(listener); } };
    },
  },
  Platform: { OS: 'ios', Version: '18.0' },
  View: ({ children, testID, accessibilityLabel }: { children?: ReactNode; testID?: string; accessibilityLabel?: string }) => (
    <div data-testid={testID} aria-label={accessibilityLabel}>{children}</div>
  ),
  ScrollView: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  RefreshControl: () => null,
  Pressable: ({ children, onPress, testID }: { children?: ReactNode; onPress?: () => void; testID?: string }) => (
    <button type="button" data-testid={testID} onClick={onPress}>{children}</button>
  ),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: new Proxy({}, { get: (_, token) => String(token) }), mode: 'light' }),
  useThemedStyles: () => ({}),
}));

const { clearUsageWidgetState } = await import('@/widgets/usageWidgetSync');
const { default: UsageScreen } = await import('../../app/usage');

function device(patch: Partial<DeviceView> = {}): DeviceView {
  return {
    deviceId: 'mac', name: 'Mac Studio', platform: 'darwin', appVersion: '1', lastSeenAt: null,
    online: true, busy: false, remoteControlEnabled: true, isSelf: false, ...patch,
  };
}

function snapshot(): Snapshot {
  return {
    version: 1,
    generatedAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    locale: 'en',
    moneySymbol: '$',
    sources: [{
      kind: 'subscription', logo: null, monogram: 'C', id: 'anthropic', name: 'Claude Solo',
      value: '90', unit: '%', label: null, level: 'normal', fill: 0.9, reserve: false,
      emphasized: false, when: '', resetsAtMs: null,
    }],
    usage: {
      scope: 'all',
      days: ['2026-12-06'],
      daily: [{ money: [1, 0, 0], paid: 1, tokens: [10_000, 0, 0] }],
    },
    strings: { today: 'Today', updatedHours: 'Updated {{n}}h ago', updatedDays: 'Updated {{n}}d ago' },
  };
}

describe('UsageScreen refresh failure', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    auth.isAuthenticated = true;
    auth.accountGeneration = 1;
    auth.user = { id: 'user-a', membershipKind: 'personal' };
    deviceLink.status = 'online';
    deviceLink.invoke.mockReset();
    deviceLink.readDeviceList.mockReset();
    deviceLink.readDeviceList.mockResolvedValue({ devices: [device()], accountDirectory: true });
    clearUsageWidgetState();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    clearUsageWidgetState();
  });

  const settle = () => act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('shows a sync failure with retry when an online computer fails to read usage', async () => {
    deviceLink.invoke
      .mockRejectedValueOnce(new Error('usage unavailable'))
      .mockResolvedValueOnce({ ok: true, snapshot: snapshot() });
    act(() => { root.render(<UsageScreen />); });
    await settle();

    expect(deviceLink.invoke).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="usage.waiting"]')).toBeNull();
    expect(container.querySelector('[data-testid="usage.refreshError"]')?.textContent)
      .toContain('devices.list.syncFailed');
    const retry = [...container.querySelectorAll('button')]
      .find(button => button.textContent === 'devices.resources.retry');
    expect(retry).toBeTruthy();

    await act(async () => { retry!.click(); });
    await settle();

    expect(deviceLink.invoke).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Claude Solo');
    expect(container.textContent).not.toContain('devices.list.syncFailed');
  });
});
