// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
vi.mock("@/session/SessionProjectMoveSheet", () => ({
  sessionAllowsProjectMove: () => false,
  useSessionProjectMoveSheet: () => ({ open: vi.fn(), parentClosed: vi.fn(), sheet: null }),
}));
vi.mock("@/session/SessionContextHeader", () => ({
  SessionContextHeader: () => null,
}));
const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  size: { width: 400, height: 800 },
  probe: null as any,
  closeRequest: null as null | (() => void),
  owner: "owner",
  accountGeneration: 0,
  delayHide: undefined as undefined | (() => Promise<void>),
  dialogLayout: null as any,
  contentLayout: null as any,
  dragGestures: [] as Array<Record<string, (...args: any[]) => void>>,
  frames: new Map<number, () => void>(),
  insets: { top: 0, bottom: 0, left: 0, right: 0 },
  compact: null as any,
  input: null as any,
  onCatalog: null as any,
  context: {
    status: "online",
    connectionEpoch: 1,
    recoveringDeviceIds: new Set<string>(),
    getPresenceAvailability: () => true,
  },
}));
vi.mock("react-native", () => ({
  View: ({ children }: any) => <div>{children}</div>,
  ScrollView: ({ children, scrollEnabled }: any) => <div data-scroll-enabled={scrollEnabled}>{children}</div>,
  Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityState }: any) => (
    <button
      aria-label={accessibilityLabel}
      aria-pressed={accessibilityState?.selected}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  useWindowDimensions: () => h.size,
  Dimensions: { get: () => h.size, addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "android", Version: 36, isPad: false },
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  KeyboardAvoidingView: ({ children }: any) => <div>{children}</div>,
  Modal: ({ visible, children, onRequestClose }: any) => {
    if (visible) h.closeRequest = onRequestClose;
    return visible ? <div data-sheet-host="compatible">{children}</div> : null;
  },
  Easing: { bezier: () => 0 },
  Animated: {
    View: ({ children, onLayout }: any) => { if (onLayout) h.contentLayout = onLayout; return <div>{children}</div>; },
    Value: class { interpolate() { return 0; } },
    timing: () => ({ start: (finish?: (result: { finished: boolean }) => void) => finish?.({ finished: true }) }),
  },
}));
vi.mock("@/components/MobilePrimitives", () => ({
  ScreenBackButton: ({ onPress, testID }: any) => (
    <button aria-label="shared.back" data-testid={testID} disabled={!onPress} onClick={onPress} />
  ),
}));
vi.mock("@/components/mobileInteractionStyles", () => ({
  mobileInteractionStyles: { pressed: { opacity: 0.72 } },
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: any) => <span>{children}</span>,
  TextInput: (props: any) => {
    h.input = props;
    return <input ref={props.ref} aria-label={props.accessibilityLabel} readOnly value={props.value} />;
  },
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: any) => <div>{children}</div> },
  useSharedValue: (value: any) => ({ value }),
  useAnimatedStyle: () => ({}),
  runOnJS: (fn: any) => fn,
  withTiming: (v: any) => v,
  Easing: { bezier: () => 0 },
  cancelAnimation: vi.fn(),
  ReduceMotion: { System: "system" },
}));
vi.mock("@/platform/gestureHandler", () => {
  const pan = () => {
    const handlers: Record<string, (...args: any[]) => void> = {};
    const builder: any = new Proxy({ handlers }, { get: (values, key) =>
      key === 'handlers' ? values.handlers : (fn: any) => {
        if (typeof key === 'string' && key.startsWith('on')) handlers[key] = fn;
        return builder;
      },
    });
    return builder;
  };
  return {
    Gesture: { Pan: pan },
    GestureDetector: ({ children, gesture }: any) => { if (gesture?.handlers?.onStart) h.dragGestures.push(gesture.handlers); return children; },
    GestureHandlerRootView: ({ children, onLayout }: any) => { if (onLayout) h.dialogLayout = onLayout; return <div>{children}</div>; },
  };
});
vi.mock("lucide-react-native", () => ({
  GripVertical: () => null,
  Pencil: () => null,
  MoreHorizontal: () => null,
  ArrowLeft: () => null,
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...await importOriginal<typeof import("react-i18next")>(),
  useTranslation: () => ({ t: (s: string) => s }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => h.insets,
}));
vi.mock("@/auth/AuthContext", () => ({
  useAuth: () => ({ user: { id: h.owner }, accountGeneration: h.accountGeneration }),
}));
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: {}, mode: 'light' }), useThemedStyles: (create: (c: any) => any) => create({}),
  iconSize: {}, radius: {}, spacing: { lg: 16 },
}));
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: () => ({ windowLayoutAvailable: true }),
  requireNativeViewManager: () => ({ onGeometryChange }: any) => { h.probe = onGeometryChange; return null; },
}));
vi.mock("@/session/NativeBottomSheet", async () => import("@/session/NativeBottomSheet.android"));
vi.mock("@expo/ui/jetpack-compose", () => ({
  Host: ({ children }: any) => <div data-sheet-host="native">{children}</div>,
  RNHostView: ({ children }: any) => <div>{children}</div>,
  ModalBottomSheet: ({ children, ref, onDismissRequest }: any) => {
    h.closeRequest = onDismissRequest;
    React.useImperativeHandle(ref, () => ({ hide: () => h.delayHide ? h.delayHide() : Promise.resolve(), expand: async () => {} }));
    return <div>{children}</div>;
  },
}));
vi.mock("@/hooks/useReduceMotion", () => ({ useReduceMotionEnabled: () => true }));
vi.mock("@/session/BlurBackdrop", () => ({ BlurBackdrop: () => null }));
vi.mock("@/session/useMobileKeyboardState", () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock("@/session/nativeModalPresentation", () => ({ useNativeSheetPresentation: () => ({
  markShown() {}, markDismissed() {}, markCloseRequested() {},
}) }));
vi.mock("@expo/ui/swift-ui", () => {
  const Container = ({ children }: any) => <div>{children}</div>;
  return {
    Group: Container,
    HStack: Container,
    ZStack: Container,
    Rectangle: () => null,
    RNHostView: Container,
    Text: Container,
    Image: () => null,
    Button: ({ children, onPress, modifiers }: any) => (
      <button
        aria-label={
          modifiers.find((m: any) => m.accessibilityLabel)?.accessibilityLabel
        }
        disabled={modifiers.some((m: any) => m.disabled)}
        onClick={onPress}
      >
        {children}
      </button>
    ),
  };
});
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  ...Object.fromEntries(
    [
      "accessibilityAddTraits",
      "accessibilityLabel",
      "buttonStyle",
      "contentShape",
      "disabled",
      "foregroundStyle",
      "onGeometryChange",
      "frame",
      "listRowInsets",
    ].map((k) => [k, (v: any) => ({ [k]: v })]),
  ),
  shapes: { rectangle: () => ({}) },
}));
vi.mock("@/session/SessionDetailsNative", () => ({
  SessionDetailsNativeHeading: () => null,
}));
vi.mock("@/session/ComposerSheet", () => ({ ComposerSheet: () => null }));
vi.mock("@/session/ComposerNativeSection", () => ({
  ComposerNativeSection: ({ children }: any) => <div>{children}</div>,
}));
vi.mock("@/session/ComposerNativeRow", () => ({
  ComposerNativeRow: () => null,
}));
vi.mock("@/session/SessionActionSheet", () => ({
  SessionActionSheet: () => null,
}));
vi.mock("@/session/swipeRowRegistry", () => ({
  buildSessionActionMenu: () => [],
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({ ...h.context, invoke: h.invoke }),
  subscribeRemoteTaskTagsChanged: (callback: any) => {
    h.onCatalog = callback;
    return () => {
      h.onCatalog = null;
    };
  },
}));
vi.mock("@/session/remoteSessionStore", () => ({
  remoteSessionStore: {
    getSessions: () => [],
    getSessionDeviceId: () => "host",
    subscribe: () => () => {},
  },
  useRemoteSessions: () => [],
}));
import { TaskTagsPanel, TaskTagDots } from "@/session/TaskTags";
import { NativeTagShortcuts } from "@/session/SessionOptionsExpoSheet";
import {
  evictTaskTagCatalog,
  readTaskTagCatalog,
  resetTaskTagCatalogCache,
} from "@/session/taskTagCatalogCache";
const tag = {
  id: "tag",
  name: "Work",
  color: "red" as const,
  revision: 1,
  favoriteOrder: null,
};
let root: ReturnType<typeof createRoot>;
let node: HTMLDivElement;
const session = { id: "task", tags: [], canonicalDeviceId: "host" } as any;
const onExpandedChange = vi.fn();
const render = async () =>
  act(async () =>
    root.render(
      <TaskTagsPanel
        session={session}
        expanded={false}
        onExpandedChange={onExpandedChange}
        renderCompact={(state) => {
          h.compact = state;
          return <NativeTagShortcuts state={state} />;
        }}
      />,
    ),
  );
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  resetTaskTagCatalogCache();
  onExpandedChange.mockClear();
  h.context.status = "online";
  h.context.connectionEpoch = 1;
  h.context.recoveringDeviceIds.clear();
  h.invoke.mockReset().mockResolvedValue({ tags: [tag], sessions: [] });
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(() => act(() => root.unmount()));
it("shows busy without marking the host offline and retries only when requested", async () => {
  h.invoke.mockRejectedValueOnce(Object.assign(new Error('queue full'), { code: 'BACKPRESSURE' }));
  await render();
  expect(h.compact.message).toBe('taskTags.remoteBusy');
  expect(h.compact.disabled).toBe(false);
  expect(h.compact.canRetry).toBe(true);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  await act(async () => h.compact.onRetry());
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(h.compact.message).toBeUndefined();
});
it.each(["other", "host", "account"])(
  "scopes in-flight catalog invalidation to %s",
  async (scope) => {
    let finish!: (value: any) => void;
    h.invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await render();
    if (scope === "account") resetTaskTagCatalogCache();
    else evictTaskTagCatalog(scope);
    await act(async () => finish({ tags: [tag], sessions: [] }));
    expect(h.compact.tags.map((item: any) => item.id)).toEqual(
      scope === "other" ? [tag.id] : [],
    );
    expect(readTaskTagCatalog("owner", "host")?.tags).toEqual(
      scope === "other" ? [tag] : undefined,
    );
    h.context.connectionEpoch++;
    await render();
    expect(h.compact.tags.map((item: any) => item.id)).toEqual([tag.id]);
  },
);
it.each(["other", "host", "account"])(
  "scopes late catalog errors to %s",
  async (scope) => {
    let fail!: (error: Error) => void;
    h.invoke.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    await render();
    if (scope === "account") resetTaskTagCatalogCache();
    else evictTaskTagCatalog(scope);
    await act(async () => fail(new Error("OFFLINE")));
    expect(h.compact.message).toBe(
      scope === "other" ? "taskTags.offline" : undefined,
    );
  },
);
it.each([false, true])(
  "preserves drafts across catalog pushes (external recolor: %s)",
  async (recolored) => {
    await act(async () =>
      root.render(
        <TaskTagsPanel
          session={session}
          expanded
          onExpandedChange={() => {}}
        />,
      ),
    );
    await act(async () =>
      node
        .querySelector<HTMLButtonElement>(
          'button[aria-label="taskTags.editLabel"]',
        )!
        .click(),
    );
    await act(async () => h.input.onChangeText("My draft"));
    await act(async () =>
      h.onCatalog("host", [
        { ...tag, revision: 2, color: recolored ? "blue" : "red" },
      ]),
    );
    expect(h.input.value).toBe("My draft");
    const save = Array.from(node.querySelectorAll("button")).find(
      (b) => b.textContent === "taskTags.save",
    )!;
    await act(async () => save.click());
    expect(h.invoke.mock.calls.at(-1)![2][0]).toEqual({
      action: "update",
      tagId: tag.id,
      revision: recolored ? 1 : 2,
      name: "My draft",
      nameCustomized: true,
      color: "red",
    });
  },
);
it("refreshes only after the target peer recovers and retains cached offline navigation", async () => {
  await render();
  h.context.recoveringDeviceIds.add("other");
  await render();
  expect(h.invoke).toHaveBeenCalledTimes(1);
  h.context.recoveringDeviceIds.add("host");
  await render();
  expect(h.compact.disabled).toBe(true);
  expect(h.compact.canManage).toBe(true);
  expect(h.compact.tags).toHaveLength(1);
  const manage = () =>
    node.querySelector<HTMLButtonElement>(
      'button[aria-label="taskTags.more"]',
    )!;
  expect(manage().disabled).toBe(false);
  expect(
    node.querySelector<HTMLButtonElement>('button[aria-label="Work"]')!
      .disabled,
  ).toBe(true);
  await act(async () => manage().click());
  expect(onExpandedChange).toHaveBeenCalledWith(true);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  h.context.recoveringDeviceIds.delete("host");
  await render();
  expect(h.invoke).toHaveBeenCalledTimes(2);
  h.context.connectionEpoch++;
  await render();
  expect(h.invoke).toHaveBeenCalledTimes(3);
  h.context.status = "offline";
  await render();
  expect(h.compact.canManage).toBe(true);
  expect(manage().disabled).toBe(false);
});
it("does not expose native management when offline without a catalog", async () => {
  h.context.status = "offline";
  await render();
  expect(node.querySelector('button[aria-label="taskTags.more"]')).toBeNull();
});
it("discards the request from before peer recovery", async () => {
  let finish!: (value: any) => void;
  h.invoke.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await render();
  h.context.recoveringDeviceIds.add("host");
  await render();
  h.context.recoveringDeviceIds.delete("host");
  await render();
  await act(async () =>
    finish({ tags: [{ ...tag, name: "Stale" }], sessions: [] }),
  );
  expect(h.compact.tags[0].name).toBe("Work");
});
it("renders every dot when the optional visible limit is omitted", async () => {
  await act(async () =>
    root.render(
      <TaskTagDots tags={[tag, { ...tag, id: "two", name: "Life" }]} />,
    ),
  );
  expect(node.querySelectorAll("div")).toHaveLength(4);
});

it("retries a committed attachment whose response was lost without updating a stale revision", async () => {
  let fail = true;
  h.invoke.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "update") throw new Error("CONFLICT");
    if (request.action === "attach" && fail) {
      fail = false;
      throw new Error("timeout");
    }
    return { tags: request.action === "get" ? [] : [tag], sessions: [] };
  });
  await act(async () =>
    root.render(
      <TaskTagsPanel session={session} expanded onExpandedChange={() => {}} />,
    ),
  );
  const click = async (label: string) => {
    const button = Array.from(node.querySelectorAll("button")).find(
      (b) => b.textContent === label,
    )!;
    expect(button).toBeTruthy();
    await act(async () => button.click());
  };
  await click("taskTags.add");
  await act(async () => h.input.onChangeText("Work"));
  await click("taskTags.create");
  expect(h.input.editable).toBe(false);
  await click("taskTags.save");
  const actions = h.invoke.mock.calls.map((call) => call[2][0].action);
  expect(actions).toEqual(["get", "create", "attach", "attach"]);
  expect(node.querySelector("input")).toBeNull();
});

it("drives native tag pages from the shared expanded state", async () => {
  const second = { ...tag, id: "second", name: "Home", revision: 1 };
  h.invoke.mockImplementation(async (_device, _channel, [request]) => ({
    tags: request.action === "reorder" ? [second, tag] : [tag, second],
    sessions: [],
  }));
  let state: any;
  const pages: (string | null)[] = [];
  let back = () => {};
  await act(async () =>
    root.render(
      <TaskTagsPanel
        session={session}
        expanded
        onExpandedChange={onExpandedChange}
        renderExpanded={(value) => {
          state = value;
          return null;
        }}
        onPageChange={(page, goBack) => {
          pages.push(page);
          back = goBack;
        }}
      />,
    ),
  );
  expect(state.page).toBe("list");
  expect(state.tags.map((item: any) => item.id)).toEqual(["tag", "second"]);
  await act(async () => state.onMove(0, 1));
  expect(h.invoke.mock.calls.at(-1)![2][0]).toEqual({
    action: "reorder",
    tagIds: ["second", "tag"],
    expectedOrder: ["tag", "second"],
  });
  await act(async () => state.onEdit("tag"));
  expect(state.page).toBe("edit");
  expect(state.form.canDelete).toBe(true);
  await act(async () => back());
  expect(state.page).toBe("list");
  await act(async () => state.onAdd());
  expect(state.page).toBe("add");
  expect(state.form.canSubmit).toBe(false);
  await act(async () => state.form.onNameChange("Ideas"));
  expect(state.form.canSubmit).toBe(true);
  await act(async () => back());
  await act(async () => back());
  expect(onExpandedChange).toHaveBeenCalledWith(false);
  expect(pages).toEqual(["list", "edit", "list", "add", "list"]);
});

it("reports the native back arrow as disabled while a form save is in flight", async () => {
  let finish!: (value: any) => void;
  const pages: [string | null, boolean][] = [];
  let back = () => {};
  let state: any;
  await act(async () =>
    root.render(
      <TaskTagsPanel
        session={session}
        expanded
        onExpandedChange={onExpandedChange}
        renderExpanded={(value) => {
          state = value;
          return null;
        }}
        onPageChange={(page, goBack, backDisabled) => {
          pages.push([page, backDisabled]);
          back = goBack;
        }}
      />,
    ),
  );
  await act(async () => state.onAdd());
  await act(async () => state.form.onNameChange("Ideas"));
  h.invoke.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => state.form.onSubmit());
  expect(pages.at(-1)).toEqual(["add", true]);
  await act(async () => back());
  expect(state.page).toBe("add");
  await act(async () => finish({ tags: [], sessions: [] }));
  expect(pages.at(-1)![1]).toBe(false);
});

it("offers retry only for failed reads, not for failed writes", async () => {
  let state: any;
  const mount = async () =>
    act(async () =>
      root.render(
        <TaskTagsPanel
          session={session}
          expanded
          onExpandedChange={onExpandedChange}
          renderExpanded={(value) => {
            state = value;
            return null;
          }}
        />,
      ),
    );
  h.invoke.mockRejectedValueOnce(new Error("boom"));
  await mount();
  expect(state.message).toBe("taskTags.loadFailed");
  expect(state.canRetry).toBe(true);
  await act(async () => root.unmount());

  root = createRoot(node);
  resetTaskTagCatalogCache();
  h.invoke.mockReset().mockResolvedValue({ tags: [tag], sessions: [] });
  await mount();
  expect(state.canRetry).toBe(false);
  await act(async () => state.onAdd());
  await act(async () => state.form.onNameChange("Ideas"));
  h.invoke.mockRejectedValueOnce(new Error("boom"));
  await act(async () => state.form.onSubmit());
  expect(state.message).toBe("taskTags.failed");
  expect(state.canRetry).toBe(false);
});

it("persists native reorder and confirmed deletion when the panel is reopened", async () => {
  const second = { ...tag, id: "second", name: "Home" };
  let catalog = [tag, second];
  h.invoke.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "reorder") {
      catalog = request.tagIds.map((id: string) =>
        catalog.find((item) => item.id === id)!,
      );
    }
    if (request.action === "delete") {
      catalog = catalog.filter((item) => item.id !== request.tagId);
    }
    return {
      tags: catalog,
      sessions: [],
      ...(request.action === "previewDelete"
        ? {
            deletion: { tagId: tag.id, revision: tag.revision, count: 2 },
          }
        : {}),
    };
  });
  let state: any;
  const open = async (key: string) =>
    act(async () =>
      root.render(
        <TaskTagsPanel
          key={key}
          session={session}
          expanded
          onExpandedChange={onExpandedChange}
          renderExpanded={(value) => {
            state = value;
            return null;
          }}
        />,
      ),
    );
  await open("initial");
  await act(async () => state.onMove(0, 1));
  await open("reordered");
  expect(state.tags.map((item: any) => item.id)).toEqual(["second", "tag"]);
  await act(async () => state.onEdit("tag"));
  await act(async () => state.form.onDelete());
  expect(state.page).toBe("delete");
  expect(catalog).toHaveLength(2);
  expect(
    h.invoke.mock.calls.some((call) => call[2][0].action === "delete"),
  ).toBe(false);
  await act(async () => state.deletion.onConfirm());
  expect(h.invoke.mock.calls.at(-1)!.slice(0, 3)).toEqual([
    "host",
    "local-db:task-tags:execute",
    [
      {
        action: "delete",
        tagId: "tag",
        revision: tag.revision,
        expectedCount: 2,
      },
    ],
  ]);
  await open("deleted");
  expect(state.tags.map((item: any) => item.id)).toEqual(["second"]);
});

import { TaskTagsSheet } from "@/session/TaskTagsSheet";
import { AdaptiveWindowProvider } from "@/platform/AdaptiveWindow";

function tagEditorFixture() {
  const close = vi.fn(), closed = vi.fn();
  document.body.append(node);
  let frameId = 0;
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => { h.frames.set(++frameId, fn); return frameId; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => h.frames.delete(id));
  const stepFrames = () => act(() => { const ready = [...h.frames.values()]; h.frames.clear(); ready.forEach(fn => fn()); });
  const draw = async ({ id = "task", deviceId = "host", visible = true } = {}) => act(async () => root.render(
    <AdaptiveWindowProvider>
      <TaskTagsSheet session={{ ...session, id, canonicalDeviceId: deviceId }} deviceId={deviceId}
        visible={visible} onClose={close} onClosed={closed} />
    </AdaptiveWindowProvider>,
  ));
  const resize = async (width: number, fold = false) => {
    h.size = { width, height: 800 };
    await draw();
    act(() => h.probe({ nativeEvent: {
      ...h.size,
      regions: fold ? [{ kind: "division", x: 0, y: 390, width, height: 18 }] : [],
      reservedRegionsSupported: true,
    } }));
  };
  const pane = () => node.querySelector('[data-sheet-host]')?.getAttribute('data-sheet-host');
  const input = () => node.querySelector<HTMLInputElement>('input[aria-label="taskTags.name"]');
  const button = (text: string) => Array.from(node.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === text);
  const change = (name: string) => act(async () => h.input.onChangeText(name));
  const edit = async (create = false) => {
    const entry = create ? button('taskTags.add') : node.querySelector<HTMLButtonElement>('button[aria-label="taskTags.editLabel"]');
    expect(entry).toBeTruthy();
    await act(async () => entry?.click());
    stepFrames();
    expect(input()).toBeTruthy();
  };
  const release = () => {
    node.remove();
    h.size = { width: 400, height: 800 };
    h.frames.clear();
    h.dragGestures.length = 0;
    h.delayHide = undefined;
    h.closeRequest = null;
    h.owner = "owner";
    h.accountGeneration = 0;
    h.dialogLayout = null;
    h.contentLayout = null;
    vi.unstubAllGlobals();
  };
  return { draw, resize, pane, input, button, change, edit, close, closed, release, stepFrames };
}
it.each([
  { from: 900, to: 460, before: 'compatible', after: 'native' },
  { from: 460, to: 900, before: 'native', after: 'compatible' },
  { from: 900, to: 720, before: 'compatible', after: 'compatible' },
])("keeps the shown Android tag draft during $from to $to resize", async ({ from, to, before, after }) => {
  const v = tagEditorFixture();
  try {
    await v.resize(from, from === 900);
    expect(v.pane()).toBe(before);
    await v.edit();
    expect(document.activeElement).toBe(v.input());
    await v.change("Draft while Android IME open");
    await act(async () => node.querySelector<HTMLButtonElement>('button[aria-label="taskTags.green"]')?.click());
    const original = v.input();
    act(() => h.dialogLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width: from, height: 520 } } }));
    expect(v.input()).toBe(original);

    await v.resize(to, to === 900);
    expect(v.pane()).toBe(after);
    expect(v.close).not.toHaveBeenCalled();
    expect(v.closed).not.toHaveBeenCalled();
    expect(v.input()?.value).toBe("Draft while Android IME open");
    expect(node.querySelector('button[aria-label="taskTags.green"]')?.getAttribute("aria-pressed")).toBe("true");
    if (before === after) {
      expect(v.input()).toBe(original);
      expect(document.activeElement).toBe(original);
    }
    await v.change("");
    expect(v.button("taskTags.save")?.disabled).toBe(true);
    await act(async () => v.button("taskTags.cancel")?.click());
    expect(v.input()).toBeNull();
    await v.edit();
    expect(v.input()?.value).toBe("Work");
  } finally { v.release(); }
});

it("does not recover a draft after genuinely closing and reopening its Android tags sheet", async () => {
  const v = tagEditorFixture();
  try {
    await v.resize(460);
    await v.edit();
    await v.change("Discard after full close");
    act(() => h.closeRequest?.());
    expect(v.close).toHaveBeenCalledOnce();
    await v.draw({ visible: false });
    v.stepFrames();
    expect(v.pane()).toBeUndefined();
    expect(v.closed).toHaveBeenCalledOnce();
    await v.draw();
    expect(v.input()).toBeNull();
    await v.edit();
    expect(v.input()?.value).toBe("Work");
    expect(v.close).toHaveBeenCalledOnce();
  } finally { v.release(); }
});

it.each([
  { id: "task-b", deviceId: "host", owner: "owner" },
  { id: "task", deviceId: "another-host", owner: "owner" },
  { id: "task", deviceId: "host", owner: "different-owner" },
])("does not carry the pending draft/write to $id on $deviceId for $owner", async ({ id, deviceId, owner }) => {
  const v = tagEditorFixture();
  let acceptCreate: ((value: unknown) => void) | undefined;
  const getActions = () => h.invoke.mock.calls.map((call) => call[2][0].action);
  h.invoke.mockImplementation(async (_host, _channel, [request]) => request.action === "create"
    ? new Promise(resolve => { acceptCreate = resolve; })
    : { tags: [tag], sessions: [] });
  try {
    await v.resize(900, true);
    await v.edit(true);
    await v.change("Pending tag from A");
    await act(async () => v.button("taskTags.create")?.click());
    expect(getActions().filter(action => action === "create")).toHaveLength(1);
    expect(v.button("taskTags.create")?.disabled).toBe(true);

    await v.resize(460);
    expect(v.input()?.value).toBe("Pending tag from A");
    expect(v.button("taskTags.create")?.disabled).toBe(true);
    expect(getActions().filter(action => action === "create")).toHaveLength(1);
    const oldClose = h.closeRequest;
    h.owner = owner;
    await v.draw({ id, deviceId });
    act(() => oldClose?.());
    expect(v.close).not.toHaveBeenCalled();
    expect(v.input()).toBeNull();
    await v.edit(true);
    await v.change("New unsaved tag on B");
    await act(async () => acceptCreate?.({ tags: [tag, { ...tag, id: "old-new", name: "Pending tag from A" }], sessions: [] }));
    expect(v.input()?.value).toBe("New unsaved tag on B");
    expect(getActions().filter(action => action === "create")).toHaveLength(1);
    expect(getActions()).not.toContain("attach");
  } finally { v.release(); }
});


it("releases a cancelled physical tag grip when the Android tags sheet changes presentation", async () => {
  const v = tagEditorFixture();
  h.invoke.mockResolvedValue({ tags: [tag, { ...tag, id: "second", name: "Second" }], sessions: [] });
  const scroll = () => node.querySelector('[data-scroll-enabled]')?.getAttribute('data-scroll-enabled');
  try {
    await v.resize(900, true);
    expect(scroll()).toBe('true');
    const oldGrip = h.dragGestures.at(-1);
    expect(oldGrip?.onStart).toBeTypeOf('function');
    act(() => oldGrip?.onStart({ absoluteY: 168 }));
    expect(scroll()).toBe('false');
    expect(h.frames.size).toBe(1);
    await v.resize(460);
    expect(v.pane()).toBe('native');
    expect(scroll()).toBe('true');
    expect(h.frames.size).toBe(0);
    act(() => oldGrip?.onFinalize({ translationY: -100, absoluteY: 68 }, false));
    expect(scroll()).toBe('true');
    expect(h.invoke.mock.calls.map(call => call[2][0].action)).not.toContain('reorder');
  } finally { v.release(); }
});


it("does not revive stale text or deliver an old close when the Android tags sheet rapidly reopens", async () => {
  const v = tagEditorFixture();
  let finish!: () => void;
  h.delayHide = () => new Promise(resolve => { finish = resolve; });
  try {
    await v.resize(460);
    await v.edit();
    await v.change("Old opening draft");
    await v.draw({ visible: false });
    expect(finish).toBeTypeOf('function');
    await v.draw();
    await act(async () => finish());
    v.stepFrames();
    expect(v.closed).not.toHaveBeenCalled();
    expect(v.close).not.toHaveBeenCalled();
    expect(v.pane()).toBe('native');
    expect(v.input()).toBeNull();
    await v.edit();
    expect(v.input()?.value).toBe("Work");
  } finally { v.release(); }
});


it("finishes the same Android tag save once when presentation changes mid-flight", async () => {
  const v = tagEditorFixture();
  let finish!: (value: unknown) => void;
  h.invoke.mockImplementation(async (_host, _channel, [request]) => request.action === "update"
    ? new Promise(resolve => { finish = resolve; })
    : { tags: [tag], sessions: [] });
  try {
    await v.resize(900, true);
    await v.edit();
    await v.change("Rename in progress");
    await act(async () => v.button("taskTags.save")?.click());
    expect(v.button("taskTags.save")?.disabled).toBe(true);
    await v.resize(460);
    expect(v.input()?.value).toBe("Rename in progress");
    expect(v.button("taskTags.save")?.disabled).toBe(true);
    await act(async () => finish({ tags: [{ ...tag, revision: 2, name: "Rename in progress" }], sessions: [] }));
    expect(v.input()).toBeNull();
    expect(node.textContent).toContain("Rename in progress");
    const mutations = h.invoke.mock.calls.map(call => call[2][0]).filter(request => request.action !== "get");
    expect(mutations).toEqual([{ action: "update", tagId: "tag", revision: 1, name: "Rename in progress", nameCustomized: true, color: "red" }]);
  } finally { v.release(); }
});


it("drops the same account ID's old Android tag edit after reauthentication", async () => {
  const v = tagEditorFixture();
  let completeCreate!: (value: unknown) => void;
  h.invoke.mockImplementation(async (_target, _channel, [request]) => request.action === "create"
    ? new Promise(resolve => { completeCreate = resolve; })
    : { tags: [tag], sessions: [] });
  try {
    await v.resize(460);
    await v.edit(true);
    await v.change("Old authenticated opening");
    await act(async () => v.button("taskTags.create")?.click());
    expect(v.button("taskTags.create")?.disabled).toBe(true);
    const oldDismiss = h.closeRequest;
    h.accountGeneration++;
    await v.draw();
    expect(v.pane()).toBe("native");
    expect(v.input()).toBeNull();
    act(() => oldDismiss?.());
    expect(v.close).not.toHaveBeenCalled();

    await v.edit(true);
    await v.change("New authenticated opening");
    await act(async () => completeCreate({ tags: [tag, { ...tag, id: "prior", name: "Old authenticated opening" }], sessions: [] }));
    expect(v.input()?.value).toBe("New authenticated opening");
    const mutationActions = h.invoke.mock.calls.map(call => call[2][0].action).filter(action => action !== "get");
    expect(mutationActions).toEqual(["create"]);
  } finally { v.release(); }
});
