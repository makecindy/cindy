// @vitest-environment jsdom
import { act, createElement, forwardRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { InputHandoffSnapshot } from "@cindy/device-link";

let platform: "android" | "ios" = "android";
vi.mock("@/inputHandoff/InputHandoffSheet", async (importOriginal) => {
  const android = await importOriginal<typeof import("@/inputHandoff/InputHandoffSheet")>();
  const ios = await import("@/inputHandoff/InputHandoffSheet.ios");
  return { InputHandoffSheet: (props: Parameters<typeof android.InputHandoffSheet>[0]) =>
    createElement(platform === "ios" ? ios.InputHandoffSheet : android.InputHandoffSheet, props) };
});
vi.mock("@expo/ui", () => ({ Host: ({ children }: { children: ReactNode }) => children }));
vi.mock("@expo/ui/swift-ui", () => {
  const group = ({ children }: { children: ReactNode }) => children;
  return {
    Group: group, HStack: group, VStack: group, Text: group, ScrollView: group, RNHostView: group,
    Image: () => null, Spacer: () => null,
    BottomSheet: ({ isPresented, children }: { isPresented: boolean; children: ReactNode }) =>
      isPresented ? createElement("div", { "data-testid": "interaction.inputHandoff.sheet" }, children) : null,
    Button: ({ children, onPress }: { children: ReactNode; onPress(): void }) => createElement("button", { onClick: onPress }, children),
  };
});
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  ...Object.fromEntries(("accessibilityLabel background buttonStyle contentShape disabled fixedSize font foregroundStyle frame " +
    "layoutPriority lineLimit multilineTextAlignment onGeometryChange padding presentationDetents presentationDragIndicator " +
    "scrollDismissesKeyboard strokeBorder useScrollGeometryChange").split(/ +/).map(key => [key, () => undefined])),
  shapes: { capsule: () => null, rectangle: () => null, roundedRectangle: () => null },
}));

const push = vi.fn();
const openURL = vi.fn(async () => true);
const setStringAsync = vi.fn(async () => true);
const submit = vi.fn(async () => undefined);
const shareAsync = vi.fn(async () => undefined);
const writeAsStringAsync = vi.fn(async () => undefined);
const answers: unknown[] = [];
const openPicture = vi.fn(async (_snapshot: unknown, answer: (picture: unknown) => Promise<unknown>) => {
  answers.push(await answer(qrPicture));
});
vi.mock("expo-clipboard", () => ({ setStringAsync }));
vi.mock("expo-sharing", () => ({ shareAsync }));
vi.mock("expo-file-system", () => {
  class Directory {
    uri = "file:///cache/input-handoff-qr";
    exists = true;
    create() {}
    list() {
      return [];
    }
  }
  class File {
    uri: string;
    constructor(_dir: unknown, name: string) {
      this.uri = `file:///cache/input-handoff-qr/${name}`;
    }
  }
  return { Directory, File, Paths: { cache: "file:///cache" } };
});
vi.mock("expo-file-system/legacy", () => ({
  writeAsStringAsync,
  deleteAsync: vi.fn(async () => undefined),
  EncodingType: { Base64: "base64" },
}));
type Layout = (event: { nativeEvent: { layout: { y: number } } }) => void;
const layouts = new WeakMap<Element, Layout>();
const scrollTo = vi.fn();
const layoutAt = (element: Element, y: number) =>
  act(() => layouts.get(element)!({ nativeEvent: { layout: { y } } }));

vi.mock("react-native", async () => {
  const { createElement, useImperativeHandle } = await import("react");
  type BoxProps = { children?: ReactNode; testID?: string; onLayout?: Layout };
  const box = ({ children, testID, onLayout }: BoxProps) =>
    createElement("div", {
      "data-testid": testID,
      ref: (node: HTMLDivElement | null) => { if (node && onLayout) layouts.set(node, onLayout); },
    }, children);
  return {
    View: box,
    Text: box,
    Image: () => null,
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    ScrollView: forwardRef<{ scrollTo: typeof scrollTo }, BoxProps>((props, ref) => {
      useImperativeHandle(ref, () => ({ scrollTo }));
      return box(props);
    }),
    KeyboardAvoidingView: box,
    Keyboard: { addListener: () => ({ remove() {} }) },
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) => (visible ? box({ children }) : null),
    Pressable: ({ children, onPress, onLayout, testID, accessibilityLabel }: { children?: ReactNode; onPress(e: unknown): void; onLayout?(e: unknown): void; testID?: string; accessibilityLabel?: string }) => {
      onLayout?.({ nativeEvent: { layout: { width: 200, height: 200 } } });
      return createElement("button", { onClick: () => onPress({ nativeEvent: { locationX: 100, locationY: 50 } }), "data-testid": testID, "aria-label": accessibilityLabel }, children);
    },
    ActivityIndicator: () => null,
    Linking: { openURL },
    Platform: { OS: "android" },
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
  };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock("lucide-react-native", () => ({ AppWindow: () => null, Globe: () => null, Lock: () => null, QrCode: () => null, SquareTerminal: () => null }));
vi.mock("@/components/AppText", async () => {
  const { createElement } = await import("react");
  type Props = { accessibilityLabel: string; value: string; onChangeText(v: string): void; onSubmitEditing?(): void; onFocus?(): void; onBlur?(): void };
  return {
    Text: (await import("react-native")).Text,
    TextInput: forwardRef<HTMLInputElement, Props>((props, ref) =>
      createElement("input", {
        ref,
        "aria-label": props.accessibilityLabel,
        onFocus: props.onFocus,
        onBlur: props.onBlur,
        value: props.value,
        onChange: (e: { target: { value: string } }) => props.onChangeText(e.target.value),
        onKeyDown: (e: { key: string }) => e.key === "Enter" && props.onSubmitEditing?.(),
      }),
    ),
  };
});
vi.mock("@/components/MobilePrimitives", async () => {
  const { createElement } = await import("react");
  type Action = { label: string; disabled?: boolean; onPress(): void };
  const button = (action: Action) =>
    createElement("button", { key: action.label, disabled: action.disabled, onClick: action.onPress }, action.label);
  return {
    MainWindowActionButton: ({ action }: { action: Action }) => button(action),
    MainWindowActionGroup: ({ primaryActions = [] }: { primaryActions?: Action[] }) =>
      createElement("div", null, ...primaryActions.map(button)),
  };
});
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: () => ({}),
  radius: {},
  iconSize: {},
  iconStroke: {},
  spacing: { sm: 8 },
}));
vi.mock("@/inputHandoff/inputHandoffStyles", () => ({ makeInputHandoffStyles: () => ({}) }));
vi.mock("@/inputHandoff/InputHandoffPictureStep", () => ({
  InputHandoffPictureStep: () => null,
  rememberInputHandoffPictureOpened: () => {},
}));
vi.mock("@/inputHandoff/useInputHandoffSubmit", () => ({
  useInputHandoffSubmit: () => ({ submit, openPicture }),
}));
vi.mock("@/auth/AuthContext", () => ({ useAuth: () => ({ deviceId: "phone" }) }));
vi.mock("@/session/remoteSessionStore", () => ({
  useRemoteDeviceIdentity: () => [{ deviceId: "mac", name: "Studio" }],
}));
vi.mock("@/utils/useGuardedPush", () => ({ useGuardedPush: () => push }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { InputHandoffCard } = await import("@/inputHandoff/InputHandoffCard");

let roots: Root[] = [];
afterEach(() => {
  act(() => roots.forEach((root) => root.unmount()));
  roots = [];
  platform = "android";
  for (const fn of [push, openURL, setStringAsync, submit, shareAsync, writeAsStringAsync, openPicture]) fn.mockClear();
  answers.length = 0;
  scrollTo.mockClear();
});

const qrLink = "https://login.example.com/qr?token=abc";
const qrPicture = {
  mime: "image/jpeg",
  width: 360,
  height: 360,
  data: "Y29kZQ==",
  qr: { text: qrLink, url: qrLink },
};

const step = (overrides: Partial<InputHandoffSnapshot> = {}): InputHandoffSnapshot => ({
  kind: "input_handoff",
  requestId: "req1",
  revision: 2,
  phase: "ready",
  purpose: "Sign in",
  source: { app: "Google Chrome", origin: "https://auth.example.com" },
  stepNumber: 1,
  remoteInput: true,
  controls: [
    { id: "c0", kind: "text", label: "Email", contentType: "email" },
    { id: "c1", kind: "text", label: "Password", contentType: "password" },
  ],
  ...overrides,
});

function mount(snapshot: InputHandoffSnapshot) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const onDecision = vi.fn();
  const onQuietDecision = vi.fn();
  const render = (next: InputHandoffSnapshot) =>
    act(() => {
      root.render(
        createElement(InputHandoffCard, { deviceId: "mac", snapshot: next, decisionBusy: false, onDecision, onQuietDecision }),
      );
    });
  render(snapshot);
  return { container, onDecision, onQuietDecision, render };
}
const buttons = (container: Element) => [...container.querySelectorAll("button")].map((b) => b.textContent);
const press = async (container: Element, label: string) => {
  const target = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!target) throw new Error(`no ${label} in ${buttons(container).join(", ")}`);
  await act(async () => target.click());
};
const type = (input: HTMLInputElement, value: string) =>
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const sheet = (container: Element) => container.querySelector('[data-testid="interaction.inputHandoff.sheet"]');

it("shows a strip with where to fill and opens the form only when asked", async () => {
  const { container, onDecision } = mount(step());
  expect(container.textContent).toContain("Sign in");
  expect(container.textContent).toContain("auth.example.com");
  expect(container.querySelector("input")).toBeNull();
  expect(buttons(container)).toEqual(["interaction.inputHandoff.action.skip", "interaction.inputHandoff.action.fill"]);

  await press(container, "interaction.inputHandoff.action.fill");
  expect(sheet(container)).not.toBeNull();
  const [email, password] = [...container.querySelectorAll("input")];
  type(email, "owner@example.test");
  type(password, "synthetic-secret");
  await press(container, "interaction.inputHandoff.action.continue");
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ requestId: "req1" }), {
    expectedRevision: 2,
    values: { c0: "owner@example.test", c1: "synthetic-secret" },
    action: { kind: "submit" },
  });

  await press(container, "interaction.inputHandoff.action.skip");
  expect(onDecision).toHaveBeenCalledWith({ kind: "input_handoff", action: "cancel", expectedRevision: 2 });
});

it("tracks the next focused Android field as the sheet and earlier rows reflow in split screen", async () => {
  const { container } = mount(step());
  await press(container, "interaction.inputHandoff.action.fill");
  const [first, next] = Array.from(container.querySelectorAll("input"));
  const stack = next.parentElement!.parentElement!;
  layoutAt(stack, 84);
  layoutAt(first.parentElement!, 0);
  layoutAt(next.parentElement!, 70);
  act(() => first.focus());
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 76, animated: false });
  act(() => { first.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(document.activeElement).toBe(next);
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 146, animated: false });

  layoutAt(stack.parentElement!, 0);
  layoutAt(stack, 128);
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 190, animated: false });
  layoutAt(next.parentElement!, 134);
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 254, animated: false });
  scrollTo.mockClear();
  layoutAt(first.parentElement!, 24);
  layoutAt(next.parentElement!, 134);
  layoutAt(stack, 128);
  expect(scrollTo).not.toHaveBeenCalled();
  layoutAt(stack.parentElement!, 0);
  expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ y: 254, animated: false });
  scrollTo.mockClear();
  act(() => next.blur());
  layoutAt(stack, 84);
  layoutAt(next.parentElement!, 70);
  layoutAt(stack.parentElement!, 0);
  expect(scrollTo).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("waits for Android field geometry and discards the previous step's scroll target", async () => {
  const { container, render } = mount(step());
  await press(container, "interaction.inputHandoff.action.fill");
  const field = container.querySelector("input")!;
  const stack = field.parentElement!.parentElement!;
  act(() => field.focus());
  layoutAt(field.parentElement!, 0);
  expect(scrollTo).not.toHaveBeenCalled();
  layoutAt(stack, 124);
  expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ y: 116, animated: false });
  scrollTo.mockClear();
  render(step({ revision: 3, stepNumber: 2, controls: [{ id: "c2", kind: "text", label: "City", contentType: "text" }] }));
  const next = container.querySelector("input")!;
  expect(next).not.toBe(field);
  layoutAt(next.parentElement!.parentElement!.parentElement!, 0);
  expect(scrollTo).not.toHaveBeenCalled();
});

it("closes the sheet without cancelling, and comes back by itself for the next screen", async () => {
  const { container, onDecision, render } = mount(step());
  await press(container, "interaction.inputHandoff.action.fill");
  await press(container, "interaction.inputHandoff.action.close");
  expect(sheet(container)).toBeNull();
  expect(onDecision).not.toHaveBeenCalled();

  await press(container, "interaction.inputHandoff.action.fill");
  render(step({ revision: 3, phase: "working", controls: [] }));
  expect(sheet(container)).toBeNull();
  expect(container.textContent).toContain("interaction.inputHandoff.phase.working");
  render(step({ revision: 4, stepNumber: 2, controls: [{ id: "c2", kind: "text", label: "Code", contentType: "one-time-code" }] }));
  expect(sheet(container)).not.toBeNull();
  expect((container.querySelector("input") as HTMLInputElement).value).toBe("");
});

it("keeps an accepted form closed until the next step arrives", async () => {
  const { container, render } = mount(step());
  await press(container, "interaction.inputHandoff.action.fill");
  type(container.querySelector("input")!, "synthetic-account");
  await press(container, "interaction.inputHandoff.action.continue");
  expect(sheet(container)).toBeNull();
  render(step({ revision: 3 }));
  expect(sheet(container)).toBeNull();
  render(step({ revision: 4, stepNumber: 2, controls: [{ id: "code", kind: "text", label: "Code", contentType: "one-time-code" }] }));
  expect(sheet(container)).not.toBeNull();
  expect((container.querySelector("input") as HTMLInputElement).value).toBe("");
});

it.each(["before", "after"])("reopens a retryable form when the Host update arrives %s the receipt", async (order) => {
  let accept!: () => void;
  submit.mockImplementationOnce(() => new Promise<undefined>(resolve => { accept = () => resolve(undefined); }));
  const { container, render } = mount(step());
  await press(container, "interaction.inputHandoff.action.fill");
  type(container.querySelector("input")!, "old-account");
  await press(container, "interaction.inputHandoff.action.continue");
  const retry = step({ revision: 4, failure: "origin_changed", source: { app: "Google Chrome", origin: "https://other.example.com" } });
  if (order === "before") render(retry);
  await act(async () => accept());
  if (order === "after") {
    expect(sheet(container)).toBeNull();
    render(retry);
  }
  expect(sheet(container)).not.toBeNull();
  expect(container.textContent).toContain("interaction.inputHandoff.failure.origin_changed");
  expect((container.querySelector("input") as HTMLInputElement).value).toBe("");
  type(container.querySelector("input")!, "new-account");
  await press(container, "interaction.inputHandoff.action.continue");
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenLastCalledWith(retry, {
    expectedRevision: 4, values: { c0: "new-account" }, action: { kind: "submit" },
  });
  expect(sheet(container)).toBeNull();
  render({ ...retry, revision: 6 });
  expect(sheet(container)).not.toBeNull();
});

it("offers handing back when nothing is left to type, and a countdown when it looks done", async () => {
  const { container, onDecision, render } = mount(step({ controls: [] }));
  expect(container.textContent).toContain("interaction.inputHandoff.nothingLeft");
  await press(container, "interaction.inputHandoff.action.done");
  expect(onDecision).toHaveBeenLastCalledWith({ kind: "input_handoff", action: "done", expectedRevision: 2 });
  render(step({ phase: "finishing", controls: [] }));
  expect(buttons(container)).toEqual(["interaction.inputHandoff.action.stay", "interaction.inputHandoff.action.done"]);
});

it("opens a live view of just this window on the computer running the task", async () => {
  const { container } = mount(step({ liveView: true }));
  await press(container, "interaction.inputHandoff.action.fill");
  await press(container, "interaction.inputHandoff.action.liveView");
  expect(push).toHaveBeenCalledWith({
    pathname: "/devices/desktop/[deviceId]",
    params: { deviceId: "mac", deviceName: "Studio", handoff: "req1" },
  });
  expect(sheet(container)).toBeNull();
  const ended = mount(step({ liveView: true, phase: "cancelled", terminal: true }));
  expect(buttons(ended.container)).not.toContain("interaction.inputHandoff.action.liveView");
});

it("sends a sign-in to the live view, and keeps the form when there is none", async () => {
  const { container, onQuietDecision } = mount(step({ directSignIn: true, liveView: true }));
  expect(container.textContent).toContain("interaction.inputHandoff.directSignIn.hint");
  expect(buttons(container)).not.toContain("interaction.inputHandoff.action.fill");
  await press(container, "interaction.inputHandoff.action.openRemoteDesktop");
  expect(push).toHaveBeenCalledWith({
    pathname: "/devices/desktop/[deviceId]",
    params: { deviceId: "mac", deviceName: "Studio", handoff: "req1" },
  });
  expect(onQuietDecision).toHaveBeenCalledWith(expect.objectContaining({ action: "claim", expectedRevision: 2 }));
  await press(container, "interaction.inputHandoff.action.useForm");
  expect(buttons(container)).toContain("interaction.inputHandoff.action.fill");
  const noLive = mount(step({ directSignIn: true }));
  expect(buttons(noLive.container)).toContain("interaction.inputHandoff.action.fill");
});

it("prefers the planned sign-in form on the phone and keeps access to the window", async () => {
  const { container } = mount(step({ directSignIn: true, liveView: true, preferRemoteForm: true }));
  expect(buttons(container)).not.toContain("interaction.inputHandoff.action.openRemoteDesktop");
  await press(container, "interaction.inputHandoff.action.fill");
  await press(container, "interaction.inputHandoff.action.liveView");
  expect(push).toHaveBeenCalledWith({
    pathname: "/devices/desktop/[deviceId]",
    params: { deviceId: "mac", deviceName: "Studio", handoff: "req1" },
  });
});

it("offers a sign-in code to copy and its link to open on this phone", async () => {
  const deviceCode = {
    code: "WDJB-MJHT",
    url: "https://github.com/login/device",
    origin: "https://github.com",
  };
  const { container, onDecision } = mount(step({ deviceCode, controls: [] }));
  await press(container, "interaction.inputHandoff.action.fill");
  expect(container.textContent).toContain("WDJB-MJHT");
  await press(container, "interaction.inputHandoff.deviceCode.copy");
  expect(setStringAsync).toHaveBeenCalledWith("WDJB-MJHT");
  expect(container.textContent).toContain("interaction.inputHandoff.deviceCode.copied");
  await press(container, "interaction.inputHandoff.deviceCode.open");
  expect(openURL).toHaveBeenCalledWith("https://github.com/login/device");
  await press(container, "interaction.inputHandoff.action.done");
  expect(onDecision).toHaveBeenCalledWith({ kind: "input_handoff", action: "done", expectedRevision: 2 });
  const forged = mount(step({ deviceCode: { ...deviceCode, origin: "https://example.com" }, controls: [] }));
  expect(buttons(forged.container)).not.toContain("interaction.inputHandoff.action.fill");
});

it.each(["android", "ios"] as const)("opens, refreshes and cancels account verification on %s", async (os) => {
  platform = os;
  const first = step({ controls: [], picture: true, qr: "scan", accountVerification: true });
  const { container, render, onDecision } = mount(first);
  await act(async () => {});
  const code = () => container.querySelector<HTMLButtonElement>('[data-testid="interaction.inputHandoff.qr.code"]');
  expect(code()).not.toBeNull();
  expect(buttons(container)).not.toContain("interaction.inputHandoff.qr.share");
  await act(async () => code()!.click());
  expect(openURL).toHaveBeenLastCalledWith(qrLink);
  expect(answers).toHaveLength(0);
  await press(container, "interaction.inputHandoff.refreshVerification");
  expect(onDecision).toHaveBeenLastCalledWith({ kind: "input_handoff", action: "refresh", expectedRevision: 2 });
  const nextUrl = "https://example.test/renewed";
  openPicture.mockImplementationOnce(async (_snapshot, answer) => {
    await answer({ ...qrPicture, qr: { text: nextUrl, url: nextUrl } });
  });
  render({ ...first, revision: 3 });
  await press(container, "interaction.inputHandoff.qr.open");
  expect(openURL).toHaveBeenLastCalledWith(nextUrl);
  await press(container, "interaction.inputHandoff.action.close");
  expect(onDecision).toHaveBeenLastCalledWith({ kind: "input_handoff", action: "cancel", expectedRevision: 3 });
  render({ ...first, revision: 4, phase: "cancelled", terminal: true });
  expect(sheet(container)).toBeNull();
});

it("hands a QR code from the computer to this phone: open its link here, or save or share it", async () => {
  const { container, render, onDecision } = mount(step({ controls: [], picture: true, qr: "scan" }));
  expect(buttons(container)).toEqual(["interaction.inputHandoff.action.skip", "interaction.inputHandoff.action.scan"]);
  expect(openPicture).not.toHaveBeenCalled();
  await press(container, "interaction.inputHandoff.action.scan");
  expect(openPicture).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[data-testid="interaction.inputHandoff.qr.code"]')).not.toBeNull();
  await press(container, "interaction.inputHandoff.qr.open");
  expect(openURL).toHaveBeenCalledWith(qrLink);
  await press(container, "interaction.inputHandoff.qr.share");
  expect(writeAsStringAsync).toHaveBeenCalledWith(expect.stringContaining("input-handoff-qr/qr-"), "Y29kZQ==", { encoding: "base64" });
  expect(shareAsync).toHaveBeenCalledWith(expect.stringContaining("input-handoff-qr/qr-"), expect.objectContaining({ mimeType: "image/jpeg" }));
  await press(container, "interaction.inputHandoff.qr.copyLink");
  expect(setStringAsync).toHaveBeenCalledWith(qrLink);
  const code = container.querySelector('[data-testid="interaction.inputHandoff.qr.code"]') as HTMLButtonElement;
  await act(async () => code.click());
  expect(answers).toEqual([{ expectedRevision: 2, values: {}, action: { kind: "tap", x: 0.5, y: 0.25 } }]);

  render(step({ revision: 3, controls: [], picture: true, qr: "scan" }));
  expect(openPicture).toHaveBeenCalledTimes(2);

  render(step({ revision: 4, controls: [], qr: "scanned" }));
  expect(container.textContent).toContain("interaction.inputHandoff.qr.scanned");
  expect(sheet(container)).toBeNull();
  await press(container, "interaction.inputHandoff.action.done");
  expect(onDecision).toHaveBeenLastCalledWith({ kind: "input_handoff", action: "done", expectedRevision: 4 });
});

it("labels a code from the agent's screenshot and lets the owner hand back after scanning", async () => {
  const { container, onDecision } = mount(step({ controls: [], picture: true, qr: "scan", agentPicture: true, agentControlled: true }));
  await press(container, "interaction.inputHandoff.action.scan");
  expect(container.textContent).toContain("interaction.inputHandoff.agentPicture");
  expect(container.textContent).not.toContain("interaction.inputHandoff.agentControlled");
  expect(container.textContent).not.toContain("interaction.inputHandoff.qr.hintLink");
  expect(buttons(container)).not.toContain("interaction.inputHandoff.action.picture");
  const code = container.querySelector('[data-testid="interaction.inputHandoff.qr.code"]') as HTMLButtonElement;
  await act(async () => code.click());
  expect(answers).toEqual([]);
  await press(container, "interaction.inputHandoff.action.done");
  expect(onDecision).toHaveBeenLastCalledWith({ kind: "input_handoff", action: "done", expectedRevision: 2 });
});

it("opens an app link here first, the way the phone camera would", async () => {
  const appLink = "weixin://dl/login?t=1";
  openPicture.mockImplementationOnce(async (_snapshot, answer) => {
    answers.push(await answer({ ...qrPicture, qr: { text: appLink, url: appLink } }));
  });
  const { container } = mount(step({ controls: [], picture: true, qr: "scan" }));
  await press(container, "interaction.inputHandoff.action.scan");
  const labels = buttons(container);
  expect(labels.indexOf("interaction.inputHandoff.qr.openApp")).toBeLessThan(labels.indexOf("interaction.inputHandoff.qr.share"));
  await press(container, "interaction.inputHandoff.qr.openApp");
  expect(openURL).toHaveBeenCalledWith(appLink);
});

it("offers content that is not a link only to save, share or copy", async () => {
  openPicture.mockImplementationOnce(async (_snapshot, answer) => {
    answers.push(await answer({ ...qrPicture, qr: { text: "WIFI:S:home;;" } }));
  });
  const { container } = mount(step({ controls: [], picture: true, qr: "scan" }));
  await press(container, "interaction.inputHandoff.action.scan");
  expect(buttons(container)).not.toContain("interaction.inputHandoff.qr.open");
  expect(buttons(container)).toContain("interaction.inputHandoff.qr.copyText");
  await press(container, "interaction.inputHandoff.qr.share");
  expect(shareAsync).toHaveBeenCalled();
  expect(openURL).not.toHaveBeenCalled();
});
