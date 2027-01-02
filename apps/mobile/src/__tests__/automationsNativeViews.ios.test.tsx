// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSchedule, RemoteScheduleRun } from '@cindy/maker-shared/schedule-types';
import { palettes } from '@/theme/tokens';
import { resolveIosSearchBarPlacement } from '@/platform/chrome/nativeSearchBarOptions';
import { AutomationsNativeHeader } from '@/scheduler/AutomationsNativeHeader.ios';
import { AutomationsDirectoryView } from '@/scheduler/AutomationsDirectoryView.ios';
import {
  AutomationDetailModal,
  defersFollowupModalUntilDetailClosed,
} from '@/scheduler/AutomationDetailSheet.ios';
import { AutomationFormSheet } from '@/scheduler/AutomationFormSheet.ios';
import type { HostedAutomationItem } from '@/scheduler/automationsModel';
import { MAX_RUNS_LIMIT } from '@/scheduler/useAutomationsData';

const h = vi.hoisted(() => ({
  props: new Map<string, any>(),
  stackOptions: null as any,
  toolbarButtons: [] as any[],
  sheetStaysWhileClosing: false,
  alert: vi.fn(),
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
  Alert: { alert: h.alert },
  Platform: { OS: 'ios', select: (v: Record<string, unknown>) => v.ios ?? v.default },
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children),
}));

vi.mock('@/scheduler/AutomationModelPickerSheet', () => ({
  automationDraftModelLabel: (draft: { model?: string; modelGroup?: string | null; targetSessionId?: string }, t: (k: string) => string) =>
    draft.modelGroup || draft.model || (draft.targetSessionId ? t('models.unified.followTask') : t('models.unified.followDefault')),
  AutomationModelPickerSheet: (p: any) => {
    h.props.set('automations.form.modelSheet', p);
    return null;
  },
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

vi.mock('@/scheduler/useAutomationsData', () => ({ MAX_RUNS_LIMIT: 100 }));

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
      return p.isPresented || h.sheetStaysWhileClosing
        ? createElement('div', { 'data-native': 'BottomSheet' }, p.children)
        : null;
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

describe('iOS native automations views', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.props.clear();
    h.stackOptions = null;
    h.toolbarButtons = [];
    h.sheetStaysWhileClosing = false;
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

    expect(h.stackOptions?.headerSearchBarOptions).toMatchObject({
      placeholder: '搜索自动化',
      placement: 'integrated',
      allowToolbarIntegration: true,
      hideWhenScrolling: false,
    });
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

  it.each([
    { version: '26.0', expected: { placement: 'integrated', allowToolbarIntegration: true } },
    { version: '26.5', expected: { placement: 'integrated', allowToolbarIntegration: true } },
    { version: '27.0', expected: { placement: 'integrated', allowToolbarIntegration: true } },
    { version: '18.6', expected: { placement: 'stacked', allowToolbarIntegration: false } },
  ])('resolves iOS $version search bar placement consistently', ({ version, expected }) => {
    expect(resolveIosSearchBarPlacement(version)).toEqual(expected);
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

    h.props.get('automations.statusFilter').onSelectionChange('paused');
    expect(onStatusFilterChange).toHaveBeenCalledWith('paused');

    h.props.get('automations.computerPicker').onSelectionChange('mac-1');
    expect(onDeviceFilterChange).toHaveBeenCalledWith('mac-1');

    h.props.get('automations.switch.sched-1').onIsOnChange(false);
    expect(onToggleItem).toHaveBeenCalledWith(sampleItem, false);

    h.props.get('automations.swipeRun.sched-1').onPress();
    expect(onRunNowItem).toHaveBeenCalledWith(sampleItem);
    h.props.get('automations.swipeDelete.sched-1').onPress();
    expect(onDeleteItem).toHaveBeenCalledWith(sampleItem);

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

    const renderDetail = (item: HostedAutomationItem) => act(async () => {
      root.render(
        <AutomationDetailModal
          visible
          snap="half"
          onSnapChange={vi.fn()}
          onClose={vi.fn()}
          onClosed={onClosed}
          item={item}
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

    await renderDetail(sampleItem);
    expect(container.textContent).not.toContain('automations.expiredRetention');
    expect(h.props.get('automations.detailSheet').nativeContent).toBe(true);
    h.props.get('automations.detailSheet').onClosed();
    expect(onClosed).toHaveBeenCalledTimes(1);

    h.props.get('automations.detail.runNow').onPress();
    expect(onRunNow).toHaveBeenCalledTimes(1);

    const editAction = container.querySelector('[data-testid="automations.detail.edit"]')!;
    const deleteAction = container.querySelector('[data-testid="automations.detail.delete"]')!;
    const promptEl = container.querySelector('[data-testid="automations.detail.prompt"]')!;
    expect(editAction.parentElement).toBe(deleteAction.parentElement);
    expect(editAction.compareDocumentPosition(deleteAction) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(deleteAction.compareDocumentPosition(promptEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const collapsedMods = h.props.get('automations.detail.prompt').modifiers as Array<Record<string, unknown>>;
    expect(collapsedMods.some((m) => m.lineLimit === 4)).toBe(true);
    await act(async () => {
      h.props.get('automations.detail.togglePrompt').onPress();
    });
    const expandedMods = h.props.get('automations.detail.prompt').modifiers as Array<Record<string, unknown>>;
    expect(expandedMods.some((m) => m.lineLimit === 4)).toBe(false);

    h.props.get('automations.run.run-1').onPress();
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', 'run-1');
    h.props.get('automations.run.delete.run-1').onPress();
    expect(onDeleteRun).toHaveBeenCalledWith('run-1');

    const expired = { ...sampleItem.schedule, status: 'expired' as const };
    await renderDetail({ ...sampleItem, schedule: expired });
    expect(container.textContent).toContain('automations.expiredRetention');
    await renderDetail({ ...sampleItem, schedule: { ...expired, source: 'project' } });
    expect(container.textContent).toContain('automations.projectManagedHint');
    expect(container.textContent).not.toContain('automations.expiredRetention');
  });

  describe('closing the automation form', () => {
    const field = (id: string) => h.props.get(`automations.form.${id}`);
    const sheet = () => h.props.get('bottomSheet');
    const swipeLocked = () => sheet().children.props.modifiers.some(
      (item: { interactiveDismissDisabled?: boolean }) => item.interactiveDismissDisabled,
    );

    async function open(mode: 'create' | 'edit', schedule: RemoteSchedule = optionsSchedule) {
      const close = vi.fn();
      const submit = vi.fn().mockResolvedValue(undefined);
      await act(async () => root.render(
        <AutomationFormSheet
          visible
          mode={mode}
          initialDeviceId="mac-1"
          initialSchedule={mode === 'edit' ? schedule : undefined}
          targets={[
            { deviceId: 'mac-1', deviceName: 'MacBook', online: true },
            { deviceId: 'mac-2', deviceName: 'Mac mini', online: true },
          ]}
          onSubmit={submit}
          onClose={close}
        />,
      ));
      return { close, submit };
    }

    it.each(['create', 'edit'] as const)('reads live native text before the React change event in %s', async (mode) => {
      const { close, submit } = await open(mode);
      const prompt = '比较本周与上周的进度并标出风险。'.repeat(50);
      field('prompt').text.set(prompt);
      await act(async () => field('cancel').onPress());
      expect(close).not.toHaveBeenCalled();
      expect(h.alert).toHaveBeenCalledWith('automations.form.unsavedTitle', 'automations.form.unsavedBody', [
        expect.objectContaining({ text: 'automations.form.keepEditing', style: 'cancel' }),
        expect.objectContaining({ text: 'automations.form.discard', style: 'destructive' }),
      ]);
      const [, , buttons] = h.alert.mock.calls[0];
      await act(async () => buttons[0].onPress?.());
      expect(field('prompt').text.get()).toBe(prompt);
      expect(swipeLocked()).toBe(true);
      expect(close).not.toHaveBeenCalled();
      await act(async () => field('cancel').onPress());
      await act(async () => h.alert.mock.calls[1][2][1].onPress());
      expect(close).toHaveBeenCalledTimes(1);
      expect(submit).not.toHaveBeenCalled();
    });

    it('protects a computer change and ignores an old discard after switching forms', async () => {
      const create = await open('create');
      await act(async () => field('deviceDropdown').onSelectionChange('mac-2'));
      expect(swipeLocked()).toBe(true);
      await act(async () => field('cancel').onPress());
      const discard = h.alert.mock.calls[0][2][1].onPress;
      const edit = await open('edit');
      await act(async () => discard());
      expect(create.close).not.toHaveBeenCalled();
      expect(edit.close).not.toHaveBeenCalled();
      await act(async () => field('cancel').onPress());
      expect(edit.close).toHaveBeenCalledTimes(1);
      expect(h.alert).toHaveBeenCalledTimes(1);
    });

    it('locks swiping until a name change is reverted and then allows a clean dismissal', async () => {
      const { close } = await open('edit');
      expect(swipeLocked()).toBe(false);
      const rename = (value: string) => act(async () => {
        field('name').text.set(value);
        field('name').onTextChange(value);
      });
      await rename('Weekly report');
      expect(swipeLocked()).toBe(true);
      await rename(optionsSchedule.name);
      expect(swipeLocked()).toBe(false);
      await act(async () => sheet().onIsPresentedChange(false));
      expect(close).toHaveBeenCalledTimes(1);
      expect(h.alert).not.toHaveBeenCalled();
    });

    it.each(['before', 'after'])('reopens with live text when onDismiss arrives %s the visibility event', async (order) => {
      const { close } = await open('create');
      const original = container.querySelector('[data-native="BottomSheet"]');
      const previous = sheet();
      field('prompt').text.set('Prepare weekly report');
      if (order === 'before') await act(async () => previous.onDismiss());
      await act(async () => previous.onIsPresentedChange(false));
      if (order === 'after') await act(async () => previous.onDismiss());
      expect(close).not.toHaveBeenCalled();
      expect(sheet().isPresented).toBe(true);
      expect(container.querySelector('[data-native="BottomSheet"]')).not.toBe(original);
      expect(field('prompt').text.get()).toBe('Prepare weekly report');
      expect(swipeLocked()).toBe(true);
    });

    it('keeps input while presenting the model picker and closes directly on save', async () => {
      const { close, submit } = await open('edit');
      vi.useFakeTimers();
      try {
        await act(async () => {
          field('name').text.set('Evening report');
          field('name').onTextChange('Evening report');
        });
        await act(async () => field('model').onPress());
        await act(async () => sheet().onIsPresentedChange(false));
        await act(async () => sheet().onDismiss());
        await act(async () => vi.advanceTimersByTime(260));
        await act(async () => field('modelSheet').onClose());
        await act(async () => vi.advanceTimersByTime(350));
        expect(field('name').text.get()).toBe('Evening report');
        expect(swipeLocked()).toBe(true);
        expect(close).not.toHaveBeenCalled();
        await act(async () => field('submit').onPress());
        expect(submit).toHaveBeenCalledWith('mac-1', expect.objectContaining({ name: 'Evening report' }));
        expect(close).toHaveBeenCalledTimes(1);
        expect(h.alert).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['cancel', 'swipe', 'save'] as const)('marks a retained native cron edit as cadence-touched on %s', async (trigger) => {
      const intervalSchedule: RemoteSchedule = {
        ...optionsSchedule,
        intervalMs: 90_000,
        cronExpr: '0 9 * * *',
      };
      const { close, submit } = await open('edit', intervalSchedule);
      field('cron').text.set('*/5 * * * *');
      if (trigger === 'cancel') {
        await act(async () => field('cancel').onPress());
        await act(async () => h.alert.mock.calls[0][2][0].onPress?.());
        await act(async () => field('cron').onTextChange('*/5 * * * *'));
      } else if (trigger === 'swipe') {
        await act(async () => sheet().onIsPresentedChange(false));
        await act(async () => field('cron').onTextChange('*/5 * * * *'));
      }
      await act(async () => field('submit').onPress());
      expect(submit).toHaveBeenCalledWith('mac-1', expect.objectContaining({
        cronExpr: '*/5 * * * *',
        intervalMs: null,
      }));
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('preserves intervalMs when retaining a non-cron edit on a custom-interval schedule', async () => {
      const intervalSchedule: RemoteSchedule = {
        ...optionsSchedule,
        intervalMs: 90_000,
        cronExpr: '0 9 * * *',
      };
      const { close, submit } = await open('edit', intervalSchedule);
      field('name').text.set('Renamed interval job');
      await act(async () => field('cancel').onPress());
      await act(async () => h.alert.mock.calls[0][2][0].onPress?.());
      await act(async () => field('submit').onPress());
      expect(submit).toHaveBeenCalledWith('mac-1', expect.objectContaining({
        name: 'Renamed interval job',
        intervalMs: 90_000,
      }));
      expect(close).toHaveBeenCalledTimes(1);
    });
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
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(container.querySelector('[data-testid="automations.form.persistent"]') !== null).toBe(shown);
    expect(container.querySelector('[data-testid="automations.form.silentWhenIdle"]') !== null).toBe(shown);
    expect(container.textContent?.includes('automations.form.optionsHint')).toBe(shown);

    await act(async () => h.props.get('automations.form.submit').onPress());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(onSubmit).toHaveBeenCalledWith('mac-1', expect.objectContaining({
      persistentSession: shown,
      silentWhenIdle: shown,
    }));
  });

  it.each([
    { toggles: [false], expected: { persistentSession: false, targetSessionId: null } },
    { toggles: [false, true], expected: { persistentSession: true, targetSessionId: 'persist-1' } },
  ])('saves the reuse binding after the native toggle changes to $toggles', async ({ toggles, expected }) => {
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
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    for (const value of toggles) {
      await act(async () => h.props.get('automations.form.persistent').onIsOnChange(value));
    }
    await act(async () => h.props.get('automations.form.submit').onPress());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(onSubmit).toHaveBeenCalledWith('mac-1', expect.objectContaining(expected));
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

    await act(async () => {
      h.props.get('automations.form.deviceDropdown').onSelectionChange('pc-2');
    });

    await act(async () => {
      h.props.get('automations.form.preset').onSelectionChange('weekdays');
    });
    await act(async () => {
      h.props.get('automations.form.timePicker').onDateChange(new Date(2026, 0, 1, 18, 37, 0, 0));
    });

    await act(async () => {
      const nameField = h.props.get('automations.form.name');
      nameField.text.set('Evening Digest');
      nameField.onTextChange('Evening Digest');

      const promptField = h.props.get('automations.form.prompt');
      promptField.text.set('Summarize daily commits');
      promptField.onTextChange('Summarize daily commits');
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
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    { count: MAX_RUNS_LIMIT, hasMoreRuns: false, capped: true },
    { count: 40, hasMoreRuns: false, capped: false },
    { count: MAX_RUNS_LIMIT, hasMoreRuns: true, capped: false },
  ])('puts the capped footnote under the last run only at the cap with nothing left to load ($count runs, hasMoreRuns $hasMoreRuns)', async ({ count, hasMoreRuns, capped }) => {
    const runs: RemoteScheduleRun[] = Array.from({ length: count }, (_, i) => ({
      id: `run-${i + 1}`,
      scheduleId: 'sched-1',
      status: 'skipped',
      firedAt: 100_000 - i,
    }));

    await act(async () => {
      root.render(
        <AutomationDetailModal
          visible
          snap="half"
          onSnapChange={vi.fn()}
          onClose={vi.fn()}
          item={sampleItem}
          runs={runs}
          runsLoading={false}
          hasMoreRuns={hasMoreRuns}
          runsError={null}
          busy={false}
          onRunNow={vi.fn()}
          onToggleStatus={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onOpenSession={vi.fn()}
          onMarkAllRead={vi.fn()}
          onDeleteRun={vi.fn()}
          onRetryRuns={vi.fn()}
          onLoadMoreRuns={vi.fn()}
        />,
      );
    });

    const footnote = container.querySelector('[data-testid="automations.detail.runsCapped"]');
    const loadMore = container.querySelector('[data-testid="automations.detail.loadMoreRuns"]');
    const lastRun = container.querySelector(`[data-testid="automations.run.run-${count}"]`);
    expect(lastRun).not.toBeNull();
    expect(loadMore !== null).toBe(hasMoreRuns);
    expect(footnote?.textContent ?? null).toBe(
      capped ? `automations.detail.runsCapped:{"count":${MAX_RUNS_LIMIT}}` : null,
    );
    if (footnote) {
      expect(lastRun!.compareDocumentPosition(footnote) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('clears an explicit model route when switching to follow task in the native iOS form', async () => {
    vi.useFakeTimers();
    try {
      const onSubmit = vi.fn().mockResolvedValue(undefined);
      const configured = {
        id: 'sched-ios-model',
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
      } as RemoteSchedule;
      await act(async () => {
        root.render(
          <AutomationFormSheet
            visible
            mode="edit"
            initialDeviceId="mac-1"
            initialSchedule={configured}
            targets={[{ deviceId: 'mac-1', deviceName: 'MacBook', online: true }]}
            onSubmit={onSubmit}
            onClose={vi.fn()}
          />,
        );
      });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      await act(async () => h.props.get('automations.form.model').onPress());
      await act(async () => vi.advanceTimersByTime(260));
      await act(async () => {
        const sheet = h.props.get('automations.form.modelSheet');
        sheet.onChange({
          model: '',
          providerId: '',
          effort: '',
          fastMode: false,
          modelGroup: null,
          modelAgentKind: undefined,
          modelAgentDeviceId: '',
        });
        sheet.onClose();
      });
      await act(async () => vi.advanceTimersByTime(350));
      await act(async () => {
        h.props.get('automations.form.submit').onPress();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onSubmit).toHaveBeenCalledTimes(1);
      const wire = JSON.parse(JSON.stringify(onSubmit.mock.calls[0]![1]));
      expect(wire).toMatchObject({
        targetSessionId: 'sess-1',
        modelAgentKind: null,
        model: null,
        providerId: null,
        effort: null,
        modelAgentDeviceId: null,
        fastMode: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a script automation model route when renaming in the native iOS form', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const configured = {
      id: 'sched-ios-script',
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
      workspaceKind: 'project',
      workingDir: '/repo/example',
      status: 'active',
    } as RemoteSchedule;
    await act(async () => {
      root.render(
        <AutomationFormSheet
          visible
          mode="edit"
          initialDeviceId="mac-1"
          initialSchedule={configured}
          targets={[{ deviceId: 'mac-1', deviceName: 'MacBook', online: true }]}
          onSubmit={onSubmit}
          onClose={vi.fn()}
        />,
      );
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => {
      const nameField = h.props.get('automations.form.name');
      nameField.text.set('Renamed dispatch');
      nameField.onTextChange('Renamed dispatch');
    });
    await act(async () => {
      h.props.get('automations.form.submit').onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const wire = JSON.parse(JSON.stringify(onSubmit.mock.calls[0]![1]));
    expect(wire).toMatchObject({ name: 'Renamed dispatch' });
    expect(wire).not.toHaveProperty('modelGroup');
    for (const key of ['model', 'providerId', 'modelAgentKind', 'effort', 'fastMode', 'modelAgentDeviceId']) {
      expect(wire).not.toHaveProperty(key);
    }
  });

  describe('form computer selection', () => {
    const mac = { deviceId: 'mac-1', deviceName: 'MacBook', online: true };
    const pc = { deviceId: 'pc-2', deviceName: 'Office PC', online: true };
    const onSubmit = vi.fn();
    const renderForm = (
      visible: boolean,
      initialDeviceId: string | undefined,
      targets: Array<typeof mac>,
      mode: 'create' | 'edit' = 'create',
    ) =>
      act(async () => root.render(
        <AutomationFormSheet
          visible={visible}
          mode={mode}
          initialSchedule={mode === 'edit' ? sampleItem.schedule : null}
          initialDeviceId={initialDeviceId}
          targets={targets}
          onSubmit={onSubmit}
          onClose={vi.fn()}
        />,
      ));
    const submitTargets = async (fill = true) => {
      onSubmit.mockClear();
      if (fill) {
        await act(async () => {
          for (const testID of ['automations.form.name', 'automations.form.prompt']) {
            const field = h.props.get(testID);
            field.text.set('Digest');
            field.onTextChange('Digest');
          }
        });
      }
      await act(async () => {
        h.props.get('automations.form.submit').onPress();
        await Promise.resolve();
        await Promise.resolve();
      });
      return onSubmit.mock.calls.map((call) => call[0]);
    };

    it('uses the filtered computer on first open after mounting before the directory loads', async () => {
      await renderForm(false, undefined, []);
      await renderForm(false, 'mac-1', [mac, pc]);
      await renderForm(false, 'pc-2', [mac, pc]);
      await renderForm(true, 'pc-2', [mac, pc]);
      expect(h.props.get('automations.form.deviceDropdown').selection).toBe('pc-2');
      expect(await submitTargets()).toEqual(['pc-2']);
    });

    it('keeps the filtered computer through reorder, drop and return after a cold mount', async () => {
      await renderForm(false, undefined, []);
      await renderForm(true, 'pc-2', [mac, pc]);
      await renderForm(true, 'pc-2', [pc, mac]);
      await renderForm(true, 'pc-2', [mac, { ...pc, online: false }]);
      await renderForm(true, 'pc-2', [mac, pc]);
      expect(await submitTargets()).toEqual(['pc-2']);
    });

    it('follows the latest filter on reopen', async () => {
      await renderForm(false, undefined, []);
      await renderForm(true, 'mac-1', [mac, pc]);
      await renderForm(false, 'mac-1', [mac, pc]);
      await renderForm(true, 'pc-2', [mac, pc]);
      expect(await submitTargets()).toEqual(['pc-2']);
    });

    it('fills an empty selection when the first computer arrives late', async () => {
      await renderForm(true, undefined, []);
      expect(await submitTargets()).toEqual([]);
      await renderForm(true, undefined, [mac, pc]);
      expect(await submitTargets()).toEqual(['mac-1']);
    });

    it('falls back to an online computer when the filtered one is offline and restores it on reopen', async () => {
      const offlinePc = { ...pc, online: false };
      await renderForm(false, undefined, []);
      await renderForm(true, 'pc-2', [mac, offlinePc]);
      await renderForm(true, 'pc-2', [mac, pc]);
      expect(await submitTargets()).toEqual(['mac-1']);
      await renderForm(false, 'pc-2', [mac, pc]);
      await renderForm(true, 'pc-2', [mac, pc]);
      expect(await submitTargets()).toEqual(['pc-2']);
    });

    it.each(['create', 'edit'] as const)('ignores a save tap while the %s form is closing', async (mode) => {
      h.sheetStaysWhileClosing = true;
      await renderForm(true, 'mac-1', [mac, pc], mode);
      expect(await submitTargets()).toEqual(['mac-1']);
      await renderForm(false, 'mac-1', [mac, pc]);
      expect(await submitTargets(false)).toEqual([]);
    });

    it('keeps an edit on its own computer while that computer is offline', async () => {
      await renderForm(false, undefined, []);
      await renderForm(true, 'pc-2', [mac, { ...pc, online: false }], 'edit');
      expect(await submitTargets(false)).toEqual(['pc-2']);
    });

    describe('selected computer removed while creating', () => {
      const late = { deviceId: 'linux-3', deviceName: 'Build Box', online: true };
      const unavailable = 'session.collab.deviceUnavailable';
      const choose = (deviceId: string) =>
        act(async () => h.props.get('automations.form.deviceDropdown').onSelectionChange(deviceId));
      const expectUnavailable = async () => {
        expect(container.textContent).toContain(unavailable);
        expect(container.querySelector('[data-testid="automations.form.model"]')).toBeNull();
        expect(await submitTargets()).toEqual([]);
      };

      it('waits for an explicit choice and ignores the unavailable placeholder', async () => {
        await renderForm(true, 'pc-2', [mac, pc]);
        for (const targets of [[], [late], [late, mac], [mac]]) {
          await renderForm(true, 'mac-1', targets);
          await expectUnavailable();
        }
        expect(h.props.get('automations.form.deviceDropdown').selection).toBe('');
        await choose('');
        await expectUnavailable();
        await choose('mac-1');
        expect(container.textContent).not.toContain(unavailable);
        expect(await submitTargets()).toEqual(['mac-1']);
      });

      it('restores the original when it returns and starts fresh on reopen', async () => {
        await renderForm(true, 'pc-2', [mac, pc]);
        await renderForm(true, 'mac-1', [mac]);
        await expectUnavailable();
        await renderForm(true, 'mac-1', [mac, pc]);
        expect(h.props.get('automations.form.deviceDropdown').selection).toBe('pc-2');
        expect(await submitTargets()).toEqual(['pc-2']);
        await renderForm(true, 'mac-1', [mac]);
        await renderForm(false, 'mac-1', [mac]);
        await renderForm(true, 'mac-1', [mac]);
        expect(container.textContent).not.toContain(unavailable);
        expect(await submitTargets()).toEqual(['mac-1']);
      });

      it('returns from the model picker to the unavailable state', async () => {
        vi.useFakeTimers();
        try {
          await renderForm(true, 'pc-2', [mac, pc]);
          await act(async () => h.props.get('automations.form.model').onPress());
          await act(async () => vi.advanceTimersByTime(260));
          expect(h.props.get('automations.form.modelSheet').visible).toBe(true);
          await renderForm(true, 'mac-1', [mac]);
          await act(async () => h.props.get('automations.form.modelSheet').onClose());
          await act(async () => vi.advanceTimersByTime(350));
          expect(h.props.get('bottomSheet').isPresented).toBe(true);
          await expectUnavailable();
          await choose('mac-1');
          expect(await submitTargets()).toEqual(['mac-1']);
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });
});
