// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSchedule, RemoteScheduleRun } from '@cindy/maker-shared/schedule-types';
import AutomationsScreen from '@/scheduler/AutomationsScreen';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';

/**
 * Behavioral component tests for `AutomationsScreen`:
 * - Protects multi-computer loading with partial failure isolation (offline/failing peer never
 *   hides healthy peers' automations).
 * - Protects status filtering, pause-with-inflight confirmation, run-now, run history drilldown
 *   to `/sessions/[sessionId]` with read receipt, create form submission, and delete confirmation.
 */

const h = vi.hoisted(() => ({
  push: vi.fn(),
  alert: vi.fn(),
  invoke: vi.fn(),
  openLink: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  focused: true,
  presenceVersion: 1,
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
  };
  const Box = ({ children, testID, onPress, disabled, numberOfLines }: Props) =>
    createElement(
      'div',
      {
        'data-testid': testID,
        'data-disabled': disabled ? 'true' : undefined,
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
  const Input = ({ testID, value, onChangeText, placeholder }: Props) =>
    createElement('input', {
      'data-testid': testID,
      value: value ?? '',
      placeholder,
      onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value),
    });
  return {
    ActivityIndicator: () => createElement('div', { 'data-testid': 'spinner' }),
    Alert: { alert: h.alert },
    FlatList: FlatListMock,
    Platform: { OS: 'ios', select: (v: Record<string, unknown>) => v.ios ?? v.default },
    Pressable: Box,
    RefreshControl: () => null,
    ScrollView: Box,
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
    Text: Box,
    TextInput: Input,
    View: Box,
    useWindowDimensions: () => ({ width: 390, height: 844 }),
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
  useRouter: () => ({ back: vi.fn(), replace: vi.fn(), push: h.push }),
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
    AutomationModelPickerSheet: ({ visible, onChange, onClose }: {
      visible: boolean;
      onChange(patch: Record<string, unknown>): void;
      onClose(): void;
    }) => (visible
      ? createElement('button', {
          'data-testid': 'automations.form.modelSheet.pickSample',
          onClick: () => {
            onChange({ agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai', effort: 'high', fastMode: false, modelGroup: null });
            onClose();
          },
        }, 'Pick GPT-5.5')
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
  const { createElement } = await import('react');
  return {
    SheetModal: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
      visible ? createElement('div', { 'data-testid': 'sheet-modal' }, children) : null,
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
        headerLeading,
        createElement('h2', null, title),
        headerTrailing,
        onClose ? createElement('button', { 'data-testid': testID ? `${testID}.close` : 'sheet.close', onClick: onClose }, 'close') : null,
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
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: (e: unknown) => String(e) }));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ accountGeneration: 1, apiFetch: vi.fn() }),
}));
vi.mock('@/auth/authOwnerGeneration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/auth/authOwnerGeneration')>(),
  getMobileAuthOwner: () => ({ accountId: 'u1', accountKey: 'u1', generation: 1 }),
  isMobileAuthOwnerCurrent: () => true,
}));
vi.mock('@/device-link/useDeviceManagement', () => ({
  useDeviceManagement: () => ({
    devices: h.devices,
    loading: false,
    error: null,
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

describe('AutomationsScreen', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.push.mockReset();
    h.alert.mockReset();
    h.invoke.mockReset();
    h.openLink.mockReset().mockResolvedValue({});
    h.subscribe.mockReset().mockResolvedValue(undefined);
    h.unsubscribe.mockReset().mockResolvedValue(undefined);
    h.focused = true;
    h.presenceVersion = 1;
    h.presence.clear();
    remoteScheduleEventStore.clearAll();
    h.devices = [
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
      { deviceId: 'win-2', name: 'Workstation', platform: 'win32', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('mac-1', true);
    h.presence.set('win-2', true);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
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

    // Both schedules from mac-1 render despite win-2 failing.
    expect(container.querySelector('[data-testid="automations.row.sched-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.row.sched-2"]')).not.toBeNull();

    // Status filter narrows to paused only.
    const pausedFilter = container.querySelector('[data-testid="automations.filter.paused"]') as HTMLButtonElement;
    await act(async () => pausedFilter.click());
    expect(container.querySelector('[data-testid="automations.row.sched-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="automations.row.sched-2"]')).not.toBeNull();

    const allFilter = container.querySelector('[data-testid="automations.filter.all"]') as HTMLButtonElement;
    await act(async () => allFilter.click());

    // Toggling off an active schedule with 2 inflight runs must prompt confirmation before pausing.
    const sw = container.querySelector('[data-testid="automations.switch.sched-1"]') as HTMLInputElement;
    await act(async () => sw.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:get-inflight-count', ['sched-1']);
    expect(h.invoke).not.toHaveBeenCalledWith('mac-1', 'maker:schedule:pause', ['sched-1']);
    expect(h.alert).toHaveBeenCalledTimes(1);

    // Confirming the alert invokes pause.
    const buttons = h.alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>;
    await act(async () => buttons[1]?.onPress?.());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:pause', ['sched-1']);

    // Opening row detail loads runs, triggers Run now, and navigates to session on run tap.
    const row = container.querySelector('[data-testid="automations.row.sched-1"]') as HTMLDivElement;
    await act(async () => row.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.detailSheet"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.run.run-1"]')).not.toBeNull();

    // Delete button sits directly after Edit inside the top management action card (above runs).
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

    // Select the second computer via the dropdown instead of flat chips.
    const deviceDropdown = container.querySelector('[data-testid="automations.form.deviceDropdown"]') as HTMLDivElement;
    await act(async () => deviceDropdown.click());
    const pcOption = container.querySelector('[data-testid="automations.form.device.pc-2"]') as HTMLDivElement;
    expect(pcOption).not.toBeNull();
    await act(async () => pcOption.click());

    // Choose weekdays via menu-driven preset dropdown, then pick 18:30 via the single-row time picker.
    const presetDropdown = container.querySelector('[data-testid="automations.form.preset"]') as HTMLDivElement;
    expect(presetDropdown).not.toBeNull();
    await act(async () => presetDropdown.click());
    const weekdaysOption = container.querySelector('[data-testid="automations.form.preset.weekdays"]') as HTMLDivElement;
    expect(weekdaysOption).not.toBeNull();
    await act(async () => weekdaysOption.click());
    // Timezone selector aligns with iOS and stays available for clock-based presets (daily/weekdays/custom).
    expect(container.querySelector('[data-testid="automations.form.timezone"]')).not.toBeNull();
    // No redundant quick-clock preset chip row above the time selector (mirrors iOS single-row layout).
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

    // Configure report timing and per-schedule Cindy completion alert via dropdown selectors.
    const reportTimingDropdown = container.querySelector('[data-testid="automations.form.reportTiming"]') as HTMLDivElement;
    expect(reportTimingDropdown).not.toBeNull();
    await act(async () => reportTimingDropdown.click());
    const reportOnNeedOption = container.querySelector('[data-testid="automations.form.reportTimingOption.idle"]') as HTMLDivElement;
    expect(reportOnNeedOption).not.toBeNull();
    await act(async () => reportOnNeedOption.click());

    const cindyNotifyDropdown = container.querySelector('[data-testid="automations.form.cindyNotify"]') as HTMLDivElement;
    expect(cindyNotifyDropdown).not.toBeNull();
    await act(async () => cindyNotifyDropdown.click());
    const cindyOffOption = container.querySelector('[data-testid="automations.form.cindyNotifyOption.off"]') as HTMLDivElement;
    expect(cindyOffOption).not.toBeNull();
    await act(async () => cindyOffOption.click());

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
      silentWhenIdle: true,
      notify: expect.objectContaining({ cindy: 'off' }),
    });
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

    // Open detail sheet for the long-prompt schedule.
    const row = container.querySelector('[data-testid="automations.row.sched-pr"]') as HTMLDivElement;
    await act(async () => row.click());
    await flush();

    // Long prompt starts collapsed at 4 lines and expands/collapses on toggle.
    const promptEl = container.querySelector('[data-testid="automations.detail.prompt"]') as HTMLDivElement;
    expect(promptEl.getAttribute('data-number-of-lines')).toBe('4');
    const toggleBtn = container.querySelector('[data-testid="automations.detail.togglePrompt"]') as HTMLDivElement;
    expect(toggleBtn).not.toBeNull();
    await act(async () => toggleBtn.click());
    expect(promptEl.getAttribute('data-number-of-lines')).toBeNull();
    await act(async () => toggleBtn.click());
    expect(promptEl.getAttribute('data-number-of-lines')).toBe('4');

    // Initial run-history fetch requests compact page (15) and auto-loads next page on pull-up/endReached.
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:list-runs', ['sched-pr', 15]);
    const endReachedBtn = container.querySelector('[data-testid="automations.detailSheet.scroll.endReached"]') as HTMLButtonElement;
    expect(endReachedBtn).not.toBeNull();

    // Reaching the end increments page size (15 -> 40) and hides load-more once exhausted (22 < 40).
    await act(async () => endReachedBtn.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:list-runs', ['sched-pr', 40]);
    expect(container.querySelector('[data-testid="automations.run.run-22"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.detail.loadMoreRuns"]')).toBeNull();
  });

  // Basis: a slow or flaky computer must never block fast computers from rendering, and retry must target only failed peers.
  // Gap: existing test rejected win-2 immediately; it did not cover an in-flight slow peer or targeted failed-peer retry.
  // Minimal failing input: mac-1 resolves immediately while win-2 stays pending, then fails, then succeeds on retry.
  // Tier: unit/component (real AutomationsScreen + useAutomationsData).
  it('renders fast computer items immediately while a slow peer is still syncing, and retries only failed computers', async () => {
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

    // Fast computer's schedule renders immediately while Workstation is still in flight.
    expect(container.querySelector('[data-testid="automations.row.fast-1"]')).not.toBeNull();
    const syncingNotice = container.querySelector('[data-testid="automations.syncingDevices"]');
    expect(syncingNotice).not.toBeNull();
    expect(syncingNotice?.textContent).toContain('Workstation');

    // When the slow peer times out, healthy items stay visible and targeted retry only hits the failed peer.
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

    // Targeted retry must not redundantly re-query healthy mac-1.
    const macListCallsAfter = h.invoke.mock.calls.filter(
      (call) => call[0] === 'mac-1' && call[1] === 'maker:schedule:list',
    ).length;
    expect(macListCallsAfter).toBe(macListCallsBefore);
    expect(container.querySelector('[data-testid="automations.row.slow-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.partialLoadError"]')).toBeNull();
  });

  // Basis: directory lists with 1,000+ automations request `summaryOnly: true`, render progressively
  // in pages of 50, and hydrate full config via `maker:schedule:get` before showing prompt or editing.
  // Gap: prior tests rendered <=2 full schedules and never exercised list pagination or summary hydration.
  // Minimal failing input: 120 `summaryOnly: true` schedules returned without `prompt`.
  // Tier: unit/component (real AutomationsScreen + useAutomationsData + AutomationDetailSheet + AutomationFormSheet).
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

    // Directory list opts into tunnel summary projection.
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:list', [null, { summaryOnly: true }]);

    // First progressive page renders 50 items and offers load-more for the remaining 70.
    expect(container.querySelector('[data-testid="automations.row.sched-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.row.sched-50"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.row.sched-51"]')).toBeNull();
    expect(container.querySelector('[data-testid="automations.list.loadMore"]')).not.toBeNull();

    // Reaching list end loads the next 50 items (50 -> 100).
    const listEnd = container.querySelector('[data-testid="automations.list.endReached"]') as HTMLButtonElement;
    await act(async () => listEnd.click());
    expect(container.querySelector('[data-testid="automations.row.sched-100"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="automations.row.sched-101"]')).toBeNull();

    // Opening a summaryOnly row hydrates the full prompt via maker:schedule:get and pre-fills Edit.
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

  // Basis: non-iOS directory rows and detail run rows align with iOS swipe actions (run-now, delete schedule, delete run).
  // Gap: prior tests only triggered run-now/delete from detail buttons and never exercised row swipe actions.
  // Minimal failing input: one online active schedule with one deletable finished run.
  // Tier: unit/component (real AutomationsScreen + AutomationsDirectoryView + AutomationDetailSheet).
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

    // Directory row right-swipe triggers Run Now directly.
    const swipeRun = container.querySelector('[data-testid="automations.swipeRun.sched-1"]') as HTMLDivElement;
    expect(swipeRun).not.toBeNull();
    await act(async () => swipeRun.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:run-now', ['sched-1']);

    // Detail run row left-swipe deletes that run.
    const row = container.querySelector('[data-testid="automations.row.sched-1"]') as HTMLDivElement;
    await act(async () => row.click());
    await flush();
    const runDelete = container.querySelector('[data-testid="automations.run.delete.run-1"]') as HTMLDivElement;
    expect(runDelete).not.toBeNull();
    await act(async () => runDelete.click());
    await flush();
    expect(h.invoke).toHaveBeenCalledWith('mac-1', 'maker:schedule:delete-run', ['run-1']);

    // Directory row left-swipe opens delete confirmation and deletes on confirm.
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

  // Basis: AutomationsScreen must hold its own focused `sessions` subscriptions per online
  // computer and release them on blur/offline/unmount without depending on Home.
  // Gap: prior tests never asserted subscribe/unsubscribe lifecycle across focus and presence changes.
  // Minimal failing input: direct mount with two online computers, one goes offline, then screen blurs.
  // Tier: unit/component (real AutomationsScreen + useAutomationsData + startFocusedTopicSubscription).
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

    // Going offline on win-2 releases only win-2 without churning mac-1.
    h.presence.set('win-2', false);
    h.presenceVersion = 2;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect(h.unsubscribe).toHaveBeenCalledWith(expect.stringMatching(/^automations:win-2:focus:/), 'win-2', ['sessions']);
    expect(h.subscribe).toHaveBeenCalledTimes(2);

    // Blurring the screen releases the remaining mac-1 subscription.
    h.focused = false;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect(h.unsubscribe).toHaveBeenCalledWith(expect.stringMatching(/^automations:mac-1:focus:/), 'mac-1', ['sessions']);
  });

  // Basis: background presenceVersion updates on another computer must never reset form input,
  // selected computer, or saving state while AutomationFormSheet is open.
  // Gap: prior tests kept presenceVersion constant while editing the form.
  // Minimal failing input: user types name + selects pc-2 + begins saving, then presenceVersion increments.
  // Tier: unit/component (real AutomationsScreen + AutomationFormSheet).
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

    // Simulate another peer presence flap while typing -> draft and selected computer must stay intact.
    h.presence.set('mac-1', false);
    h.presenceVersion = 2;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    expect((container.querySelector('[data-testid="automations.form.name"]') as HTMLInputElement).value).toBe('Keep My Draft');
    expect((container.querySelector('[data-testid="automations.form.prompt"]') as HTMLInputElement).value).toBe('Run nightly audit');

    // Start saving and trigger another presence flip mid-save -> submit must stay disabled (saving: true).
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

  // Basis: when desktop updates a schedule (`updatedAt` advances) and detail reload fails,
  // mobile must not treat stale cached config as complete or open Edit with stale prompt.
  // Gap: prior hydration test only tested first-time load with no prior cached version.
  // Minimal failing input: cached detail at updatedAt=1000, refreshed summary at updatedAt=2000, failing schedule:get.
  // Tier: unit/component (real AutomationsScreen + useAutomationsData + mergeHydratedSchedule).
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

    // Open detail once to populate cache at updatedAt=1000.
    const row = container.querySelector('[data-testid="automations.row.sched-1"]') as HTMLDivElement;
    await act(async () => row.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.detail.prompt"]')?.textContent).toBe('Old cached prompt');

    // Desktop edits schedule -> updatedAt advances to 2000, and schedule:get fails.
    listVersion = 2;
    failGet = true;
    await act(async () => {
      remoteScheduleEventStore.apply('mac-1', { type: 'changed', scheduleId: 'sched-1' });
    });
    // Trigger immediate refresh by toggling focus off and back on.
    h.focused = false;
    await act(async () => root.render(<AutomationsScreen />));
    h.focused = true;
    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    // Stale cached prompt must not be shown as current; error notice must appear instead.
    expect(container.querySelector('[data-testid="automations.detail.prompt"]')).toBeNull();
    expect(container.querySelector('[data-testid="automations.detail.configError"]')).not.toBeNull();

    // Tapping Edit must attempt fresh schedule:get and alert instead of opening stale config.
    const editBtn = container.querySelector('[data-testid="automations.detail.edit"]') as HTMLDivElement;
    await act(async () => editBtn.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.formSheet"]')).toBeNull();
    expect(h.alert).toHaveBeenCalledWith('automations.title', 'automations.detail.loadConfigError');
  });

  // Basis: a run event arriving on another computer during the selected computer's 800ms
  // debounce window must not cancel the selected computer's scheduled run-history refresh.
  // Gap: prior tests did not test cross-device run events while a detail sheet was open.
  // Minimal failing input: open detail on mac-1, emit run event on mac-1, then emit run event on win-2 after 200ms.
  // Tier: unit/component (real AutomationsScreen + remoteScheduleEventStore).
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

      // Computer A emits a run event -> schedules 800ms debounced refresh.
      await act(async () => {
        remoteScheduleEventStore.apply('mac-1', { type: 'completed', scheduleId: 'sched-a', runId: 'run-a' });
      });

      // 200ms later, unrelated computer B emits a run event -> must NOT cancel computer A's timer.
      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      await act(async () => {
        remoteScheduleEventStore.apply('win-2', { type: 'completed', scheduleId: 'sched-b', runId: 'run-b' });
      });

      // Remaining 650ms elapses -> computer A's refresh fires cleanly.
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

  it('displays omitted notify.cindy + desktop=false as inherit on headless Host and off on Desktop when editing', async () => {
    h.devices = [
      { deviceId: 'host-1', name: 'Linux Host', platform: 'linux', remoteControlEnabled: true, online: true },
      { deviceId: 'mac-1', name: 'MacBook', platform: 'darwin', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('host-1', true);
    h.presence.set('mac-1', true);

    const makeSchedule = (id: string, name: string, agentKind?: RemoteSchedule['agentKind']): RemoteSchedule => ({
      id,
      name,
      prompt: 'Check status',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      status: 'active',
      agentKind,
      notify: { desktop: false, feishu: false },
    });

    const capabilityAgentKinds: Array<[string, unknown]> = [];
    h.invoke.mockImplementation(async (deviceId: string, channel: string, args?: unknown[]) => {
      if (channel === 'maker:schedule:list') {
        return deviceId === 'host-1'
          ? [makeSchedule('sched-host', 'Host Check', 'codex')]
          : [makeSchedule('sched-mac', 'Desktop Quiet', 'claude-code')];
      }
      if (channel === 'maker:schedule:list-runs') return [];
      if (channel === 'maker:get-capabilities') {
        capabilityAgentKinds.push([deviceId, args?.[0]]);
        return { supportsScheduleDesktopNotification: deviceId !== 'host-1' };
      }
      return null;
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    // Edit Headless Host schedule -> queries capabilities with the schedule's own agentKind and shows Follow Global.
    const hostRow = container.querySelector('[data-testid="automations.row.sched-host"]') as HTMLDivElement;
    await act(async () => hostRow.click());
    await flush();
    const editHostBtn = container.querySelector('[data-testid="automations.detail.edit"]') as HTMLButtonElement;
    await act(async () => editHostBtn.click());
    await flush();
    expect(capabilityAgentKinds).toContainEqual(['host-1', 'codex']);
    expect(container.querySelector('[data-testid="automations.form.cindyNotify"]')?.textContent).toContain(
      'automations.form.cindyNotifyInherit',
    );
    const closeBtn = container.querySelector('[data-testid="automations.form.cancel"]') as HTMLButtonElement;
    await act(async () => closeBtn.click());
    await flush();

    // Edit legacy Desktop desktop=false schedule -> shows Off.
    const macRow = container.querySelector('[data-testid="automations.row.sched-mac"]') as HTMLDivElement;
    await act(async () => macRow.click());
    await flush();
    const editMacBtn = container.querySelector('[data-testid="automations.detail.edit"]') as HTMLButtonElement;
    await act(async () => editMacBtn.click());
    await flush();
    expect(container.querySelector('[data-testid="automations.form.cindyNotify"]')?.textContent).toContain(
      'automations.form.cindyNotifyOff',
    );
  });

  it('discards late capability lookup results when user closes detail or switches schedule mid-edit', async () => {
    h.devices = [
      { deviceId: 'host-slow', name: 'Slow Host', platform: 'linux', remoteControlEnabled: true, online: true },
      { deviceId: 'mac-2', name: 'MacBook 2', platform: 'darwin', remoteControlEnabled: true, online: true },
    ];
    h.presence.set('host-slow', true);
    h.presence.set('mac-2', true);

    const makeSchedule = (id: string, name: string): RemoteSchedule => ({
      id,
      name,
      prompt: 'Check status',
      kind: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      status: 'active',
      notify: { desktop: false, feishu: false },
    });

    let resolveSlowCaps!: (value: { supportsScheduleDesktopNotification: boolean }) => void;
    let resolveMacCaps!: (value: { supportsScheduleDesktopNotification: boolean }) => void;
    h.invoke.mockImplementation((deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') {
        return Promise.resolve(
          deviceId === 'host-slow'
            ? [makeSchedule('sched-slow', 'Slow Host Task')]
            : [makeSchedule('sched-other', 'Other Task')],
        );
      }
      if (channel === 'maker:schedule:list-runs') return Promise.resolve([]);
      if (channel === 'maker:get-capabilities') {
        if (deviceId === 'host-slow') {
          return new Promise((resolve) => {
            resolveSlowCaps = resolve;
          });
        }
        return new Promise((resolve) => {
          resolveMacCaps = resolve;
        });
      }
      return Promise.resolve(null);
    });

    await act(async () => root.render(<AutomationsScreen />));
    await flush();

    // 1. Open detail and click Edit, then close detail before capabilities return -> edit sheet must NOT reopen.
    const slowRow = container.querySelector('[data-testid="automations.row.sched-slow"]') as HTMLDivElement;
    await act(async () => slowRow.click());
    await flush();
    const editBtn = container.querySelector('[data-testid="automations.detail.edit"]') as HTMLButtonElement;
    await act(async () => editBtn.click());
    const closeDetailBtn = container.querySelector('[data-testid="automations.detailSheet.close"]') as HTMLButtonElement;
    expect(closeDetailBtn).not.toBeNull();
    await act(async () => closeDetailBtn.click());
    await flush();

    await act(async () => resolveSlowCaps({ supportsScheduleDesktopNotification: false }));
    await flush();
    expect(container.querySelector('[data-testid="automations.formSheet"]')).toBeNull();

    // 2. Open detail for mac-2, click Edit, then switch to Create before capabilities return -> must stay on Create.
    const otherRow = container.querySelector('[data-testid="automations.row.sched-other"]') as HTMLDivElement;
    await act(async () => otherRow.click());
    await flush();
    const editOtherBtn = container.querySelector('[data-testid="automations.detail.edit"]') as HTMLButtonElement;
    await act(async () => editOtherBtn.click());
    const createBtn = container.querySelector('[data-testid="automations.headerCreate"]') as HTMLDivElement;
    await act(async () => createBtn.click());
    await flush();

    await act(async () => resolveMacCaps({ supportsScheduleDesktopNotification: true }));
    await flush();
    expect((container.querySelector('[data-testid="automations.form.name"]') as HTMLInputElement).value).toBe('');
  });
});
