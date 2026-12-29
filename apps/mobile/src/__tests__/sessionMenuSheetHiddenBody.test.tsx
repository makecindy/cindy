// @vitest-environment jsdom
import { createElement, type KeyboardEvent, type ReactNode } from 'react';
const tagsPanel = vi.hoisted(() => ({ renders: 0, disabled: undefined as boolean | undefined }));
const elements = vi.hoisted(() => ({ created: 0 }));
const renameInput = vi.hoisted(() => ({
  onChangeText: undefined as undefined | ((text: string) => void),
  onSubmitEditing: undefined as undefined | ((event: { nativeEvent: { text: string } }) => void),
  value: undefined as string | undefined,
}));
const menuPlatform = vi.hoisted(() => ({ value: 'android' as 'android' | 'ios' }));
const sheetLifecycle = vi.hoisted(() => ({
  dismiss: undefined as (() => void) | undefined,
  requestClose: undefined as (() => void) | undefined,
  commits: [] as { visible: boolean; body: boolean }[],
  closed: undefined as (() => void) | undefined,
  host: null as HTMLElement | null,
}));
const projectMove = vi.hoisted(() => ({ allowed: false, open: vi.fn(), parentClosed: vi.fn() }));
vi.mock('react/jsx-dev-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react/jsx-dev-runtime')>();
  const counting = (create: typeof actual.jsxDEV) => (...args: Parameters<typeof actual.jsxDEV>) => {
    elements.created += 1;
    return create(...args);
  };
  return { Fragment: actual.Fragment, jsxDEV: counting(actual.jsxDEV) };
});
vi.mock('@/session/useSessionMixedBalance', () => ({ useSessionMixedBalance: () => null }));
vi.mock('react-native-svg', () => ({
  default: ({ children, ...props }: any) => createElement('svg', props, children),
  Circle: (props: any) => createElement('circle', props),
}));
vi.mock('@/session/SessionProjectMoveSheet', () => ({
  sessionAllowsProjectMove: () => projectMove.allowed,
  useSessionProjectMoveSheet: () => ({ ...projectMove, sheet: null }),
}));
vi.mock('@/session/TaskTags', () => ({
  TaskTagsPanel: ({ disabled }: { disabled?: boolean }) => {
    tagsPanel.renders += 1;
    tagsPanel.disabled = disabled;
    return createElement('div', { 'data-testid': 'session.testTags' });
  },
}));
vi.mock('@/session/SessionPrLinks', () => ({ SessionPrLinks: () => null }));
vi.mock('@/session/SessionMenuPrLinks', () => ({ SessionMenuPrLinks: () => null }));
vi.mock('@/session/ProjectSettingsSheet', () => ({ ProjectSettingsSheet: () => null }));
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { Pencil } from 'lucide-react-native';
import {
  SessionMenuSheet,
  type SessionMenuSheetProps,
} from "@/session/SessionMenuSheet";
import { i18n } from "@/i18n";

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const view = ({
    children,
    onPress,
    testID,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    testID?: string;
    accessibilityLabel?: string;
  }) =>
    createElement("div", { onClick: onPress, "data-testid": testID, "aria-label": accessibilityLabel }, children);
  return {
    Platform: { get OS() { return menuPlatform.value; } },
    View: view,
    Pressable: view,
    Text: view,
    TextInput: ({ testID, onChangeText, onSubmitEditing, value }: {
      testID?: string;
      onChangeText?: typeof renameInput.onChangeText;
      onSubmitEditing?: typeof renameInput.onSubmitEditing;
      value?: string;
    }) => {
      if (testID === 'session.renameInput') {
        renameInput.onChangeText = onChangeText;
        renameInput.onSubmitEditing = onSubmitEditing;
        renameInput.value = value;
      }
      return createElement('input', {
        'data-testid': testID,
        value,
        readOnly: true,
        onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
          const text = event.currentTarget.getAttribute('data-native-submit-text');
          if (event.key === 'Enter' && text !== null) onSubmitEditing?.({ nativeEvent: { text } });
        },
      });
    },
    FlatList: ({ data, renderItem }: any) => createElement("div", null, data.map((item: any, index: number) => createElement("div", { key: index }, renderItem({ item, index })))),
    ActivityIndicator: () => null,
    Alert: { alert: vi.fn() },
    Animated: {
      Value: class {
        setValue() {}
      },
      View: view,
      timing: () => ({ start: (done?: () => void) => done?.() }),
    },
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    Easing: { bezier: () => (t: number) => t },
    AccessibilityInfo: {
      isReduceMotionEnabled: () => Promise.resolve(false),
      addEventListener: () => ({ remove() {} }),
    },
    useWindowDimensions: () => ({ height: 800, width: 400 }),
  };
});
vi.mock('@/session/FileBrowserSegmentedControl', () => ({
  FileBrowserSegmentedControl: ({ options, onChange }: any) => <>{options.map((option: any) => <button key={option.value} data-testid={`test.filter.${option.value}`} onClick={() => onChange(option.value)}>{option.label}</button>)}</>,
}));
vi.mock('@legendapp/list/react-native', async () => ({ LegendList: (await import('react-native')).FlatList }));
vi.mock("@/components/AppText", async () => {
  const rn = await import("react-native");
  return { Text: rn.Text, TextInput: rn.TextInput };
});
vi.mock("lucide-react-native", () =>
  Object.fromEntries(
    [
      "Archive",
      "ArchiveRestore",
      "ChevronRight",
      "Copy",
      "Folder",
      "File",
      "FileImage",
      "Bot", "Crown", "Forward", "Ghost", "MessageSquare", "Send", "Timer",
      "GitBranch",
      "Link2",
      "List",
      "LogOut",
      "Monitor",
      "X",
      "Pencil",
      "Pin",
      "PinOff",
      "RefreshCw",
      "Search",
      "Sparkles",
      "Trash2",
    ].map((name) => [name, () => null]),
  ),
);
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return {
    ...tokens,
    monoFont: "monospace",
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) =>
      make(tokens.lightColors),
  };
});
vi.mock("@/components/MobilePrimitives", async () => {
  const { createElement } = await import("react");
  type Action = { onPress(): void; testID: string };
  return {
    MainWindowActionButton: () => null,
    MainWindowActionGroup: ({ primaryActions, cancelAction }: { primaryActions: Action[]; cancelAction?: Action }) =>
      createElement("div", null, [...primaryActions, ...(cancelAction ? [cancelAction] : [])].map((action) =>
        createElement("button", { key: action.testID, "data-testid": action.testID, onClick: action.onPress }))),
  };
});
vi.mock('@/session/SessionDetailsNative', () => ({
  SessionDetailsNative: ({ children, footer }: { children?: ReactNode; footer?: ReactNode }) => <>{children}{footer}</>,
  SessionDetailsNativeActions: () => null,
  SessionDetailsNativeHeading: () => null,
}));
vi.mock("@/session/SheetModal", async () => {
  const { useLayoutEffect } = await import("react");
  return {
    SheetModal: ({ children, onClosed, onBackdropPress, onRequestClose, visible }: { children: ReactNode; onClosed?: () => void; onBackdropPress?: () => void; onRequestClose?: () => void; visible?: boolean }) => {
      sheetLifecycle.dismiss = onBackdropPress;
      sheetLifecycle.requestClose = onRequestClose;
      useLayoutEffect(() => {
        sheetLifecycle.commits.push({
          visible: !!visible,
          body: !!sheetLifecycle.host?.querySelector('[data-testid="session.menuSheetBody"]'),
        });
      });
      sheetLifecycle.closed = onClosed;
      return children;
    },
  };
});
vi.mock("@/session/SheetSurface", () => ({
  SheetSurface: ({ children, footer, pinnedTop, renderScrollContent, onBack }: { children: ReactNode; footer?: ReactNode; pinnedTop?: ReactNode; renderScrollContent?: (p: {}) => ReactNode; onBack?: () => void }) => <>{onBack && <button data-testid="test.back" onClick={onBack} />}{pinnedTop}{renderScrollContent ? renderScrollContent({}) : children}{footer}</>,
}));
vi.mock("@/theme/userBubblePreference", () => ({ useUserBubbleAppearance: () => ({ colors: undefined }) }));
vi.mock("@/session/messageActions", () => ({ writeClipboardText: vi.fn(), formatModelShortLabel: (id: string) => id }));

function baseProps(overrides: Partial<SessionMenuSheetProps> = {}) {
  const reader = {
    getContextUsage: vi.fn(async () => ({ totalTokens: 20, rawMaxTokens: 100 })),
    getCodexRateLimits: vi.fn(),
    getAccountUsage: vi.fn(),
    getSessionEstimatedValue: vi.fn(async () => ({})),
  };
  return {
    usageReader: reader,
    onContextError: vi.fn(),
    onRefreshAccountUsage: vi.fn(),
    onOpenSearch: vi.fn(),
    onRename: vi.fn(),
    onClose: vi.fn(),
    session: { id: "a", model: "custom", providerId: "custom", agentKind: "pi", title: "Task", status: "active" },
    initialView: "menu",
    visible: true,
    busy: false,
    ...overrides,
  } as unknown as SessionMenuSheetProps;
}

function openEntry(id: string, label: string) {
  return { id, label, icon: Pencil as unknown as NonNullable<SessionMenuSheetProps['openEntries']>[number]['icon'], onPress: vi.fn() };
}

async function renderSheet(props: SessionMenuSheetProps) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage("en");
  const host = document.createElement("div");
  sheetLifecycle.host = host;
  const root = createRoot(host);
  await act(async () => root.render(<SessionMenuSheet {...props} />));
  const openedElements = elements.created;
  let current = { ...props };
  const render = async (next: Partial<SessionMenuSheetProps>) => {
    current = { ...current, ...next };
    const before = elements.created;
    await act(async () => root.render(<SessionMenuSheet {...current} />));
    return elements.created - before;
  };
  const rerender = async (next: Partial<SessionMenuSheetProps>) => {
    const created = await render(next);
    const detail = `the open mount created ${openedElements} elements and this closed render created ${created}`;
    return { created, detail };
  };
  const close = async () => {
    await render({ visible: false });
    await act(async () => sheetLifecycle.closed?.());
  };
  const body = () => host.querySelector('[data-testid="session.menuSheetBody"]');
  return { host, root, render, rerender, close, body };
}

beforeEach(() => {
  menuPlatform.value = 'android';
  sheetLifecycle.dismiss = undefined;
  sheetLifecycle.requestClose = undefined;
  renameInput.onChangeText = undefined;
  renameInput.onSubmitEditing = undefined;
  renameInput.value = undefined;
  tagsPanel.renders = 0;
  tagsPanel.disabled = undefined;
  elements.created = 0;
  sheetLifecycle.commits = [];
  sheetLifecycle.closed = undefined;
  sheetLifecycle.host = null;
  projectMove.allowed = false;
});

it('does not rebuild the body of a closed sheet when unrelated props change', async () => {
  const props = baseProps();
  const { root, rerender, close, body } = await renderSheet(props);
  try {
    const openedRenders = tagsPanel.renders;
    expect(openedRenders).toBeGreaterThan(0);
    await close();
    const closedRenders = tagsPanel.renders;
    const busy = await rerender({ busy: true });
    const idle = await rerender({ busy: false });
    expect(tagsPanel.renders, `${busy.detail}; ${idle.detail}`).toBe(closedRenders);
    expect(busy.created, busy.detail).toBeLessThan(30);
    expect(body()).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps the body mounted from the close request until the sheet reports it has closed', async () => {
  const props = baseProps();
  const { root, render, close, body } = await renderSheet(props);
  try {
    expect(body()).not.toBeNull();
    const shownRenders = tagsPanel.renders;
    await render({ visible: false });
    expect(body()).not.toBeNull();
    expect(tagsPanel.renders).toBeGreaterThan(shownRenders);
    await act(async () => sheetLifecycle.closed?.());
    expect(body()).toBeNull();
    const closedRenders = tagsPanel.renders;
    await render({ busy: true });
    expect(tagsPanel.renders).toBe(closedRenders);
    await close();
    expect(body()).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('shows the current props when the sheet is reopened', async () => {
  const props = baseProps({ openEntries: [openEntry('first', 'First entry')] });
  const { host, root, render, close, body } = await renderSheet(props);
  try {
    expect(host.querySelector('[data-testid="session.open.first"]')?.textContent).toContain('First entry');
    await close();
    expect(body()).toBeNull();
    await render({ visible: true, openEntries: [openEntry('second', 'Second entry')], busy: true });
    expect(body()).not.toBeNull();
    expect(host.querySelector('[data-testid="session.open.first"]')).toBeNull();
    expect(host.querySelector('[data-testid="session.open.second"]')?.textContent).toContain('Second entry');
    expect(tagsPanel.disabled).toBe(true);
    await render({ busy: false });
    expect(tagsPanel.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it('builds the body in the same commit in which a sheet that never opened becomes visible', async () => {
  const props = baseProps({ visible: false });
  const { root, render, rerender, close, body } = await renderSheet(props);
  try {
    expect(body()).toBeNull();
    expect(tagsPanel.renders).toBe(0);
    expect(sheetLifecycle.commits.every((commit) => !commit.body)).toBe(true);
    await render({ visible: true });
    expect(body()).not.toBeNull();
    expect(tagsPanel.renders).toBeGreaterThan(0);
    expect(sheetLifecycle.commits.filter((commit) => commit.visible).length).toBeGreaterThan(0);
    expect(sheetLifecycle.commits.filter((commit) => commit.visible).every((commit) => commit.body)).toBe(true);
    await close();
    expect(body()).toBeNull();
    const idle = await rerender({ busy: true });
    expect(idle.created, idle.detail).toBeLessThan(30);
  } finally {
    await act(async () => root.unmount());
  }
});

it('saves the final native keyboard edit from task details even before change is rendered', async () => {
  const onRename = vi.fn();
  const onClose = vi.fn();
  const { root } = await renderSheet(baseProps({ initialView: 'rename', onRename, onClose }));
  try {
    expect(renameInput.value).toBe('Task');
    await act(async () => renameInput.onChangeText?.('中文草'));
    expect(renameInput.value).toBe('中文草');
    await act(async () => renameInput.onSubmitEditing?.({ nativeEvent: { text: '  中文终稿 📝  ' } }));
    expect(onRename).toHaveBeenCalledExactlyOnceWith('中文终稿 📝');
    expect(onClose).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); }
});

it('does not save stale task detail text after the keyboard sends an empty final name', async () => {
  const onRename = vi.fn();
  const { root } = await renderSheet(baseProps({ initialView: 'rename', onRename }));
  try {
    await act(async () => renameInput.onChangeText?.('Discarded edit'));
    await act(async () => renameInput.onSubmitEditing?.({ nativeEvent: { text: '  ' } }));
    expect(onRename).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

it('keeps the last emitted native edit when tapping the task detail rename button in the same batch', async () => {
  const onRename = vi.fn();
  const { host, root } = await renderSheet(baseProps({ initialView: 'rename', onRename }));
  try {
    const save = host.querySelector<HTMLButtonElement>('[data-testid="session.renameButton"]')!;
    expect(save).toBeDefined();
    await act(async () => {
      renameInput.onChangeText?.('最后一笔');
      save.click();
    });
    expect(onRename).toHaveBeenCalledExactlyOnceWith('最后一笔');
  } finally { await act(async () => root.unmount()); }
});

it('still saves the explicit generated task detail title through the button', async () => {
  const onRename = vi.fn();
  const onRegenerateTitle = vi.fn(async () => ({ title: 'Generated title' }));
  const { host, root } = await renderSheet(baseProps({ initialView: 'rename', onRename, onRegenerateTitle }));
  try {
    await act(async () => host.querySelector<HTMLElement>('[data-testid="session.renameAiButton"]')!.click());
    expect(renameInput.value).toBe('Generated title');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="session.renameButton"]')!.click());
    expect(onRename).toHaveBeenCalledExactlyOnceWith('Generated title');
  } finally { await act(async () => root.unmount()); }
});


it.each(['android', 'ios'] as const)('consumes the current rename exactly once when native Done and footer arrive together (%s)', async platform => {
  menuPlatform.value = platform;
  const onRename = vi.fn();
  const onClose = vi.fn();
  const { host, root } = await renderSheet(baseProps({ initialView: 'rename', onRename, onClose }));
  try {
    const footer = host.querySelector<HTMLButtonElement>('[data-testid="session.renameButton"]')!;
    expect(footer).toBeTruthy();
    await act(async () => renameInput.onChangeText?.('Last rendered draft'));
    await act(async () => {
      renameInput.onSubmitEditing?.({ nativeEvent: { text: '  按键提交的终稿  ' } });
      footer.click();
      footer.click();
    });
    expect(onRename.mock.calls).toEqual([['按键提交的终稿']]);
    expect(onClose).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); }
});

it('keeps manual editing authoritative even when generation and typing arrive together', async () => {
  let complete!: (value: { title: string }) => void;
  const pending = new Promise<{ title: string }>(resolve => { complete = resolve; });
  const onRegenerateTitle = vi.fn(() => pending);
  const onRename = vi.fn();
  const { host, root } = await renderSheet(baseProps({ initialView: 'rename', onRegenerateTitle, onRename }));
  try {
    const ai = host.querySelector<HTMLElement>('[data-testid="session.renameAiButton"]')!;
    await act(async () => {
      ai.click();
      ai.click();
      renameInput.onChangeText?.('Keep these typed words');
    });
    expect(onRegenerateTitle).toHaveBeenCalledOnce();
    await act(async () => complete({ title: 'Outdated generated title' }));
    expect(renameInput.value).toBe('Keep these typed words');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="session.renameButton"]')!.click());
    expect(onRename).toHaveBeenCalledExactlyOnceWith('Keep these typed words');
  } finally { await act(async () => root.unmount()); }
});

it.each(['dismiss', 'requestClose'] as const)('retires the old native submit on %s and keeps a newly opened task editable', async close => {
  const onRename = vi.fn();
  const onClose = vi.fn();
  const props = baseProps({ initialView: 'rename', onRename, onClose });
  const h = await renderSheet(props);
  try {
    const retiredSubmit = renameInput.onSubmitEditing!;
    await act(async () => {
      sheetLifecycle[close]?.();
      retiredSubmit({ nativeEvent: { text: 'Old pane immediate' } });
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onRename).not.toHaveBeenCalled();
    await h.close();
    await h.render({ session: { ...props.session, id: 'new-task', title: 'New task' }, visible: true });
    expect(renameInput.value).toBe('New task');
    await act(async () => retiredSubmit({ nativeEvent: { text: 'Old pane late' } }));
    expect(onRename).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => renameInput.onSubmitEditing?.({ nativeEvent: { text: 'Valid new task rename' } }));
    expect(onRename).toHaveBeenCalledExactlyOnceWith('Valid new task rename');
    expect(onClose).toHaveBeenCalledTimes(2);
  } finally { await act(async () => h.root.unmount()); }
});


it.each([
  { platform: 'android', next: 'same task' },
  { platform: 'android', next: 'other task' },
  { platform: 'ios', next: 'other task' },
] as const)('gives a new $platform editor its own native targets when opening the $next before dismissal', async ({ platform, next }) => {
  menuPlatform.value = platform;
  const oldRename = vi.fn();
  const newRename = vi.fn();
  const props = baseProps({ initialView: 'rename', onRename: oldRename });
  const h = await renderSheet(props);
  const input = () => h.host.querySelector<HTMLInputElement>('[data-testid="session.renameInput"]')!;
  const footer = () => h.host.querySelector<HTMLButtonElement>('[data-testid="session.renameButton"]')!;
  try {
    const oldInput = input();
    const oldFooter = footer();
    await act(async () => renameInput.onChangeText?.('Unsubmitted title'));
    expect(input()).toBe(oldInput);
    expect(footer()).toBe(oldFooter);
    await h.render({ visible: false });
    expect(input()).toBe(oldInput);
    await h.render({
      visible: true,
      session: next === 'same task' ? props.session : { ...props.session, id: 'other-task', title: 'Other task' },
      onRename: newRename,
    });
    oldInput.setAttribute('data-native-submit-text', 'Queued text from the retired editor');
    await act(async () => {
      oldInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      oldFooter.click();
    });
    expect(oldRename).not.toHaveBeenCalled();
    expect(newRename).not.toHaveBeenCalled();
    expect(input()).not.toBe(oldInput);
    expect(footer()).not.toBe(oldFooter);
    input().setAttribute('data-native-submit-text', 'Intentionally saved new title');
    await act(async () => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(newRename).toHaveBeenCalledExactlyOnceWith('Intentionally saved new title');
  } finally { await act(async () => h.root.unmount()); }
});
