// @vitest-environment jsdom
import { createElement } from 'react';
const projectMove = vi.hoisted(() => ({ allowed: false, open: vi.fn(), parentClosed: vi.fn() }));
const nativeRename = vi.hoisted(() => ({
  platform: 'android',
  size: { height: 800, width: 400 },
  input: null as {
    value: string;
    onChangeText(value: string): void;
    onSubmitEditing(event: { nativeEvent: { text?: string } }): void;
  } | null,
}));
vi.mock('@/session/useSessionMixedBalance', () => ({ useSessionMixedBalance: () => null }));
vi.mock('react-native-svg', () => ({
  default: ({ children, ...props }: any) => createElement('svg', props, children),
  Circle: (props: any) => createElement('circle', props),
}));
vi.mock('@/session/SessionProjectMoveSheet', () => ({
  sessionAllowsProjectMove: () => projectMove.allowed,
  useSessionProjectMoveSheet: () => ({ ...projectMove, sheet: null }),
}));
vi.mock('@/session/TaskTags', () => ({ TaskTagsPanel: () => <div data-testid="session.testTags" /> }));
vi.mock('@/session/SessionPrLinks', () => ({ SessionPrLinks: () => null }));
vi.mock('@/session/SessionMenuPrLinks', () => ({ SessionMenuPrLinks: () => null }));
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Alert } from 'react-native';
import {
  SessionMenuSheet,
  type SessionMenuSheetProps,
} from "@/session/SessionMenuSheet";
import { i18n } from "@/i18n";
import { setQuestionFilterPreference } from "@/session/questionFilterPreference";
import { sharedTaskHostPeer } from '@cindy/device-link';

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
    Platform: { get OS() { return nativeRename.platform; } },
    View: view,
    Pressable: view,
    Text: view,
    TextInput: (props: Parameters<typeof view>[0] & NonNullable<typeof nativeRename.input>) => {
      if (props.testID === 'session.renameInput') nativeRename.input = props;
      return view(props);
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
    useWindowDimensions: () => nativeRename.size,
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
const sheetLifecycle = vi.hoisted(() => ({ closed: undefined as (() => void) | undefined }));
vi.mock("@/session/SheetModal", () => ({
  SheetModal: ({ children, onClosed }: { children: ReactNode; onClosed?: () => void }) => {
    sheetLifecycle.closed = onClosed;
    return children;
  },
}));
vi.mock("@/session/SheetSurface", () => ({
  SheetSurface: ({ children, footer, pinnedTop, renderScrollContent, onBack }: { children: ReactNode; footer?: ReactNode; pinnedTop?: ReactNode; renderScrollContent?: (p: {}) => ReactNode; onBack?: () => void }) => <>{onBack && <button data-testid="test.back" onClick={onBack} />}{pinnedTop}{renderScrollContent ? renderScrollContent({}) : children}{footer}</>,
}));
vi.mock('@/session/SessionDetailsNative', () => ({
  SessionDetailsNative: ({ children, footer }: { children: ReactNode; footer?: ReactNode }) => <>{children}{footer}</>,
  SessionDetailsNativeActions: ({ actions }: { actions: Array<{ testID: string; onPress(): void }> }) =>
    <>{actions.map(action => <button key={action.testID} data-testid={action.testID} onClick={action.onPress} />)}</>,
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
    session: { id: "a", model: "custom", providerId: "custom", agentKind: "pi", title: "Task" },
    initialView: "rename",
    visible: true,
    busy: false,
    ...overrides,
  } as unknown as SessionMenuSheetProps;
}

async function renderSheet(props: SessionMenuSheetProps) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage("zh-CN");
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<SessionMenuSheet {...props} />));
  const click = async (testID: string) => {
    const node = host.querySelector(`[data-testid="${testID}"]`) as HTMLElement | null;
    if (!node) throw new Error(`missing ${testID}`);
    await act(async () => node.click());
  };
  return { host, root, click };
}

it("opening at rename goes straight to the editor and cancel closes the sheet", async () => {
  const props = baseProps();
  const { host, root, click } = await renderSheet(props);
  try {
    expect(host.querySelector('[data-testid="session.renameBlock"]')).not.toBeNull();
    await click("session.renameCancelButton");
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(props.onRename).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('only dispatches detail deletion after the destructive confirmation', async () => {
  const onDelete = vi.fn();
  const props = baseProps({ initialView: 'menu', onDelete,
    session: { id: 'a', title: 'Task', status: 'active' } as SessionMenuSheetProps['session'] });
  const { root, click } = await renderSheet(props);
  try {
    vi.mocked(Alert.alert).mockClear();
    await click('session.deleteButton');
    expect(onDelete).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledOnce();
    const confirm = vi.mocked(Alert.alert).mock.calls[0]?.[2]?.find((button) => button.style === 'destructive');
    expect(confirm?.onPress).toBeTypeOf('function');
    await act(async () => confirm!.onPress!());
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(onDelete).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([true, false])("archive closes the menu before a delayed decision (%s)", async (confirmed) => {
  let decide!: (ok: boolean) => void;
  const decision = new Promise<boolean>((resolve) => { decide = resolve; });
  const commit = vi.fn();
  const onArchive = vi.fn(async (prepare: (isCurrent: () => boolean) => Promise<boolean>) => {
    if (await prepare(() => true)) commit();
  });
  const props = baseProps({ initialView: "menu", onArchive, confirmArchive: vi.fn(() => decision),
    session: { id: "a", title: "Task", status: "active" } as SessionMenuSheetProps['session'] });
  const { root, click } = await renderSheet(props);
  try {
    await click("session.archiveButton");
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(onArchive).not.toHaveBeenCalled();
    expect(props.confirmArchive).not.toHaveBeenCalled();
    await act(async () => sheetLifecycle.closed?.());
    expect(props.confirmArchive).toHaveBeenCalledOnce();
    expect(onArchive).toHaveBeenCalledExactlyOnceWith(props.confirmArchive);
    expect(commit).not.toHaveBeenCalled();
    await act(async () => { decide(confirmed); });
    expect(commit).toHaveBeenCalledTimes(confirmed ? 1 : 0);
  } finally {
    await act(async () => root.unmount());
  }
});

it("confirming a direct rename closes the sheet", async () => {
  const props = baseProps();
  const { root, click } = await renderSheet(props);
  try {
    await click("session.renameButton");
    expect(props.onClose).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it("renaming from the menu returns to the menu instead of closing", async () => {
  const props = baseProps({ initialView: "menu" });
  const { host, root, click } = await renderSheet(props);
  try {
    expect(host.querySelector('[data-testid="session.renameBlock"]')).toBeNull();
    await click("session.renameAction");
    expect(host.querySelector('[data-testid="session.renameBlock"]')).not.toBeNull();
    await click("session.renameCancelButton");
    expect(props.onClose).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="session.renameBlock"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});


it.each([
  ['rename', 'stationary window', 'Task', '新任务名称', '新任务名称'],
  ['menu', 'resized split window', '部分输入', '完整标题', '完整标题'],
  ['menu', 'resized split window', '未提交旧标题', '  ', null],
] as const)('uses Android native Done text from %s in a %s', async (entry, resize, rendered, finalText, expected) => {
  nativeRename.input = null;
  nativeRename.size = { width: 940, height: 680 };
  const props = baseProps({ initialView: entry });
  const { root, click } = await renderSheet(props);
  try {
    if (entry === 'menu') await click('session.renameAction');
    await act(async () => nativeRename.input!.onChangeText(rendered));
    if (resize === 'resized split window') {
      nativeRename.size = { width: 420, height: 320 };
      await act(async () => root.render(<SessionMenuSheet {...props} />));
    }
    expect(nativeRename.input!.value).toBe(rendered);
    await act(async () => nativeRename.input!.onSubmitEditing({ nativeEvent: { text: finalText } }));
    if (expected === null) expect(props.onRename).not.toHaveBeenCalled();
    else expect(props.onRename).toHaveBeenCalledExactlyOnceWith(expected);
    expect(props.onClose).toHaveBeenCalledTimes(entry === 'rename' ? 1 : 0);
  } finally {
    await act(async () => root.unmount());
    nativeRename.size = { width: 400, height: 800 };
  }
});

it('submits the final Android name even when Change and Done arrive in the same React batch', async () => {
  const props = baseProps();
  const { root } = await renderSheet(props);
  try {
    const input = nativeRename.input!;
    await act(async () => {
      input.onChangeText('确认名称');
      input.onSubmitEditing({ nativeEvent: { text: '确认名称' } });
    });
    expect(props.onRename).toHaveBeenCalledExactlyOnceWith('确认名称');
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(['ios', 'android'] as const)('keeps Save and missing-native-text fallback on %s', async (platform) => {
  nativeRename.platform = platform;
  const props = baseProps({ initialView: 'menu' });
  const { root, click } = await renderSheet(props);
  try {
    await click('session.renameAction');
    await act(async () => nativeRename.input!.onChangeText('Continue editing'));
    await act(async () => nativeRename.input!.onSubmitEditing({
      nativeEvent: platform === 'ios' ? { text: 'Platform value' } : {},
    }));
    expect(props.onRename).toHaveBeenCalledExactlyOnceWith('Continue editing');
    await click('session.renameAction');
    await act(async () => nativeRename.input!.onChangeText('Button title'));
    await click('session.renameButton');
    expect(props.onRename).toHaveBeenLastCalledWith('Button title');
    expect(props.onRename).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    nativeRename.platform = 'android';
  }
});

it.each([
  ["host-managed", { messageOnly: true }],
  ["worker", { session: { id: "a", title: "Task", orcaRole: "worker" } }],
  ["shared guest", { session: { id: "a", title: "Task", deviceLinkDeviceId: sharedTaskHostPeer("shared", "desktop") } }],
  ["busy", { busy: true }],
] as const)("a %s task does not open the rename editor", async (_name, overrides) => {
  const props = baseProps(overrides as Partial<SessionMenuSheetProps>);
  const { host, root } = await renderSheet(props);
  try {
    expect(host.querySelector('[data-testid="session.renameBlock"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it("Worker details hide ordinary actions and wait for archive confirmation before closing", async () => {
  const onArchive = vi.fn();
  const props = baseProps({ initialView: "menu", worker: { onArchive },
    session: { id: "worker", title: "Worker", orcaRole: "worker", status: "active" } as SessionMenuSheetProps['session'] });
  const { host, root, click } = await renderSheet({ ...props, session: { ...props.session, orcaRole: undefined } });
  const ordinaryActions = ["session.renameAction", "session.copyLinkAction", "session.detailsSearch",
    "session.pinButton", "session.archiveButton", "session.deleteButton", "session.testTags"];
  try {
    for (const id of ordinaryActions) {
      expect(host.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    }
    await act(async () => root.render(<SessionMenuSheet {...props} />));
    for (const id of ordinaryActions) {
      expect(host.querySelector(`[data-testid="${id}"]`)).toBeNull();
    }
    await click("session.workerArchive");
    expect(onArchive).toHaveBeenCalledExactlyOnceWith(props.onClose);
    expect(props.onClose).not.toHaveBeenCalled();
    await act(async () => onArchive.mock.calls[0]![0]());
    expect(props.onClose).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); }
});

it("unpromoted side-chat details show a dedicated close entry instead of active archive/delete and wait for confirmation before closing", async () => {
  const onCloseSideChat = vi.fn();
  const baseSideChat = {
    id: "side-1",
    parentSessionId: "main-1",
    source: "side-chat",
    title: "Side chat",
    status: "active",
  } as SessionMenuSheetProps["session"];
  const props = baseProps({ initialView: "menu", onCloseSideChat, session: baseSideChat });
  const { host, root, click } = await renderSheet(props);
  try {
    expect(host.querySelector('[data-testid="session.sideChat.close"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="session.archiveButton"]')).toBeNull();
    expect(host.querySelector('[data-testid="session.deleteButton"]')).toBeNull();
    await click("session.sideChat.close");
    expect(onCloseSideChat).toHaveBeenCalledExactlyOnceWith(props.onClose);
    expect(props.onClose).not.toHaveBeenCalled();
    await act(async () => onCloseSideChat.mock.calls[0]![0]());
    expect(props.onClose).toHaveBeenCalledOnce();

    await act(async () => root.render(
      <SessionMenuSheet {...props} session={{ ...baseSideChat, status: "archived" }} />,
    ));
    expect(host.querySelector('[data-testid="session.restoreButton"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="session.sideChat.close"]')).not.toBeNull();

    await act(async () => root.render(
      <SessionMenuSheet {...props} session={{ ...baseSideChat, sideChatPromoted: true }} />,
    ));
    expect(host.querySelector('[data-testid="session.sideChat.close"]')).toBeNull();
    expect(host.querySelector('[data-testid="session.archiveButton"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="session.deleteButton"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('opens project moving from task details after the menu closes', async () => {
  projectMove.allowed = true;
  projectMove.open.mockClear(); projectMove.parentClosed.mockClear();
  const props = baseProps({ initialView: 'menu', tagDeviceId: 'computer-a' });
  const { root, click } = await renderSheet(props);
  try {
    await click('session.moveToProject');
    expect(projectMove.open).toHaveBeenCalledExactlyOnceWith(props.session, props.onClose, 'computer-a');
    expect(projectMove.parentClosed).not.toHaveBeenCalled();
    await act(async () => sheetLifecycle.closed?.());
    expect(projectMove.parentClosed).toHaveBeenCalledOnce();
  } finally {
    projectMove.allowed = false;
    await act(async () => root.unmount());
  }
});

vi.mock('../session/ProjectSettingsSheet', () => ({ ProjectSettingsSheet: () => null }));

it('opens my questions within the task sheet, returns to the menu and hides entry in Worker tasks', async () => {
  const model = {
    questions: [{ clientId: 'u1', rowKey: 'message-u1', preview: 'question preview', isOwn: true }],
    current: vi.fn(() => 'u1'),
    hasOlder: false,
    loadingEarlier: false,
    onLoadEarlier: vi.fn(),
    onJump: vi.fn(),
  };
  const props = baseProps({ initialView: 'menu', myQuestions: model });
  const { host, root, click } = await renderSheet(props);
  try {
    await click('session.myQuestions.entry');
    expect(model.current).toHaveBeenCalledWith(model.questions);
    expect(host.textContent).toContain('question preview');
    await click('session.myQuestions.row.u1');
    expect(model.onJump).toHaveBeenCalledWith('u1');
    expect(host.querySelector('[data-testid="session.detailsSearch"]')).toBeNull();
    await click('test.back');
    expect(host.querySelector('[data-testid="session.detailsSearch"]')).not.toBeNull();
    await act(async () => root.render(<SessionMenuSheet {...props} myQuestions={{ ...model, questions: [] }} />));
    expect(host.querySelector('[data-testid="session.myQuestions.entry"]')).toBeNull();
    await act(async () => root.render(<SessionMenuSheet {...props} session={{ ...props.session, orcaRole: 'worker' }} />));
    expect(host.querySelector('[data-testid="session.myQuestions.entry"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('filters mixed questions and restores the selection after a single-source task', async () => {
  const own = { clientId: 'own', rowKey: 'message-own', preview: 'own question', isOwn: true };
  const other = { clientId: 'other', rowKey: 'message-other', preview: 'worker question', isOwn: false };
  const model = { questions: [own, other], current: () => 'own', hasOlder: false,
    loadingEarlier: false, onLoadEarlier: vi.fn(), onJump: vi.fn() };
  setQuestionFilterPreference(false);
  const props = baseProps({ initialView: 'menu', myQuestions: model });
  const { host, root, click } = await renderSheet(props);
  try {
    await click('session.myQuestions.entry');
    expect(host.querySelector('[data-testid="session.myQuestions.row.other"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="session.myQuestions.row.other"] [data-testid="session.questions.ownBubble"]')).toBeNull();
    expect(host.querySelector('[data-testid="session.myQuestions.row.own"] [data-testid="session.questions.ownBubble"]')).not.toBeNull();
    await click("test.filter.mine");
    expect(host.querySelector('[data-testid="session.myQuestions.row.other"]')).toBeNull();
    expect(host.querySelector('[data-testid="session.myQuestions.row.own"]')).not.toBeNull();
    await act(async () => root.render(<SessionMenuSheet {...props} myQuestions={{ ...model, questions: [own] }} />));
    expect(host.querySelector('[data-testid="session.myQuestions.row.own"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="test.filter.mine"]')).toBeNull();
    await act(async () => root.render(<SessionMenuSheet {...props} myQuestions={model} />));
    expect(host.querySelector('[data-testid="session.myQuestions.row.other"]')).toBeNull();
  } finally {
    await act(async () => { setQuestionFilterPreference(false); root.unmount(); });
  }
});

it('shows the paginated count in the menu and list and delegates loading earlier questions', async () => {
  const model = {
    questions: [{ clientId: 'indexed', rowKey: '', preview: 'Earlier question', isOwn: true }],
    current: () => 'indexed',
    hasOlder: true,
    hasMoreCount: true,
    loadingEarlier: false,
    onLoadEarlier: vi.fn(),
    onJump: vi.fn(),
  };
  const { host, root, click } = await renderSheet(baseProps({ initialView: 'menu', myQuestions: model }));
  try {
    const entry = host.querySelector('[data-testid="session.myQuestions.entry"]');
    expect(entry?.textContent).toContain('1+ 条');
    expect(entry?.getAttribute('aria-label')).toContain('1+ 条');
    await click('session.myQuestions.entry');
    expect(host.textContent).toContain('1+ 条');
    await click('session.myQuestions.loadEarlier');
    expect(model.onLoadEarlier).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); }
});
