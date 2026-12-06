// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSchedule, RemoteScheduleRun } from '@cindy/maker-shared/schedule-types';
import { palettes } from '@/theme/tokens';
import { AutomationsNativeHeader } from '@/scheduler/AutomationsNativeHeader.ios';
import { AutomationsDirectoryView } from '@/scheduler/AutomationsDirectoryView.ios';
import {
  AutomationDetailModal,
  defersFollowupModalUntilDetailClosed,
} from '@/scheduler/AutomationDetailSheet.ios';
import { AutomationFormSheet } from '@/scheduler/AutomationFormSheet.ios';
import type { HostedAutomationItem } from '@/scheduler/automationsModel';

/**
 * Basis: `docs/design-rules/ios-native-design.md` requires iOS automations screens and sheets
 * to use native Stack.Toolbar / UISearchBar, SwiftUI insetGrouped List, segmented/menu Pickers,
 * native Toggle switches, SwipeActions, ContentUnavailableView, ComposerSheet BottomSheet,
 * DatePicker, and IME-safe native TextFields.
 * Gap: `AutomationsScreen.test.tsx` resolves `.tsx` fallbacks under Vitest and never mounts
 * the `.ios.tsx` SwiftUI production views.
 * Minimal failing input: rendering the real `.ios.tsx` modules with multi-device targets,
 * active/paused schedules, long prompt runs, and create/edit form interactions.
 * Tier: unit/component (real `.ios.tsx` views with mocked `@expo/ui/swift-ui` and `expo-router`).
 */

const h = vi.hoisted(() => ({
  props: new Map<string, any>(),
  stackOptions: null as any,
  toolbarButtons: [] as any[],
  searchBarCommands: {
    clearText: vi.fn(),
    blur: vi.fn(),
    setText: vi.fn(),
    focus: vi.fn(),
    toggleCancelButton: vi.fn(),
    cancelSearch: vi.fn(),
  },
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios', select: (v: Record<string, unknown>) => v.ios ?? v.default },
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children),
}));

vi.mock('@/scheduler/AutomationModelPickerSheet', () => ({
  automationDraftModelLabel: (draft: { model?: string; modelGroup?: string | null; targetSessionId?: string }, t: (k: string) => string) =>
    draft.modelGroup || draft.model || (draft.targetSessionId ? t('models.unified.followTask') : t('models.unified.followDefault')),
  AutomationModelPickerSheet: () => null,
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('expo-router', () => {
  const ToolbarButton = (p: any) => {
    h.toolbarButtons.push(p);
    return createElement('button', {
      'data-native': 'Stack.Toolbar.Button',
      'data-icon': p.icon,
      'aria-label': p.accessibilityLabel,
      onClick: p.onPress,
    });
  };
  const Toolbar = Object.assign(
    ({ children }: { children?: ReactNode }) => createElement('div', { 'data-native': 'Stack.Toolbar' }, children),
    { Button: ToolbarButton },
  );
  const Screen = ({ options }: { options?: any }) => {
    h.stackOptions = options;
    if (options?.headerSearchBarOptions?.ref) {
      options.headerSearchBarOptions.ref.current = h.searchBarCommands;
    }
    return null;
  };
  return { Stack: { Screen, Toolbar } };
});

vi.mock('@/platform/chrome/SimpleStackHeader', () => ({
  SimpleStackHeader: ({
    title,
    rightToolbar,
    syncing,
  }: {
    title: string;
    rightToolbar?: ReactNode;
    syncing?: boolean;
  }) =>
    createElement(
      'header',
      { 'data-testid': 'simple-header', 'data-syncing': String(Boolean(syncing)) },
      title,
      rightToolbar,
    ),
}));

vi.mock('@/platform/chrome/nativeGlassButtonStyle.ios', () => ({
  useNativeGlassButtonStyle: (opts?: any) => [{ glassStyle: opts ?? {} }],
}));

vi.mock('@/components/NativeErrorNotice.ios', () => ({
  NativeErrorNotice: ({ message, testID }: { message: string; testID?: string }) =>
    createElement('div', { 'data-native': 'NativeErrorNotice', 'data-testid': testID }, message),
}));

vi.mock('@/session/ComposerSheet', () => ({
  ComposerSheet: (p: any) => {
    h.props.set(p.testID ?? 'composerSheet', p);
    return p.visible
      ? createElement('div', { 'data-native': 'ComposerSheet', 'data-testid': p.testID }, p.title, p.children)
      : null;
  },
}));

vi.mock('@/session/ComposerNativeRow', () => ({
  ComposerNativeRow: (p: any) => {
    if (p.testID) h.props.set(p.testID, p);
    return createElement('button', { 'data-native': 'ComposerNativeRow', 'data-testid': p.testID, onClick: p.onPress }, p.title);
  },
}));

vi.mock('@/session/ComposerNativeSection', () => ({
  ComposerNativeSection: ({ title, header, footer, children }: any) =>
    createElement('section', { 'data-native': 'ComposerNativeSection' }, title, header, children, footer),
}));

vi.mock('@/theme', () => ({
  iconSize: { xs: 12, sm: 14, md: 16, lg: 20, xl: 24 },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 },
  useTheme: () => ({ mode: 'light', colors: palettes.light }),
  useThemedStyles: (fn: (c: typeof palettes.light) => unknown) => fn(palettes.light),
}));

vi.mock('@/scheduler/automationsLocalizer', () => ({
  automationsPresentationLocalizer: {
    locale: 'zh-CN',
    translate: (_key: string, fallback: string) => fallback,
  },
}));

vi.mock('@expo/ui', () => ({
  Host: ({ children }: any) => createElement('div', { 'data-native': 'Host' }, children),
}));

vi.mock('@expo/ui/swift-ui', async () => {
  const React = await import('react');
  const capture = (name: string) => (p: any) => {
    if (p.testID) h.props.set(p.testID, p);
    return createElement(
      'div',
      { 'data-native': name, 'data-testid': p.testID },
      p.title,
      p.label,
      p.header,
      p.description,
      p.actions,
      p.children,
      p.footer,
    );
  };
  const SwipeActions = Object.assign(capture('SwipeActions'), {
    Actions: (p: any) => createElement('div', { 'data-native': 'SwipeActions.Actions', 'data-edge': p.edge }, p.children),
  });
  return {
    Host: capture('Host'),
    BottomSheet: (p: any) => {
      h.props.set('bottomSheet', p);
      return p.isPresented ? createElement('div', { 'data-native': 'BottomSheet' }, p.children) : null;
    },
    Button: (p: any) => {
      if (p.testID) h.props.set(p.testID, p);
      return createElement(
        'button',
        { 'data-native': 'Button', 'data-testid': p.testID, onClick: p.onPress },
        p.label,
        p.children,
      );
    },
    Circle: capture('Circle'),
    ContentUnavailableView: capture('ContentUnavailableView'),
    DatePicker: capture('DatePicker'),
    Form: capture('Form'),
    Group: capture('Group'),
    HStack: capture('HStack'),
    Image: capture('Image'),
    LabeledContent: capture('LabeledContent'),
    List: capture('List'),
    Menu: capture('Menu'),
    Picker: capture('Picker'),
    ProgressView: capture('ProgressView'),
    Section: capture('Section'),
    Spacer: capture('Spacer'),
    SwipeActions,
    Text: capture('Text'),
    TextField: capture('TextField'),
    Toggle: capture('Toggle'),
    VStack: capture('VStack'),
    useNativeState: (initial: string) =>
      React.useRef({
        value: initial,
        get() {
          return this.value;
        },
        set(next: string) {
          this.value = next;
        },
      }).current,
  };
});

vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  shapes: {
    capsule: () => 'capsule',
    circle: () => 'circle',
    rectangle: () => 'rectangle',
  },
  ...Object.fromEntries(
    [
      'accessibilityLabel',
      'autocorrectionDisabled',
      'background',
      'buttonStyle',
      'clipShape',
      'containerRelativeFrame',
      'contentShape',
      'controlSize',
      'datePickerStyle',
      'disabled',
      'fixedSize',
      'font',
      'foregroundStyle',
      'frame',
      'interactiveDismissDisabled',
      'labelStyle',
      'labelsHidden',
      'lineLimit',
      'listRowBackground',
      'listRowInsets',
      'listRowSeparator',
      'listRowSeparatorTint',
      'listSectionSpacing',
      'listStyle',
      'monospacedDigit',
      'onAppear',
      'padding',
      'pickerStyle',
      'presentationDetents',
      'presentationDragIndicator',
      'refreshable',
      'scrollContentBackground',
      'scrollDismissesKeyboard',
      'tag',
      'textCase',
      'textInputAutocapitalization',
      'tint',
    ].map((name) => [name, (value: any) => ({ [name]: value })]),
  ),
}));

const sampleItem: HostedAutomationItem = {
  key: 'mac-1:sched-1',
  deviceId: 'mac-1',
  deviceName: 'MacBook',
  online: true,
  schedule: {
    id: 'sched-1',
    name: 'Daily PR Check',
    prompt: Array.from({ length: 6 }, (_, i) => `Line ${i + 1}: Check all PR checks`).join('\n'),
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    status: 'active',
    targetSessionId: 'sess-bound',
    workingDir: '/repo/cindy',
    lastFiredAt: 5_000,
  },
};

describe('iOS native automations views', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.props.clear();
    h.stackOptions = null;
    h.toolbarButtons = [];
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('wires native Stack.Toolbar create button and UISearchBar with imperative reset', async () => {
    const onCreate = vi.fn();
    const onQueryChange = vi.fn();

    await act(async () => {
      root.render(
        <AutomationsNativeHeader
          title="自动化"
          createLabel="新建"
          searchPlaceholder="搜索自动化"
          query=""
          searchResetToken={0}
          canCreate
          showSearch
          onBack={vi.fn()}
          onCreate={onCreate}
          onQueryChange={onQueryChange}
        />,
      );
    });

    expect(h.toolbarButtons).toHaveLength(1);
    expect(h.toolbarButtons[0].icon).toBe('plus');
    h.toolbarButtons[0].onPress();
    expect(onCreate).toHaveBeenCalledTimes(1);

    expect(h.stackOptions?.headerSearchBarOptions?.placeholder).toBe('搜索自动化');
    h.stackOptions.headerSearchBarOptions.onChangeText({ nativeEvent: { text: 'daily' } });
    expect(onQueryChange).toHaveBeenCalledWith('daily');

    await act(async () => {
      root.render(
        <AutomationsNativeHeader
          title="自动化"
          createLabel="新建"
          searchPlaceholder="搜索自动化"
          query=""
          searchResetToken={1}
          canCreate={false}
          showSearch
          onBack={vi.fn()}
          onCreate={onCreate}
          onQueryChange={onQueryChange}
        />,
      );
    });

    expect(h.searchBarCommands.clearText).toHaveBeenCalledTimes(1);
    expect(h.searchBarCommands.blur).toHaveBeenCalledTimes(1);
  });

  it('renders native insetGrouped List with segmented filter, computer Menu, Toggle, SwipeActions, and pagination', async () => {
    const onStatusFilterChange = vi.fn();
    const onDeviceFilterChange = vi.fn();
    const onToggleItem = vi.fn();
    const onRunNowItem = vi.fn();
    const onDeleteItem = vi.fn();
    const onLoadMoreItems = vi.fn();
    const onRetryFailedDevices = vi.fn();

    await act(async () => {
      root.render(
        <AutomationsDirectoryView
          wide={false}
          targets={[
            { deviceId: 'mac-1', deviceName: 'MacBook', online: true },
            { deviceId: 'pc-2', deviceName: 'Office PC', online: false },
          ]}
          onlineTargetsCount={1}
          byDevice={{
            'mac-1': { schedules: [sampleItem.schedule], loading: false, loadedOnce: true, error: null },
          }}
          deviceFilter=""
          activeDeviceName="全部电脑"
          statusFilter="all"
          counts={{ all: 1, active: 1, paused: 0 }}
          query=""
          pagedItems={[sampleItem]}
          totalFilteredCount={60}
          hasMoreListItems
          scopedTotalItems={60}
          scopeInitialLoading={false}
          refreshing={false}
          devicesError={null}
          scopedLoadingDevices={[]}
          scopedDeviceErrors={[{ deviceId: 'pc-2', deviceName: 'Office PC', error: 'timeout' }]}
          busyKeys={new Set()}
          runningKeys={new Set()}
          selectedKey={null}
          showDeviceBadge
          canCreate
          nowMs={10_000}
          onQueryChange={vi.fn()}
          onStatusFilterChange={onStatusFilterChange}
          onDeviceFilterChange={onDeviceFilterChange}
          onOpenComputerPicker={vi.fn()}
          onRefresh={async () => undefined}
          onRetryFailedDevices={onRetryFailedDevices}
          onLoadMoreItems={onLoadMoreItems}
          onOpenItem={vi.fn()}
          onToggleItem={onToggleItem}
          onRunNowItem={onRunNowItem}
          onDeleteItem={onDeleteItem}
          onConnectComputer={vi.fn()}
          onCreate={vi.fn()}
          onClearFilters={vi.fn()}
        />,
      );
    });

    // Native segmented Picker switches status filter.
    h.props.get('automations.statusFilter').onSelectionChange('paused');
    expect(onStatusFilterChange).toHaveBeenCalledWith('paused');

    // Native computer Menu Picker switches active device.
    h.props.get('automations.computerPicker').onSelectionChange('mac-1');
    expect(onDeviceFilterChange).toHaveBeenCalledWith('mac-1');

    // Native Toggle switch fires toggle callback.
    h.props.get('automations.switch.sched-1').onIsOnChange(false);
    expect(onToggleItem).toHaveBeenCalledWith(sampleItem, false);

    // Leading/trailing native SwipeActions trigger Run Now and Delete.
    h.props.get('automations.swipeRun.sched-1').onPress();
    expect(onRunNowItem).toHaveBeenCalledWith(sampleItem);
    h.props.get('automations.swipeDelete.sched-1').onPress();
    expect(onDeleteItem).toHaveBeenCalledWith(sampleItem);

    // Partial error banner triggers targeted retry, and footer triggers progressive load-more.
    h.props.get('automations.retryFailedDevices').onPress();
    expect(onRetryFailedDevices).toHaveBeenCalledTimes(1);
    h.props.get('automations.list.loadMore').onPress();
    expect(onLoadMoreItems).toHaveBeenCalledTimes(1);
  });

  it('renders native detail ComposerSheet with deferred close handoff, prompt toggle, and run swipe delete', async () => {
    expect(defersFollowupModalUntilDetailClosed).toBe(true);
    const onRunNow = vi.fn();
    const onDeleteRun = vi.fn();
    const onOpenSession = vi.fn();
    const onClosed = vi.fn();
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

    await act(async () => {
      root.render(
        <AutomationDetailModal
          visible
          snap="half"
          onSnapChange={vi.fn()}
          onClose={vi.fn()}
          onClosed={onClosed}
          item={sampleItem}
          runs={runs}
          runsLoading={false}
          runsError={null}
          busy={false}
          onRunNow={onRunNow}
          onToggleStatus={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onOpenSession={onOpenSession}
          onMarkAllRead={vi.fn()}
          onDeleteRun={onDeleteRun}
          onRetryRuns={vi.fn()}
        />,
      );
    });

    expect(h.props.get('automations.detailSheet').nativeContent).toBe(true);
    h.props.get('automations.detailSheet').onClosed();
    expect(onClosed).toHaveBeenCalledTimes(1);

    h.props.get('automations.detail.runNow').onPress();
    expect(onRunNow).toHaveBeenCalledTimes(1);

    // Delete action is grouped directly after Edit (above configuration and runs).
    const editAction = container.querySelector('[data-testid="automations.detail.edit"]')!;
    const deleteAction = container.querySelector('[data-testid="automations.detail.delete"]')!;
    const promptEl = container.querySelector('[data-testid="automations.detail.prompt"]')!;
    expect(editAction.parentElement).toBe(deleteAction.parentElement);
    expect(editAction.compareDocumentPosition(deleteAction) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(deleteAction.compareDocumentPosition(promptEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Long prompt starts collapsed with lineLimit(4) and expands on toggle.
    const collapsedMods = h.props.get('automations.detail.prompt').modifiers as Array<Record<string, unknown>>;
    expect(collapsedMods.some((m) => m.lineLimit === 4)).toBe(true);
    await act(async () => {
      h.props.get('automations.detail.togglePrompt').onPress();
    });
    const expandedMods = h.props.get('automations.detail.prompt').modifiers as Array<Record<string, unknown>>;
    expect(expandedMods.some((m) => m.lineLimit === 4)).toBe(false);

    // Tapping run opens session and swipe-deleting run invokes onDeleteRun.
    h.props.get('automations.run.run-1').onPress();
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', 'run-1');
    h.props.get('automations.run.delete.run-1').onPress();
    expect(onDeleteRun).toHaveBeenCalledWith('run-1');
  });

  it('submits create form using native Picker, DatePicker (exact minute), and IME-safe native TextField state', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <AutomationFormSheet
          visible
          mode="create"
          initialDeviceId="mac-1"
          targets={[
            { deviceId: 'mac-1', deviceName: 'MacBook', online: true },
            { deviceId: 'pc-2', deviceName: 'Office PC', online: true },
          ]}
          onSubmit={onSubmit}
          onClose={onClose}
        />,
      );
    });

    // Switch target computer via native Picker.
    await act(async () => {
      h.props.get('automations.form.deviceDropdown').onSelectionChange('pc-2');
    });

    // Switch cadence to weekdays and pick 18:37 via native DatePicker.
    await act(async () => {
      h.props.get('automations.form.preset').onSelectionChange('weekdays');
    });
    await act(async () => {
      h.props.get('automations.form.timePicker').onDateChange(new Date(2026, 0, 1, 18, 37, 0, 0));
    });

    // Type into native observable TextFields without waiting on controlled re-renders.
    await act(async () => {
      const nameField = h.props.get('automations.form.name');
      nameField.text.set('Evening Digest');
      nameField.onTextChange('Evening Digest');

      const promptField = h.props.get('automations.form.prompt');
      promptField.text.set('Summarize daily commits');
      promptField.onTextChange('Summarize daily commits');
    });

    // Configure report timing and per-schedule Cindy completion alert via native Pickers.
    await act(async () => {
      h.props.get('automations.form.reportTiming').onSelectionChange('idle');
      h.props.get('automations.form.cindyNotify').onSelectionChange('off');
    });

    await act(async () => {
      h.props.get('automations.form.submit').onPress();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      'pc-2',
      expect.objectContaining({
        name: 'Evening Digest',
        prompt: 'Summarize daily commits',
        cronExpr: '37 18 * * 1-5',
        silentWhenIdle: true,
        notify: expect.objectContaining({ cindy: 'off' }),
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('displays omitted notify.cindy with desktop=false as inherit on headless Host and off on Desktop', async () => {
    const legacyOrHostSchedule: RemoteSchedule = {
      ...sampleItem.schedule,
      notify: { desktop: false, feishu: false },
    };

    await act(async () => {
      root.render(
        <AutomationFormSheet
          visible
          mode="edit"
          initialDeviceId="host-1"
          initialSchedule={legacyOrHostSchedule}
          targets={[
            { deviceId: 'host-1', deviceName: 'Linux Host', online: true, supportsDesktopNotification: false },
          ]}
          onSubmit={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });
    expect(h.props.get('automations.form.cindyNotify').selection).toBe('inherit');

    await act(async () => {
      root.render(
        <AutomationFormSheet
          visible
          mode="edit"
          initialDeviceId="mac-1"
          initialSchedule={legacyOrHostSchedule}
          targets={[
            { deviceId: 'mac-1', deviceName: 'MacBook', online: true, supportsDesktopNotification: true },
          ]}
          onSubmit={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });
    expect(h.props.get('automations.form.cindyNotify').selection).toBe('off');
  });
});
