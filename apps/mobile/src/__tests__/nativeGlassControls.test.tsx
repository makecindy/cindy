vi.mock("../session/ProjectPickerIcon", () => ({ ProjectPickerIcon: () => null }));
// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { NativeChromeButton } from "../platform/chrome/NativeChromeButton.ios";
import { LoginNativeButton } from "../components/LoginNativeButton.ios";
import { ShareImageNativeButton } from "../session/ShareImageNativeButton.ios";
import { CompanionThreadPinButton } from "../session/CompanionThreadPinButton.ios";
import { useNativeGlassButtonStyle } from "../platform/chrome/nativeGlassButtonStyle.ios";
import { NewTaskSelectionSheet } from "../session/NewTaskSelectionSheet.ios";
import { ContextSheetFooterButton, ContextSheetInfoCard, ContextSheetRow } from "../session/ContextSheet.ios";
import { PermissionGuideView } from "../remote-desktop/PermissionGuideView.ios";
import { HomeDisplayMenu } from "../session/HomeDisplayMenu.ios";
import { NativePreviewHeader } from "../session/PreviewNativeChrome.ios";
import { buildHomeDisplayPullDownActions, homeDisplayActionPatch, type HomeDisplayMenuState } from "../session/homeChromeMenus";
import type { NewTaskSelectionSheetProps } from "../session/NewTaskSelectionSheet";

const state = vi.hoisted(() => ({ glass: true, mode: "light", toggleRenders: 0, rail: false }));
vi.mock("@/theme", () => ({
  navigationChrome: {
    target: 44,
    clear: {
      light: { foreground: "black", scrim: "light-scrim" },
      dark: { foreground: "white", scrim: "dark-scrim" },
    },
  },
  iconSize: { xs: 12, sm: 14, md: 16, lg: 18, action: 20 },
  iconStroke: { regular: 2 },
  radius: { pill: 9999 },
  typeScale: { body: 16 },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16 },
  textStyles: { caption: {} },
  useTheme: () => ({
    mode: state.mode,
    colors: {
      textPrimary: "primary",
      textSecondary: "secondary",
      textTertiary: "tertiary",
      errorText: "error-text",
      cta: state.mode === "dark" ? "white" : "black",
      ctaText: state.mode === "dark" ? "black" : "white",
      destructive: "danger",
      surfaceElevated: "surface",
    },
  }),
}));
vi.mock("@/session/useLiquidGlassAvailable", () => ({
  useLiquidGlassAvailable: () => state.glass,
}));
vi.mock("@/platform/chrome/useNativeMenuReminderImage", () => ({
  useNativeMenuReminderImage: () => '/cache/reminder.png',
}));
vi.mock("@/session/mobileHome", () => ({ canBrowseMobileHomeDevice: () => true }));
vi.mock("@/device-link/remoteResources", () => ({ serializeRemoteResourceTargets: vi.fn() }));
vi.mock("@/platform/chrome/NativePullDownMenu", () => ({
  NativePullDownMenu: ({ actions, onAction }: any) => actions.flatMap((section: any) =>
    (section.subactions ?? [section]).map((action: any) =>
      <button key={action.id} data-testid={`home.displayMenu.${action.id}`} onClick={() => onAction(action.id)}>{action.title}</button>)),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("expo-router", () => ({
  Stack: { Toolbar: Object.assign(() => null, { Menu: () => null, MenuAction: () => null }) },
}));
vi.mock("@/platform/chrome/SystemNavigationBack", () => ({
  SystemNavigationBack: () => null,
  useSystemNavigationBack: () => state.rail,
}));
vi.mock("@/session/ComposerSheet", () => ({
  ComposerSheet: ({ children, footer }: any) => <div>{children}{footer}</div>,
}));
vi.mock("@/session/ComposerNativeRow", () => ({
  ComposerNativeRow: ({ title, subtitle, selected, disabled, onPress, testID }: any) => (
    <button data-testid={testID} aria-pressed={selected} disabled={disabled} onClick={onPress}>
      {title}{subtitle}
    </button>
  ),
}));
vi.mock("@/session/ComposerNativeSection", () => ({
  ComposerNativeSection: ({ children }: any) => <div>{children}</div>,
}));
vi.mock("@/session/newSessionMessages", () => ({ newSessionText: (key: string) => key }));
vi.mock("@/components/AppText", () => ({ Text: ({ children }: any) => <span>{children}</span> }));
vi.mock("react-native", () => ({
  View: ({ children, style, pointerEvents, onTouchStart }: any) => (
    <div data-rn-style={JSON.stringify(style)} data-pointer-events={pointerEvents} onTouchStart={onTouchStart}>{children}</div>
  ),
  Image: () => null,
}));
vi.mock("lucide-react-native", () => {
  const Icon = () => null;
  return {
    CircleAlert: Icon,
    ListChecks: Icon,
    LogOut: Icon,
    Monitor: Icon,
    Search: Icon,
    Settings: Icon,
    UsersRound: Icon,
  };
});
vi.mock("@expo/ui", () => ({
  Host: ({ children, matchContents, style }: any) => (
    <div data-host-layout={JSON.stringify({ matchContents, style })}>{children}</div>
  ),
}));
vi.mock("@expo/ui/swift-ui", async () => {
  const { useRef } = await import("react");
  const Container = ({ children }: any) => <div>{children}</div>;
  return {
    HStack: ({ children, modifiers, testID }: any) => (
      <div
        data-testid={testID}
        data-hstack-style={JSON.stringify(modifiers)}
        onClick={() => {
          const tap = (modifiers ?? []).find((m: any) => m?.name === "onTapGesture");
          tap?.value?.();
        }}
      >
        {children}
      </div>
    ),
    VStack: ({ children, modifiers, testID }: any) => (
      <div data-testid={testID} data-vstack-style={JSON.stringify(modifiers)}>{children}</div>
    ),
    Spacer: () => null,
    RNHostView: Container,
    ContextMenu: Object.assign(Container, { Trigger: Container, Items: Container }),
    SwipeActions: Object.assign(Container, { Actions: Container }),
    TextField: Container,
    useNativeState: (initial: string) =>
      useRef({
        value: initial,
        get() {
          return this.value;
        },
        set(value: string) {
          this.value = value;
        },
      }).current,
    Text: ({ children, modifiers, testID }: any) => (
      <span data-testid={testID} data-text-style={JSON.stringify(modifiers)}>{children}</span>
    ),
    Picker: Container,
    Toggle: ({ children, isOn, onIsOnChange, testID, modifiers = [] }: any) => {
      state.toggleRenders += 1;
      return (
      <button data-testid={testID} aria-checked={isOn} data-button-style={JSON.stringify(modifiers)}
        disabled={modifiers.some((m: any) => m.name === "disabled" && m.value)}
        onClick={() => onIsOnChange(!isOn)}>{children}</button>
      );
    },
    Menu: ({ children, label, testID }: any) => <div data-testid={testID}>{label}{children}</div>,
    Section: Container,
    Divider: () => null,
    LabeledContent: Container,
    Image: ({ systemName, modifiers }: any) => (
      <span data-system-name={systemName} data-image-style={JSON.stringify(modifiers)} />
    ),
    Label: ({ title, modifiers }: any) => (
      <span data-label-style={JSON.stringify(modifiers)}>{title}</span>
    ),
    ProgressView: ({ modifiers }: any) => <span role="progressbar" data-progress-style={JSON.stringify(modifiers)} />,
    Button: ({ children, label, systemImage, onPress, testID, modifiers = [] }: any) => (
      <button
        data-testid={testID}
        data-system-image={systemImage}
        data-button-style={JSON.stringify(modifiers)}
        disabled={modifiers.some((m: any) => m.name === "disabled" && m.value)}
        onClick={onPress}
      >
        {children ?? label}
      </button>
    ),
  };
});
vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const names = [
    "background",
    "buttonBorderShape",
    "buttonStyle",
    "contentShape",
    "controlSize",
    "foregroundStyle",
    "frame",
    "glassEffect",
    "accessibilityElement",
    "accessibilityHidden",
    "accessibilityHint",
    "accessibilityLabel",
    "accessibilityAddTraits",
    "disabled",
    "font",
    "labelStyle",
    "layoutPriority",
    "lineLimit",
    "onLongPressGesture",
    "onTapGesture",
    "truncationMode",
    "tint",
    "pickerStyle",
    "tag",
    "listRowInsets",
    "fixedSize",
    "multilineTextAlignment",
    "padding",
    "menuStyle",
    "menuIndicator",
    "menuOrder",
    "menuActionDismissBehavior",
    "autocorrectionDisabled",
    "onSubmit",
    "submitLabel",
    "textFieldStyle",
    "textInputAutocapitalization",
    "scrollDismissesKeyboard",
  ];
  return {
    ...Object.fromEntries(
      names.map((name) => [name, (value: any) => ({ name, value })]),
    ),
    shapes: { circle: () => "circle", capsule: () => "capsule", roundedRectangle: () => "roundedRectangle", rectangle: () => "rectangle" },
  };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  state.glass = true;
  state.mode = "light";
  state.toggleRenders = 0;
  state.rail = false;
});
function mount(children: ReactNode) {
  const host = document.createElement("div");
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(children));
  return host;
}

it.each(["clip.mp4", "Antigravity-English-UI-Cindy-Animated-Product-Walkthrough.mp4"])(
  "bounds the noninteractive preview title between the actions and exposes the full name for %s",
  (name) => {
    const close = vi.fn();
    const fileInfo = vi.fn();
    const host = mount(<NativePreviewHeader
      name={name}
      onClose={close}
      closeLabel="Close"
      closeDisabled={false}
      closeTestID="preview.close"
      moreLabel="More"
      actions={[{ key: "fileInfo", label: "File info", onPress: fileInfo }]}
    />);
    const title = host.querySelector('[data-testid="preview.title"]')!;
    const closeButton = host.querySelector<HTMLButtonElement>('[data-testid="preview.close"]')!;
    const menu = host.querySelector('[data-testid="preview.more"]')!;
    const titleHost = title.closest("[data-host-layout]")!;
    const closeHost = closeButton.closest("[data-host-layout]")!;
    const menuHost = menu.closest("[data-host-layout]")!;
    const titleSlot = titleHost.parentElement!;
    const row = titleSlot.parentElement!;
    const hostLayout = (node: Element) => JSON.parse(node.getAttribute("data-host-layout")!);

    expect(closeHost.nextElementSibling).toBe(titleSlot);
    expect(titleSlot.nextElementSibling).toBe(menuHost.parentElement);
    expect(JSON.parse(row.getAttribute("data-rn-style")!)).toMatchObject({ flexDirection: "row", gap: 8 });
    expect(titleSlot.getAttribute("data-pointer-events")).toBe("none");
    expect(JSON.parse(titleSlot.getAttribute("data-rn-style")!)).toMatchObject({
      flex: 1, minWidth: 0, alignItems: "center",
    });
    expect(hostLayout(titleHost)).toEqual({ style: { width: "100%", maxWidth: 560, height: 44 } });
    expect(hostLayout(closeHost).style).toEqual({ width: 44, height: 44 });
    expect(hostLayout(menuHost).style).toEqual({ width: 44, height: 44 });
    expect(title.textContent).toBe(name);
    expect(JSON.parse(title.getAttribute("data-text-style")!)).toEqual(expect.arrayContaining([
      { name: "lineLimit", value: 1 },
      { name: "truncationMode", value: "tail" },
      { name: "accessibilityLabel", value: name },
    ]));
    act(() => closeButton.click());
    act(() => menu.querySelector("button")!.click());
    expect(close).toHaveBeenCalledOnce();
    expect(fileInfo).toHaveBeenCalledOnce();
  },
);

it("keeps the preview actions available when the title is omitted", () => {
  const close = vi.fn();
  const fileInfo = vi.fn();
  const host = mount(<NativePreviewHeader
    onClose={close}
    closeLabel="Close"
    closeDisabled={false}
    closeTestID="preview.close"
    moreLabel="More"
    actions={[{ key: "fileInfo", label: "File info", onPress: fileInfo }]}
  />);

  expect(host.querySelector('[data-testid="preview.title"]')).toBeNull();
  act(() => host.querySelector<HTMLButtonElement>('[data-testid="preview.close"]')!.click());
  act(() => host.querySelector<HTMLButtonElement>('[data-testid="preview.more"] button')!.click());
  expect(close).toHaveBeenCalledOnce();
  expect(fileInfo).toHaveBeenCalledOnce();
});

it("lets the whole preview menu circle open the menu, not just the ellipsis", () => {
  const host = mount(<NativePreviewHeader
    name="photo.png"
    onClose={vi.fn()}
    closeLabel="Close"
    closeDisabled={false}
    closeTestID="preview.close"
    moreLabel="More"
    actions={[{ key: "fileInfo", label: "File info", onPress: vi.fn() }]}
  />);
  const icon = host.querySelector('[data-testid="preview.more"] [data-system-name="ellipsis"]')!;
  expect(JSON.parse(icon.getAttribute("data-image-style")!)).toEqual([
    { name: "frame", value: { width: 44, height: 44 } },
    { name: "contentShape", value: "circle" },
  ]);
});

it("lets the whole home display circle open the menu, not just the icon", () => {
  const host = mount(<HomeDisplayMenu actions={[]} onAction={vi.fn()} accessibilityLabel="Display">
    <span data-testid="home.displayIcon" />
  </HomeDisplayMenu>);
  const label = host.querySelector('[data-testid="home.displaySettingsButton"] [data-testid="home.displayIcon"]')!.parentElement!;
  expect(JSON.parse(label.getAttribute("data-rn-style")!)).toEqual({
    width: 44, height: 44, alignItems: "center", justifyContent: "center",
  });
});

it("reports a touch on the preview menu but not on the other header controls", () => {
  const onMenuTouch = vi.fn();
  const host = mount(<NativePreviewHeader
    name="clip.mp4"
    onClose={vi.fn()}
    closeLabel="Close"
    closeDisabled={false}
    closeTestID="preview.close"
    moreLabel="More"
    onMenuTouch={onMenuTouch}
    actions={[{ key: "fileInfo", label: "File info", onPress: vi.fn() }]}
  />);
  const touch = (testID: string) => act(() => {
    host.querySelector(`[data-testid="${testID}"]`)!.dispatchEvent(new Event("touchstart", { bubbles: true }));
  });
  touch("preview.close");
  touch("preview.title");
  expect(onMenuTouch).not.toHaveBeenCalled();
  touch("preview.more");
  expect(onMenuTouch).toHaveBeenCalledOnce();
});

it("holds the preview controls while the side-rail toolbar menu is mounted, since it cannot report touches", () => {
  const onRailMenu = vi.fn();
  const onMenuTouch = vi.fn();
  const props = {
    name: "clip.mp4", onClose: vi.fn(), closeLabel: "Close", closeDisabled: false, closeTestID: "preview.close",
    moreLabel: "More", actions: [{ key: "fileInfo", label: "File info", onPress: vi.fn() }],
  };
  mount(<NativePreviewHeader {...props} standalone={false} onMenuTouch={onMenuTouch} onRailMenu={onRailMenu} />);
  expect(onRailMenu).not.toHaveBeenCalled();
  const root = roots.at(-1)!;
  state.rail = true;
  act(() => root.render(<NativePreviewHeader {...props} standalone={false} onMenuTouch={onMenuTouch} onRailMenu={onRailMenu} />));
  expect(onRailMenu.mock.calls).toEqual([[true]]);
  act(() => root.render(<NativePreviewHeader {...props} standalone={false} onMenuTouch={() => onMenuTouch()}
    onRailMenu={active => onRailMenu(active)} />));
  expect(onRailMenu.mock.calls).toEqual([[true]]);
  act(() => root.unmount());
  roots.splice(roots.indexOf(root), 1);
  expect(onRailMenu.mock.calls).toEqual([[true], [false]]);
  expect(onMenuTouch).not.toHaveBeenCalled();
});

it("keeps native choices idle on trigger updates and refreshes changed choices and callbacks", () => {
  const actions = [{ id: "status.active", title: "Active", state: "on" as const }];
  const onAction = vi.fn();
  const host = mount(<HomeDisplayMenu actions={actions} onAction={onAction} accessibilityLabel="Display">
    <span>More</span>
  </HomeDisplayMenu>);
  const root = roots.at(-1)!;
  const initialRenders = state.toggleRenders;
  act(() => root.render(<HomeDisplayMenu actions={actions} onAction={onAction} accessibilityLabel="Updated display">
    <span>Updated trigger</span>
  </HomeDisplayMenu>));
  expect(host.textContent).toContain("Updated trigger");
  expect(state.toggleRenders).toBe(initialRenders);

  const latestAction = vi.fn();
  act(() => root.render(<HomeDisplayMenu actions={actions} onAction={latestAction} accessibilityLabel="Display">
    <span>More</span>
  </HomeDisplayMenu>));
  act(() => (host.querySelector('[data-testid="home.displayMenu.status.active"]') as HTMLButtonElement).click());
  expect(latestAction).toHaveBeenCalledWith("status.active");
  expect(onAction).not.toHaveBeenCalled();

  act(() => root.render(<HomeDisplayMenu actions={[{ ...actions[0], state: "off" }]}
    onAction={latestAction} accessibilityLabel="Display"><span>More</span></HomeDisplayMenu>));
  const option = host.querySelector('[data-testid="home.displayMenu.status.active"]') as HTMLButtonElement;
  expect(option.getAttribute("aria-checked")).toBe("false");
  act(() => option.click());
  expect(latestAction).toHaveBeenCalledTimes(2);
  expect(onAction).not.toHaveBeenCalled();
});

it.each(["light", "dark"])("applies nested sidebar display choices in %s", (mode) => {
  state.mode = mode;
  const changed = vi.fn();
  function DisplayMenu() {
    const [settings, setSettings] = useState<HomeDisplayMenuState>({
      groupByProject: true, groupDialogue: false, sortBy: 'priority', projectOrder: 'activity',
      statusFilter: 'active', projectFilter: 'all', vendorFilter: 'all', lastActivityFilter: 'all',
      viewMode: 'text', taskInfoFields: [],
    });
    const actions = buildHomeDisplayPullDownActions({ state: settings,
      projects: [{ key: 'project-a', title: 'Project A', count: 1 }], dialogueCount: 0, t: key => key });
    return <HomeDisplayMenu actions={actions} accessibilityLabel="Display settings" onAction={id => {
      const patch = homeDisplayActionPatch(id, settings);
      changed(patch);
      if (patch) setSettings(current => ({ ...current, ...patch }));
    }}><span>More</span></HomeDisplayMenu>;
  }
  const host = mount(<DisplayMenu />);
  expect(host.querySelector('[data-testid="home.displaySettingsButton"]')).not.toBeNull();
  const option = (id: string) => host.querySelector(`[data-testid="home.displayMenu.${id}"]`) as HTMLButtonElement;
  expect(option('status.archived')).not.toBeNull();
  act(() => option('status.archived').click());
  expect(changed).toHaveBeenLastCalledWith({ statusFilter: 'archived' });
  expect(option('status.archived').getAttribute('aria-checked')).toBe('true');
  expect(option('status.active').getAttribute('aria-checked')).toBe('false');
  act(() => option('filter.project:project-a').click());
  expect(changed).toHaveBeenLastCalledWith({ projectFilter: ['project-a'] });
  expect(option('filter.project:project-a').getAttribute('aria-checked')).toBe('true');
  expect(JSON.parse(option('filter.project:project-a').getAttribute('data-button-style')!))
    .toContainEqual({ name: 'menuActionDismissBehavior', value: 'disabled' });
  act(() => option('filter.reset').click());
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ projectFilter: 'all' }));
  expect(option('filter.reset').disabled).toBe(true);
  act(() => option('filter.reset').click());
  expect(changed).toHaveBeenCalledTimes(3);
});

it.each(["light", "dark"])("keeps the context row label and hit area while toggling a sized trailing icon in %s", (mode) => {
  state.mode = mode;
  const onPress = vi.fn();
  function PlanRow() {
    const [selected, setSelected] = useState(false);
    return <ContextSheetRow
      icon={<span data-testid="plan-icon">icon</span>}
      label="Plan mode"
      onPress={() => { onPress(); setSelected((value) => !value); }}
      trailing={selected ? <span data-testid="plan-check">✓</span> : null}
      trailingSize={16}
    />;
  }
  const host = mount(<PlanRow />);
  const button = host.querySelector("button")!;
  expect(host.querySelector('[data-testid="plan-check"]')).toBeNull();
  act(() => button.click());
  expect(button.textContent).toContain("Plan mode");
  expect(host.querySelector('[data-testid="plan-icon"]')).not.toBeNull();
  const trailing = host.querySelector('[data-testid="plan-check"]')!.parentElement!;
  expect(JSON.parse(trailing.getAttribute("data-rn-style")!)).toMatchObject({ width: 16, height: 16 });
  expect(JSON.parse(host.querySelector("[data-hstack-style]")!.getAttribute("data-hstack-style")!))
    .toContainEqual({ name: "frame", value: expect.objectContaining({ minHeight: 44 }) });
  act(() => button.click());
  expect(button.textContent).toContain("Plan mode");
  expect(host.querySelector('[data-testid="plan-check"]')).toBeNull();
  expect(onPress).toHaveBeenCalledTimes(2);
});

it("lets custom trailing text keep its content size and preserves busy-row behavior", () => {
  const props = { icon: <span>icon</span>, label: "Model", onPress: vi.fn() };
  const host = mount(<ContextSheetRow {...props} trailing={<span data-testid="model-detail">A long model name</span>} />);
  const detail = host.querySelector('[data-testid="model-detail"]')!;
  expect(detail.textContent).toBe("A long model name");
  expect(detail.parentElement!.hasAttribute("data-rn-style")).toBe(false);
  const busyHost = mount(<ContextSheetRow {...props} busy trailing={<span>✓</span>} trailingSize={16} />);
  expect(busyHost.querySelector('[role="progressbar"]')).not.toBeNull();
  expect(busyHost.textContent).not.toContain("✓");
  expect(busyHost.querySelector("button")!.disabled).toBe(true);
});

it("isolates iOS ContextSheetRow trailingAction from row tap gestures and configures ContextSheetInfoCard truncation/a11y", () => {
  const onRowPress = vi.fn();
  const onRowLongPress = vi.fn();
  const onManagePress = vi.fn();
  const rowHost = mount(
    <ContextSheetRow
      detail="Windows Work PC · claude-sonnet-4-6"
      label="tester #win-e2e"
      onLongPress={onRowLongPress}
      onPress={onRowPress}
      testID="collab.worker.w-remote"
      trailingAction={{
        accessibilityLabel: "Manage tester #win-e2e",
        icon: <span>...</span>,
        iosSystemName: "ellipsis",
        onPress: onManagePress,
        testID: "collab.workerManage.w-remote",
      }}
      value="Error"
      valueTestID="collab.workerStatus.w-remote"
      valueTone="error"
    />,
  );
  const mainRow = rowHost.querySelector<HTMLDivElement>('[data-testid="collab.worker.w-remote"]')!;
  const manageBtn = rowHost.querySelector<HTMLButtonElement>('[data-testid="collab.workerManage.w-remote"]')!;
  expect(mainRow).not.toBeNull();
  expect(manageBtn).not.toBeNull();
  expect(mainRow.contains(manageBtn)).toBe(false);
  act(() => manageBtn.click());
  expect(onManagePress).toHaveBeenCalledTimes(1);
  expect(onRowPress).not.toHaveBeenCalled();
  act(() => mainRow.click());
  expect(onRowPress).toHaveBeenCalledTimes(1);
  const ellipsisImg = manageBtn.querySelector('[data-system-name="ellipsis"]')!;
  expect(JSON.parse(ellipsisImg.getAttribute("data-image-style")!)).toContainEqual({
    name: "frame",
    value: { width: 44, height: 44 },
  });
  const statusText = rowHost.querySelector('[data-testid="collab.workerStatus.w-remote"]')!;
  expect(JSON.parse(statusText.getAttribute("data-text-style")!)).toContainEqual({
    name: "foregroundStyle",
    value: "error-text",
  });

  const cardHost = mount(
    <ContextSheetInfoCard
      badge="Running"
      badgeTone="error"
      path={"D:\\projects\\cindy"}
      subtitle="claude-sonnet-4-6"
      testID="collab.workerInfoCard"
      title="Windows Work PC"
    />,
  );
  const folderImg = cardHost.querySelector('[data-system-name="folder"]')!;
  expect(JSON.parse(folderImg.getAttribute("data-image-style")!)).toContainEqual({
    name: "accessibilityHidden",
    value: true,
  });
  const texts = Array.from(cardHost.querySelectorAll("[data-text-style]"));
  const pathNode = texts.find((el) => el.textContent === "D:\\projects\\cindy")!;
  expect(JSON.parse(pathNode.getAttribute("data-text-style")!)).toContainEqual({
    name: "truncationMode",
    value: "middle",
  });
  const badgeNode = texts.find((el) => el.textContent === "Running")!;
  expect(JSON.parse(badgeNode.getAttribute("data-text-style")!)).toContainEqual({
    name: "layoutPriority",
    value: 1,
  });
});
it("prevents disabled glass actions", () => {
  const click = vi.fn();
  const host = mount(
    <NativeChromeButton
      label="disabled"
      testID="disabled"
      disabled
      onPress={click}
    />,
  );
  act(() =>
    (
      host.querySelector('[data-testid="disabled"]') as HTMLButtonElement
    ).click(),
  );
  expect(click).not.toHaveBeenCalled();
});
it("gives the topic pin its own name and changes it with the icon", () => {
  const press = vi.fn();
  const pin = (pinned: boolean, disabled = false) => (
    <CompanionThreadPinButton pinned={pinned} label={pinned ? "Unpin" : "Pin"} disabled={disabled} onPress={press} />
  );
  const host = mount(pin(false));
  const button = host.querySelector<HTMLButtonElement>('[data-testid="companion.thread.pin"]')!;
  const shown = () => [button.textContent, button.getAttribute("data-system-image")];
  expect(shown()).toEqual(["Pin", "pin"]);
  act(() => button.click());
  expect(press).toHaveBeenCalledOnce();
  act(() => roots.at(-1)!.render(pin(true)));
  expect(host.contains(button)).toBe(true);
  expect(shown()).toEqual(["Unpin", "pin.fill"]);
  act(() => roots.at(-1)!.render(pin(true, true)));
  act(() => button.click());
  expect(press).toHaveBeenCalledOnce();
});
it.each(["light", "dark"])(
  "pairs the share label with the CTA foreground and disables activation in %s",
  (mode) => {
    state.mode = mode;
    const click = vi.fn();
    const host = mount(
      <ShareImageNativeButton label="Share image" disabled onPress={click}>
        <button>fallback</button>
      </ShareImageNativeButton>,
    );
    expect(host.querySelectorAll("button")).toHaveLength(1);
    const label = host.querySelector("[data-label-style]")!;
    expect(label.textContent).toBe("Share image");
    expect(
      JSON.parse(label.getAttribute("data-label-style")!),
    ).not.toContainEqual(expect.objectContaining({ name: "font" }));
    expect(JSON.parse(label.getAttribute("data-label-style")!)).toContainEqual({
      name: "foregroundStyle",
      value: mode === "dark" ? "black" : "white",
    });
    act(() => host.querySelector("button")!.click());
    expect(click).not.toHaveBeenCalled();
  },
);
it.each(["light", "dark"])(
  "renders secondary share button with textPrimary foreground and custom testID in %s",
  (mode) => {
    state.mode = mode;
    const click = vi.fn();
    const host = mount(
      <ShareImageNativeButton
        label="Share text"
        disabled={false}
        onPress={click}
        testID="session.shareImage.shareMarkdown"
        variant="secondary"
      >
        <button>fallback</button>
      </ShareImageNativeButton>,
    );
    const button = host.querySelector('[data-testid="session.shareImage.shareMarkdown"]') as HTMLButtonElement;
    expect(button).not.toBeNull();
    const label = host.querySelector("[data-label-style]")!;
    expect(label.textContent).toBe("Share text");
    expect(JSON.parse(label.getAttribute("data-label-style")!)).toContainEqual({
      name: "foregroundStyle",
      value: "primary",
    });
    act(() => button.click());
    expect(click).toHaveBeenCalledTimes(1);
  },
);
it.each(["light", "dark"])(
  "keeps clear glass foreground/backing paired in %s",
  (mode) => {
    state.mode = mode;
    let modifiers: any[] = [];
    function Probe() {
      modifiers = useNativeGlassButtonStyle({ shape: "circle", clear: true });
      return null;
    }
    mount(<Probe />);
    expect(modifiers).toContainEqual({
      name: "foregroundStyle",
      value: mode === "light" ? "black" : "white",
    });
    expect(modifiers).toContainEqual({
      name: "background",
      value: `${mode}-scrim`,
    });
    expect(modifiers).toContainEqual({
      name: "frame",
      value: { width: 44, height: 44 },
    });
  },
);
it("keeps unsupported-glass controls native with bordered prominent styling", () => {
  state.glass = false;
  let modifiers: any[] = [];
  function Probe() {
    modifiers = useNativeGlassButtonStyle({ prominent: true });
    return null;
  }
  mount(<Probe />);
  expect(modifiers).toContainEqual({
    name: "buttonStyle",
    value: "borderedProminent",
  });
  expect(modifiers.some((m) => m.name === "glassEffect")).toBe(false);
});

it.each(["light", "dark"])(
  "blocks repeated login submissions while busy, then re-enables in %s",
  (mode) => {
    state.mode = mode;
    const click = vi.fn();
    const host = document.createElement("div");
    const root = createRoot(host);
    roots.push(root);
    const render = (busy: boolean) =>
      root.render(
        <LoginNativeButton
          label="Verify"
          onPress={click}
          busy={busy}
          width={540}
          height={80}
          fontSize={24}
          variant="primary"
        />,
      );
    act(() => render(true));
    expect(host.querySelector('[role="progressbar"]')).not.toBeNull();
    act(() => host.querySelector("button")!.click());
    expect(click).not.toHaveBeenCalled();
    act(() => render(false));
    expect(host.querySelector('[role="progressbar"]')).toBeNull();
    act(() => host.querySelector("button")!.click());
    expect(click).toHaveBeenCalledTimes(1);
  },
);

it("keeps provider artwork inside a native button and prevents disabled activation", () => {
  const click = vi.fn();
  const host = mount(
    <LoginNativeButton
      label="Provider"
      disabled
      onPress={click}
      width={80}
      height={80}
      fontSize={24}
      variant="circle"
    >
      <span data-brand="original" />
    </LoginNativeButton>,
  );
  expect(host.querySelectorAll("button")).toHaveLength(1);
  expect(host.querySelector('button [data-brand="original"]')).not.toBeNull();
  expect(JSON.parse(host.querySelector("button")!.getAttribute("data-button-style")!)
    .filter((modifier: any) => modifier.name === "foregroundStyle"))
    .toEqual([{ name: "foregroundStyle", value: "secondary" }]);
  act(() => host.querySelector("button")!.click());
  expect(click).not.toHaveBeenCalled();
});

it.each(["light", "dark"])("pairs prominent fill and foreground across native styles in %s", (mode) => {
  state.mode = mode;
  const foreground = mode === "dark" ? "black" : "white";
  const fill = mode === "dark" ? "white" : "black";
  for (const glass of [true, false]) {
    state.glass = glass;
    for (const options of [{}, { shape: "circle" as const }, { dimensions: { height: 44 } }]) {
      let modifiers: any[] = [];
      function Probe() {
        modifiers = useNativeGlassButtonStyle({ ...options, prominent: true });
        return null;
      }
      mount(<Probe />);
      if ("shape" in options || "dimensions" in options) {
        expect(modifiers.some((m) => m.name === "foregroundStyle")).toBe(false);
        expect(modifiers).toContainEqual(glass
          ? { name: "glassEffect", value: expect.objectContaining({ glass: expect.objectContaining({ tint: fill }) }) }
          : { name: "background", value: fill });
      } else {
        expect(modifiers).toContainEqual({ name: "foregroundStyle", value: foreground });
        expect(modifiers).toContainEqual({ name: "tint", value: fill });
      }
    }
  }
});

function directoryProps(overrides: Partial<NewTaskSelectionSheetProps> = {}): NewTaskSelectionSheetProps {
  return {
    page: "directory", busy: false, loading: false, error: null,
    devices: [], selectedDeviceId: "", workspaces: [], workspaceKind: "project", workingDir: "/project",
    path: "/project", parent: "/", drives: [], entries: [], showHidden: false,
    onClose: vi.fn(), onBack: vi.fn(), onDevice: vi.fn(), onDialogue: vi.fn(),
    onProject: vi.fn(), onBrowse: vi.fn(), onEnter: vi.fn(), onChoose: vi.fn(), onShowHidden: vi.fn(),
    ...overrides,
  };
}

it.each(["light", "dark"])("selects equivalent remote Windows workspaces without rewriting their paths in %s", (mode) => {
  state.mode = mode;
  const props = directoryProps({
    page: "workspace", workingDir: "d:/PROJECTS/cindy/",
    workspaces: [{ title: "cindy", workingDir: "D:\\projects\\cindy" }],
  });
  const host = mount(<NewTaskSelectionSheet {...props} />);
  const row = host.querySelector('[data-testid="newSession.workspaceProjectOption"]') as HTMLButtonElement;
  expect(row.getAttribute("aria-pressed")).toBe("true");
  expect(row.textContent).toContain("D:\\projects\\cindy");
  act(() => row.click());
  expect(props.onProject).toHaveBeenCalledExactlyOnceWith("D:\\projects\\cindy");
  const dialogueHost = mount(<NewTaskSelectionSheet {...props} workspaceKind="dialogue" />);
  expect(dialogueHost.querySelector('[data-testid="newSession.workspaceProjectOption"]')!.getAttribute("aria-pressed"))
    .toBe("false");
});

it.each([
  ["/repo", "/repo/.cindy-worktrees/branch"],
  ["D:/repo", "d:\\repo\\.cindy-worktrees\\branch"],
])("does not mark %s selected for a remembered worktree directory", (base, worktree) => {
  const props = directoryProps({
    page: "workspace", workingDir: worktree, workspaces: [{ title: "repo", workingDir: base }],
  });
  const host = mount(<NewTaskSelectionSheet {...props} />);
  const row = host.querySelector('[data-testid="newSession.workspaceProjectOption"]') as HTMLButtonElement;
  expect(row.getAttribute("aria-pressed")).toBe("false");
  expect(props.workingDir).toBe(worktree);
  act(() => row.click());
  expect(props.onProject).toHaveBeenCalledExactlyOnceWith(base);
});

it.each(["light", "dark"])("gives the current-folder label a contrasting color and keeps selection working in %s", (mode) => {
  state.mode = mode;
  const props = directoryProps();
  const host = mount(<NewTaskSelectionSheet {...props} />);
  const button = host.querySelector('[data-testid="newSession.remoteBrowseSelectCurrent"]')!;
  expect(JSON.parse(button.querySelector("[data-text-style]")!.getAttribute("data-text-style")!))
    .toContainEqual({ name: "foregroundStyle", value: mode === "dark" ? "black" : "white" });
  act(() => (button as HTMLButtonElement).click());
  expect(props.onChoose).toHaveBeenCalledExactlyOnceWith("/project");
});

it.each([{ busy: true }, { loading: true }, { error: "Unavailable" }, { path: "" }])("keeps unavailable folders unselectable: %j", (overrides) => {
  const props = directoryProps(overrides);
  const host = mount(<NewTaskSelectionSheet {...props} />);
  const button = host.querySelector('[data-testid="newSession.remoteBrowseSelectCurrent"]') as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  act(() => button.click());
  expect(props.onChoose).not.toHaveBeenCalled();
});

it.each(["light", "dark"])("keeps footer text and loading indicator legible in %s", (mode) => {
  state.mode = mode;
  const foreground = mode === "dark" ? "black" : "white";
  const host = mount(<ContextSheetFooterButton label="Confirm" onPress={vi.fn()} />);
  expect(JSON.parse(host.querySelector("[data-text-style]")!.getAttribute("data-text-style")!))
    .toContainEqual({ name: "foregroundStyle", value: foreground });
  const busyHost = mount(<ContextSheetFooterButton label="Confirm" busy onPress={vi.fn()} />);
  expect(busyHost.textContent).not.toContain("Confirm");
  expect(JSON.parse(busyHost.querySelector('[role="progressbar"]')!.getAttribute("data-progress-style")!))
    .toContainEqual({ name: "tint", value: foreground });
  expect(busyHost.querySelector("button")!.disabled).toBe(true);
});

it.each(["light", "dark"])("pairs permission-guide primary labels without changing the secondary label in %s", (mode) => {
  state.mode = mode;
  for (const guideLabel of ["Open settings", undefined]) {
    const host = mount(<PermissionGuideView title="Permissions" intro="Enable access" rows={[]}
      guideLabel={guideLabel} pending={false} onGuide={vi.fn()} reconnectLabel="Reconnect" onReconnect={vi.fn()} />);
    const buttons = [...host.querySelectorAll("button")];
    buttons.forEach((button, index) => {
      const primary = !guideLabel || index === 0;
      expect(JSON.parse(button.querySelector("[data-text-style]")!.getAttribute("data-text-style")!))
        .toContainEqual({ name: "foregroundStyle", value: primary ? (mode === "dark" ? "black" : "white") : "primary" });
    });
  }
});

it("allows an explicit folder retry while displaying a move error", () => {
  const props = directoryProps({ actionError: "Move failed" });
  const host = mount(<NewTaskSelectionSheet {...props} />);
  expect(host.textContent).toContain("Move failed");
  act(() => (host.querySelector('[data-testid="newSession.remoteBrowseSelectCurrent"]') as HTMLButtonElement).click());
  expect(props.onChoose).toHaveBeenCalledExactlyOnceWith("/project");
});

it("does not dispatch the disabled current project membership", () => {
  const props = directoryProps({ page: "workspace", workspaces: [{ title: "Project", workingDir: "/project", disabled: true }] });
  const host = mount(<NewTaskSelectionSheet {...props} />);
  const row = host.querySelector('[data-testid="newSession.workspaceProjectOption"]') as HTMLButtonElement;
  expect(row.getAttribute("aria-pressed")).toBe("true");
  expect(row.disabled).toBe(true);
  act(() => row.click());
  expect(props.onProject).not.toHaveBeenCalled();
});

it("disables selecting a missing workspace row on iOS while keeping its remove button active", () => {
  const onRemoveWorkspace = vi.fn();
  const props = directoryProps({
    page: "workspace",
    onRemoveWorkspace,
    workspaces: [{ title: "Gone", workingDir: "/gone", exists: false, removable: true }],
  });
  const host = mount(<NewTaskSelectionSheet {...props} />);
  const row = host.querySelector('[data-testid="newSession.workspaceProjectOption"]') as HTMLButtonElement;
  const removeBtn = host.querySelector('[data-testid="newSession.workspaceProjectRemove"]') as HTMLButtonElement;
  expect(row.disabled).toBe(true);
  act(() => row.click());
  expect(props.onProject).not.toHaveBeenCalled();
  expect(removeBtn.disabled).toBe(false);
  act(() => removeBtn.click());
  expect(onRemoveWorkspace).toHaveBeenCalledExactlyOnceWith("/gone");
});

it.each([false, true])("gates workspace selection only for its own loading (%s)", workspaceLoading => {
  const props = directoryProps({ page: "workspace", loading: true, workspaceLoading,
    workspaces: [{ title: "Project", workingDir: "/project" }] });
  const host = mount(<NewTaskSelectionSheet {...props} />);
  for (const name of ["Dialogue", "Project", "Browse"]) {
    act(() => (host.querySelector(`[data-testid="newSession.workspace${name}Option"]`) as HTMLButtonElement).click());
  }
  expect(props.onDialogue).toHaveBeenCalledTimes(workspaceLoading ? 0 : 1);
  expect(props.onProject).toHaveBeenCalledTimes(workspaceLoading ? 0 : 1);
  expect(props.onBrowse).toHaveBeenCalledTimes(workspaceLoading ? 0 : 1);
});
