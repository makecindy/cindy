vi.mock("../session/ProjectPickerIcon", () => ({ ProjectPickerIcon: () => null }));
// @vitest-environment jsdom
import React, { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";

const modal = vi.hoisted(() => ({ props: null as any }));
const surface = vi.hoisted(() => ({ props: null as any, mounts: 0 }));
const driveMenu = vi.hoisted(() => ({ props: null as any }));
const nativePath = vi.hoisted(() => ({ change: (_value: string) => {} }));
vi.mock("@/session/NewTaskSelectionSheet", () => import("@/session/NewTaskSelectionSheet.android"));
vi.mock("@/session/remoteSessionStore", () => ({ useRemoteSessions: () => [] }));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  View: ({ children }: any) => <div>{children}</div>,
  Pressable: ({ children, onPress, disabled, testID }: any) => (
    <button data-testid={testID} disabled={disabled} onClick={onPress}>
      {typeof children === "function" ? children({ pressed: false }) : children}
    </button>
  ),
  ActivityIndicator: () => <span>loading</span>,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
vi.mock("@/platform/ClassicSwipeable", () => ({
  default: ({ children }: any) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 20, bottom: 20 }),
}));
vi.mock("@/i18n", () => ({ i18n: { t: (s: string) => s, language: "en" } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (s: string) => s }),
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: any) => <span>{children}</span>,
  TextInput: ({ value, onChangeText, onSubmitEditing }: {
    value: string;
    onChangeText(value: string): void;
    onSubmitEditing(event: { nativeEvent: { text: string } }): void;
  }) => {
    nativePath.change = onChangeText;
    return <input value={value} onChange={event => onChangeText(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter") onSubmitEditing({ nativeEvent: { text: event.currentTarget.value } });
      }} />;
  },
}));
vi.mock("@/theme", () => ({
  fontWeight: {},
  iconSize: {},
  lineHeight: {},
  radius: {},
  spacing: {},
  typeScale: {},
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (make: (colors: object) => unknown) => make({}),
}));
vi.mock("lucide-react-native", () => ({
  CircleAlert: () => null,
  ArrowUp: () => null,
  ChevronRight: () => null,
  Folder: () => null,
  FolderPlus: () => null,
  Laptop: () => null,
  MessageCircle: () => null,
  X: () => null,
}));
vi.mock("@/session/NewTaskSelectionRow", () => ({
  NewTaskSelectionRow: ({ title, testID, selected, disabled, onPress }: any) => (
    <button
      data-testid={testID}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onPress}
    >
      {title}
    </button>
  ),
}));
vi.mock("@/platform/chrome", () => ({
  NativePullDownMenu: (p: any) => {
    driveMenu.props = p;
    return p.children;
  },
  NativeSwitch: () => null,
}));
vi.mock("@/session/SheetModal", () => ({
  SheetModal: (p: any) => {
    modal.props = p;
    return p.children;
  },
}));
vi.mock("@/session/SheetSurface", () => ({
  SheetSurface: (p: any) => {
    surface.props = p;
    useEffect(() => { surface.mounts++; }, []);
    return <>{p.children}{p.footer}</>;
  },
}));
vi.mock("@/session/ContextSheet", () => ({
  ContextSheetFooterButton: ({ label, testID, disabled, onPress }: any) => (
    <button data-testid={testID} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("@/session/newSessionMessages", () => ({
  newSessionText: (s: string) => s,
}));
import { fireEvent } from "@testing-library/react";
import type { MobileMakerTransport, RemoteDirectoryListResult } from "@/device-link/mobileMakerTransport";
import { OrcaWorkerDirectoryPicker } from "@/session/OrcaWorkerDirectoryPicker";
import { useOrcaWorkerDirectoryPicker } from "@/session/useOrcaWorkerDirectoryPicker";
import { NewTaskSelectionSheet } from "@/session/NewTaskSelectionSheet.android";
import type { NewTaskSelectionSheetProps } from "@/session/NewTaskSelectionSheet";

let root: Root;
let container: HTMLDivElement;
let props: NewTaskSelectionSheetProps;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  props = {
    page: "device",
    busy: false,
    devices: [{ deviceId: "pc", name: "PC" }],
    selectedDeviceId: "pc",
    workspaces: [{ title: "Project", workingDir: "D:/project" }],
    workspaceKind: "project",
    workingDir: "D:/project",
    path: "D:/project",
    parent: "D:/",
    drives: [],
    entries: [{ name: "src", path: "D:/project/src" }],
    loading: false,
    error: null,
    showHidden: false,
    onClose: vi.fn(),
    onBack: vi.fn(),
    onDevice: vi.fn(),
    onDialogue: vi.fn(),
    onProject: vi.fn(),
    onBrowse: vi.fn(),
    onEnter: vi.fn(),
    onChoose: vi.fn(),
    onShowHidden: vi.fn(),
  };
});
afterEach(() => act(() => root.unmount()));
function render(p: Partial<NewTaskSelectionSheetProps> = {}) {
  props = { ...props, ...p };
  act(() => root.render(<NewTaskSelectionSheet {...props} />));
}
function click(id: string) {
  act(() =>
    (
      container.querySelector(
        `[data-testid="newSession.${id}"]`,
      ) as HTMLButtonElement
    ).click(),
  );
}
it("selects a device and retains the native presentation until its closing animation finishes", () => {
  render();
  click("deviceOption");
  expect(props.onDevice).toHaveBeenCalledWith("pc");
  expect(modal.props.nativePresentation).toBe(true);
  render({ page: null });
  expect(modal.props.visible).toBe(false);
  expect(modal.props.nativePresentation).toBe(true);
});

it("distinguishes unnamed device choices without changing their selection targets", () => {
  render({ devices: [
    { deviceId: "host-b", name: "host-b" },
    { deviceId: "host-a", name: "host-a" },
  ] });
  const rows = [...container.querySelectorAll('[data-testid="newSession.deviceOption"]')] as HTMLButtonElement[];
  expect(rows.map(row => row.textContent)).toEqual(["Unnamed computer (2)", "Unnamed computer (1)"]);
  act(() => rows[0].click());
  expect(props.onDevice).toHaveBeenCalledExactlyOnceWith("host-b");
});
it("keeps directory Back separate from backdrop dismissal and uses remote paths", () => {
  render({ page: "directory" });
  expect(modal.props.nativePresentation).toBe(false);
  act(() => modal.props.onRequestClose());
  expect(props.onBack).toHaveBeenCalledOnce();
  expect(props.onClose).not.toHaveBeenCalled();
  act(() => modal.props.onBackdropPress());
  expect(props.onClose).toHaveBeenCalledOnce();
  click("remoteBrowseParentButton");
  click("remoteBrowseEnterEntry");
  expect(props.onEnter).toHaveBeenNthCalledWith(1, "D:/");
  expect(props.onEnter).toHaveBeenNthCalledWith(2, "D:/project/src");
  click("remoteBrowseSelectCurrent");
  expect(props.onChoose).toHaveBeenCalledWith("D:/project");
});
it("gives the native drive menu an explicit screen-reader label", () => {
  render({
    page: "directory",
    drives: [
      { name: "C:", path: "C:/", current: true },
      { name: "D:", path: "D:/", current: false },
    ],
  });
  expect(driveMenu.props.accessibilityLabel).toBe("session.new.drive, C:");
});
it.each([
  { loading: true },
  { busy: true },
  { error: "offline" },
  { path: "" },
])("does not choose an unavailable directory (%j)", (state) => {
  render({ page: "directory", ...state });
  click("remoteBrowseSelectCurrent");
  expect(props.onChoose).not.toHaveBeenCalled();
});
function openProjectPath() {
  const reads: Array<{ resolve(value: RemoteDirectoryListResult): void; reject(error: Error): void }> = [];
  const listDir = vi.fn((_path: string, _canonical: boolean) =>
    new Promise<RemoteDirectoryListResult>((resolve, reject) => reads.push({ resolve, reject })),
  );
  const maker = { fs: { listDir } } as unknown as MobileMakerTransport;
  const choose = vi.fn();
  let picker!: ReturnType<typeof useOrcaWorkerDirectoryPicker>;
  function ProjectPath() {
    picker = useOrcaWorkerDirectoryPicker({
      deviceId: "pc", scope: "project", formEpoch: 0, canonicalDirectory: true,
      maker, workingDir: "/project", setSheetOpen: vi.fn(), onChoose: choose,
    });
    return <OrcaWorkerDirectoryPicker picker={picker} deviceId="pc" directoryOnly />;
  }
  act(() => root.render(<ProjectPath />));
  const open = () => act(() => picker.openDirectoryPicker());
  open();
  const field = () => container.querySelector("input")!;
  return {
    choose, listDir, open,
    enter: (value: string) => fireEvent.change(field(), { target: { value } }),
    go: (finalText?: string) => fireEvent.keyDown(field(), {
      key: "Enter", ...(finalText !== undefined ? { target: { value: finalText } } : {}),
    }),
    value: () => field().value,
    done: (path: string) => act(async () => {
      reads.shift()!.resolve({ resolvedPath: path, parent: "/", entries: [] });
    }),
    fail: () => act(async () => { reads.shift()!.reject(new Error("no such directory")); }),
  };
}

it("lets Android confirm a typed alias resolving to the already displayed project folder", async () => {
  const form = openProjectPath();
  await form.done("/project");
  form.enter("/project/.");
  form.go();
  expect(form.listDir).toHaveBeenLastCalledWith("/project/.", true);
  await form.done("/project");
  click("remoteBrowseSelectCurrent");
  expect(form.choose).toHaveBeenCalledExactlyOnceWith("/project");
  expect(form.listDir).toHaveBeenCalledTimes(2);
});

it("does not replace a newer Android path while the initial project directory loads", async () => {
  const form = openProjectPath();
  form.enter("/project/报告");
  await form.done("/project");
  expect(form.value()).toBe("/project/报告");
  click("remoteBrowseSelectCurrent");
  expect(form.choose).not.toHaveBeenCalled();
  expect(form.listDir).toHaveBeenLastCalledWith("/project/报告", true);
  await form.done("/project/报告");
  click("remoteBrowseSelectCurrent");
  expect(form.choose).toHaveBeenCalledExactlyOnceWith("/project/报告");
});

it("uses the final Android Go event text when the IME commits another character", async () => {
  const form = openProjectPath();
  await form.done("/project");
  form.enter("/project/报");
  form.go("/project/报告");
  expect(form.listDir).toHaveBeenLastCalledWith("/project/报告", true);
  await form.done("/project/报告");
  click("remoteBrowseSelectCurrent");
  expect(form.choose).toHaveBeenCalledExactlyOnceWith("/project/报告");
});

it("reads the last Android edit when it arrives with the confirmation tap", async () => {
  const form = openProjectPath();
  await form.done("/project");
  act(() => {
    nativePath.change("/next");
    surface.props.footer.props.onPress();
  });
  expect(form.choose).not.toHaveBeenCalled();
  expect(form.listDir).toHaveBeenLastCalledWith("/next", true);
  await form.done("/next");
  click("remoteBrowseSelectCurrent");
  expect(form.choose).toHaveBeenCalledExactlyOnceWith("/next");
});

it("keeps an Android edit made after Go instead of choosing the previous result", async () => {
  const form = openProjectPath();
  await form.done("/project");
  form.enter("/first");
  form.go();
  form.enter("/second");
  await form.done("/first");
  click("remoteBrowseSelectCurrent");
  expect(form.choose).not.toHaveBeenCalled();
  expect(form.listDir).toHaveBeenLastCalledWith("/second", true);
  await form.done("/second");
  click("remoteBrowseSelectCurrent");
  expect(form.choose).toHaveBeenCalledExactlyOnceWith("/second");
});

it("keeps a failed Android path editable and lets explicit navigation or closing discard it", async () => {
  const form = openProjectPath();
  await form.done("/project");
  form.enter("/missing");
  form.go();
  await form.fail();
  expect(form.value()).toBe("/missing");
  click("remoteBrowseSelectCurrent");
  expect(form.choose).not.toHaveBeenCalled();
  form.enter("/fixed");
  form.go();
  await form.done("/fixed");
  expect(form.value()).toBe("/fixed");
  form.enter("/draft");
  click("remoteBrowseParentButton");
  await form.done("/");
  expect(form.value()).toBe("/");
  form.enter("/abandoned");
  act(() => surface.props.onClose());
  form.open();
  await form.done("/project");
  expect(form.value()).toBe("/project");
});

it("keeps workspace choices and blocks them while busy", () => {
  render({ page: "workspace" });
  click("workspaceDialogueOption");
  click("workspaceProjectOption");
  click("workspaceBrowseOption");
  expect(props.onDialogue).toHaveBeenCalledOnce();
  expect(props.onProject).toHaveBeenCalledWith("D:/project");
  expect(props.onBrowse).toHaveBeenCalledOnce();
  render({ busy: true });
  click("workspaceBrowseOption");
  expect(props.onBrowse).toHaveBeenCalledOnce();
});

it("selects an equivalent remote Windows path and sends the original workspace path", () => {
  render({ page: "workspace", workingDir: "d:\\PROJECT\\" });
  const row = container.querySelector('[data-testid="newSession.workspaceProjectOption"]')!;
  expect(row.getAttribute("aria-pressed")).toBe("true");
  click("workspaceProjectOption");
  expect(props.onProject).toHaveBeenCalledExactlyOnceWith("D:/project");
  render({ workspaceKind: "dialogue" });
  expect(row.getAttribute("aria-pressed")).toBe("false");
  render({ workspaceKind: "project", workingDir: "D:/different" });
  expect(row.getAttribute("aria-pressed")).toBe("false");
});

it.each([
  ["/repo", "/repo/.cindy-worktrees/branch"],
  ["D:/repo", "d:\\repo\\.cindy-worktrees\\branch"],
])("does not mark %s selected when the draft uses a worktree", (base, worktree) => {
  render({ page: "workspace", workingDir: worktree, workspaces: [{ title: "repo", workingDir: base }] });
  const row = container.querySelector('[data-testid="newSession.workspaceProjectOption"]')!;
  expect(row.getAttribute("aria-pressed")).toBe("false");
  expect(props.workingDir).toBe(worktree);
  click("workspaceProjectOption");
  expect(props.onProject).toHaveBeenCalledExactlyOnceWith(base);
  render({ workingDir: base });
  expect(row.getAttribute("aria-pressed")).toBe("true");
});

it("keeps a loaded folder selectable while displaying a move error", () => {
  render({ page: "directory", actionError: "Move failed" });
  expect(container.textContent).toContain("Move failed");
  click("remoteBrowseSelectCurrent");
  expect(props.onChoose).toHaveBeenCalledExactlyOnceWith("D:/project");
});

it("shows the current project but does not dispatch its disabled selection", () => {
  render({ page: "workspace", workspaces: [{ title: "Project", workingDir: "D:/project", disabled: true }] });
  const row = container.querySelector('[data-testid="newSession.workspaceProjectOption"]') as HTMLButtonElement;
  expect(row.getAttribute("aria-pressed")).toBe("true");
  expect(row.disabled).toBe(true);
  click("workspaceProjectOption");
  expect(props.onProject).not.toHaveBeenCalled();
});

it("disables selecting a missing workspace row while keeping its remove button active", () => {
  const onRemoveWorkspace = vi.fn();
  render({
    page: "workspace",
    onRemoveWorkspace,
    workspaces: [{ title: "Gone", workingDir: "D:/gone", exists: false, removable: true }],
  });
  const row = container.querySelector('[data-testid="newSession.workspaceProjectOption"]') as HTMLButtonElement;
  const removeBtn = container.querySelector('[data-testid="newSession.workspaceProjectRemove"]') as HTMLButtonElement;
  expect(row.disabled).toBe(true);
  click("workspaceProjectOption");
  expect(props.onProject).not.toHaveBeenCalled();
  expect(removeBtn.disabled).toBe(false);
  click("workspaceProjectRemove");
  expect(onRemoveWorkspace).toHaveBeenCalledExactlyOnceWith("D:/gone");
});

it.each([false, true])("separates directory reads from workspace loading (%s)", workspaceLoading => {
  render({ page: "workspace", loading: true, workspaceLoading });
  click("workspaceDialogueOption"); click("workspaceProjectOption"); click("workspaceBrowseOption");
  expect(props.onDialogue).toHaveBeenCalledTimes(workspaceLoading ? 0 : 1);
  expect(props.onProject).toHaveBeenCalledTimes(workspaceLoading ? 0 : 1);
  expect(props.onBrowse).toHaveBeenCalledTimes(workspaceLoading ? 0 : 1);
});

it("restores the surface after a busy drag-dismiss and retains the failure retry", () => {
  render({ page: "directory", busy: true });
  const mounts = surface.mounts;
  act(() => { modal.props.onBackdropPress(); modal.props.onRequestClose(); surface.props.onClose(); });
  expect(props.onClose).not.toHaveBeenCalled(); expect(props.onBack).not.toHaveBeenCalled();
  expect(surface.mounts).toBe(mounts + 1);
  render({ busy: false, actionError: "Move failed" });
  expect(container.textContent).toContain("Move failed");
  click("remoteBrowseSelectCurrent");
  expect(props.onChoose).toHaveBeenCalledExactlyOnceWith("D:/project");
  act(() => surface.props.onClose());
  expect(props.onClose).toHaveBeenCalledOnce();
});
