// @vitest-environment jsdom
import { createElement } from 'react';
vi.mock('@/session/useSessionMixedBalance', () => ({ useSessionMixedBalance: () => null }));
vi.mock('react-native-svg', () => ({
  default: ({ children, ...props }: any) => createElement('svg', props, children),
  Circle: (props: any) => createElement('circle', props),
}));
vi.mock('@/session/SessionProjectMoveSheet', () => ({
  sessionAllowsProjectMove: () => false,
  useSessionProjectMoveSheet: () => ({ open: vi.fn(), parentClosed: vi.fn(), sheet: null }),
}));
vi.mock('@/session/TaskTags', () => ({ TaskTagsPanel: () => null }));
vi.mock('@/session/SessionPrLinks', () => ({ SessionPrLinks: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 0 }) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: vi.fn(async () => null) } }));
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  SessionMenuSheet,
  type SessionMenuSheetProps,
} from "@/session/SessionMenuSheet";
import { i18n } from "@/i18n";

const boundary = vi.hoisted(() => ({
  os: 'android',
  reduceMotion: false,
  nativeBack: undefined as (() => void) | undefined,
  animation: [] as Array<() => void>,
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: 'offline', connectionEpoch: 0, getPresenceAvailability: () => false }),
}));
vi.mock('@/session/remoteSessionStore', () => {
  const visibility = { isActive: () => true, onResume: () => () => {} };
  return { useRemoteSessionStoreVisibility: () => visibility, useRemoteSessionUsage: () => ({}) };
});

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const view = ({
    children,
    onPress,
    testID,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    testID?: string;
  }) =>
    createElement("div", { onClick: onPress, "data-testid": testID }, children);
  return {
    Platform: { get OS() { return boundary.os; } },
    View: view,
    KeyboardAvoidingView: view,
    Modal: ({ children, onRequestClose, visible }: { children?: ReactNode; onRequestClose: () => void; visible?: boolean }) => {
      boundary.nativeBack = visible ? onRequestClose : undefined;
      return visible ? createElement('div', { 'data-testid': 'android-modal-boundary' }, children) : null;
    },
    Pressable: view,
    Text: view,
    TextInput: view,
    ActivityIndicator: () => null,
    Alert: { alert: vi.fn() },
    Linking: { openURL: vi.fn() },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Animated: {
      Value: class {
        setValue() {}
      },
      View: view,
      timing: () => ({ start: (done?: (value: { finished: boolean }) => void) => {
        if (done) boundary.animation.push(() => done({ finished: true }));
      } }),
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
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: () => null }));
vi.mock('@legendapp/list/react-native', () => ({ LegendList: () => null }));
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
      "GitMerge",
      "GitPullRequest",
      "GitPullRequestClosed",
      "GitPullRequestDraft",
      "Link2",
      "LogOut",
      "Monitor",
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
vi.mock("@/components/MobilePrimitives", () => ({
  MainWindowActionGroup: () => null,
  MainWindowActionButton: () => null,
}));
vi.mock('@/platform/AdaptiveWindowContext', async original => {
  const actual = await original<typeof import('@/platform/AdaptiveWindowContext')>();
  return {
    ...actual,
    useAdaptiveWindow: () => ({
      width: 390, height: 800, regions: [], barEdge: 'none',
      insets: { left: 0, right: 0, top: 0, bottom: 0 },
    }),
  };
});
vi.mock('@/session/NativeBottomSheet', () => ({ NativeBottomSheet: () => null }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/platform/gestureHandler', () => ({ GestureHandlerRootView: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock('@/session/useModalFadeLifecycle', () => ({
  useModalFadeLifecycle: (visible: boolean) => ({ mounted: visible, progress: { interpolate: () => 0 }, onShowStartIn() {} }),
}));
vi.mock('@/session/nativeModalPresentation', async original => ({
  ...await original<typeof import('@/session/nativeModalPresentation')>(),
  useNativeSheetPresentation: () => ({ markShown() {}, markDismissed() {} }),
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => boundary.reduceMotion }));
vi.mock('../session/ProjectSettingsSheet', () => ({ ProjectSettingsSheet: () => null }));
vi.mock("@/session/SheetSurface", () => ({
  SheetSurface: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/session/messageActions", () => ({ writeClipboardText: vi.fn(), formatModelShortLabel: (id: string) => id }));


Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: ReturnType<typeof createRoot> | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  boundary.animation = [];
  boundary.nativeBack = undefined;
  boundary.reduceMotion = false;
  boundary.os = 'android';
});

async function mount() {
  await i18n.changeLanguage('en');
  const host = document.createElement('div');
  root = createRoot(host);
  const onClose = vi.fn();
  const onOpenWorkspace = vi.fn();
  const props = {
    usageReader: { getContextUsage: vi.fn(async () => ({ totalTokens: 20, rawMaxTokens: 100 })), getSessionEstimatedValue: vi.fn(async () => ({})) },
    session: { id: 'test-session', model: 'custom', providerId: 'custom', agentKind: 'pi', title: 'Synthetic', workingDir: '/fixture/workspace', contextTokens: 20, contextWindow: 0 },
    initialView: 'menu', visible: true, busy: false, onContextError: vi.fn(),
    onRefreshAccountUsage: vi.fn(), onClose, onOpenWorkspace,
  } as unknown as SessionMenuSheetProps;
  const render = async (value = props) => { await act(async () => root!.render(<SessionMenuSheet {...value} />)); };
  const open = async () => {
    const summary = host.querySelector<HTMLElement>('[data-testid="session.menuUsageRow"]');
    expect(summary).not.toBeNull();
    await act(async () => summary!.click());
  };
  const back = () => {
    expect(boundary.nativeBack).toEqual(expect.any(Function));
    act(() => boundary.nativeBack!());
  };
  const finish = () => {
    const done = boundary.animation.shift();
    expect(done).toEqual(expect.any(Function));
    act(() => done!());
  };
  const info = () => host.querySelector('[data-testid="session.infoLayer"]');
  await render();
  return { host, props, onClose, onOpenWorkspace, render, open, back, finish, info };
}

it('accepts Android system Back once while the directory Info layer is entering', async () => {
  const app = await mount();
  expect(app.host.querySelector('[data-testid="android-modal-boundary"]')).not.toBeNull();
  await app.open();
  expect(app.info()?.textContent).toContain('/fixture/workspace');
  expect(boundary.animation).toHaveLength(1);
  app.back();
  app.back();
  expect(boundary.animation).toHaveLength(1);
  app.finish();
  expect(boundary.animation).toHaveLength(1);
  expect(app.info()).not.toBeNull();
  app.finish();
  expect(app.info()).toBeNull();
  expect(app.onClose).not.toHaveBeenCalled();
  expect(app.onOpenWorkspace).not.toHaveBeenCalled();
  app.back();
  expect(app.onClose).toHaveBeenCalledOnce();
});

it('preserves ordinary Android Back after the directory Info entry finishes', async () => {
  const app = await mount();
  await app.open();
  app.finish();
  expect(app.info()?.textContent).toContain('/fixture/workspace');
  app.back();
  expect(boundary.animation).toHaveLength(1);
  app.finish();
  expect(app.info()).toBeNull();
  expect(app.onClose).not.toHaveBeenCalled();
});

it('does not let an earlier Android exit close a newly opened directory Info', async () => {
  const app = await mount();
  await app.open();
  app.finish();
  app.back();
  expect(boundary.animation).toHaveLength(1);
  const oldFinish = boundary.animation.shift()!;
  await app.render({ ...app.props, visible: false });
  await app.render({ ...app.props, initialView: 'info', session: { ...app.props.session, id: 'other-task', workingDir: '/fixture/another-workspace' } });
  expect(app.info()?.textContent ?? '').toContain('/fixture/another-workspace');
  act(() => oldFinish());
  expect(app.info()?.textContent ?? '').toContain('/fixture/another-workspace');
  expect(app.onClose).not.toHaveBeenCalled();
});

it('backs out immediately with reduced motion and does not start an animation', async () => {
  boundary.reduceMotion = true;
  const app = await mount();
  await app.open();
  expect(boundary.animation).toHaveLength(0);
  expect(app.info()?.textContent).toContain('/fixture/workspace');
  app.back();
  expect(boundary.animation).toHaveLength(0);
  expect(app.info()).toBeNull();
  expect(app.onClose).not.toHaveBeenCalled();
});

it('keeps the non-Android modal path unchanged during entry', async () => {
  boundary.os = 'web';
  const app = await mount();
  await app.open();
  app.back();
  app.finish();
  expect(app.info()?.textContent).toContain('/fixture/workspace');
  expect(boundary.animation).toHaveLength(0);
  app.back();
  app.finish();
  expect(app.info()).toBeNull();
});

it('does not queue an Android backdrop touch as a system Back', async () => {
  const app = await mount();
  await app.open();
  const backdrop = app.host.querySelector<HTMLElement>('[data-testid="session.infoBackdrop"]');
  expect(backdrop).not.toBeNull();
  act(() => backdrop!.click());
  app.finish();
  expect(app.info()?.textContent).toContain('/fixture/workspace');
  expect(boundary.animation).toHaveLength(0);
  app.back();
  app.finish();
  expect(app.info()).toBeNull();
});
