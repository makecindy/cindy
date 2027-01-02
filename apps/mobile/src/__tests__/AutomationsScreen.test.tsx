// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSchedule, RemoteScheduleRun } from '@cindy/maker-shared/schedule-types';
import { AutomationFormSheet } from '@/scheduler/AutomationFormSheet';
import { flushAutomationsCache, installAutomationsCacheStorage } from '@/scheduler/automationsCacheStore';
import AutomationsScreen, { SYNCING_NOTICE_DELAY_MS } from '@/scheduler/AutomationsScreen';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';
import { clearAutomationsMemoryCache, MAX_RUNS_LIMIT } from '@/scheduler/useAutomationsData';
import {
  commitAgentCapabilities,
  getAgentCapabilitiesGeneration,
  resetAgentCapabilitiesCache,
} from '@/session/agentCapabilitiesCache';

const foreground = vi.hoisted(() => ({
  state: 'active',
  listeners: new Set<(state: string) => void>(),
}));
vi.mock('@/platform/appForegroundState', () => ({
  getEffectiveAppState: () => foreground.state,
  subscribeAppForegroundState: (listener: (state: string) => void) => {
    foreground.listeners.add(listener);
    return { remove: () => foreground.listeners.delete(listener) };
  },
}));

const h = vi.hoisted(() => ({
  push: vi.fn(),
  routerPush: vi.fn(),
  alert: vi.fn(),
  invoke: vi.fn(),
  openLink: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  focused: true,
  viewportWidth: 390,
  platform: 'ios',
  presenceVersion: 1,
  devicesLoading: false,
  devicesError: null as string | null,
  accountGeneration: 1,
  accountKey: 'u1',
  sheetsStayWhileClosing: false,
  devices: [] as Array<{
    deviceId: string;
    name: string;
    platform: string;
    remoteControlEnabled: boolean;
    isSelf?: boolean;
    online: boolean;
  }>,
  presence: new Map<string, boolean>(),
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  type Props = {
    children?: ReactNode;
    testID?: string;
    onPress?: () => void;
    disabled?: boolean;
    value?: string;
    onChangeText?: (v: string) => void;
    placeholder?: string;
    numberOfLines?: number;
    accessibilityState?: { checked?: boolean };
    autoCapitalize?: string;
    autoCorrect?: boolean;
  };
  const Box = ({ children, testID, onPress, disabled, numberOfLines, accessibilityState }: Props) =>
    createElement(
      'div',
      {
        'data-testid': testID,
        'data-disabled': disabled ? 'true' : undefined,
        'aria-checked': accessibilityState?.checked,
        'data-number-of-lines': numberOfLines !== undefined ? String(numberOfLines) : undefined,
        onClick: disabled ? undefined : () => onPress?.(),
      },
      children,
    );
  const FlatListMock = <T,>({
    data,
    keyExtractor,
    renderItem,
    ListHeaderComponent,
    ListEmptyComponent,
    ListFooterComponent,
    onEndReached,
    testID,
  }: {
    data?: T[];
    keyExtractor?: (item: T, index: number) => string;
    renderItem?: (info: { item: T; index: number }) => ReactNode;
    ListHeaderComponent?: ReactNode | (() => ReactNode);
    ListEmptyComponent?: ReactNode | (() => ReactNode);
    ListFooterComponent?: ReactNode | (() => ReactNode);
    onEndReached?: () => void;
    testID?: string;
  }) => {
    const header = typeof ListHeaderComponent === 'function' ? ListHeaderComponent() : ListHeaderComponent;
    const empty = typeof ListEmptyComponent === 'function' ? ListEmptyComponent() : ListEmptyComponent;
    const footer = typeof ListFooterComponent === 'function' ? ListFooterComponent() : ListFooterComponent;
    const items = data ?? [];
    return createElement(
      'div',
      { 'data-testid': testID },
      header,
      items.length > 0
        ? items.map((item, index) =>
            createElement(
              'div',
              { key: keyExtractor ? keyExtractor(item, index) : String(index) },
              renderItem?.({ item, index }),
            ),
          )
        : empty,
      footer,
      onEndReached
        ? createElement('button', {
            'data-testid': testID ? `${testID}.endReached` : 'flatlist.endReached',
            onClick: () => onEndReached(),
          })
        : null,
    );
  };
  const Input = ({ testID, value, onChangeText, placeholder, autoCapitalize, autoCorrect }: Props) =>
    createElement('input', {
      'data-testid': testID,
      value: value ?? '',
      placeholder,
      'data-autocapitalize': autoCapitalize,
      'data-autocorrect': autoCorrect === undefined ? undefined : String(autoCorrect),
      onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value),
    });
  return {
    ActivityIndicator: () => createElement('div', { 'data-testid': 'spinner' }),
    Alert: { alert: h.alert },
    FlatList: FlatListMock,
    Platform: { get OS() { return h.platform; }, select: (v: Record<string, unknown>) => v[h.platform] ?? v.default },
    Pressable: Box,
    RefreshControl: () => null,
    ScrollView: Box,
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
    Text: Box,
    TextInput: Input,
    View: Box,
    useWindowDimensions: () => ({ width: h.viewportWidth, height: 844 }),
  };
});

vi.mock('react-native-safe-area-context', async () => {
  const { View } = await import('react-native');
  return {
    SafeAreaView: View,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});

vi.mock('expo-router', () => ({
  useIsFocused: () => h.focused,
  useRouter: () => ({ back: vi.fn(), replace: vi.fn(), push: h.routerPush }),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('lucide-react-native', () => {
  const Icon = () => null;
  return {
    AlertCircle: Icon,
    Check: Icon,
    ChevronDown: Icon,
    ChevronRight: Icon,
    ChevronUp: Icon,
    ChevronsUpDown: Icon,
    Clock: Icon,
    Folder: Icon,
    Globe: Icon,
    MessageSquare: Icon,
    Monitor: Icon,
    PauseCircle: Icon,
    Pencil: Icon,
    Play: Icon,
    PlayCircle: Icon,
    Plus: Icon,
    Repeat: Icon,
    Search: Icon,
    Timer: Icon,
    Trash2: Icon,
    WifiOff: Icon,
    X: Icon,
  };
});

vi.mock('@/components/AppText', async () => {
  const rn = await import('react-native');
  return { Text: rn.Text, TextInput: rn.TextInput };
});

vi.mock('@/components/ErrorNotice', async () => {
  const { createElement } = await import('react');
  return {
    ErrorNotice: ({ message, testID }: { message: string; testID?: string }) =>
      createElement('div', { 'data-testid': testID ?? 'error-notice' }, message),
  };
});

vi.mock('@/scheduler/AutomationModelPickerSheet', async () => {
  const { createElement } = await import('react');
  return {
    automationDraftModelLabel: (draft: { model?: string; modelGroup?: string | null; targetSessionId?: string }, t: (k: string) => string) =>
      draft.modelGroup || draft.model || (draft.targetSessionId ? t('models.unified.followTask') : t('models.unified.followDefault')),
    AutomationModelPickerSheet: ({ visible, draft, onChange, onClose }: {
      visible: boolean;
      draft?: { agentKind?: string; boundAgent?: { agentKind?: string }; modelAgentDeviceId?: string };
      onChange(patch: Record<string, unknown>): void;
      onClose(): void;
    }) => (visible
      ? createElement('div', null,
          createElement('button', {
            'data-testid': 'automations.form.modelSheet.pickSample',
            onClick: () => {
              onChange({ agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai', effort: 'high', fastMode: false, modelGroup: null });
              onClose();
            },
          }, 'Pick GPT-5.5'),
          createElement('button', {
            'data-testid': 'automations.form.modelSheet.pickFollow',
            onClick: () => {
              const boundAgentKind = draft?.boundAgent?.agentKind && draft.boundAgent.agentKind !== 'acp'
                ? draft.boundAgent.agentKind : 'claude-code';
              onChange({
                ...(draft?.agentKind === 'acp' ? { agentKind: boundAgentKind } : {}),
                model: '', providerId: '', effort: '', fastMode: false, modelGroup: null,
                modelAgentKind: undefined,
                modelAgentDeviceId: draft?.modelAgentDeviceId === undefined ? undefined : '',
              });
              onClose();
            },
          }, 'Follow default'),
        )
      : null),
  };
});

vi.mock('@/components/MobilePrimitives', async () => {
  const { createElement } = await import('react');
  return {
    StatusDot: ({ tone }: { tone: string }) => createElement('span', { 'data-dot-tone': tone }),
    MainWindowOptionButton: ({
      label,
      onPress,
      selected,
      testID,
    }: {
      label: string;
      onPress?: () => void;
      selected?: boolean;
      testID?: string;
    }) =>
      createElement(
        'button',
        { 'data-testid': testID, 'data-selected': String(Boolean(selected)), onClick: onPress },
        label,
      ),
    MainWindowActionButton: ({
      action,
    }: {
      action: { label: string; onPress?: () => void; disabled?: boolean; testID?: string };
    }) =>
      createElement(
        'button',
        {
          'data-testid': action.testID,
          disabled: action.disabled,
          onClick: action.disabled ? undefined : action.onPress,
        },
        action.label,
      ),
    MainWindowActionGroup: ({
      primaryActions = [],
      secondaryActions = [],
      dangerActions = [],
    }: {
      primaryActions?: Array<{ label: string; onPress?: () => void; disabled?: boolean; testID?: string }>;
      secondaryActions?: Array<{ label: string; onPress?: () => void; disabled?: boolean; testID?: string }>;
      dangerActions?: Array<{ label: string; onPress?: () => void; disabled?: boolean; testID?: string }>;
    }) =>
      createElement(
        'div',
        null,
        ...[...primaryActions, ...secondaryActions, ...dangerActions].map((action) =>
          createElement(
            'button',
            {
              key: action.testID ?? action.label,
              'data-testid': action.testID,
              disabled: action.disabled,
              onClick: action.disabled ? undefined : action.onPress,
            },
            action.label,
          ),
        ),
      ),
    MainWindowEmptyState: ({
      title,
      copy,
      children,
    }: {
      title: string;
      copy: string;
      children?: ReactNode;
    }) => createElement('div', { 'data-testid': 'empty-state' }, title, copy, children),
  };
});

vi.mock('@/platform/chrome', async () => {
  const { createElement } = await import('react');
  return {
    usesNativePullDownMenu: () => false,
    NativePullDownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    NativeSwitch: ({
      value,
      disabled,
      onValueChange,
      testID,
    }: {
      value: boolean;
      disabled?: boolean;
      onValueChange: (v: boolean) => void;
      testID?: string;
    }) =>
      createElement('input', {
        type: 'checkbox',
        'data-testid': testID,
        checked: value,
        disabled,
        onChange: () => {
          if (!disabled) onValueChange(!value);
        },
      }),
  };
});

vi.mock('@/platform/chrome/SimpleStackHeader', async () => {
  const { createElement } = await import('react');
  return {
    SimpleStackHeader: ({ title, right }: { title: string; right?: ReactNode }) =>
      createElement('div', { 'data-testid': 'header' }, title, right),
    simpleScreenSafeAreaEdges: () => undefined,
  };
});

vi.mock('@/session/SheetModal', async () => {
  const { createElement, useRef } = await import('react');
  return {
    SheetModal: ({
      visible,
      onRequestClose,
      onBackdropPress,
      children,
    }: {
      visible: boolean;
      onRequestClose?: () => void;
      onBackdropPress?: () => void;
      children?: ReactNode;
    }) => {
      const opened = useRef(false);
      opened.current ||= visible;
      return visible || (h.sheetsStayWhileClosing && opened.current)
        ? createElement(
            'div',
            { 'data-testid': 'sheet-modal' },
            onRequestClose
              ? createElement('button', {
                  'data-testid': 'sheetModal.requestClose',
                  onClick: () => onRequestClose(),
                })
              : null,
            onBackdropPress
              ? createElement('button', {
                  'data-testid': 'sheetModal.backdrop',
                  onClick: () => onBackdropPress(),
                })
              : null,
            children,
          )
        : null;
    },
  };
});

vi.mock('@/platform/gestureHandler', async () => {
  const { createElement, forwardRef, useImperativeHandle } = await import('react');
  const ClassicSwipeable = forwardRef(
    (
      {
        children,
        renderLeftActions,
        renderRightActions,
      }: {
        children?: ReactNode;
        renderLeftActions?: () => ReactNode;
        renderRightActions?: () => ReactNode;
      },
      ref: unknown,
    ) => {
      useImperativeHandle(ref as React.Ref<{ close: () => void }>, () => ({ close: vi.fn() }));
      return createElement(
        'div',
        { 'data-testid': 'classic-swipeable' },
        renderLeftActions ? renderLeftActions() : null,
        children,
        renderRightActions ? renderRightActions() : null,
      );
    },
  );
  return { ClassicSwipeable };
});

vi.mock('@/session/SheetSurface', async () => {
  const { createElement } = await import('react');
  return {
    SheetSurface: ({
      title,
      onClose,
      headerLeading,
      headerTrailing,
      children,
      renderScrollContent,
      footer,
      testID,
    }: {
      title: string;
      onClose?: () => void;
      headerLeading?: ReactNode;
      headerTrailing?: ReactNode;
      children?: ReactNode;
      renderScrollContent?: (props: { testID?: string }) => ReactNode;
      footer?: ReactNode;
      testID?: string;
    }) =>
      createElement(
        'div',
        { 'data-testid': testID },
        onClose
          ? createElement('button', {
              'data-testid': 'sheetSurface.close',
              onClick: () => onClose(),
            })
          : null,
        headerLeading,
        createElement('h2', null, title),
        headerTrailing,
        renderScrollContent ? renderScrollContent({ testID: testID ? `${testID}.scroll` : undefined }) : children,
        footer,
      ),
  };
});

vi.mock('@/session/NewTaskSelectionRow', async () => {
  const { createElement } = await import('react');
  return {
    NewTaskSelectionRow: ({ title, onPress, testID }: { title: string; onPress: () => void; testID?: string }) =>
      createElement('button', { 'data-testid': testID, onClick: onPress }, title),
  };
});

vi.mock('@/theme', () => ({
  fontWeight: { regular: '400', medium: '500', semibold: '600' },
  iconSize: { xs: 12, sm: 14, md: 16, lg: 20, xl: 24 },
  iconStroke: { regular: 1.75, bold: 2 },
  lineHeight: { micro: 16, caption: 18, bodySmall: 20, body: 22, subtitle: 26, title: 25 },
  radius: { micro: 4, control: 8, container: 12, pill: 9999 },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 },
  typeScale: { micro: 11, caption: 12, footnote: 13, bodySmall: 15, body: 16, subtitle: 18, title: 20 },
  useTheme: () => ({ colors: {} }),
  useThemedStyles: () => new Proxy({}, { get: () => ({}) }),
}));

vi.mock('@/theme/WallpaperBackdrop', () => ({ WallpaperBackdrop: () => null }));
vi.mock('@/scheduler/automationsLocalizer', () => ({
  automationsPresentationLocalizer: {
    locale: 'en',
    translate: (_key: string, fallback: string) => fallback,
  },
}));
vi.mock('@/theme/monoFont', () => ({ monoFont: 'monospace' }));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => h.push }));
vi.mock('@/device-link/remoteStatus', () => ({ humanizeRemoteError: () => 'Try again', formatRemoteError: (e: unknown) => String(e) }));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ accountGeneration: h.accountGeneration, apiFetch: vi.fn() }),
}));
vi.mock('@/auth/authOwnerGeneration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/auth/authOwnerGeneration')>(),
  getMobileAuthOwner: () => ({
    accountId: h.accountKey,
    accountKey: h.accountKey,
    generation: h.accountGeneration,
  }),
  isMobileAuthOwnerCurrent: (owner: { accountKey: string; generation: number }) =>
    owner.accountKey === h.accountKey && owner.generation === h.accountGeneration,
}));
vi.mock('@/device-link/useDeviceManagement', () => ({
  useDeviceManagement: () => ({
    devices: h.devices,
    loading: h.devicesLoading,
    error: h.devicesError,
    refresh: vi.fn(),
  }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    invoke: h.invoke,
    openLink: h.openLink,
    subscribe: h.subscribe,
    unsubscribe: h.unsubscribe,
    getPresenceAvailability: (id: string) => h.presence.get(id) ?? null,
    presenceVersion: h.presenceVersion,
    connectionEpoch: 1,
  }),
}));

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const optionsSchedule: RemoteSchedule = {
  id: 'options',
  name: 'Options',
  prompt: 'Check',
  kind: 'cron',
  cronExpr: '0 9 * * *',
  timezone: 'Asia/Shanghai',
  recurring: true,
  status: 'active',
  workspaceKind: 'project',
  workingDir: '/repo/example',
  persistentSession: true,
  silentWhenIdle: true,
} as RemoteSchedule;

describe('AutomationsScreen', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.push.mockReset();
    h.routerPush.mockReset();
    h.alert.mockReset();
    h.invoke.mockReset();
    h.openLink.mockReset().mockResolvedValue({});
    h.subscribe.mockReset().mockResolvedValue(undefined);
    h.unsubscribe.mockReset().mockResolvedValue(undefined);
    h.focused = true;
    h.viewportWidth = 390;
    h.platform = 'ios';
    h.presenceVersion = 1;
    h.devicesLoading = false;
    h.devicesError = null;
    h.accountGeneration = 1;
    h.accountKey = 'u1';
    h.sheetsStayWhileClosing = false;
    h.presence.clear();
    remoteScheduleEventStore.clearAll();
    clearAutomationsMemoryCache();
    resetAgentCapabilitiesCache();
    h.devices = [
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
      { deviceId: 'win-2', name: 'Workstation', platform: 'win32', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('mac-1', true);
    h.presence.set('win-2', true);
    foreground.state = 'active';
    foreground.listeners.clear();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  });

  it('pauses the relative-time tick while the app is backgrounded and resumes it on foreground', async () => {
    vi.useFakeTimers();
    h.invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [{
        id: 'tick', name: 'Daily', prompt: 'Check', kind: 'cron', cronExpr: '0 9 * * *',
        timezone: 'Asia/Shanghai', recurring: true, status: 'active',
      }];
      return [];
    });
    await act(async () => root.render(<AutomationsScreen initialDeviceId="mac-1" />));
    await flush();
    const deliver = (state: string) => act(async () => {
      foreground.state = state;
      foreground.listeners.forEach((listener) => listener(state));
    });
    const activeTimers = vi.getTimerCount();
    expect(activeTimers).toBeGreaterThan(0);
    await deliver('background');
    expect(vi.getTimerCount()).toBe(activeTimers - 1);
    await act(async () => { vi.advanceTimersByTime(120_000); });
    expect(vi.getTimerCount()).toBe(activeTimers - 1);
    await deliver('active');
    expect(vi.getTimerCount()).toBe(activeTimers);
    expect(foreground.listeners.size).toBeGreaterThan(0);
    await act(async () => root.unmount());
    expect(foreground.listeners.size).toBe(0);
  });

  it('opens the exact failed schedule and rechecks a timed out start without repeating the run', async () => {
    h.invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [{
        id: 'same', name: 'Daily', prompt: 'Check', kind: 'cron', cronExpr: '0 9 * * *',
        timezone: 'Asia/Shanghai', recurring: true, status: 'active',
      }];
      if (channel === 'maker:schedule:list-runs') return [{
        id: 'last-run', scheduleId: 'same', firedAt: 1_700_000_000_000, status: 'running',
      }];
      if (channel === 'maker:schedule:run-now') throw new Error('[REQUEST_TIMEOUT] internal');
    });
    await act(async () => root.render(<AutomationsScreen initialDeviceId="mac-1" initialScheduleId="same" />));
    await flush();
    const start = () => (container.querySelector('[data-testid="automations.detail.runNow"]') as HTMLButtonElement).click();
    h.invoke.mockClear();
    await act(async () => { start(); start(); });
    await flush();
    expect(h.alert.mock.calls[0]?.[1]).toBe('session.recovery.runUnconfirmed');
    expect(container.textContent).toContain('session.recovery.runUnconfirmed');
    expect(container.textContent).toContain('automations.detail.runs ·');
    expect(container.textContent).not.toContain('REQUEST_TIMEOUT');
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:run-now', ['same']);
    expect(h.invoke.mock.calls.some(([, channel]) => channel === 'maker:schedule:list-runs')).toBe(true);
    await act(async () => start());
    expect(h.alert.mock.calls[1]?.[1]).toBe('session.recovery.runAgain');
    expect(h.invoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:run-now')).toHaveLength(1);
  });

  it('loads healthy computer automations even when another computer fails, and supports pause confirmation, run now, and session navigation', async () => {
    const schedules: RemoteSchedule[] = [
      {
        id: 'sched-1',
        name: 'Morning PR Check',
        prompt: 'Check open pull requests',
        kind: 'cron',
        cronExpr: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        recurring: true,
        status: 'active',
        lastFiredAt: 5_000,
      },
      {
        id: 'sched-2',
        name: 'Paused Cleanup',
        prompt: 'Clean temp files',
        kind: 'cron',
        cronExpr: '0 2 * * *',
        timezone: 'Asia/Shanghai',
        recurring: true,
        status: 'paused',
        lastFiredAt: 1_000,
      },
    ];
    const runs: RemoteScheduleRun[] = [
      {
        id: 'run-1',
        scheduleId: 'sched-1',
        sessionId: 'sess-abc',
        status: 'success',
        firedAt: 5_000,
        finishedAt: 6_500,
        resultText: 'All PRs green',
      },
    ];

    h.invoke.mockImplementation(async (deviceId: string, channel: string, args: unknown[] = []) => {
      if (deviceId === 'win-2') throw new Error('peer offline');
      if (channel === 'maker:schedule:list') return schedules;
      if (channel === 'maker:schedule:get-inflight-count') return 2;
      if (channel === 'maker:schedule:list-runs') return runs;
      if (channel === 'maker:schedule:pause') return { ok: true };
      if (channel === 'maker:schedule:run-now') return { id: 'run-2' };
      if (channel === 'maker:schedule:mark-run-read') return { ok: true };
      if (channel === 'maker:schedule:delete') return { ok: true };
      if (channel === 'maker:schedule:create') return { id: 'sched-3', ...(args[0] as object) };
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect(container.querySelector('[data-testid="automations.row.sched-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.row.sched-2"]')).not.toBeNull();

    const pausedFilter = container.querySelector('[data-testid="automations.filter.paused"]') as HTMLButtonElement;
    await act(async () => pausedFilter.click());
    expect(container.querySelector('[data-testid="automations.row.sched-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="automations.row.sched-2"]')).not.toBeNull();

    const allFilter = container.querySelector('[data-testid="automations.filter.all"]') as HTMLButtonElement;
    await act(async () => allFilter.click());

    const sw = container.querySelector('[data-testid="automations.switch.sched-1"]') as HTMLInputElement;
    await act(async () => sw.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:get-inflight-count', ['sched-1']);
    expect(h.invoke).not.toHaveBeenCalledWith('mac-1', 'maker:schedule:pause', ['sched-1']);
    expect(h.alert).toHaveBeenCalledTimes(1);

    const buttons = h.alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>;
    await act(async () => buttons[1]?.onPress?.());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:pause', ['sched-1']);

    const row = container.querySelector('[data-testid="automations.row.sched-1"]') as HTMLDivElement;
    await act(async () => row.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.detailSheet"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.run.run-1"]')).not.toBeNull();

    const editAction = container.querySelector('[data-testid="automations.detail.edit"]')!;
    const deleteAction = container.querySelector('[data-testid="automations.detail.delete"]')!;
    const firstRun = container.querySelector('[data-testid="automations.run.run-1"]')!;
    expect(editAction.parentElement).toBe(deleteAction.parentElement);
    expect(editAction.compareDocumentPosition(deleteAction) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(deleteAction.compareDocumentPosition(firstRun) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const runNowBtn = container.querySelector('[data-testid="automations.detail.runNow"]') as HTMLButtonElement;
    await act(async () => runNowBtn.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:run-now', ['sched-1']);

    const runRow = container.querySelector('[data-testid="automations.run.run-1"] > div') as HTMLDivElement;
    await act(async () => runRow.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:mark-run-read', ['run-1']);
    expect(h.push).toHaveBeenCalledWith({
      pathname: '/sessions/[sessionId]',
      params: { sessionId: 'sess-abc', deviceId: 'mac-1', deviceName: 'MacBook' },
    });
  });

  it('creates a new automation via device dropdown and option-based time selectors', async () => {
    h.devices = [
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
      { deviceId: 'pc-2', name: 'XD-PC', platform: 'win32', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('mac-1', true);
    h.presence.set('pc-2', true);
    h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [];
      if (channel === 'maker:schedule:create') return { id: 'created-1' };
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    const createBtn = container.querySelector('[data-testid="automations.headerCreate"]') as HTMLDivElement;
    await act(async () => createBtn.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.formSheet"]')).not.toBeNull();

    const deviceDropdown = container.querySelector('[data-testid="automations.form.deviceDropdown"]') as HTMLDivElement;
    await act(async () => deviceDropdown.click());
    const pcOption = container.querySelector('[data-testid="automations.form.device.pc-2"]') as HTMLDivElement;
    expect(pcOption).not.toBeNull();
    await act(async () => pcOption.click());

    const presetDropdown = container.querySelector('[data-testid="automations.form.preset"]') as HTMLDivElement;
    expect(presetDropdown).not.toBeNull();
    await act(async () => presetDropdown.click());
    const weekdaysOption = container.querySelector('[data-testid="automations.form.preset.weekdays"]') as HTMLDivElement;
    expect(weekdaysOption).not.toBeNull();
    await act(async () => weekdaysOption.click());
    expect(container.querySelector('[data-testid="automations.form.timezone"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.form.clockPreset.18:00"]')).toBeNull();

    const timePickerRow = container.querySelector('[data-testid="automations.form.timePicker"]') as HTMLDivElement;
    expect(timePickerRow).not.toBeNull();
    await act(async () => timePickerRow.click());
    const hour18 = container.querySelector('[data-testid="automations.form.clockHourOption.18"]') as HTMLDivElement;
    expect(hour18).not.toBeNull();
    await act(async () => hour18.click());
    const min30 = container.querySelector('[data-testid="automations.form.clockMinuteOption.30"]') as HTMLDivElement;
    expect(min30).not.toBeNull();
    await act(async () => min30.click());

    const nameInput = container.querySelector('[data-testid="automations.form.name"]') as HTMLInputElement;
    const promptInput = container.querySelector('[data-testid="automations.form.prompt"]') as HTMLInputElement;
    await act(async () => {
      const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      nativeValueSetter.call(nameInput, 'Daily Digest');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      nativeValueSetter.call(promptInput, 'Summarize yesterday commits');
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const submitBtn = container.querySelector('[data-testid="automations.form.submit"]') as HTMLButtonElement;
    await act(async () => submitBtn.click());
    await flush();

    const createCall = h.invoke.mock.calls.find((call) => call[1] === 'maker:schedule:create');
    expect(createCall).toBeDefined();
    expect(createCall![0]).toBe('pc-2');
    expect((createCall![2] as Array<{ name: string; prompt: string; cronExpr: string }>)[0]).toMatchObject({
      name: 'Daily Digest',
      prompt: 'Summarize yesterday commits',
      cronExpr: '30 18 * * 1-5',
    });
  });

  it('closes a pristine automation form immediately on Android back without a confirm dialog', async () => {
    h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [];
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    const createBtn = container.querySelector('[data-testid="automations.headerCreate"]') as HTMLDivElement;
    await act(async () => createBtn.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.formSheet"]')).not.toBeNull();

    const backBtn = container.querySelector('[data-testid="sheetModal.requestClose"]') as HTMLButtonElement;
    await act(async () => backBtn.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.formSheet"]')).toBeNull();
    expect(h.alert).not.toHaveBeenCalled();
  });

  it.each([
    'automations.form.cancel',
    'sheetModal.backdrop',
    'sheetSurface.close',
    'sheetModal.requestClose',
  ])('protects a change to just the execution computer on %s', async (close) => {
    h.invoke.mockImplementation(async (_deviceId: string, channel: string) =>
      channel === 'maker:schedule:list' ? [] : null);
    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const press = async (id: string) => {
      await act(async () => find(id)!.click());
      await flush();
    };
    const computer = 'automations.form.deviceDropdown';
    const switchTo = async (id: string) => {
      await press(computer);
      await press(`automations.form.device.${id}`);
    };
    await press('automations.headerCreate');
    expect(find(computer)?.textContent).toContain('MacBook');
    await switchTo('win-2');
    await press(close);
    expect(h.alert).toHaveBeenCalledTimes(1);
    expect(h.alert.mock.calls[0]?.[0]).toBe('automations.form.unsavedTitle');
    const buttons = h.alert.mock.calls[0]![2] as Array<{ style: string; onPress?: () => void }>;
    expect(buttons[0].style).toBe('cancel');
    await act(async () => buttons[0].onPress?.());
    expect(find(computer)?.textContent).toContain('Workstation');

    await switchTo('mac-1');
    await press(close);
    expect(h.alert).toHaveBeenCalledTimes(1);
    expect(find('automations.formSheet')).toBeNull();

    await press('automations.headerCreate');
    await switchTo('win-2');
    await press(close);
    expect(h.alert).toHaveBeenCalledTimes(2);
    const discard = h.alert.mock.calls[1]![2][1];
    expect(discard.style).toBe('destructive');
    await act(async () => discard.onPress());
    await flush();
    expect(find('automations.formSheet')).toBeNull();
    await press('automations.headerCreate');
    expect(find(computer)?.textContent).toContain('MacBook');
    await press(close);
    expect(h.alert).toHaveBeenCalledTimes(2);
    expect(find('automations.formSheet')).toBeNull();
    expect(h.invoke.mock.calls.some((call) => call[1] === 'maker:schedule:create')).toBe(false);
  });

  it('confirms before discarding a typed automation form on Android back and closes only from the alert', async () => {
    h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [];
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    const createBtn = container.querySelector('[data-testid="automations.headerCreate"]') as HTMLDivElement;
    await act(async () => createBtn.click());
    await flush();

    const promptInput = container.querySelector('[data-testid="automations.form.prompt"]') as HTMLInputElement;
    await act(async () => {
      const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      nativeValueSetter.call(promptInput, 'Summarize yesterday commits');
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const backBtn = container.querySelector('[data-testid="sheetModal.requestClose"]') as HTMLButtonElement;
    await act(async () => backBtn.click());
    await flush();
    expect(h.alert).toHaveBeenCalledTimes(1);
    expect(h.alert.mock.calls[0]?.[0]).toBe('automations.form.unsavedTitle');
    expect(h.alert.mock.calls[0]?.[1]).toBe('automations.form.unsavedBody');
    expect(container.querySelector('[data-testid="automations.formSheet"]')).not.toBeNull();

    const buttons = h.alert.mock.calls[0]![2] as Array<{ style?: string; onPress?: () => void }>;
    expect(buttons[0]?.style).toBe('cancel');
    expect(buttons[1]?.style).toBe('destructive');
    await act(async () => buttons[1]?.onPress?.());
    await flush();
    expect(container.querySelector('[data-testid="automations.formSheet"]')).toBeNull();
  });

  it.each([
    ['the header X', 'automations.form.cancel'],
    ['the backdrop', 'sheetModal.backdrop'],
    ['a swipe-down', 'sheetSurface.close'],
  ] as const)('closes a pristine automation form immediately from %s without a confirm dialog', async (_entry, close) => {
    h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [];
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    const createBtn = container.querySelector('[data-testid="automations.headerCreate"]') as HTMLDivElement;
    await act(async () => createBtn.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.formSheet"]')).not.toBeNull();

    const closeControl = container.querySelector(`[data-testid="${close}"]`) as HTMLElement;
    expect(closeControl).not.toBeNull();
    await act(async () => closeControl.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.formSheet"]')).toBeNull();
    expect(h.alert).not.toHaveBeenCalled();
  });

  it.each([
    ['the header X', 'automations.form.cancel', false],
    ['the backdrop', 'sheetModal.backdrop', false],
    ['a swipe-down', 'sheetSurface.close', true],
  ] as const)('confirms before discarding a typed automation form from %s and closes only from the alert', async (_entry, close, remountsSheet) => {
    h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [];
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    const createBtn = container.querySelector('[data-testid="automations.headerCreate"]') as HTMLDivElement;
    await act(async () => createBtn.click());
    await flush();

    const promptInput = container.querySelector('[data-testid="automations.form.prompt"]') as HTMLInputElement;
    await act(async () => {
      const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      nativeValueSetter.call(promptInput, 'Summarize yesterday commits');
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const sheetBefore = container.querySelector('[data-testid="automations.formSheet"]') as HTMLDivElement;
    const closeControl = container.querySelector(`[data-testid="${close}"]`) as HTMLElement;
    expect(closeControl).not.toBeNull();
    await act(async () => closeControl.click());
    await flush();
    expect(h.alert).toHaveBeenCalledTimes(1);
    expect(h.alert.mock.calls[0]?.[0]).toBe('automations.form.unsavedTitle');
    expect(h.alert.mock.calls[0]?.[1]).toBe('automations.form.unsavedBody');
    const sheetAfter = container.querySelector('[data-testid="automations.formSheet"]');
    expect(sheetAfter).not.toBeNull();
    expect(sheetAfter !== sheetBefore, 'only a swipe-down leaves the sheet collapsed, so only that entry re-mounts it').toBe(remountsSheet);
    expect((container.querySelector('[data-testid="automations.form.prompt"]') as HTMLInputElement).value).toBe('Summarize yesterday commits');

    const buttons = h.alert.mock.calls[0]![2] as Array<{ style?: string; onPress?: () => void }>;
    expect(buttons[0]?.style).toBe('cancel');
    expect(buttons[1]?.style).toBe('destructive');
    await act(async () => buttons[0]?.onPress?.());
    await flush();
    expect(h.alert).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="automations.formSheet"]')).toBe(sheetAfter);
    await act(async () => buttons[1]?.onPress?.());
    await flush();
    expect(container.querySelector('[data-testid="automations.formSheet"]')).toBeNull();
  });

  it('collapses long prompts by default and paginates run history incrementally on demand', async () => {
    h.devices = [
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('mac-1', true);
    const longPrompt = Array.from({ length: 8 }, (_, i) => `Step ${i + 1}: Check PR status and CI checks thoroughly.`).join('\n');
    const makeRuns = (count: number): RemoteScheduleRun[] =>
      Array.from({ length: count }, (_, i) => ({
        id: `run-${i + 1}`,
        scheduleId: 'sched-pr',
        status: 'skipped',
        firedAt: 100_000 - i * 1_000,
        finishedAt: 100_200 - i * 1_000,
        resultText: `skip #${i + 1}`,
      }));

    h.invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[] = []) => {
      if (channel === 'maker:schedule:list') {
        return [
          {
            id: 'sched-pr',
            name: 'PR #13836',
            prompt: longPrompt,
            kind: 'cron',
            cronExpr: '*/5 * * * *',
            timezone: 'Asia/Shanghai',
            recurring: true,
            status: 'active',
            lastFiredAt: 100_000,
          },
        ] satisfies RemoteSchedule[];
      }
      if (channel === 'maker:schedule:list-runs') {
        const limit = Number(args[1] ?? 15);
        return makeRuns(Math.min(limit, 22));
      }
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    const row = container.querySelector('[data-testid="automations.row.sched-pr"]') as HTMLDivElement;
    await act(async () => row.click());
    await flush();

    const promptEl = container.querySelector('[data-testid="automations.detail.prompt"]') as HTMLDivElement;
    expect(promptEl.getAttribute('data-number-of-lines')).toBe('4');
    const toggleBtn = container.querySelector('[data-testid="automations.detail.togglePrompt"]') as HTMLDivElement;
    expect(toggleBtn).not.toBeNull();
    await act(async () => toggleBtn.click());
    expect(promptEl.getAttribute('data-number-of-lines')).toBeNull();
    await act(async () => toggleBtn.click());
    expect(promptEl.getAttribute('data-number-of-lines')).toBe('4');

    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:list-runs', ['sched-pr', 15]);
    const endReachedBtn = container.querySelector('[data-testid="automations.detailSheet.scroll.endReached"]') as HTMLButtonElement;
    expect(endReachedBtn).not.toBeNull();

    await act(async () => endReachedBtn.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:list-runs', ['sched-pr', 40]);
    expect(container.querySelector('[data-testid="automations.run.run-22"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.detail.loadMoreRuns"]')).toBeNull();
  });

  it.each([
    { total: MAX_RUNS_LIMIT, capped: true },
    { total: 60, capped: false },
  ])('explains a run history that stopped at the cap only once no more runs can load ($total runs on the computer)', async ({ total, capped }) => {
    h.devices = [
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('mac-1', true);
    h.invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[] = []) => {
      if (channel === 'maker:schedule:list') {
        return [{
          id: 'sched-cap', name: 'Hourly sync', prompt: 'Sync', kind: 'cron', cronExpr: '0 * * * *',
          timezone: 'Asia/Shanghai', recurring: true, status: 'active',
        }];
      }
      if (channel === 'maker:schedule:list-runs') {
        const limit = Number(args[1] ?? 15);
        return Array.from({ length: Math.min(limit, total) }, (_, i) => ({
          id: `run-${i + 1}`, scheduleId: 'sched-cap', status: 'skipped', firedAt: 100_000 - i,
        }));
      }
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="automations.${id}"]`);
    await act(async () => byId('row.sched-cap')!.click());
    await flush();

    const capText = () => byId('detail.runsCapped')?.textContent ?? null;
    expect(capText()).toBeNull();
    let loads = 0;
    while (byId('detail.loadMoreRuns') && loads < 10) {
      expect(capText()).toBeNull();
      loads += 1;
      await act(async () => byId('detail.loadMoreRuns')!.click());
      await flush();
    }
    expect(loads).toBeGreaterThan(0);
    expect(byId('detail.loadMoreRuns')).toBeNull();
    expect(capText()).toBe(capped ? `automations.detail.runsCapped:{"count":${MAX_RUNS_LIMIT}}` : null);
    const lastRun = byId(`run.run-${Math.min(total, MAX_RUNS_LIMIT)}`)!;
    expect(lastRun).not.toBeNull();
    if (capped) {
      expect(lastRun.compareDocumentPosition(byId('detail.runsCapped')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('renders fast computer items immediately while a slow peer is still syncing, delays the syncing banner to prevent flicker, and retries only failed computers', async () => {
    vi.useFakeTimers();
    let rejectSlowPeer!: (err: Error) => void;
    let slowPeerAttempt = 0;

    h.invoke.mockImplementation((deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') {
        if (deviceId === 'mac-1') {
          return Promise.resolve([
            {
              id: 'fast-1',
              name: 'Fast Mac Task',
              status: 'active',
              lastFiredAt: 5_000,
              summaryOnly: true,
            },
          ] satisfies RemoteSchedule[]);
        }
        slowPeerAttempt += 1;
        if (slowPeerAttempt === 1) {
          return new Promise<RemoteSchedule[]>((_resolve, reject) => {
            rejectSlowPeer = reject;
          });
        }
        return Promise.resolve([
          {
            id: 'slow-1',
            name: 'Recovered PC Task',
            status: 'active',
            lastFiredAt: 8_000,
            summaryOnly: true,
          },
        ] satisfies RemoteSchedule[]);
      }
      return Promise.resolve(null);
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect(container.querySelector('[data-testid="automations.row.fast-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.syncingDevices"]')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(SYNCING_NOTICE_DELAY_MS);
    });
    const syncingNotice = container.querySelector('[data-testid="automations.syncingDevices"]');
    expect(syncingNotice).not.toBeNull();
    expect(syncingNotice?.textContent).toContain('Workstation');

    await act(async () => rejectSlowPeer(new Error('timeout')));
    await flush();
    expect(container.querySelector('[data-testid="automations.syncingDevices"]')).toBeNull();
    expect(container.querySelector('[data-testid="automations.row.fast-1"]')).not.toBeNull();
    const retryBtn = container.querySelector('[data-testid="automations.retryFailedDevices"]') as HTMLDivElement;
    expect(retryBtn).not.toBeNull();

    const macListCallsBefore = h.invoke.mock.calls.filter(
      (call) => call[0] === 'mac-1' && call[1] === 'maker:schedule:list',
    ).length;

    await act(async () => retryBtn.click());
    await flush();

    const macListCallsAfter = h.invoke.mock.calls.filter(
      (call) => call[0] === 'mac-1' && call[1] === 'maker:schedule:list',
    ).length;
    expect(macListCallsAfter).toBe(macListCallsBefore);
    expect(container.querySelector('[data-testid="automations.row.slow-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.partialLoadError"]')).toBeNull();
  });

  it('requests summaryOnly list projection, paginates large lists on scroll, and hydrates full schedule on detail/edit', async () => {
    h.devices = [
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('mac-1', true);

    const summaries: RemoteSchedule[] = Array.from({ length: 120 }, (_, i) => ({
      id: `sched-${i + 1}`,
      name: `PR Watch #${i + 1}`,
      status: 'active',
      cronExpr: '*/5 * * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      lastFiredAt: 500_000 - i * 1_000,
      summaryOnly: true,
    }));

    h.invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[] = []) => {
      if (channel === 'maker:schedule:list') return summaries;
      if (channel === 'maker:schedule:get') {
        const id = String(args[0]);
        return {
          ...summaries.find((item) => item.id === id)!,
          summaryOnly: undefined,
          prompt: `Full hydrated prompt for ${id}`,
          notify: { desktop: true },
        } satisfies RemoteSchedule;
      }
      if (channel === 'maker:schedule:list-runs') return [];
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:list', [null, { summaryOnly: true }]);

    expect(container.querySelector('[data-testid="automations.row.sched-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.row.sched-50"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.row.sched-51"]')).toBeNull();
    expect(container.querySelector('[data-testid="automations.list.loadMore"]')).not.toBeNull();

    const listEnd = container.querySelector('[data-testid="automations.list.endReached"]') as HTMLButtonElement;
    await act(async () => listEnd.click());
    expect(container.querySelector('[data-testid="automations.row.sched-100"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.row.sched-101"]')).toBeNull();

    const firstRow = container.querySelector('[data-testid="automations.row.sched-1"]') as HTMLDivElement;
    await act(async () => firstRow.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:get', ['sched-1']);
    expect(container.querySelector('[data-testid="automations.detail.prompt"]')?.textContent).toBe(
      'Full hydrated prompt for sched-1',
    );

    const editBtn = container.querySelector('[data-testid="automations.detail.edit"]') as HTMLButtonElement;
    await act(async () => editBtn.click());
    await flush();
    const promptInput = container.querySelector('[data-testid="automations.form.prompt"]') as HTMLInputElement;
    expect(promptInput?.value).toBe('Full hydrated prompt for sched-1');
  });

  it('supports directory swipe run-now/delete and detail run swipe delete', async () => {
    h.devices = [
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('mac-1', true);
    const schedules: RemoteSchedule[] = [
      {
        id: 'sched-1',
        name: 'Nightly Check',
        prompt: 'Inspect nightly build',
        kind: 'cron',
        cronExpr: '0 2 * * *',
        timezone: 'Asia/Shanghai',
        recurring: true,
        status: 'active',
        lastFiredAt: 5_000,
      },
    ];
    const runs: RemoteScheduleRun[] = [
      {
        id: 'run-1',
        scheduleId: 'sched-1',
        sessionId: 'sess-1',
        status: 'success',
        firedAt: 5_000,
        finishedAt: 6_000,
        resultText: 'Done',
      },
    ];
    h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') return schedules;
      if (channel === 'maker:schedule:list-runs') return runs;
      if (channel === 'maker:schedule:run-now') return { id: 'run-2' };
      if (channel === 'maker:schedule:delete-run') return { ok: true };
      if (channel === 'maker:schedule:delete') return { ok: true };
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    const swipeRun = container.querySelector('[data-testid="automations.swipeRun.sched-1"]') as HTMLDivElement;
    expect(swipeRun).not.toBeNull();
    await act(async () => swipeRun.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:run-now', ['sched-1']);

    const row = container.querySelector('[data-testid="automations.row.sched-1"]') as HTMLDivElement;
    await act(async () => row.click());
    await flush();
    const runDelete = container.querySelector('[data-testid="automations.run.delete.run-1"]') as HTMLDivElement;
    expect(runDelete).not.toBeNull();
    await act(async () => runDelete.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:delete-run', ['run-1']);

    const swipeDelete = container.querySelector('[data-testid="automations.swipeDelete.sched-1"]') as HTMLDivElement;
    expect(swipeDelete).not.toBeNull();
    await act(async () => swipeDelete.click());
    await flush();
    expect(h.alert).toHaveBeenCalledTimes(1);
    const buttons = h.alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>;
    await act(async () => buttons[1]?.onPress?.());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:delete', ['sched-1']);
  });

  it('reports a failed run deletion and keeps the run listed', async () => {
    h.devices = [
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('mac-1', true);
    h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') {
        return [
          {
            id: 'sched-1',
            name: 'Nightly Check',
            prompt: 'Inspect nightly build',
            kind: 'cron',
            cronExpr: '0 2 * * *',
            timezone: 'Asia/Shanghai',
            recurring: true,
            status: 'active',
            lastFiredAt: 5_000,
          },
        ] satisfies RemoteSchedule[];
      }
      if (channel === 'maker:schedule:list-runs') {
        return [
          { id: 'run-1', scheduleId: 'sched-1', sessionId: 'sess-1', status: 'success', firedAt: 5_000 },
        ] satisfies RemoteScheduleRun[];
      }
      if (channel === 'maker:schedule:delete-run') throw new Error('RUN_DELETE_REJECTED');
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    const row = container.querySelector('[data-testid="automations.row.sched-1"]') as HTMLDivElement;
    await act(async () => row.click());
    await flush();
    const runDelete = container.querySelector('[data-testid="automations.run.delete.run-1"]') as HTMLDivElement;
    await act(async () => runDelete.click());
    await flush();

    expect(h.alert).toHaveBeenCalledTimes(1);
    expect(h.alert).toHaveBeenCalledWith('automations.title', 'Try again');
    expect(container.querySelector('[data-testid="automations.run.delete.run-1"]')).not.toBeNull();
  });

  describe('a run deletion that the user no longer needs to hear about', () => {
    let runs: RemoteScheduleRun[];
    let removals: { succeed: () => void; fail: (message: string) => void }[];
    const runDelete = () => container.querySelector('[data-testid="automations.run.delete.run-1"]') as HTMLDivElement | null;
    const tapDelete = async () => {
      await act(async () => runDelete()!.click());
      await flush();
    };

    beforeEach(async () => {
      h.devices = [
        { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
      ];
      h.presence.set('mac-1', true);
      runs = [{ id: 'run-1', scheduleId: 'sched-1', sessionId: 'sess-1', status: 'success', firedAt: 5_000 }];
      removals = [];
      h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
        if (channel === 'maker:schedule:list') {
          return [
            {
              id: 'sched-1',
              name: 'Nightly Check',
              prompt: 'Inspect nightly build',
              kind: 'cron',
              cronExpr: '0 2 * * *',
              timezone: 'Asia/Shanghai',
              recurring: true,
              status: 'active',
              lastFiredAt: 5_000,
            },
          ] satisfies RemoteSchedule[];
        }
        if (channel === 'maker:schedule:list-runs') return runs;
        if (channel === 'maker:schedule:delete-run') {
          return new Promise<void>((resolve, reject) => {
            removals.push({ succeed: () => resolve(), fail: (message) => reject(new Error(message)) });
          });
        }
        return null;
      });

      await act(async () => root.render(<AutomationsScreen />));
      await flush();
      const row = container.querySelector('[data-testid="automations.row.sched-1"]') as HTMLDivElement;
      await act(async () => row.click());
      await flush();
    });

    it('stays quiet and drops the run that was already removed elsewhere', async () => {
      await tapDelete();
      runs = [];
      await act(async () => removals[0]!.fail('[NOT_FOUND] Schedule run not found: run-1'));
      await flush();

      expect(h.alert).not.toHaveBeenCalled();
      expect(runDelete()).toBeNull();
    });

    it('stays quiet when a second tap finds that the first one removed the run', async () => {
      await tapDelete();
      await tapDelete();
      expect(removals).toHaveLength(2);
      runs = [];
      await act(async () => removals[0]!.succeed());
      await flush();
      await act(async () => removals[1]!.fail('[NOT_FOUND] Schedule run not found: run-1'));
      await flush();

      expect(h.alert).not.toHaveBeenCalled();
      expect(runDelete()).toBeNull();
    });

    it('does not report the previous account failure after an account switch', async () => {
      await tapDelete();
      h.accountKey = 'u2';
      h.accountGeneration = 2;
      await act(async () => root.render(<AutomationsScreen />));
      await flush();
      await act(async () => removals[0]!.fail('RUN_DELETE_REJECTED'));
      await flush();

      expect(h.alert).not.toHaveBeenCalled();
    });

    const openRunTask = async () => {
      const runRow = container.querySelector('[data-testid="automations.run.run-1"] > div') as HTMLDivElement;
      await act(async () => runRow.click());
      await flush();
      expect(h.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/sessions/[sessionId]' }));
      h.focused = false;
      await act(async () => root.render(<AutomationsScreen />));
      await flush();
    };

    it('does not interrupt the run task when the failure lands while the page is still mounted behind it', async () => {
      await tapDelete();
      await openRunTask();
      await act(async () => removals[0]!.fail('RUN_DELETE_REJECTED'));
      await flush();

      expect(h.alert).not.toHaveBeenCalled();
    });

    it('still lists the run when the user returns after a failure that was not shown', async () => {
      await tapDelete();
      await openRunTask();
      await act(async () => removals[0]!.fail('RUN_DELETE_REJECTED'));
      await flush();
      h.focused = true;
      await act(async () => root.render(<AutomationsScreen />));
      await flush();
      expect(runDelete()).toBeNull();
      const row = container.querySelector('[data-testid="automations.row.sched-1"]') as HTMLDivElement;
      await act(async () => row.click());
      await flush();

      expect(runDelete()).not.toBeNull();
    });

    it('does not report a failure after the user has left the page', async () => {
      await tapDelete();
      await act(async () => root.render(<div />));
      await act(async () => removals[0]!.fail('RUN_DELETE_REJECTED'));
      await flush();

      expect(h.alert).not.toHaveBeenCalled();
    });
  });

  describe('while the list refresh after a change is stuck', () => {
    const daily = {
      id: 'sched-1', name: 'Daily check', prompt: 'Check status', kind: 'cron', cronExpr: '0 9 * * *',
      timezone: 'UTC', recurring: true, status: 'active', updatedAt: 1_000,
    } as RemoteSchedule;
    let refreshes: { resolve(list: RemoteSchedule[]): void; reject(error: Error): void }[];
    let write: (channel: string, args: unknown[]) => unknown;

    const find = (testID: string) => container.querySelector(`[data-testid="${testID}"]`) as HTMLElement | null;
    const row = (id: string) => find(`automations.row.${id}`);
    const click = async (testID: string) => {
      expect(find(testID), testID).not.toBeNull();
      await act(async () => find(testID)!.click());
      await flush();
    };
    const type = async (testID: string, value: string) => {
      const input = find(testID) as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    const create = async () => {
      await click('automations.headerCreate');
      await type('automations.form.name', 'Weekly digest');
      await type('automations.form.prompt', 'Summarize commits');
      await click('automations.form.submit');
    };
    const calls = (channel: string) => h.invoke.mock.calls.filter((call) => call[1] === channel);
    const settleRefresh = async (list: RemoteSchedule[] | Error) => {
      expect(refreshes).toHaveLength(1);
      await act(async () => (list instanceof Error ? refreshes[0]!.reject(list) : refreshes[0]!.resolve(list)));
      await flush();
    };

    beforeEach(async () => {
      refreshes = [];
      write = (channel, args) => {
        if (channel === 'maker:schedule:create') return { ...(args[0] as object), id: 'created-1', status: 'active', updatedAt: 2_000 };
        if (channel === 'maker:schedule:update') return { ...daily, ...(args[1] as object), updatedAt: 2_000 };
        if (channel === 'maker:schedule:pause') return { ...daily, status: 'paused', updatedAt: 2_000 };
        return channel === 'maker:schedule:list-runs' ? [] : { ok: true };
      };
      let changed = false;
      h.invoke.mockImplementation(async (deviceId: string, channel: string, args: unknown[] = []) => {
        if (channel === 'maker:schedule:get-inflight-count') return 0;
        if (channel !== 'maker:schedule:list') {
          changed ||= channel !== 'maker:schedule:list-runs';
          return write(channel, args);
        }
        if (deviceId !== 'mac-1') return [{ ...daily, id: 'win-sched', name: 'Workstation check' }];
        if (!changed) return [daily];
        return new Promise<RemoteSchedule[]>((resolve, reject) => refreshes.push({ resolve, reject }));
      });
      await act(async () => root.render(<AutomationsScreen />));
      await flush();
    });

    it('closes a create form once the computer confirms, then follows the refreshed list', async () => {
      await create();
      expect(find('automations.formSheet')).toBeNull();
      expect(row('created-1')?.textContent).toContain('Weekly digest');
      await settleRefresh([daily, { ...daily, id: 'created-1', name: 'Name from the computer' }]);
      expect(row('created-1')?.textContent).toContain('Name from the computer');
      expect(calls('maker:schedule:create')).toHaveLength(1);
    });

    it('closes an edit form once the computer confirms and shows the saved name', async () => {
      await click('automations.row.sched-1');
      await click('automations.detail.edit');
      await type('automations.form.name', 'Renamed check');
      await click('automations.form.submit');
      expect(find('automations.formSheet')).toBeNull();
      expect(row('sched-1')?.textContent).toContain('Renamed check');
      expect(container.querySelectorAll('[data-testid="automations.row.sched-1"]')).toHaveLength(1);
    });

    it('keeps the full prompt when editing again right after a save', async () => {
      await click('automations.row.sched-1');
      await click('automations.detail.edit');
      await type('automations.form.prompt', 'Updated prompt');
      await click('automations.form.submit');
      await click('automations.row.sched-1');
      await click('automations.detail.edit');
      expect((find('automations.form.prompt') as HTMLInputElement).value).toBe('Updated prompt');
      expect(calls('maker:schedule:get')).toHaveLength(0);
    });

    it.each(['create', 'edit'])('ignores a second save tap while the %s form is closing', async (mode) => {
      h.sheetsStayWhileClosing = true;
      if (mode === 'create') await create();
      else {
        await click('automations.row.sched-1');
        await click('automations.detail.edit');
        await click('automations.form.submit');
      }
      await click('automations.form.submit');
      expect(calls('maker:schedule:create')).toHaveLength(mode === 'create' ? 1 : 0);
      expect(calls('maker:schedule:update')).toHaveLength(mode === 'edit' ? 1 : 0);
    });

    it('keeps the saved automation and reports the computer when the refresh fails', async () => {
      await create();
      await settleRefresh(new Error('list failed'));
      expect(find('automations.formSheet')).toBeNull();
      expect(row('created-1')).not.toBeNull();
      expect(find('automations.retryFailedDevices')).not.toBeNull();
      expect(h.alert).not.toHaveBeenCalled();
      expect(calls('maker:schedule:create')).toHaveLength(1);
    });

    it('keeps the form and its content when the save itself fails', async () => {
      write = () => { throw new Error('save rejected'); };
      await create();
      expect((find('automations.form.name') as HTMLInputElement).value).toBe('Weekly digest');
      expect((find('automations.form.prompt') as HTMLInputElement).value).toBe('Summarize commits');
      expect(find('automations.form.error')?.textContent).toContain('save rejected');
      expect(refreshes).toHaveLength(0);
    });

    it('flips the switch at once and keeps the row in place until the refresh ends', async () => {
      const switchedOn = () => find('automations.switch.sched-1')?.getAttribute('aria-checked') === 'true';
      const rowIds = () =>
        Array.from(container.querySelectorAll('[data-testid^="automations.row."]')).map((el) =>
          el.getAttribute('data-testid'),
        );
      expect(rowIds()).toEqual(['automations.row.sched-1', 'automations.row.win-sched']);
      await click('automations.switch.sched-1');
      await act(async () => find('automations.switch.sched-1')?.click());
      await flush();
      expect(calls('maker:schedule:pause')).toHaveLength(1);
      expect(calls('maker:schedule:resume')).toHaveLength(0);
      expect(switchedOn()).toBe(false);
      expect(rowIds()).toEqual(['automations.row.sched-1', 'automations.row.win-sched']);
      await click('automations.filter.paused');
      expect(row('sched-1')).toBeNull();
      await click('automations.filter.all');
      expect(rowIds()).toEqual(['automations.row.sched-1', 'automations.row.win-sched']);
      await settleRefresh([{ ...daily, status: 'paused', updatedAt: 2_000 }]);
      expect(rowIds()).toEqual(['automations.row.win-sched', 'automations.row.sched-1']);
      expect(switchedOn()).toBe(false);
      await click('automations.filter.paused');
      expect(row('sched-1')).not.toBeNull();
    });

    it('turns the switch back on when the computer refuses the pause', async () => {
      const refused = Promise.withResolvers<never>();
      write = () => refused.promise;
      const switchedOn = () => find('automations.switch.sched-1')?.getAttribute('aria-checked') === 'true';
      expect(switchedOn()).toBe(true);
      await click('automations.switch.sched-1');
      expect(switchedOn()).toBe(false);
      await act(async () => refused.reject(new Error('pause refused')));
      await flush();
      expect(switchedOn()).toBe(true);
      expect(h.alert).toHaveBeenCalled();
    });

    it('sends one run for repeated taps and unlocks after the refresh ends', async () => {
      await click('automations.swipeRun.sched-1');
      await click('automations.swipeRun.sched-1');
      expect(calls('maker:schedule:run-now')).toHaveLength(1);
      await settleRefresh([daily]);
      expect(find('automations.switch.sched-1')).not.toBeNull();
    });

    it('stores only the fields the computer sends in its list', async () => {
      const listed = {
        id: 'sched-1', name: 'Daily check', status: 'active', executionMode: 'script', source: 'user',
        projectConfigId: 'config-1', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true,
        manual: false, intervalMs: 60_000, agentKind: 'codex', workspaceKind: 'project', workingDir: '/repo',
        targetSessionId: 'task-1', persistentSession: true, silentWhenIdle: true, createdAt: 1, updatedAt: 2_000,
        lastFiredAt: 2, lastFinishedAt: 3, nextFireAt: 4, expireAt: 5,
      };
      write = () => ({
        ...listed, prompt: 'private prompt', preRunHook: { command: 'private hook' },
        scriptConfig: { command: 'private command' }, webhookTrigger: { endpointId: 'private endpoint' },
        groupDelivery: { groupId: 'private group' }, notify: { desktop: true }, jobConfig: { note: 'private job' },
      });
      const setItem = vi.fn(async (_key: string, _value: string) => {});
      installAutomationsCacheStorage({ getItem: async () => null, setItem, removeItem: async () => {}, getAllKeys: async () => [] });
      try {
        await click('automations.row.sched-1');
        await click('automations.detail.edit');
        await click('automations.form.submit');
        await flushAutomationsCache();
        const stored = setItem.mock.calls.at(-1)![1];
        expect(stored).not.toContain('private');
        expect(JSON.parse(stored).byDevice['mac-1'].schedules).toEqual([{ ...listed, summaryOnly: true }]);
      } finally {
        installAutomationsCacheStorage(null);
      }
    });

    it('removes a deleted automation', async () => {
      await click('automations.swipeDelete.sched-1');
      const buttons = h.alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>;
      await act(async () => buttons[1]?.onPress?.());
      await flush();
      expect(calls('maker:schedule:delete')).toHaveLength(1);
      expect(row('sched-1')).toBeNull();
      expect(row('win-sched')).not.toBeNull();
    });

    it('does not let a late refresh change another computer', async () => {
      await create();
      await click('automations.computerButton');
      await click('automations.computerOption.win-2');
      await settleRefresh([daily, { ...daily, id: 'late-1' }]);
      expect(row('win-sched')).not.toBeNull();
      expect(row('late-1')).toBeNull();
    });

    it('does not let a late refresh reach another account', async () => {
      await create();
      await act(async () => root.unmount());
      root = createRoot(container);
      h.accountGeneration = 2;
      h.accountKey = 'u2';
      const late = refreshes[0]!;
      h.invoke.mockImplementation(async (_deviceId: string, channel: string) => (channel === 'maker:schedule:list' ? [] : null));
      await act(async () => root.render(<AutomationsScreen />));
      await flush();
      await act(async () => late.resolve([{ ...daily, id: 'late-1' }]));
      await flush();
      expect(row('late-1')).toBeNull();
      expect(row('created-1')).toBeNull();
    });
  });

  it('acquires focused sessions subscriptions for online computers and releases them on offline/blur', async () => {
    h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [];
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect(h.subscribe).toHaveBeenCalledWith(expect.stringMatching(/^automations:mac-1:focus:/), 'mac-1', ['sessions']);
    expect(h.subscribe).toHaveBeenCalledWith(expect.stringMatching(/^automations:win-2:focus:/), 'win-2', ['sessions']);
    expect(h.subscribe).toHaveBeenCalledTimes(2);

    h.presence.set('win-2', false);
    h.presenceVersion = 2;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect(h.unsubscribe).toHaveBeenCalledWith(expect.stringMatching(/^automations:win-2:focus:/), 'win-2', ['sessions']);
    expect(h.subscribe).toHaveBeenCalledTimes(2);

    h.focused = false;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect(h.unsubscribe).toHaveBeenCalledWith(expect.stringMatching(/^automations:mac-1:focus:/), 'mac-1', ['sessions']);
  });

  it('preserves form draft, computer selection, and saving state across background presence updates', async () => {
    h.devices = [
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
      { deviceId: 'pc-2', name: 'XD-PC', platform: 'win32', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('mac-1', true);
    h.presence.set('pc-2', true);

    let resolveCreate!: () => void;
    h.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') return Promise.resolve([]);
      if (channel === 'maker:schedule:create') {
        return new Promise((resolve) => {
          resolveCreate = () => resolve({ id: 'created-stable' });
        });
      }
      return Promise.resolve(null);
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    const createBtn = container.querySelector('[data-testid="automations.headerCreate"]') as HTMLDivElement;
    await act(async () => createBtn.click());
    await flush();

    const deviceDropdown = container.querySelector('[data-testid="automations.form.deviceDropdown"]') as HTMLDivElement;
    await act(async () => deviceDropdown.click());
    const pcOption = container.querySelector('[data-testid="automations.form.device.pc-2"]') as HTMLDivElement;
    await act(async () => pcOption.click());

    const nameInput = container.querySelector('[data-testid="automations.form.name"]') as HTMLInputElement;
    const promptInput = container.querySelector('[data-testid="automations.form.prompt"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(nameInput, 'Keep My Draft');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(promptInput, 'Run nightly audit');
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    h.presence.set('mac-1', false);
    h.presenceVersion = 2;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect((container.querySelector('[data-testid="automations.form.name"]') as HTMLInputElement).value).toBe('Keep My Draft');
    expect((container.querySelector('[data-testid="automations.form.prompt"]') as HTMLInputElement).value).toBe('Run nightly audit');

    const submitBtn = container.querySelector('[data-testid="automations.form.submit"]') as HTMLDivElement;
    await act(async () => submitBtn.click());
    await flush();
    expect(submitBtn.getAttribute('data-disabled')).toBe('true');

    h.presence.set('mac-1', true);
    h.presenceVersion = 3;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    expect(container.querySelector('[data-testid="automations.form.submit"]')?.getAttribute('data-disabled')).toBe('true');

    await act(async () => resolveCreate());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith(
      'pc-2',
      'maker:schedule:create',
      [expect.objectContaining({ name: 'Keep My Draft', prompt: 'Run nightly audit' })],
    );
  });

  it('blocks opening edit with stale cached config when desktop updatedAt advanced and detail refresh fails', async () => {
    h.devices = [
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('mac-1', true);

    let listVersion = 1;
    let failGet = false;
    h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') {
        return [
          {
            id: 'sched-1',
            name: listVersion === 1 ? 'Old Title' : 'New Desktop Title',
            status: 'active',
            cronExpr: listVersion === 1 ? '0 9 * * *' : '0 10 * * *',
            timezone: 'Asia/Shanghai',
            recurring: true,
            updatedAt: listVersion === 1 ? 1_000 : 2_000,
            summaryOnly: true,
          } satisfies RemoteSchedule,
        ];
      }
      if (channel === 'maker:schedule:get') {
        if (failGet) throw new Error('network timeout');
        return {
          id: 'sched-1',
          name: 'Old Title',
          prompt: 'Old cached prompt',
          status: 'active',
          cronExpr: '0 9 * * *',
          timezone: 'Asia/Shanghai',
          recurring: true,
          updatedAt: 1_000,
        } satisfies RemoteSchedule;
      }
      if (channel === 'maker:schedule:list-runs') return [];
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    const row = container.querySelector('[data-testid="automations.row.sched-1"]') as HTMLDivElement;
    await act(async () => row.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.detail.prompt"]')?.textContent).toBe('Old cached prompt');

    listVersion = 2;
    failGet = true;
    await act(async () => {
      remoteScheduleEventStore.apply('mac-1', { type: 'changed', scheduleId: 'sched-1' });
    });
    h.focused = false;
    await act(async () => root.render(<AutomationsScreen />));
    h.focused = true;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect(container.querySelector('[data-testid="automations.detail.prompt"]')).toBeNull();
    expect(container.querySelector('[data-testid="automations.detail.configError"]')).not.toBeNull();

    const editBtn = container.querySelector('[data-testid="automations.detail.edit"]') as HTMLDivElement;
    await act(async () => editBtn.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.formSheet"]')).toBeNull();
    expect(h.alert).toHaveBeenCalledWith('automations.title', 'automations.detail.loadConfigError');
  });

  it.each(['select B', 'edit B', 'create', 'late error', 'leave and return to A', 'close', 'blur', 'unmount', 'keep A', 'current error'])(
    'honors the current automation edit intent after a delayed config read: %s',
    async scenario => {
      h.viewportWidth = scenario === 'close' ? 390 : 900;
      h.platform = 'android';
      h.devices = [h.devices[0]];
      const a: RemoteSchedule = {
        id: 'a', name: 'A', status: 'active', kind: 'cron', cronExpr: '0 9 * * *',
        timezone: 'Asia/Shanghai', recurring: true, summaryOnly: true, updatedAt: 11, lastFiredAt: 1000,
      };
      const fullA = { ...a, summaryOnly: undefined, prompt: 'A config' };
      const fullB = { ...fullA, id: 'b', name: 'B', prompt: 'B config', lastFiredAt: 900 };
      let attempts = 0;
      let release!: () => void;
      h.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[] = []) => {
        if (channel === 'maker:schedule:list') return [a, fullB];
        if (channel === 'maker:schedule:list-runs') return [];
        if (channel === 'maker:schedule:get' && args[0] === 'a') {
          if (++attempts === 1) throw new Error('initial read failed');
          await new Promise<void>(resolve => { release = resolve; });
          if (['late error', 'unmount', 'current error'].includes(scenario)) throw new Error('late read failed');
          return fullA;
        }
        return null;
      });
      const element = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      const click = async (id: string) => { await act(async () => element(id)!.click()); await flush(); };
      await act(async () => root.render(<AutomationsScreen />));
      await flush();
      if (scenario === 'close') await click('automations.row.a');
      expect(element('automations.detail.configError')).not.toBeNull();
      await click('automations.detail.edit');
      expect(attempts).toBe(2);
      if (['select B', 'edit B', 'late error', 'leave and return to A'].includes(scenario)) await click('automations.row.b');
      if (scenario === 'edit B') {
        await click('automations.detail.edit');
        const field = element('automations.form.prompt') as HTMLInputElement;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'B unsaved edit');
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(field.value).toBe('B unsaved edit');
      }
      if (scenario === 'close') await click('sheetModal.requestClose');
      if (scenario === 'create') await click('automations.headerCreate');
      if (scenario === 'leave and return to A') await click('automations.row.a');
      if (scenario === 'blur') {
        h.focused = false;
        await act(async () => root.render(<AutomationsScreen />));
      }
      if (scenario === 'unmount') await act(async () => root.render(null));
      await act(async () => release());
      await flush();
      const prompt = element('automations.form.prompt') as HTMLInputElement | null;
      if (scenario === 'edit B') expect(prompt?.value).toBe('B unsaved edit');
      else if (scenario === 'create') expect(prompt?.value).toBe('');
      else if (scenario === 'keep A') expect(prompt?.value).toBe('A config');
      else expect(element('automations.formSheet')).toBeNull();
      if (scenario === 'leave and return to A') {
        await click('automations.detail.edit');
        expect((element('automations.form.prompt') as HTMLInputElement).value).toBe('A config');
      }
      if (scenario === 'current error') expect(h.alert).toHaveBeenCalledWith('automations.title', 'automations.detail.loadConfigError');
      else expect(h.alert).not.toHaveBeenCalled();
      expect(h.invoke.mock.calls.some(([, channel]) =>
        ['maker:schedule:create', 'maker:schedule:update', 'maker:schedule:run-now'].includes(channel),
      )).toBe(false);
    },
  );

  it('does not let another computer run event cancel the selected computer debounced runs refresh', async () => {
    vi.useFakeTimers();
    try {
      h.invoke.mockImplementation(async (deviceId: string, channel: string) => {
        if (channel === 'maker:schedule:list') {
          return deviceId === 'mac-1'
            ? [
                {
                  id: 'sched-a',
                  name: 'Mac Schedule',
                  prompt: 'Check PRs',
                  status: 'active',
                  cronExpr: '0 9 * * *',
                  timezone: 'Asia/Shanghai',
                  recurring: true,
                  updatedAt: 1_000,
                } satisfies RemoteSchedule,
              ]
            : [];
        }
        if (channel === 'maker:schedule:list-runs') return [];
        return null;
      });

      await act(async () => root.render(<AutomationsScreen />));
      await flush();

      const row = container.querySelector('[data-testid="automations.row.sched-a"]') as HTMLDivElement;
      await act(async () => row.click());
      await flush();

      const initialRunsCalls = h.invoke.mock.calls.filter(
        (call) => call[0] === 'mac-1' && call[1] === 'maker:schedule:list-runs',
      ).length;
      expect(initialRunsCalls).toBe(1);

      await act(async () => {
        remoteScheduleEventStore.apply('mac-1', { type: 'completed', scheduleId: 'sched-a', runId: 'run-a' });
      });

      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      await act(async () => {
        remoteScheduleEventStore.apply('win-2', { type: 'completed', scheduleId: 'sched-b', runId: 'run-b' });
      });

      await act(async () => {
        vi.advanceTimersByTime(650);
      });
      await flush();

      const finalRunsCalls = h.invoke.mock.calls.filter(
        (call) => call[0] === 'mac-1' && call[1] === 'maker:schedule:list-runs',
      ).length;
      expect(finalRunsCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hydrates cached schedules on re-entry without initial spinner flicker and isolates cache across accounts', async () => {
    const cachedSchedule: RemoteSchedule = {
      id: 'cached-1',
      name: 'Cached Schedule',
      status: 'active',
      lastFiredAt: 10_000,
      summaryOnly: true,
    };
    const refreshedSchedule: RemoteSchedule = {
      id: 'refreshed-1',
      name: 'Refreshed Schedule',
      status: 'active',
      lastFiredAt: 20_000,
      summaryOnly: true,
    };

    h.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') {
        return deviceId === 'mac-1' ? [cachedSchedule] : [];
      }
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    expect(container.querySelector('[data-testid="automations.row.cached-1"]')).not.toBeNull();

    await act(async () => root.unmount());
    root = createRoot(container);

    let resolveRefresh!: (items: RemoteSchedule[]) => void;
    h.devices = [];
    h.devicesLoading = true;
    h.invoke.mockImplementation((deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list' && deviceId === 'mac-1') {
        return new Promise<RemoteSchedule[]>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return Promise.resolve([]);
    });

    await act(async () => root.render(<AutomationsScreen />));

    expect(container.querySelector('[data-testid="automations.row.cached-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="spinner"]')).toBeNull();

    await act(async () => resolveRefresh([refreshedSchedule]));
    await flush();
    expect(container.querySelector('[data-testid="automations.row.refreshed-1"]')).not.toBeNull();

    await act(async () => root.unmount());
    root = createRoot(container);
    h.accountGeneration = 2;
    h.accountKey = 'u2';
    h.devices = [];
    h.devicesLoading = true;
    h.invoke.mockImplementation(() => new Promise(() => undefined));

    await act(async () => root.render(<AutomationsScreen />));
    expect(container.querySelector('[data-testid="automations.row.refreshed-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="automations.row.cached-1"]')).toBeNull();
  });

  function automationRow(deviceId: string) {
    return container.querySelector(`[data-testid="automations.row.scope-${deviceId}"]`);
  }

  function mockScopeSchedules() {
    h.invoke.mockImplementation(async (deviceId: string, channel: string) => channel === 'maker:schedule:list'
      ? [{ id: `scope-${deviceId}`, name: `Schedule for ${deviceId}`, status: 'active' }]
      : []);
  }

  it.each(['contains', 'omits'] as const)('waits for the directory before clearing the requested computer when it eventually %s it', async (outcome) => {
    mockScopeSchedules();
    const [mac, pc] = h.devices;
    h.devices = [mac!];
    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    expect(automationRow('mac-1')).not.toBeNull();

    await act(async () => root.unmount());
    root = createRoot(container);
    h.devices = [];
    h.devicesLoading = true;
    await act(async () => root.render(<AutomationsScreen initialDeviceId="win-2" />));
    await flush();
    expect(automationRow('mac-1')).toBeNull();
    expect(container.querySelector('[data-testid="spinner"]')).not.toBeNull();

    h.devicesLoading = false;
    h.devicesError = 'Directory unavailable';
    await act(async () => root.render(<AutomationsScreen initialDeviceId="win-2" />));
    expect(container.textContent).toContain('Directory unavailable');
    expect(automationRow('mac-1')).toBeNull();

    h.devicesError = null;
    h.devices = outcome === 'contains' ? [mac!, pc!] : [mac!];
    await act(async () => root.render(<AutomationsScreen initialDeviceId="win-2" />));
    await flush();
    expect(Boolean(automationRow('win-2'))).toBe(outcome === 'contains');
    expect(Boolean(automationRow('mac-1'))).toBe(outcome === 'omits');
  });

  it('follows explicit computer switches and does not keep that filter in the unscoped directory', async () => {
    mockScopeSchedules();
    await act(async () => root.render(<AutomationsScreen initialDeviceId="win-2" />));
    await flush();
    expect(automationRow('win-2')).not.toBeNull();
    expect(automationRow('mac-1')).toBeNull();

    const mac = h.devices[0]!;
    const spare = { ...mac, deviceId: 'spare', name: 'Spare computer' };
    h.devices = [mac, spare];
    await act(async () => root.render(<AutomationsScreen initialDeviceId="mac-1" />));
    await flush();
    expect(automationRow('win-2')).toBeNull();
    expect(automationRow('spare')).toBeNull();
    expect(automationRow('mac-1')).not.toBeNull();

    await act(async () => root.render(<AutomationsScreen />));
    expect(automationRow('spare')).not.toBeNull();
    expect(automationRow('mac-1')).not.toBeNull();
  });

  it('keeps a manual All computers choice when a delayed device directory arrives', async () => {
    mockScopeSchedules();
    const cached = h.devices;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    await act(async () => root.unmount());
    root = createRoot(container);
    h.devices = [];
    h.devicesLoading = true;
    await act(async () => root.render(<AutomationsScreen initialDeviceId="spare" />));
    const computerPicker = container.querySelector<HTMLElement>('[data-testid="automations.computerButton"]')!;
    await act(async () => computerPicker.click());
    const all = container.querySelector<HTMLButtonElement>('[data-testid="automations.computerOption.all"]')!;
    await act(async () => all.click());
    expect(automationRow('mac-1')).not.toBeNull();
    expect(automationRow('win-2')).not.toBeNull();

    h.devicesLoading = false;
    h.devices = [...cached, { ...cached[0]!, deviceId: 'spare', name: 'Spare computer' }];
    await act(async () => root.render(<AutomationsScreen initialDeviceId="spare" />));
    await flush();
    expect(automationRow('mac-1')).not.toBeNull();
    expect(automationRow('win-2')).not.toBeNull();
    expect(automationRow('spare')).not.toBeNull();
  });

  it('keeps same-account cached schedules when device directory fetch fails, and clears on authoritative empty directory', async () => {
    const cachedSchedule: RemoteSchedule = {
      id: 'cached-err-1',
      name: 'Survives Directory Failure',
      status: 'active',
      lastFiredAt: 10_000,
      summaryOnly: true,
    };

    h.invoke.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') {
        return deviceId === 'mac-1' ? [cachedSchedule] : [];
      }
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    expect(container.querySelector('[data-testid="automations.row.cached-err-1"]')).not.toBeNull();

    await act(async () => root.unmount());
    root = createRoot(container);
    h.devices = [];
    h.devicesLoading = true;
    h.devicesError = null;

    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    expect(container.querySelector('[data-testid="automations.row.cached-err-1"]')).not.toBeNull();

    h.devices = [];
    h.devicesLoading = false;
    h.devicesError = 'directory unavailable';
    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    expect(container.querySelector('[data-testid="automations.row.cached-err-1"]')).not.toBeNull();
    expect(container.textContent).toContain('directory unavailable');

    h.devices = [];
    h.devicesLoading = false;
    h.devicesError = null;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    expect(container.querySelector('[data-testid="automations.row.cached-err-1"]')).toBeNull();
  });

  it('sends the empty-state Connect computer action through the guarded push and never through the raw router', async () => {
    h.devices = [];
    h.invoke.mockImplementation(async () => []);
    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    const connect = container.querySelector('[data-testid="automations.empty.connectComputer"]');
    expect(connect, 'the no-computer empty state offers Connect computer').not.toBeNull();
    await act(async () => {
      (connect as HTMLButtonElement).click();
      (connect as HTMLButtonElement).click();
    });
    await flush();
    expect.soft(h.routerPush).not.toHaveBeenCalled();
    expect.soft(h.push).toHaveBeenCalledTimes(2);
    expect(h.push).toHaveBeenNthCalledWith(1, '/devices/manage');
    expect(h.push).toHaveBeenNthCalledWith(2, '/devices/manage');
  });

  it.each([
    { executionMode: 'script' as const, shown: false },
    { executionMode: 'agent' as const, shown: true },
  ])('shows reuse and silent options only when they apply ($executionMode)', async ({ executionMode, shown }) => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await act(async () => root.render(
      <AutomationFormSheet
        visible
        mode="edit"
        initialDeviceId="mac-1"
        initialSchedule={{ ...optionsSchedule, executionMode }}
        targets={[{ deviceId: 'mac-1', deviceName: 'MacBook', online: true }]}
        onSubmit={onSubmit}
        onClose={vi.fn()}
      />,
    ));
    await flush();

    expect(container.querySelector('[data-testid="automations.form.persistent"]') !== null).toBe(shown);
    expect(container.querySelector('[data-testid="automations.form.silentWhenIdle"]') !== null).toBe(shown);
    expect(container.textContent?.includes('automations.form.optionsHint')).toBe(shown);

    await act(async () => (container.querySelector('[data-testid="automations.form.submit"]') as HTMLButtonElement).click());
    await flush();
    expect(onSubmit).toHaveBeenCalledWith('mac-1', expect.objectContaining({
      persistentSession: shown,
      silentWhenIdle: shown,
    }));
  });

  it.each([
    { presses: 1, expected: { persistentSession: false, targetSessionId: null } },
    { presses: 2, expected: { persistentSession: true, targetSessionId: 'persist-1' } },
  ])('saves the reuse binding after $presses presses of the reuse row', async ({ presses, expected }) => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await act(async () => root.render(
      <AutomationFormSheet
        visible
        mode="edit"
        initialDeviceId="mac-1"
        initialSchedule={{ ...optionsSchedule, targetSessionId: 'persist-1' }}
        targets={[{ deviceId: 'mac-1', deviceName: 'MacBook', online: true }]}
        onSubmit={onSubmit}
        onClose={vi.fn()}
      />,
    ));
    await flush();
    const row = container.querySelector('[data-testid="automations.form.persistent"]')!.parentElement!;
    for (let press = 0; press < presses; press += 1) await act(async () => row.click());
    await act(async () => (container.querySelector('[data-testid="automations.form.submit"]') as HTMLButtonElement).click());
    await flush();
    expect(onSubmit).toHaveBeenCalledWith('mac-1', expect.objectContaining(expected));
  });

  it('disables autocorrect and auto-capitalisation on the automation search field', async () => {
    h.invoke.mockImplementation(async () => []);
    await act(async () => root.render(<AutomationsScreen />));
    await flush();
    const search = container.querySelector('[data-testid="automations.search"]');
    expect(search?.getAttribute('data-autocapitalize')).toBe('none');
    expect(search?.getAttribute('data-autocorrect')).toBe('false');
  });

  it('sends notify.desktop based on target supportsScheduleDesktopNotification on create and edit', async () => {
    const submitNewAutomation = async (
      name: string,
      capabilitiesReply: (agentKind: unknown, opts?: { requestTimeoutMs?: number }) => Promise<unknown>,
      options?: { seedCodexCache?: boolean; expectCreate?: boolean },
    ): Promise<{
      desktop: boolean | undefined;
      sawCapabilitiesBeforeCreate: boolean;
      probedAgents: unknown[];
      probeTimeouts: Array<number | undefined>;
      createCalls: number;
      submitStillDisabled: boolean;
    }> => {
      resetAgentCapabilitiesCache();
      clearAutomationsMemoryCache();
      if (options?.seedCodexCache) {
        commitAgentCapabilities(
          'mac-1',
          'codex',
          getAgentCapabilitiesGeneration('mac-1'),
          { supportsScheduleDesktopNotification: false } as never,
          { supportsScheduleDesktopNotification: false },
        );
      }
      h.invoke.mockReset();
      const order: string[] = [];
      const probedAgents: unknown[] = [];
      const probeTimeouts: Array<number | undefined> = [];
      h.invoke.mockImplementation(
        async (
          _deviceId: string,
          channel: string,
          args: unknown[] = [],
          opts?: { requestTimeoutMs?: number },
        ) => {
          order.push(channel);
          if (channel === 'maker:schedule:list') return [];
          if (channel === 'maker:get-capabilities') {
            probedAgents.push(args[0]);
            probeTimeouts.push(opts?.requestTimeoutMs);
            return capabilitiesReply(args[0], opts);
          }
          if (channel === 'maker:schedule:create') return { id: 'created-cap', ...(args[0] as object) };
          return null;
        },
      );

      await act(async () => root.render(<AutomationsScreen initialDeviceId="mac-1" />));
      await flush();

      const createBtn = container.querySelector('[data-testid="automations.headerCreate"]') as HTMLDivElement;
      await act(async () => createBtn.click());
      await flush();

      const nameInput = container.querySelector('[data-testid="automations.form.name"]') as HTMLInputElement;
      const promptInput = container.querySelector('[data-testid="automations.form.prompt"]') as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(nameInput, name);
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        setter.call(promptInput, 'Run standalone check');
        promptInput.dispatchEvent(new Event('input', { bubbles: true }));
      });

      const submitBtn = container.querySelector('[data-testid="automations.form.submit"]') as HTMLButtonElement;
      await act(async () => submitBtn.click());
      await flush();

      const createCalls = h.invoke.mock.calls.filter((call) => call[1] === 'maker:schedule:create');
      if (options?.expectCreate !== false) {
        expect(createCalls.length).toBe(1);
      }
      const capIndex = order.indexOf('maker:get-capabilities');
      const createIndex = order.indexOf('maker:schedule:create');
      const payload = (createCalls[0]?.[2] as Array<{ notify?: { desktop?: boolean } }> | undefined)?.[0];
      const submitStillDisabled =
        (container.querySelector('[data-testid="automations.form.submit"]') as HTMLButtonElement | null)?.disabled
        ?? false;

      await act(async () => root.unmount());
      root = createRoot(container);
      return {
        desktop: payload?.notify?.desktop,
        sawCapabilitiesBeforeCreate: capIndex !== -1 && capIndex < createIndex,
        probedAgents,
        probeTimeouts,
        createCalls: createCalls.length,
        submitStillDisabled,
      };
    };

    const standalone = await submitNewAutomation('Standalone Host Job', async () => ({
      supportsScheduleDesktopNotification: false,
    }));
    expect(standalone).toEqual({
      desktop: false,
      sawCapabilitiesBeforeCreate: true,
      probedAgents: ['claude-code'],
      probeTimeouts: [4_000],
      createCalls: 1,
      submitStillDisabled: false,
    });

    const codexOnly = await submitNewAutomation('Codex Only Host Job', async (agentKind) => {
      if (agentKind === 'claude-code') throw new Error("Agent 'claude-code' is not registered");
      if (agentKind === 'codex') return { supportsScheduleDesktopNotification: false };
      throw new Error('unexpected agent');
    });
    expect(codexOnly.desktop).toBe(false);
    expect(codexOnly.sawCapabilitiesBeforeCreate).toBe(true);
    expect(codexOnly.probedAgents).toEqual(['claude-code', 'codex']);
    expect(codexOnly.probeTimeouts.every((ms) => typeof ms === 'number' && ms > 0 && ms <= 4_000)).toBe(true);

    const piOnly = await submitNewAutomation('Pi Only Host Job', async (agentKind) => {
      if (agentKind === 'claude-code' || agentKind === 'codex') {
        throw new Error(`Agent '${String(agentKind)}' is not registered`);
      }
      if (agentKind === 'pi') return { supportsScheduleDesktopNotification: false };
      throw new Error('unexpected agent');
    });
    expect(piOnly.desktop).toBe(false);
    expect(piOnly.sawCapabilitiesBeforeCreate).toBe(true);
    expect(piOnly.probedAgents).toEqual(['claude-code', 'codex', 'pi']);
    expect(piOnly.probeTimeouts.every((ms) => typeof ms === 'number' && ms > 0 && ms <= 4_000)).toBe(true);

    let fakeNow = 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const budgetBounded = await submitNewAutomation('Budget Bounded Fallback Job', async (agentKind) => {
        if (agentKind === 'claude-code') {
          fakeNow += 3_200;
          throw new Error("Agent 'claude-code' is not registered");
        }
        if (agentKind === 'codex') {
          fakeNow += 2_000;
          throw new Error("Agent 'codex' is not registered");
        }
        throw new Error('must not probe after 5s budget exhausted');
      });
      expect(budgetBounded.desktop).toBe(true);
      expect(budgetBounded.probedAgents).toEqual(['claude-code', 'codex']);
      expect(budgetBounded.probeTimeouts).toEqual([4_000, 1_800]);
      expect(budgetBounded.createCalls).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }

    const cachedCodex = await submitNewAutomation(
      'Cached Codex Host Job',
      async () => {
        throw new Error('should not probe when fresh cache exists');
      },
      { seedCodexCache: true },
    );
    expect(cachedCodex).toEqual({
      desktop: false,
      sawCapabilitiesBeforeCreate: false,
      probedAgents: [],
      probeTimeouts: [],
      createCalls: 1,
      submitStillDisabled: false,
    });

    const desktop = await submitNewAutomation('Desktop Embedded Job', async () => ({
      supportsScheduleDesktopNotification: true,
    }));
    expect(desktop.desktop).toBe(true);
    expect(desktop.sawCapabilitiesBeforeCreate).toBe(true);
    expect(desktop.probeTimeouts).toEqual([4_000]);

    const legacyChannel = await submitNewAutomation('Legacy Host Channel Job', async () => {
      throw Object.assign(new Error("channel 'maker:get-capabilities' not allowed remotely"), {
        code: 'CHANNEL_NOT_ALLOWED',
      });
    });
    expect(legacyChannel).toEqual({
      desktop: true,
      sawCapabilitiesBeforeCreate: true,
      probedAgents: ['claude-code'],
      probeTimeouts: [4_000],
      createCalls: 1,
      submitStillDisabled: false,
    });

    const legacyMissingField = await submitNewAutomation('Legacy Host Missing Field Job', async () => ({}));
    expect(legacyMissingField.desktop).toBe(true);
    expect(legacyMissingField.createCalls).toBe(1);

    const timedOut = await submitNewAutomation('Timed Out Probe Job', async () => {
      throw Object.assign(new Error('timed out'), { code: 'INVOKE_TIMEOUT' });
    });
    expect(timedOut).toEqual({
      desktop: true,
      sawCapabilitiesBeforeCreate: true,
      probedAgents: ['claude-code'],
      probeTimeouts: [4_000],
      createCalls: 1,
      submitStillDisabled: false,
    });

    const offline = await submitNewAutomation(
      'Offline Probe Job',
      async () => {
        throw Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' });
      },
      { expectCreate: false },
    );
    expect(offline).toEqual({
      desktop: undefined,
      sawCapabilitiesBeforeCreate: false,
      probedAgents: ['claude-code'],
      probeTimeouts: [4_000],
      createCalls: 0,
      submitStillDisabled: false,
    });

    const revoked = await submitNewAutomation(
      'Revoked Probe Job',
      async () => {
        throw Object.assign(new Error('access revoked'), { code: 'ACCESS_REVOKED' });
      },
      { expectCreate: false },
    );
    expect(revoked).toEqual({
      desktop: undefined,
      sawCapabilitiesBeforeCreate: false,
      probedAgents: ['claude-code'],
      probeTimeouts: [4_000],
      createCalls: 0,
      submitStillDisabled: false,
    });

    resetAgentCapabilitiesCache();
    clearAutomationsMemoryCache();
    h.invoke.mockReset();
    const existing: RemoteSchedule = {
      id: 'host-edit-1',
      name: 'Existing Host Job',
      prompt: 'Old prompt',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      agentKind: 'codex',
      status: 'active',
    };
    const editProbes: Array<[unknown, number | undefined]> = [];
    h.invoke.mockImplementation(
      async (
        _deviceId: string,
        channel: string,
        args: unknown[] = [],
        opts?: { requestTimeoutMs?: number },
      ) => {
        if (channel === 'maker:schedule:list') return [existing];
        if (channel === 'maker:schedule:list-runs') return [];
        if (channel === 'maker:get-capabilities') {
          editProbes.push([args[0], opts?.requestTimeoutMs]);
          return { supportsScheduleDesktopNotification: false };
        }
        if (channel === 'maker:schedule:update') return { ...existing, ...(args[1] as object) };
        return null;
      },
    );

    await act(async () => root.render(<AutomationsScreen initialDeviceId="mac-1" />));
    await flush();

    const row = container.querySelector('[data-testid="automations.row.host-edit-1"]') as HTMLDivElement;
    await act(async () => row.click());
    await flush();
    const editBtn = container.querySelector('[data-testid="automations.detail.edit"]') as HTMLDivElement;
    await act(async () => editBtn.click());
    await flush();
    const submitBtn = container.querySelector('[data-testid="automations.form.submit"]') as HTMLButtonElement;
    await act(async () => submitBtn.click());
    await flush();

    const updateCall = h.invoke.mock.calls.find((call) => call[1] === 'maker:schedule:update');
    expect(updateCall).toBeDefined();
    expect((updateCall![2] as [string, { notify?: { desktop?: boolean } }])[1].notify?.desktop).toBe(false);
    expect(editProbes).toEqual([['codex', 4_000]]);
  });

  it.each(['', 'peer-device'])('clears a fresh explicit model route on the wire when switching to follow default (%j)', async (location) => {
    const configured = {
      id: 'sched-model',
      name: 'Modeled check',
      prompt: 'Check status',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'codex',
      modelAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
      modelAgentDeviceId: location,
      workspaceKind: 'dialogue',
      status: 'active',
      updatedAt: 1_000,
      notify: { desktop: false, feishu: false },
    } as RemoteSchedule;
    h.invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[] = []) => {
      if (channel === 'maker:schedule:list') return [configured];
      if (channel === 'maker:schedule:list-runs') return [];
      if (channel === 'maker:schedule:update') return { ...configured, ...(args[1] as object), updatedAt: 2_000 };
      return null;
    });
    await act(async () => root.render(<AutomationsScreen initialDeviceId="mac-1" />));
    await flush();
    const click = async (testID: string) => {
      const element = container.querySelector(`[data-testid="${testID}"]`) as HTMLElement | null;
      expect(element, testID).not.toBeNull();
      await act(async () => element!.click());
      await flush();
    };
    await click('automations.row.sched-model');
    await click('automations.detail.edit');
    await click('automations.form.model');
    await click('automations.form.modelSheet.pickFollow');
    await click('automations.form.submit');
    const updateCall = h.invoke.mock.calls.find((call) => call[1] === 'maker:schedule:update');
    expect(updateCall).toBeDefined();
    const wire = JSON.parse(JSON.stringify((updateCall![2] as unknown[])[1]));
    expect(wire).toMatchObject({
      modelAgentKind: null,
      model: null,
      providerId: null,
      effort: null,
      modelAgentDeviceId: null,
      fastMode: false,
    });
  });

  it.each([undefined, ''] as const)('keeps a script automation model route when saving an edit without touching it (%j)', async (modelAgentDeviceId) => {
    const configured = {
      id: 'sched-script',
      name: 'Dispatch',
      prompt: '',
      executionMode: 'script',
      scriptConfig: { command: 'echo ok', capabilities: [] },
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'codex',
      modelAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
      modelGroup: 'group-worker',
      ...(modelAgentDeviceId === undefined ? {} : { modelAgentDeviceId }),
      workspaceKind: 'project',
      workingDir: '/repo/example',
      status: 'active',
      updatedAt: 1_000,
      notify: { desktop: false, feishu: false },
    } as RemoteSchedule;
    h.invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[] = []) => {
      if (channel === 'maker:schedule:list') return [configured];
      if (channel === 'maker:schedule:list-runs') return [];
      if (channel === 'maker:schedule:update') return { ...configured, ...(args[1] as object), updatedAt: 2_000 };
      return null;
    });
    await act(async () => root.render(<AutomationsScreen initialDeviceId="mac-1" />));
    await flush();
    const click = async (testID: string) => {
      const element = container.querySelector(`[data-testid="${testID}"]`) as HTMLElement | null;
      expect(element, testID).not.toBeNull();
      await act(async () => element!.click());
      await flush();
    };
    const type = async (testID: string, value: string) => {
      const input = container.querySelector(`[data-testid="${testID}"]`) as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await click('automations.row.sched-script');
    await click('automations.detail.edit');
    await type('automations.form.name', 'Renamed dispatch');
    await click('automations.form.submit');
    const updateCall = h.invoke.mock.calls.find((call) => call[1] === 'maker:schedule:update');
    expect(updateCall).toBeDefined();
    const wire = JSON.parse(JSON.stringify((updateCall![2] as unknown[])[1]));
    expect(wire).toMatchObject({ name: 'Renamed dispatch' });
    expect(wire).not.toHaveProperty('modelGroup');
    if (modelAgentDeviceId === undefined) {
      for (const key of ['model', 'providerId', 'modelAgentKind', 'effort', 'fastMode', 'modelAgentDeviceId']) {
        expect(wire).not.toHaveProperty(key);
      }
    } else {
      expect(wire).toMatchObject({
        modelAgentDeviceId: '',
        modelAgentKind: 'codex',
        model: 'gpt-5.5',
        providerId: 'openai',
        effort: 'high',
        fastMode: true,
      });
    }
  });

  it('keeps a legacy bound automation provider when only renaming it', async () => {
    const configured = {
      id: 'sched-legacy-bound',
      name: 'Bound check',
      prompt: 'Check status',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'codex',
      targetSessionId: 'sess-1',
      model: 'gpt-5.5',
      providerId: 'openai',
      workspaceKind: 'dialogue',
      status: 'active',
      updatedAt: 1_000,
      notify: { desktop: false, feishu: false },
    } as RemoteSchedule;
    h.invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[] = []) => {
      if (channel === 'maker:schedule:list') return [configured];
      if (channel === 'maker:schedule:list-runs') return [];
      if (channel === 'maker:schedule:update') return { ...configured, ...(args[1] as object), updatedAt: 2_000 };
      return null;
    });
    await act(async () => root.render(<AutomationsScreen initialDeviceId="mac-1" />));
    await flush();
    const click = async (testID: string) => {
      const element = container.querySelector(`[data-testid="${testID}"]`) as HTMLElement | null;
      expect(element, testID).not.toBeNull();
      await act(async () => element!.click());
      await flush();
    };
    const type = async (testID: string, value: string) => {
      const input = container.querySelector(`[data-testid="${testID}"]`) as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await click('automations.row.sched-legacy-bound');
    await click('automations.detail.edit');
    await type('automations.form.name', 'Renamed bound');
    await click('automations.form.submit');
    const updateCall = h.invoke.mock.calls.find((call) => call[1] === 'maker:schedule:update');
    expect(updateCall).toBeDefined();
    const wire = JSON.parse(JSON.stringify((updateCall![2] as unknown[])[1]));
    expect(wire).toMatchObject({ name: 'Renamed bound', targetSessionId: 'sess-1' });
    expect(wire).not.toHaveProperty('providerId');
  });

  it('clears a bound explicit model route when switching to follow task and keeps the binding', async () => {
    const configured = {
      id: 'sched-bound-model',
      name: 'Bound model check',
      prompt: 'Check status',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'codex',
      targetSessionId: 'sess-1',
      modelAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
      modelAgentDeviceId: '',
      workspaceKind: 'dialogue',
      status: 'active',
      updatedAt: 1_000,
      notify: { desktop: false, feishu: false },
    } as RemoteSchedule;
    h.invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[] = []) => {
      if (channel === 'maker:schedule:list') return [configured];
      if (channel === 'maker:schedule:list-runs') return [];
      if (channel === 'maker:schedule:update') return { ...configured, ...(args[1] as object), updatedAt: 2_000 };
      return null;
    });
    await act(async () => root.render(<AutomationsScreen initialDeviceId="mac-1" />));
    await flush();
    const click = async (testID: string) => {
      const element = container.querySelector(`[data-testid="${testID}"]`) as HTMLElement | null;
      expect(element, testID).not.toBeNull();
      await act(async () => element!.click());
      await flush();
    };
    await click('automations.row.sched-bound-model');
    await click('automations.detail.edit');
    await click('automations.form.model');
    await click('automations.form.modelSheet.pickFollow');
    await click('automations.form.submit');
    const updateCall = h.invoke.mock.calls.find((call) => call[1] === 'maker:schedule:update');
    expect(updateCall).toBeDefined();
    const wire = JSON.parse(JSON.stringify((updateCall![2] as unknown[])[1]));
    expect(wire).toMatchObject({
      targetSessionId: 'sess-1',
      modelAgentKind: null,
      model: null,
      providerId: null,
      effort: null,
      modelAgentDeviceId: null,
      fastMode: false,
    });
  });

  describe('form computer selection', () => {
    const mac = { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true };
    const win = { deviceId: 'win-2', name: 'Workstation', platform: 'win32', remoteControlEnabled: true, online: true };
    const schedule = {
      id: 'sched-1',
      name: 'Daily check',
      prompt: 'Check status',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      recurring: true,
      status: 'active',
    } as RemoteSchedule;

    const click = async (testID: string) => {
      const element = container.querySelector(`[data-testid="${testID}"]`) as HTMLElement | null;
      expect(element, testID).not.toBeNull();
      await act(async () => element!.click());
      await flush();
    };
    const showDevices = async (devices: typeof h.devices, initialDeviceId?: string) => {
      h.devices = devices;
      h.presence.clear();
      for (const device of devices) h.presence.set(device.deviceId, device.online);
      h.presenceVersion += 1;
      await act(async () => root.render(<AutomationsScreen initialDeviceId={initialDeviceId} />));
      await flush();
    };
    const filterComputer = async (deviceId: string) => {
      await click('automations.computerButton');
      await click(`automations.computerOption.${deviceId}`);
    };
    const submitTargets = async () => {
      await act(async () => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        for (const [testID, value] of [
          ['automations.form.name', 'Daily Digest'],
          ['automations.form.prompt', 'Summarize commits'],
        ]) {
          const input = container.querySelector(`[data-testid="${testID}"]`) as HTMLInputElement;
          setValue.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
      await click('automations.form.submit');
      return h.invoke.mock.calls.filter((call) => call[1] === 'maker:schedule:create').map((call) => call[0]);
    };

    beforeEach(() => {
      h.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
        if (channel === 'maker:schedule:list') return [schedule];
        if (channel === 'maker:schedule:create') return { ...schedule, id: 'created-1' };
        return null;
      });
    });

    it('creates on the filtered computer from the header on first open', async () => {
      await showDevices([mac, win]);
      await filterComputer('win-2');
      await click('automations.headerCreate');
      expect(await submitTargets()).toEqual(['win-2']);
    });

    it('creates on the filtered computer from the empty state on first open', async () => {
      h.invoke.mockImplementation(async (_deviceId: string, channel: string) =>
        channel === 'maker:schedule:create' ? { ...schedule, id: 'created-1' } : []);
      await showDevices([mac, win]);
      await filterComputer('win-2');
      await click('automations.empty.create');
      expect(await submitTargets()).toEqual(['win-2']);
    });

    it('creates on the routed computer on first open', async () => {
      await showDevices([mac, win], 'win-2');
      await click('automations.headerCreate');
      expect(await submitTargets()).toEqual(['win-2']);
    });

    it('follows the latest filter after switching and across reopens', async () => {
      await showDevices([mac, win]);
      await filterComputer('win-2');
      await filterComputer('mac-1');
      await click('automations.headerCreate');
      await click('sheetModal.requestClose');
      expect(container.querySelector('[data-testid="automations.formSheet"]')).toBeNull();
      await filterComputer('win-2');
      await click('automations.headerCreate');
      expect(await submitTargets()).toEqual(['win-2']);
    });

    it('keeps the filtered computer when another computer arrives and the list reorders', async () => {
      await showDevices([], 'win-2');
      await showDevices([win], 'win-2');
      await click('automations.headerCreate');
      await showDevices([mac, win], 'win-2');
      await showDevices([win, mac], 'win-2');
      await showDevices([mac, win], 'win-2');
      expect(await submitTargets()).toEqual(['win-2']);
    });

    it('keeps the filtered computer when it drops and returns while the form is open', async () => {
      await showDevices([mac, win], 'win-2');
      await click('automations.headerCreate');
      await showDevices([mac, { ...win, online: false }], 'win-2');
      await showDevices([mac, win], 'win-2');
      expect(await submitTargets()).toEqual(['win-2']);
    });

    it('falls back to an online computer when the filtered one is offline and restores it on reopen', async () => {
      await showDevices([mac, { ...win, online: false }], 'win-2');
      await click('automations.empty.create');
      await showDevices([mac, win], 'win-2');
      expect(await submitTargets()).toEqual(['mac-1']);
      await click('automations.headerCreate');
      expect(await submitTargets()).toEqual(['mac-1', 'win-2']);
    });

    it('fills an empty selection when the first computer arrives late, and edits stay on their own computer', async () => {
      const onSubmit = vi.fn(async () => undefined);
      const macTarget = { deviceId: 'mac-1', deviceName: 'MacBook', online: true };
      const winTarget = { deviceId: 'win-2', deviceName: 'Workstation', online: false };
      const renderForm = (visible: boolean, mode: 'create' | 'edit', targets: Array<typeof macTarget>, initialDeviceId?: string) =>
        act(async () => root.render(
          <AutomationFormSheet
            visible={visible}
            mode={mode}
            initialSchedule={mode === 'edit' ? schedule : null}
            initialDeviceId={initialDeviceId}
            targets={targets}
            onSubmit={onSubmit}
            onClose={vi.fn()}
          />,
        ));
      await renderForm(true, 'create', []);
      await renderForm(true, 'create', [macTarget, winTarget]);
      await submitTargets();
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith('mac-1', expect.objectContaining({ name: 'Daily Digest' }));

      onSubmit.mockClear();
      await renderForm(false, 'create', [macTarget, winTarget]);
      await renderForm(true, 'edit', [macTarget, winTarget], 'win-2');
      await click('automations.form.submit');
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith('win-2', expect.objectContaining({ name: 'Daily check' }));
    });

    describe('selected computer removed while creating', () => {
      const late = { deviceId: 'linux-3', name: 'Build Box', platform: 'linux', remoteControlEnabled: true, online: true };
      const unavailable = 'session.collab.deviceUnavailable';
      const find = (testID: string) => container.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
      const computer = () => find('automations.form.deviceDropdown')?.textContent ?? '';
      const choose = async (deviceId: string) => {
        await click('automations.form.deviceDropdown');
        await click(`automations.form.device.${deviceId}`);
      };
      const expectUnavailable = async () => {
        expect(computer()).toBe(`automations.form.computer${unavailable}`);
        expect(find('automations.form.submit')?.dataset.disabled).toBe('true');
        expect(find('automations.form.model')).toBeNull();
        expect(await submitTargets()).toEqual([]);
      };

      beforeEach(async () => {
        await showDevices([mac, win], 'win-2');
        await click('automations.headerCreate');
      });

      it('blocks submission until the only remaining computer is explicitly chosen', async () => {
        await showDevices([mac], 'win-2');
        await expectUnavailable();
        await choose('mac-1');
        expect(computer()).toContain('MacBook');
        await click('sheetModal.requestClose');
        expect(h.alert).toHaveBeenCalledTimes(1);
        expect(await submitTargets()).toEqual(['mac-1']);
      });

      it('never moves to a late computer and restores the original when it returns', async () => {
        for (const devices of [[mac], [], [late], [late, mac]]) {
          await showDevices(devices, 'win-2');
          await expectUnavailable();
        }
        await showDevices([late, mac, win], 'win-2');
        expect(computer()).toContain('Workstation');
        expect(await submitTargets()).toEqual(['win-2']);
      });

      it('can switch back to the original computer after choosing another', async () => {
        await showDevices([mac], 'win-2');
        await choose('mac-1');
        await showDevices([mac, win], 'win-2');
        expect(computer()).toContain('MacBook');
        await choose('win-2');
        await click('sheetModal.requestClose');
        expect(h.alert).not.toHaveBeenCalled();
        expect(find('automations.formSheet')).toBeNull();
      });

      it('closes an untouched form without a warning and reopens on an available computer', async () => {
        await showDevices([mac], 'win-2');
        expect(computer()).toContain(unavailable);
        await click('sheetModal.requestClose');
        expect(h.alert).not.toHaveBeenCalled();
        expect(find('automations.formSheet')).toBeNull();
        await click('automations.headerCreate');
        expect(computer()).toContain('MacBook');
        expect(await submitTargets()).toEqual(['mac-1']);
      });

      it('returns from the model picker to the unavailable state and drops the old model on reselection', async () => {
        await click('automations.form.model');
        await showDevices([mac], 'win-2');
        await click('automations.form.modelSheet.pickSample');
        await expectUnavailable();
        await choose('mac-1');
        expect(find('automations.form.model')?.textContent).toContain('models.unified.followDefault');
        expect(await submitTargets()).toEqual(['mac-1']);
        const payload = JSON.stringify(h.invoke.mock.calls.find((call) => call[1] === 'maker:schedule:create'));
        expect(payload).not.toContain('gpt-5.5');
      });

      it('keeps a listed offline computer selected', async () => {
        await showDevices([mac, { ...win, online: false }], 'win-2');
        expect(computer()).toContain('Workstation');
        expect(await submitTargets()).toEqual(['win-2']);
      });
    });
  });
});
