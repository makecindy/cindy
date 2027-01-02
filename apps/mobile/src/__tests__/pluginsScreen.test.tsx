// @vitest-environment jsdom
import { fixture, row, root, element, openDetail, transportSend, type MarketWireRequest, marketWire, marketItem, demoConsent, approveOnPhone, marketPage, settle, openMarket, shownMarket, hostError, demoGhost, attributed, managementSnapshot, managedScreen, realManagementHost, reviewConsents } from "./pluginsScreenHarness";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PluginUiEnablePrompt } from "@/plugins/PluginUiEnablePrompt";
import { sharedTaskHostPeer, providerShareHostPeer } from "@cindy/device-link";
import PluginsScreen from "@/plugins/PluginsScreen";
import { groupPluginMarketId, readPublicGroupPlugin } from "@/plugins/groupPluginShare";
import { pluginConsentPresentation } from "@/plugins/pluginConsentPresentation";
import { usePluginManagement, __retainedForTests } from "@/plugins/usePluginManagement";
import { __testing as slotTesting, pluginManagementSlotFor } from "@/plugins/pluginManagementSlot";
import { createPluginPromptReads } from "@/plugins/pluginPromptReads";
import { CONTRACT_SAMPLES, HOST_INSTALL_SITUATIONS, hostInstallFacts, secondShapes, type HostInstallSituation } from "./hostPluginInstallFacts";
const provenDemo = () => __retainedForTests.conclusions().some((conclusion) => (conclusion.result === "succeeded" || conclusion.result === "installed")
  && conclusion.readback === "verified");
async function topNotice() {
  fixture.props.delete("plugins.slotHolder");
  await act(async () => root.render(createElement(PluginsScreen)));
  return fixture.props.get("plugins.slotHolder") as { title: string; onPress: () => void } | undefined;
}
const sheetControl = (id: string) => element.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
const segmentNow = () => fixture.props.get("segment")?.value ?? fixture.props.get("directory")?.segment;
async function goToInstalledFromResult() {
  const notice = await topNotice();
  expect(notice, "the result is listed at the top").toBeDefined();
  await act(async () => notice!.onPress());
  await settle(6);
  expect(sheetControl("plugins.checks.showInstalled"), "its line offers Go to Installed").not.toBeNull();
  const detailReads = fixture.read.mock.calls.length;
  await act(async () => sheetControl("plugins.checks.showInstalled")!.click());
  await settle(14);
  expect({ segment: segmentNow(), sheet: sheetControl("plugins.checks.close"), detailReads: fixture.read.mock.calls.length - detailReads })
    .toEqual({ segment: "installed", sheet: null, detailReads: 0 });
}
async function backToMarket() {
  await act(async () => (fixture.props.get("segment")?.onChange ?? fixture.props.get("directory").onSegmentChange)("market"));
  await settle(14);
}

it("reads selected plugin details when its computer comes online", async () => {
  fixture.online = false;
  fixture.blocks = [
    {
      id: "capabilities",
      primitive: "plugin-capabilities",
      data: { tools: [{ name: "restored_tool" }] },
    },
  ];
  await openDetail();
  expect(fixture.read).not.toHaveBeenCalled();
  expect(fixture.props.get("detail").model.status).toBe("offline");
  fixture.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(1);
  expect(fixture.props.get("detail").model.tools).toEqual([
    { name: "restored_tool", description: "" },
  ]);
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(1);
});
it("uses UIKit search to filter and clear without replaying JS text into native input", async () => {
  await act(async () => root.render(createElement(PluginsScreen)));
  const search = fixture.props.get("stack").headerSearchBarOptions;
  expect(search).toMatchObject({
    placement: "integrated",
    allowToolbarIntegration: true,
    hideWhenScrolling: false,
  });
  const setText = vi.fn();
  search.ref.current = { setText };
  expect(setText).toHaveBeenCalledWith("");
  setText.mockClear();
  await act(async () =>
    search.onChangeText({ nativeEvent: { text: "No match" } }),
  );
  expect(fixture.props.get("directory").items).toEqual([]);
  expect(setText).not.toHaveBeenCalled();
  await act(async () => search.onChangeText({ nativeEvent: { text: "Demo" } }));
  expect(fixture.props.get("directory").items).toHaveLength(1);
  await act(async () => fixture.props.get("directory").onDetail(row()));
  expect(fixture.props.get("stack").headerSearchBarOptions).toBeUndefined();
  search.ref.current = null;
  act(() => fixture.props.get("header").onBack());
  const restored = fixture.props.get("stack").headerSearchBarOptions;
  restored.ref.current = { setText };
  expect(setText).toHaveBeenLastCalledWith("Demo");
  await act(async () => restored.onCancelButtonPress());
  expect(fixture.props.get("directory").query).toBe("");
});
it("keeps details open and reflects confirmed off/on host states", async () => {
  await openDetail();
  expect(fixture.props.get("detail").enabled).toBe(true);
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.invoke).toHaveBeenLastCalledWith(
    expect.anything(),
    "mac",
    "demo",
    "disable",
  );
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: false,
    busy: false,
  });
  await act(async () => fixture.props.get("detail").onEnabledChange(true));
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: true,
    busy: false,
  });
  expect(fixture.refresh).toHaveBeenCalledTimes(2);
});
it("refreshes existing details after its computer reconnects", async () => {
  await openDetail();
  fixture.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("detail").model.status).toBe("offline");
  fixture.enabled = false;
  fixture.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: false,
    model: { status: "disabled", canUseTasks: false },
  });
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.invoke).not.toHaveBeenCalled();
});
it("retries failed details on reconnect without replaying writes", async () => {
  fixture.read.mockRejectedValueOnce(new Error("disconnected"));
  await openDetail();
  expect(fixture.props.get("detail").model.status).toBe("loadFailed");
  fixture.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  fixture.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.props.get("detail").model.canUseTasks).toBe(true);
  expect(fixture.invoke).not.toHaveBeenCalled();
});
it("ignores a pre-disconnect read that settles after the reconnect read", async () => {
  let finishOldRead!: (resource: any) => void;
  const stale = row().item;
  fixture.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishOldRead = resolve;
      }),
  );
  await openDetail();
  expect(fixture.props.get("detail").busy).toBe(true);
  fixture.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  fixture.enabled = false;
  fixture.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.props.get("detail").enabled).toBe(false);
  await act(async () => finishOldRead(stale));
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: false,
    busy: false,
    model: { status: "disabled" },
  });
});
it("marks details unconfirmed when a successful state change cannot be read back", async () => {
  await openDetail();
  fixture.read.mockRejectedValueOnce(new Error("read unavailable"));
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.enabled).toBe(false);
  expect(fixture.props.get("detail")).toMatchObject({
    busy: false,
    model: {
      status: "loadFailed",
      statusAction: "retry",
      canUseTasks: false,
      canToggle: false,
    },
  });
  expect(fixture.alert).not.toHaveBeenCalled();
  await act(async () => fixture.props.get("detail").onNewTask());
  await act(async () => fixture.props.get("detail").onChooseTask());
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.push).not.toHaveBeenCalled();
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
  await act(async () => fixture.props.get("detail").onResolveStatus());
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: false,
    model: { status: "disabled" },
  });
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
});
it.each(["reconnect", "return"])(
  "confirms a pending state change after %s without an overlapping automatic read",
  async (event) => {
    await openDetail();
    let finishWrite!: () => void;
    fixture.invoke.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = () => {
            fixture.enabled = false;
            resolve();
          };
        }),
    );
    act(() => fixture.props.get("detail").onEnabledChange(false));
    if (event === "reconnect") fixture.online = false;
    else fixture.focused = false;
    await act(async () => root.render(createElement(PluginsScreen)));
    fixture.online = true;
    fixture.focused = true;
    await act(async () => root.render(createElement(PluginsScreen)));
    expect(fixture.read).toHaveBeenCalledTimes(1);
    await act(async () => finishWrite());
    expect(fixture.read).toHaveBeenCalledTimes(2);
    expect(fixture.invoke).toHaveBeenCalledTimes(1);
    expect(fixture.props.get("detail")).toMatchObject({
      enabled: false,
      busy: false,
      model: { status: "disabled", canUseTasks: false },
    });
    await act(async () => root.render(createElement(PluginsScreen)));
    expect(fixture.read).toHaveBeenCalledTimes(2);
  },
);
it.each(["reconnect", "return"])(
  "confirms Host state when the write reply fails after %s",
  async (event) => {
    await openDetail();
    let failReply!: () => void;
    fixture.invoke.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          failReply = () => {
            fixture.enabled = false;
            reject(new Error("reply timed out after Host applied the action"));
          };
        }),
    );
    act(() => fixture.props.get("detail").onEnabledChange(false));
    if (event === "reconnect") fixture.online = false;
    else fixture.focused = false;
    await act(async () => root.render(createElement(PluginsScreen)));
    fixture.online = true;
    fixture.focused = true;
    await act(async () => root.render(createElement(PluginsScreen)));
    expect(fixture.read).toHaveBeenCalledTimes(1);
    await act(async () => failReply());
    expect(fixture.read).toHaveBeenCalledTimes(2);
    expect(fixture.props.get("detail")).toMatchObject({
      enabled: false,
      busy: false,
      model: { status: "disabled", canUseTasks: false },
    });
    expect(fixture.invoke).toHaveBeenCalledTimes(1);
    expect(fixture.alert).toHaveBeenCalledWith("plugins.notice.title.managementFailed", "plugins.actionFailed", [{ text: "plugins.gotIt", onPress: expect.any(Function) }]);
  },
);
it("offers only a read retry when both the write reply and confirmation read fail", async () => {
  await openDetail();
  fixture.invoke.mockImplementationOnce(async () => {
    fixture.enabled = false;
    throw new Error("reply timed out");
  });
  fixture.read.mockRejectedValueOnce(new Error("read unavailable"));
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.props.get("detail").model).toMatchObject({
    status: "loadFailed",
    statusAction: "retry",
    canUseTasks: false,
    canToggle: false,
  });
  await act(async () => fixture.props.get("detail").onResolveStatus());
  expect(fixture.props.get("detail").enabled).toBe(false);
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
});
it("locks duplicate taps, and a rejected write keeps the previous state without replay", async () => {
  await openDetail();
  let reject!: (error: Error) => void;
  fixture.invoke.mockImplementation(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  act(() => {
    fixture.props.get("detail").onEnabledChange(false);
    fixture.props.get("detail").onEnabledChange(false);
  });
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
  expect(fixture.props.get("detail").busy).toBe(true);
  await act(async () => reject(new Error("offline")));
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: true,
    busy: false,
  });
  expect(fixture.alert).toHaveBeenCalledWith("plugins.notice.title.managementFailed", "plugins.actionFailed", [{ text: "plugins.gotIt", onPress: expect.any(Function) }]);
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
});
it("does not change a plugin when its computer is offline", async () => {
  fixture.online = false;
  await openDetail();
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.invoke).not.toHaveBeenCalled();
  expect(fixture.read).not.toHaveBeenCalled();
});
it("opens cached details for an offline row without sending a read or an action", async () => {
  fixture.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  await act(async () => fixture.props.get("directory").onOpen(row()));
  const detail = fixture.props.get("detail");
  expect(detail.model).toMatchObject({
    status: "offline",
    statusAction: "connect",
    canUseTasks: false,
    canToggle: false,
  });
  expect(detail.busy).toBe(false);
  expect(fixture.read).not.toHaveBeenCalled();
  expect(fixture.invoke).not.toHaveBeenCalled();
  expect(fixture.alert).not.toHaveBeenCalled();
});
it("waits for the initial detail read before allowing a state change", async () => {
  let resolve!: (resource: any) => void;
  fixture.read.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await openDetail();
  expect(fixture.props.get("detail").busy).toBe(true);
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.invoke).not.toHaveBeenCalled();
  await act(async () => resolve({ ...row().item, blocks: fixture.blocks }));
  expect(fixture.props.get("detail").busy).toBe(false);
});
it("does not reopen details after the user has returned to the list", async () => {
  await openDetail();
  let resolve!: () => void;
  fixture.invoke.mockImplementation(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  act(() => fixture.props.get("detail").onEnabledChange(false));
  act(() => fixture.props.get("header").onBack());
  fixture.props.delete("detail");
  await act(async () => resolve());
  expect(fixture.props.has("detail")).toBe(false);
});
it("keeps the same confirmed switch behavior on Android", async () => {
  fixture.platform = "android";
  fixture.platform = "ios";
  await openDetail();
  fixture.platform = "android";
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: false,
    busy: false,
  });
});
it("lists every computer in an Android sheet that Back and the backdrop close without choosing", async () => {
  fixture.platform = "android";
  fixture.extraDevices = ["Mac Studio", "Windows PC"].map((name, i) => ({
    deviceId: `pc${i}`, name, platform: "win32", remoteControlEnabled: true,
  }));
  await act(async () => root.render(createElement(PluginsScreen)));
  const buttons = () => [...element.querySelectorAll("button")];
  const control = () => buttons().find((b) => !b.dataset.testid
    && ["plugins.allComputers", "Windows PC"].includes(b.textContent ?? ""))!;
  const options = () => buttons().filter((b) => b.dataset.testid?.startsWith("plugins.computer."))
    .map((b) => [b.textContent, b.getAttribute("aria-pressed")]);
  for (const close of ["onRequestClose", "onBackdropPress"]) {
    await act(async () => control().click());
    expect(options()).toEqual([["plugins.allComputers", "true"], ["Mac", "false"],
      ["Mac Studio", "false"], ["Windows PC", "false"]]);
    await act(async () => fixture.props.get("sheet:plugins.computerPicker")[close]());
    expect(options()).toEqual([]);
    expect(element.textContent).toContain("Demo");
  }
  await act(async () => control().click());
  await act(async () => element.querySelector<HTMLButtonElement>('[data-testid="plugins.computer.pc1"]')!.click());
  expect(options()).toEqual([]);
  expect(control().textContent).toBe("Windows PC");
  expect(element.textContent).not.toContain("Demo");
  expect(fixture.alert).not.toHaveBeenCalled();
});
it("keeps plugin task preferences on PC instead of mounting a mobile form", async () => {
  fixture.blocks = [{ id: "capabilities", data: { tasks: true } }];
  await openDetail();
  expect(fixture.props.get("detail").children).toBeUndefined();
  expect(fixture.props.get("detail").settingsOpen).toBe(false);
  expect(fixture.props.get("detail").row.item.ref.id).toBe("demo");
});
it("guards both task callbacks offline and disabled, including stale native callbacks", async () => {
  fixture.online = false;
  await openDetail();
  act(() => fixture.props.get("detail").onNewTask());
  act(() => fixture.props.get("detail").onChooseTask());
  expect(fixture.push).not.toHaveBeenCalled();
  expect(fixture.props.get("detail").model.canUseTasks).toBe(false);
  fixture.online = true;
  fixture.enabled = false;
  await act(async () => fixture.props.get("directory").onDetail(row()));
  act(() => fixture.props.get("detail").onNewTask());
  expect(fixture.push).not.toHaveBeenCalled();
  await act(async () => fixture.props.get("detail").onResolveStatus());
  expect(fixture.props.get("detail").model.canUseTasks).toBe(true);
});
it("shows a recoverable detail read failure and retries reads without issuing writes", async () => {
  fixture.read.mockRejectedValueOnce(new Error("disconnected"));
  await openDetail();
  expect(fixture.props.get("detail").model).toMatchObject({
    status: "loadFailed",
    statusAction: "retry",
  });
  await act(async () => fixture.props.get("detail").onResolveStatus());
  expect(fixture.props.get("detail").model.canUseTasks).toBe(true);
  expect(fixture.invoke).not.toHaveBeenCalled();
});

it("records a task usage entry but never a details-only visit", async () => {
  await openDetail();
  expect(fixture.setStored).not.toHaveBeenCalled();
  await act(async () => fixture.props.get("detail").onNewTask());
  expect(fixture.setStored).toHaveBeenCalledWith(
    "cindy.pluginRecent.v1.demo",
    JSON.stringify(["mac:plugin"]),
  );
});
it("really moves a used plugin above an earlier row and restores that order on remount", async () => {
  fixture.extraRows = [
    {
      ...row(),
      key: "mac:earlier",
      item: {
        ...row().item,
        ref: { ...row().item.ref, id: "earlier" },
        display: { title: "Earlier" },
      },
    },
  ];
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("directory").items.map((i: any) => i.key)).toEqual([
    "mac:earlier",
    "mac:plugin",
  ]);
  await act(async () => fixture.props.get("directory").onDetail(row()));
  act(() => fixture.props.get("header").onBack());
  expect(fixture.props.get("directory").items[0].key).toBe("mac:earlier");
  await act(async () => fixture.props.get("directory").onDetail(row()));
  await act(async () => fixture.props.get("detail").onNewTask());
  act(() => fixture.props.get("header").onBack());
  expect(fixture.props.get("directory").items.map((i: any) => i.key)).toEqual([
    "mac:plugin",
    "mac:earlier",
  ]);
  act(() => root.render(null));
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("directory").items[0].key).toBe("mac:plugin");
});

it("shows a failed computer lookup as an error, suppressing misleading sort notices", async () => {
  fixture.devicesFailed = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("directory")).toMatchObject({
    targets: [],
    error: true,
    loading: false,
  });
});
it("shows the selected computer's empty plugin list despite another computer's unsupported channel", async () => {
  fixture.extraDevices = [
    { deviceId: "cloud", name: "Cloud", platform: "linux", remoteControlEnabled: true },
    { deviceId: "old", name: "Old", platform: "linux", remoteControlEnabled: true },
  ];
  fixture.listHasRows = false;
  fixture.listError = "[CHANNEL_NOT_ALLOWED] channel 'maker:remote-resources:list' not allowed remotely";
  fixture.listFailedDeviceIds = ["old"];
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("directory")).toMatchObject({ error: true, errorMessage: "plugins.partialListUnavailable" });
  await act(async () => fixture.props.get("directory").onDeviceChange("cloud"));
  expect(fixture.props.get("directory")).toMatchObject({ deviceId: "cloud", items: [], error: false });
  await act(async () => fixture.props.get("directory").onDeviceChange("old"));
  expect(fixture.props.get("directory")).toMatchObject({
    error: true, errorMessage: "plugins.updateComputer: Old", retryable: false,
  });
  fixture.platform = "android";
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).toContain("plugins.updateComputer: Old");
  expect(element.textContent).not.toContain("plugins.detail.action.retry");
});
it("keeps the shared no-host message as an empty state when the computer lookup succeeds", async () => {
  fixture.devicesAbsent = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("directory")).toMatchObject({
    targets: [],
    items: [],
    error: false,
    loading: false,
  });
});

it("lets only the first of two Connect computer taps reach the router from the directory action", async () => {
  await act(async () => root.render(createElement(PluginsScreen)));
  const connect = fixture.props.get("directory").onConnectComputer as () => void;
  await act(async () => { connect(); connect(); });
  expect(fixture.push).toHaveBeenCalledTimes(1);
  expect(fixture.push).toHaveBeenCalledWith("/devices/manage");
});

it("lets only the first of two Connect computer taps reach the router from the empty-state button", async () => {
  fixture.platform = "android";
  fixture.devicesAbsent = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  const connect = [...element.querySelectorAll("button")].find((button) => button.textContent === "plugins.connectComputer");
  expect(connect, "the no-computer empty state offers Connect computer").toBeDefined();
  await act(async () => { connect!.click(); connect!.click(); });
  expect(fixture.push).toHaveBeenCalledTimes(1);
  expect(fixture.push).toHaveBeenCalledWith("/devices/manage");
});

it("guides setup to PC without opening configuration or creating a task", async () => {
  fixture.blocks = [
    {
      id: "capabilities",
      data: {
        usage: {
          taskUsable: true,
          hasSettings: true,
          approvalRequired: false,
          builtin: false,
          retired: false,
          setup: {
            state: "required",
            missing: ["Calendar account"],
            expired: [],
          },
        },
      },
    },
  ];
  await openDetail();
  const detail = fixture.props.get("detail");
  expect(detail.model.status).toBe("setupRequired");
  expect(detail.model.canUseTasks).toBe(true);
  expect(detail.children).toBeUndefined();
  await act(async () => detail.onResolveStatus());
  expect(fixture.alert).toHaveBeenCalledWith("plugins.detail.computerSettingsTitle", "plugins.detail.computerSettings", [{ text: "plugins.gotIt", onPress: expect.any(Function) }]);
  expect(fixture.push).not.toHaveBeenCalled();
  expect(fixture.invoke).not.toHaveBeenCalled();
});

it("records recent use when choosing an existing task", async () => {
  await openDetail();
  await act(async () => fixture.props.get("detail").onChooseTask());
  await act(async () =>
    fixture.props.get("taskPicker").onSelect("existing-task"),
  );
  expect(fixture.push).toHaveBeenCalledWith(
    expect.objectContaining({
      pathname: "/sessions/[sessionId]",
      params: expect.objectContaining({
        sessionId: "existing-task",
        deviceId: "mac",
      }),
    }),
  );
  expect(fixture.setStored).toHaveBeenCalledWith(
    "cindy.pluginRecent.v1.demo",
    JSON.stringify(["mac:plugin"]),
  );
});

it("binds update and uninstall to the selected physical installation", async () => {
  const { plugin, market, controller } = managedScreen();
  await openDetail();
  const menu = fixture.props.get("header").rightToolbar.props;
  expect(menu.nativeToolbar).toBe(true);
  expect(fixture.props.get("header").right).toBeUndefined();
  expect(menu.actions.map((a: any) => a.id)).toEqual(["update", "uninstall"]);
  expect(menu.actions[0].title).toBe("plugins.management.updateTo");
  await act(async () => menu.onAction("update"));
  expect(controller.install).toHaveBeenCalledWith(market, plugin, expect.objectContaining({ guard: expect.any(Function) }));
  await act(async () => menu.onAction("uninstall"));
  const buttons = fixture.alert.mock.calls.at(-1)![2];
  expect(controller.uninstall).not.toHaveBeenCalled();
  await act(async () => buttons[1].onPress());
  expect(controller.uninstall).toHaveBeenCalledWith(plugin, expect.objectContaining({ guard: expect.any(Function) }));
  expect(fixture.props.get("managementScope")[0]).toBe("mac");
});
it.each(["update", "uninstall"])("reports %s preflight failure without an operation ID", async (action) => {
  const { controller } = managedScreen();
  controller[action === "update" ? "install" : "uninstall"].mockImplementation(async () => {
    fixture.management.state = { ...fixture.management.state, outcome: "failed", operationId: null, errorCode: "PLUGIN_INSTALL_CHANGED" };
  });
  await openDetail();
  await act(async () => fixture.props.get("header").rightToolbar.props.onAction(action));
  if (action === "uninstall") await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
  expect(fixture.alert).toHaveBeenCalledWith("plugins.notice.title.managementFailed", undefined, [{ text: "plugins.gotIt", onPress: expect.any(Function) }]);
});
it("discards an uninstall confirmation after navigating to another plugin", async () => {
  const { controller } = managedScreen();
  await openDetail();
  act(() => fixture.props.get("header").rightToolbar.props.onAction("uninstall"));
  const confirm = fixture.alert.mock.calls.at(-1)![2][1].onPress;
  await act(async () =>
    fixture.props
      .get("directory")
      .onDetail({
        ...row(),
        key: "mac:other",
        item: { ...row().item, ref: { ...row().item.ref, id: "other" } },
      }),
  );
  await act(async () => confirm());
  expect(controller.uninstall).not.toHaveBeenCalled();
});
it("requires an explicit review when the release changed before installing", async () => {
  const { market, controller } = managedScreen();
  fixture.marketRead.mockResolvedValue({ ...market, releaseId: "r3" });
  await openDetail();
  await act(async () =>
    fixture.props.get("header").rightToolbar.props.onAction("update"),
  );
  expect(controller.install).not.toHaveBeenCalled();
  expect(controller.refresh).toHaveBeenCalled();
  expect(fixture.alert).toHaveBeenCalledWith(
    "plugins.management.releaseChangedTitle", "plugins.management.releaseChanged", [{ text: "plugins.gotIt", onPress: expect.any(Function) }],
  );
});
it("mounts original settings with Host approval and retains the old-Host fallback", async () => {
  const { snapshot } = managedScreen();
  fixture.blocks = [
    {
      id: "capabilities",
      primitive: "plugin-capabilities",
      data: {
        usage: {
          taskUsable: true,
          hasSettings: true,
          approvalRequired: false,
          builtin: false,
          retired: false,
          setup: { state: "ready", missing: [], expired: [] },
          configuration: { items: [], alternatives: [] },
        },
      },
    },
  ];
  await openDetail();
  expect(fixture.props.get("originalSettings").identity).toEqual({
    deviceId: "mac",
    instanceId: "demo",
    expectedInstalledApproval: "approved:12345678-1234-4123-8123-123456789abc",
  });
  snapshot.settingsPage = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("detail").settingsContent).toBeUndefined();
});
it.each(["followDefault", "cancel", "onRequestClose", "onBackdropPress", "auto", "ios"])(
  "keeps plugin task permission choices reachable: %s", async choice => {
    managedScreen();
    fixture.platform = choice === "ios" ? "ios" : "android";
    fixture.width = 320;
    fixture.blocks = [{ id: "capabilities", primitive: "plugin-capabilities", data: { tasks: true } }];
    const preferences = { revision: "tasks-1", config: { permissionMode: "ask" },
      permissionModes: ["ask", "auto", "bypassPermissions"], defaultPermissionMode: "ask" };
    fixture.invoke.mockResolvedValue(preferences);
    if (choice === "ios") await openDetail();
    else {
      await act(async () => root.render(createElement(PluginsScreen)));
      await act(async () => fixture.props.get("pressable.plugins.detailsFor").onPress());
    }
    const trigger = [...element.querySelectorAll("button")].find(button => button.textContent?.includes("plugins.taskPermission"));
    await act(async () => trigger!.click());
    const labels = [...preferences.permissionModes, "plugins.followDefault", "plugins.cancel"];
    if (choice === "ios") {
      expect(fixture.alert.mock.calls.at(-1)?.[2].map((button: { text: string }) => button.text)).toEqual(labels);
      return;
    }
    const actions = () => [...element.querySelectorAll<HTMLButtonElement>('[data-testid="plugins.taskPermission.option"]')];
    expect(actions().map(button => button.textContent)).toEqual(labels);
    expect(element.textContent).toContain("plugins.permissionHint");
    const sheet = () => fixture.props.get("sheet:plugins.taskPermissions");
    const latePress = fixture.props.get("pressable.ask").onPress;
    await act(async () => {
      if (choice.startsWith("on")) sheet()[choice]();
      else actions().find(button => button.textContent === (choice === "auto" ? choice : "plugins." + choice))!.click();
      latePress();
    });
    expect(sheet().visible).toBe(false);
    await act(async () => sheet().onClosed());
    const writes = () => fixture.invoke.mock.calls.filter(call => call[3] === "task-settings:set");
    if (choice === "followDefault") {
      expect(writes()).toEqual([[expect.any(Function), "mac", "demo", "task-settings:set", { expectedRevision: "tasks-1", permissionMode: null }]]);
      return;
    }
    expect(writes()).toHaveLength(0);
    if (choice === "auto") {
      expect(fixture.alert).toHaveBeenCalledWith("plugins.taskPermission", "plugins.autoPermissionHint", expect.any(Array));
      await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
      expect(writes().map(call => call[4])).toEqual([{ expectedRevision: "tasks-1", permissionMode: "auto" }]);
    }
  },
);
it.each([
  { tasks: true, remoteRoutes: true },
  { tasks: true, remoteRoutes: false },
  { tasks: false, remoteRoutes: false },
])("opens and saves the Host task model with tasks=$tasks remoteRoutes=$remoteRoutes", async ({ tasks, remoteRoutes }) => {
  managedScreen();
  fixture.blocks = [{ id: "capabilities", primitive: "plugin-capabilities", data: { tasks } }];
  const preferences = { revision: "tasks-1", config: {}, permissionModes: ["ask"],
    defaultPermissionMode: "ask", ...(remoteRoutes ? { remoteRoutes: true } : {}) };
  fixture.invoke.mockImplementation(async (_invoke, device, plugin, action, input) => {
    expect([device, plugin]).toEqual(["mac", "demo"]);
    if (action === "task-settings:get") return preferences;
    if (action === "task-settings:set") return { ...preferences, revision: "tasks-2", config: input.model };
  });
  await openDetail();
  const modelButton = [...element.querySelectorAll("button")].find(button => button.textContent?.includes("plugins.taskModel"));
  if (!tasks) {
    expect(modelButton).toBeUndefined();
    expect(fixture.invoke).not.toHaveBeenCalled();
    return;
  }
  expect(modelButton).toBeDefined();
  await act(async () => modelButton!.click());
  const picker = fixture.props.get("taskModelPicker");
  expect(picker.visible).toBe(true);
  if (remoteRoutes) expect(picker.unified.remote.hostDeviceId).toBe("mac");
  else expect(picker.unified.remote).toBeUndefined();
  const choice = { agent: "codex", providerId: remoteRoutes ? "shared-provider" : "host-provider",
    modelId: remoteRoutes ? "shared-model" : "host-model", effort: "high", fast: false };
  await act(async () => picker.unified.onSelect(choice, remoteRoutes ? { deviceId: "share:abc" } : undefined));
  expect(fixture.invoke).toHaveBeenCalledWith(expect.any(Function), "mac", "demo", "task-settings:set", {
    expectedRevision: "tasks-1",
    model: { agentKind: "codex", providerId: choice.providerId, model: choice.modelId,
      ...(remoteRoutes ? { agentDeviceId: "share:abc" } : {}), effort: "high", fastMode: false },
  });
  expect(fixture.props.get("taskModelPicker").visible).toBe(false);
  if (remoteRoutes) expect(element.textContent).toContain("plugins.remoteQuickAnswerHint");
  const originalMounts = fixture.originalSettingsMounts;
  fixture.management.state.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).not.toContain("plugins.taskModel");
  expect(fixture.originalSettingsMounts).toBe(originalMounts);
  fixture.management.state.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).toContain("plugins.taskModel");
  expect(fixture.originalSettingsMounts).toBe(originalMounts);
  fixture.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).not.toContain("plugins.taskModel");
  const calls = fixture.invoke.mock.calls.length;
  expect(await picker.unified.onSelect({ agent: "codex", providerId: "shared-provider",
    modelId: "shared-model", effort: "high", fast: false }, { deviceId: "share:abc" })).toBe(false);
  expect(fixture.invoke).toHaveBeenCalledTimes(calls);
});
it("saves a shared plugin engine and restores it after reopening task settings", async () => {
  managedScreen();
  fixture.catalogAccountId = "demo";
  fixture.blocks = [{ id: "capabilities", primitive: "plugin-capabilities", data: { tasks: true } }];
  const engine = { key: "demo:engine", providerId: "acp-plugin:demo:engine", name: "Engine",
    availability: { state: "available" }, models: [{ id: "model", displayName: "Local model", efforts: [] }] };
  fixture.maker.listPluginEngines.mockResolvedValue([engine]);
  fixture.wire.mockImplementation(async (host, channel, [query]) => {
    if (host !== "mac" || channel !== "maker:model-catalog:read") return;
    if (query.op === "locations") return { locations: [{ agentDeviceId: "share:abc", name: "Shared" }] };
    if (query.agentDeviceId === "share:abc") return [{ ...engine,
      remoteUse: { supported: true, enabled: true }, models: [{ id: "model", displayName: "Shared model", efforts: [] }] }];
  });
  let preferences = { revision: "tasks-1", config: {}, remoteRoutes: true, permissionModes: ["ask"], defaultPermissionMode: "ask" };
  fixture.invoke.mockImplementation(async (_invoke, _device, _plugin, action, input) => {
    if (action === "task-settings:set") preferences = { ...preferences, revision: "tasks-2", config: input.model };
    return preferences;
  });
  await openDetail();
  const openPicker = () => act(async () => {
    [...element.querySelectorAll("button")].find(button => button.textContent?.includes("plugins.taskModel"))!.click();
  });
  await openPicker();
  const options = () => fixture.props.get("taskModelPicker").unified.pluginEngines;
  const shared = options().engines.find((item: any) => item.deviceId === "share:abc");
  expect(shared).toBeDefined();
  await act(async () => options().onSelect({ providerId: shared.providerId, modelId: "model", deviceId: shared.deviceId }));
  expect(preferences.config).toEqual({ agentKind: "acp", providerId: engine.providerId, model: "model",
    agentDeviceId: "share:abc", fastMode: false });
  fixture.management.state.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  fixture.management.state.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).toContain("Shared model");
  await openPicker();
  expect(options().active).toMatchObject({ providerId: engine.providerId, modelId: "model", deviceId: "share:abc" });
  await act(async () => options().onSelect({ providerId: engine.providerId, modelId: "model" }));
  expect(preferences.config).toMatchObject({ agentDeviceId: null });
});
it("holds the management slot while an update reads its market detail, so the market cannot install beside it", async () => {
  const { snapshot, market } = realManagementHost();
  fixture.width = 900;
  const other = { ...marketItem("other", "Other"), pluginId: "market/other" };
  let releaseDetail!: () => void;
  const held = new Promise<void>((resolve) => { releaseDetail = resolve; });
  let holdUpdateDetail = true;
  fixture.wire.mockImplementation(async (_host: string, channel: string, args: any[], options: any) => {
    options?.preSend?.(); options?.onRequestWritten?.();
    if (channel.endsWith(":manifest")) return { collections: [{ id: "plugins", actions: [{ id: "management:snapshot" }] }] };
    const request = args[0];
    if (request.actionId === "management:snapshot") {
      if (request.input?.read === "capabilities") return { result: { catalogPaging: true } };
      if (request.input?.read === "catalog") return { result: marketPage([other]) };
      return { result: snapshot };
    }
    if (request.actionId === "management:market-detail") {
      if (request.input?.pluginId === market.pluginId && holdUpdateDetail) { holdUpdateDetail = false; await held; }
      return { result: request.input?.pluginId === market.pluginId ? market : { ...other, manifest: { schemaVersion: 3, id: "other", name: "Other", version: "1" } } };
    }
    if (request.actionId === "management:begin") return { result: { operationId: request.input.operationId, phase: "running" } };
    if (request.actionId === "management:operation") return { result: { operationId: request.input.operationId, phase: "running" } };
    throw new Error("Unexpected action " + request.actionId);
  });
  await openDetail();
  await act(async () => fixture.props.get("directory").onSegmentChange("market"));
  await settle(14);
  expect(shownMarket().items.map((item: any) => item.pluginId)).toEqual(["market/other"]);
  await act(async () => { void fixture.props.get("header").rightToolbar.props.onAction("update"); });
  await settle(6);
  expect(holdUpdateDetail).toBe(false);
  expect(shownMarket()).toMatchObject({ canInstall: false });
  await act(async () => shownMarket().install(shownMarket().items[0]));
  await settle(14);
  const begins = () => fixture.wire.mock.calls.map((call) => call[2]?.[0]).filter((request) => request?.actionId === "management:begin");
  expect(begins()).toHaveLength(0);
  await act(async () => { releaseDetail(); });
  await settle(14);
  expect(begins().map((request) => request.input.pluginId)).toEqual([market.pluginId]);
});
describe("page slot release paths", () => {
  const holder = () => (pluginManagementSlotFor().holders()[0] ?? null);
  async function updateScreen(host: { begin?: (request: any) => unknown; operation?: (request: any) => unknown; answer?: (request: any) => unknown;
    detail?: () => unknown; cancel?: (request: any) => unknown; refuseCancel?: () => boolean; ui?: boolean }) {
    const { snapshot, market, plugin } = realManagementHost();
    if (host.ui) {
      Object.assign(plugin.manifest, { tools: [{ name: "open" }], mcpApps: { ui: { resources: [{ uri: "ui://form", file: "ui/form.html" }], tools: { open: { resourceUri: "ui://form" } } } } });
      Object.assign(snapshot, { uiCapabilityApproval: true });
    }
    fixture.width = 900;
    const requests: string[] = [], asked: string[] = [];
    fixture.wire.mockImplementation(async (_host: string, channel: string, args: any[], options: any) => {
      if (args?.[0]?.actionId) asked.push(args[0].actionId);
      if (args?.[0]?.actionId === "management:cancel" && host.refuseCancel?.()) { options?.onNotSent?.(); throw new Error("refused before the first write"); }
      return transportSend(options, async () => {
      if (channel.endsWith(":manifest")) return { collections: [{ id: "plugins", actions: [{ id: "management:snapshot" }] }] };
      const request = args[0];
      requests.push(request.actionId);
      if (request.actionId === "management:snapshot") return { result: snapshot };
      if (request.actionId === "management:market-detail") return { result: host.detail ? host.detail() : market };
      const respond = request.actionId === "management:begin" ? host.begin : request.actionId === "management:operation" ? host.operation
        : request.actionId === "management:answer" ? host.answer : request.actionId === "management:cancel" ? host.cancel : undefined;
      if (!respond) throw new Error("Unexpected action " + request.actionId);
      return { result: await respond(request) };
      });
    });
    fixture.extraRows = [{ ...row(), key: "mac:plugin-b", item: { ...row().item, ref: { collectionId: "plugins", kind: "plugin", id: "demo-b" }, display: { title: "Demo B" } } }];
    await openDetail();
    await settle(8);
    const update = async () => { await act(async () => { void fixture.props.get("header").rightToolbar.props.onAction("update"); }); await settle(14); };
    const leave = async () => { await act(async () => fixture.props.get("directory").onDetail(fixture.extraRows[0])); await settle(14); };
    const writes = () => asked.filter((id) => !["management:snapshot", "management:market-detail"].includes(id));
    const become = (situation: HostInstallSituation, operationId: string) => {
      const facts = hostInstallFacts(situation, { operationId, target: { ...market, installState: "installed" } as any,
        instance: { ...plugin, manifest: { ...plugin.manifest, version: "2" } } as any, next: { releaseId: "r3", version: "3" } });
      snapshot.ghosts.splice(0, snapshot.ghosts.length, ...facts.ghosts);
      for (const key of Object.keys(market)) delete (market as any)[key];
      Object.assign(market, facts.record, { manifest: { ...(facts.record as any).manifest, version: (facts.record as any).version } });
      snapshot.market.items.splice(0, snapshot.market.items.length, market);
    };
    return { update, requests, market, snapshot, plugin, leave, writes, become };
  }
  const receiptOf = (request: any, phase: string, extra: Record<string, unknown> = {}) => ({ operationId: request.input.operationId, phase, ...extra });
  it("releases it when the update succeeds", async () => {
    const s = await updateScreen({ begin: (request) => receiptOf(request, "succeeded") });
    await s.update();
    expect(holder()).toBeNull();
  });
  it("releases it when the update fails on the computer", async () => {
    const s = await updateScreen({ begin: (request) => receiptOf(request, "failed", { errorCode: "PACKAGE_CHANGED" }) });
    await s.update();
    expect(holder()).toBeNull();
  });
  it("releases it when the person rejects the confirmation", async () => {
    const s = await updateScreen({ begin: (request) => ({ ...demoConsent(request), consent: { ...demoConsent(request).consent, facts: {
      kind: "update", ghostId: "demo", name: "Demo", version: "2", previousVersion: "1", added: [], removed: [], unchangedCount: 0, builtinOauthClientChanged: false } } }),
      answer: (request) => receiptOf(request, "cancelled") });
    await s.update();
    expect(holder()).toMatchObject({ entry: "update" });
    await act(async () => { await fixture.props.get("observedManagement").controller.answer(false); });
    await settle(14);
    expect(holder()).toBeNull();
  });
  it("releases it at once when the preflight read refuses the update, sending nothing", async () => {
    const s = await updateScreen({ detail: () => ({ ...realManagementHost().market, releaseId: "r3" }) });
    await s.update();
    expect(s.requests).not.toContain("management:begin");
    expect(holder()).toBeNull();
  });
  it("keeps it while an unknown result can still settle by itself, and releases it when it does", async () => {
    let settled = false;
    const s = await updateScreen({
      begin: () => { throw new Error("[TIMEOUT] remote invoke timed out"); },
      operation: (request) => receiptOf(request, settled ? "succeeded" : "running"),
    });
    await s.update();
    expect(fixture.props.get("observedManagement").state.outcome).toBe("unknown");
    expect(holder()).toMatchObject({ entry: "update" });
    settled = true;
    await act(async () => { await fixture.props.get("observedManagement").controller.reconcile(); });
    await settle(14);
    expect(holder()).toBeNull();
  });
  it("frees the computer's slot while a stopped unknown result waits for a check, and keeps its pending check after the view is gone", async () => {
    const s = await updateScreen({
      begin: () => { throw new Error("[TIMEOUT] remote invoke timed out"); },
      operation: () => { throw new Error("[INVALID_RESPONSE] nonsense"); },
    });
    await s.update();
    await act(async () => { await fixture.props.get("observedManagement").controller.reconcile(); });
    await settle(14);
    expect(fixture.props.get("observedManagement").controller.lookupsStopped()).toBe(true);
    expect(holder()).toBeNull();
    const same = { name: "Demo", deviceId: "mac", deviceName: "Mac", instanceKey: "demo" };
    expect(pluginManagementSlotFor().available(same)).toBe(false);
    expect(pluginManagementSlotFor().available({ ...same, name: "Other", instanceKey: "other", ghostId: "other" })).toBe(true);
    await act(async () => root.render(createElement("div")));
    await settle(6);
    expect(holder()).toBeNull();
    expect(__retainedForTests.size()).toBe(1);
    expect(pluginManagementSlotFor().available(same)).toBe(false);
  });
  it.each([["wide", 900, "ios"], ["narrow iOS", 390, "ios"], ["narrow Android", 390, "android"]] as const)(
    "shows the notice while the plugin on screen has an operation under way (%s)", async (_name, width, platform) => {
      const s = await updateScreen({ begin: (request) => receiptOf(request, "running"), operation: (request) => receiptOf(request, "running") });
      fixture.platform = platform;
      fixture.width = width;
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(6);
      expect(fixture.props.has("plugins.slotHolder")).toBe(false);
      if (platform === "ios") await s.update();
      else { await act(async () => { void fixture.props.get("header").right.props.onAction("update"); }); await settle(14); }
      expect(holder()).toMatchObject({ entry: "update" });
      expect(fixture.props.get("plugins.slotHolder")).toMatchObject({ title: "plugins.slot.holder" });
      if (platform === "ios" && width < 768) expect(fixture.props.get("detail").pageNotice).toMatchObject({ title: "plugins.slot.holder" });
    });
  describe("succeeded from the list of checks, per entry", () => {
    const byId = (id: string) => element.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
    const press = async (id: string) => {
      const control = byId(id);
      expect(control, `${id} is on screen`).not.toBeNull();
      await act(async () => control!.click());
      await settle(14);
    };
    it.each(["update", "uninstall"] as const)("%s", async (entry) => {
      let done = false, operationId = "";
      const s = await updateScreen({ begin: (request) => { operationId = request.input.operationId; return receiptOf(request, "running"); },
        operation: (request) => receiptOf(request, done ? "succeeded" : "running") });
      if (entry === "update") await s.update();
      else if (entry === "uninstall") {
        await act(async () => { void fixture.props.get("header").rightToolbar.props.onAction("uninstall"); });
        await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
        await settle(14);
      }
      expect(s.writes()).toEqual(["management:begin"]);
      await act(async () => root.render(createElement("div")));
      await settle(6);
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(14);
      done = true;
      if (entry === "update") s.become("own", operationId);
      await press("plugins.slotHolder.show");
      await press("plugins.checks.verify");
      expect(s.writes()).toEqual(["management:begin", "management:operation"]);
      const text = byId("plugins.checks")?.textContent ?? "";
      if (entry === "uninstall") {
        expect(text).toContain("plugins.checks.result.uninstalled");
        expect(byId("plugins.checks.showInstalled")).toBeNull();
      } else {
        expect(text).toContain("plugins.checks.result.succeeded");
        fixture.read.mockClear();
        await press("plugins.checks.showInstalled");
        expect(fixture.read).not.toHaveBeenCalled();
      }
    });
    it("page approval", async () => {
      let done = false;
      const s = await updateScreen({ begin: (request) => receiptOf(request, "running"), operation: (request) => receiptOf(request, done ? "succeeded" : "running"), ui: true });
      await act(async () => { fixture.props.get("detail").uiApprovalNotice.actions[0].onPress(); });
      await settle(14);
      expect(s.writes()).toEqual(["management:begin"]);
      await act(async () => root.render(createElement("div")));
      await settle(6);
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(14);
      done = true;
      Object.assign(s.plugin, { uiCapabilityApproved: true });
      await press("plugins.slotHolder.show");
      await press("plugins.checks.verify");
      expect(s.writes()).toEqual(["management:begin", "management:operation"]);
      expect(byId("plugins.checks")?.textContent).toContain("plugins.checks.kind.pageApproval");
      fixture.read.mockClear();
      await press("plugins.checks.showInstalled");
      expect(fixture.read).not.toHaveBeenCalled();
    });
  });
  describe("receipt gone (NOT_FOUND), per entry, through the list of checks (dispatcher O-1)", () => {
    const byId = (id: string) => element.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
    const press = async (id: string) => {
      const control = byId(id);
      expect(control, `${id} is on screen`).not.toBeNull();
      await act(async () => control!.click());
      await settle(14);
    };
    type Entry = "update" | "uninstall" | "page approval";
    async function gone(entry: Entry, after: (s: Awaited<ReturnType<typeof updateScreen>>, operationId: string) => void) {
      let operationId = "", expired = false;
      const s = await updateScreen({ ui: entry === "page approval",
        begin: (request) => { operationId = request.input.operationId; return receiptOf(request, "running"); },
        operation: (request) => { if (expired) throw new Error("[NOT_FOUND] no such operation"); return receiptOf(request, "running"); } });
      if (entry === "update") await s.update();
      else if (entry === "uninstall") {
        await act(async () => { void fixture.props.get("header").rightToolbar.props.onAction("uninstall"); });
        await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
        await settle(14);
      } else {
        await act(async () => { fixture.props.get("detail").uiApprovalNotice.actions[0].onPress(); });
        await settle(14);
      }
      await act(async () => root.render(createElement("div")));
      await settle(6);
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(14);
      expired = true;
      after(s, operationId);
      await press("plugins.slotHolder.show");
      await press("plugins.checks.verify");
      expect(s.writes()).toEqual(["management:begin", "management:operation"]);
      return { s, text: () => byId("plugins.checks")?.textContent ?? "" };
    }
    it.each([
      ["own", "plugins.checks.result.installed"],
      ["catalogAdvanced", "plugins.checks.result.installed"],
      ["localReinstall", "plugins.market.unconfirmedMismatch"],
      ["otherControllerReinstall", "plugins.market.unconfirmedMismatch"],
      ["otherControllerUpdate", "plugins.market.unconfirmedMismatch"],
      ["bindingLost", "plugins.market.unconfirmedMismatch"],
      ["olderHost", "plugins.market.unconfirmedLegacy"],
      ["uninstalled", "plugins.market.unconfirmedNotInstalled"],
    ] as const)("update, then the computer: %s", async (situation, text) => {
      const { s } = await gone("update", (s, operationId) => s.become(situation, operationId));
      const shown = byId("plugins.checks")?.textContent ?? "";
      expect(shown).toContain(text);
      expect(!!byId("plugins.checks.showInstalled")).toBe(situation !== "uninstalled");
      expect(s.writes()).toEqual(["management:begin", "management:operation"]);
    });
    it("update, the instance it started from is gone (another instance has the plugin now)", async () => {
      await gone("update", (s, operationId) => { s.become("own", operationId); Object.assign(s.snapshot.ghosts[0]!, { instanceKey: "demo-copy" }); });
      expect(byId("plugins.checks")?.textContent ?? "").toContain("plugins.market.unconfirmedNotInstalled");
      expect(byId("plugins.checks.showInstalled")).toBeNull();
    });
    it.each([
      ["uninstall, the plugin is gone", "uninstall", (s: any) => { s.snapshot.ghosts.splice(0); }, "plugins.checks.status.unprovable.uninstall.absent"],
      ["uninstall, the plugin is still there", "uninstall", () => {}, "plugins.checks.status.unprovable.uninstall.present"],
      ["page approval, its pages are on", "page approval", (s: any) => { s.plugin.uiCapabilityApproved = true; }, "plugins.checks.status.unprovable.pageApproval.approved"],
      ["page approval, its pages are not on", "page approval", () => {}, "plugins.checks.status.unprovable.pageApproval.notApproved"],
    ] as const)("%s: cannot be confirmed, says what is there now, only Stop tracking", async (_name, entry, after, text) => {
      const { s, text: shown } = await gone(entry, after);
      expect(shown()).toContain(text);
      expect(byId("plugins.checks.verify")).toBeNull();
      expect(byId("plugins.checks.showInstalled")).toBeNull();
      await settle(20);
      expect(s.writes()).toEqual(["management:begin", "management:operation"]);
      await press("plugins.checks.stop");
      expect(shown()).toContain("plugins.checks.result.untracked");
      expect(s.writes()).toEqual(["management:begin", "management:operation"]);
    });
    it("enable: a lost reply leaves no record to check (it is read back, never tracked)", async () => {
      const { plugin } = realManagementHost();
      fixture.invoke.mockImplementation(async () => { throw new Error("[TIMEOUT] remote invoke timed out"); });
      await openDetail();
      await settle(8);
      await act(async () => fixture.props.get("detail").onEnabledChange(false));
      await settle(14);
      expect(plugin.instanceKey).toBe("demo");
      expect(byId("plugins.slotHolder.show")).toBeNull();
      expect(holder()).toBeNull();
    });
  });
  const listedResult = async () => {
    const notice = await topNotice();
    if (!notice) return null;
    await act(async () => notice.onPress());
    await settle(6);
    return { title: notice.title, text: sheetControl("plugins.checks")?.textContent ?? "", installed: !!sheetControl("plugins.checks.showInstalled") };
  };
  const resultAlerts = () => fixture.alert.mock.calls.filter((call) => String(call[1]).startsWith("plugins.checks.result."));
  it.each([
    ["own", "plugins.checks.result.succeeded"], ["catalogAdvanced", "plugins.checks.result.succeeded"], ["localReinstall", "plugins.checks.result.unconfirmed"],
    ["otherControllerReinstall", "plugins.checks.result.unconfirmed"], ["otherControllerUpdate", "plugins.checks.result.unconfirmed"],
    ["olderHost", "plugins.checks.result.legacyHost"],
  ] as const)("after an update succeeds on its detail, the computer then: %s", async (situation, said) => {
    const s = await updateScreen({ begin: (request) => { s.become(situation, request.input.operationId); return receiptOf(request, "succeeded"); } });
    fixture.alert.mockClear();
    await s.update();
    expect(resultAlerts()).toEqual([]);
    expect(fixture.props.get("header")).toBeDefined();
    const listed = await listedResult();
    expect(listed).toMatchObject({ title: "plugins.checks.settledOne", text: expect.stringContaining(said), installed: true });
  });
  it("after an update succeeds on its detail and the computer still has the old version: lists that it cannot confirm", async () => {
    const s = await updateScreen({ begin: (request) => { Object.assign(s.market, { installedOperationAttribution: "unattributed" });
      return receiptOf(request, "succeeded"); } });
    fixture.alert.mockClear();
    await s.update();
    expect(resultAlerts()).toEqual([]);
    expect(await listedResult()).toMatchObject({ text: expect.stringContaining("plugins.checks.result.unconfirmed"), installed: true });
  });
  it("follows an update to its end after the page is left, then releases it", async () => {
    let finish!: () => void;
    const s = await updateScreen({ begin: (request) => new Promise((resolve) => { finish = () => resolve(receiptOf(request, "succeeded")); }) });
    await s.update();
    expect(s.requests).toContain("management:begin");
    await act(async () => root.render(createElement("div")));
    await settle(6);
    expect(holder()).toMatchObject({ entry: "update" });
    await act(async () => { finish(); });
    await settle(14);
    expect(holder()).toBeNull();
  });
  const updateConsent = (request: any) => ({ ...demoConsent(request), consent: { ...demoConsent(request).consent, facts: {
    kind: "update", ghostId: "demo", name: "Demo", version: "2", previousVersion: "1", added: [], removed: [], unchangedCount: 0, builtinOauthClientChanged: false } } });
  it("17:43 a: leaving an unanswered consent asks for one cancel; refused before writing, it lets go, nothing more", async () => {
    const s = await updateScreen({ begin: updateConsent, refuseCancel: () => true });
    await s.update();
    await s.leave();
    expect(s.writes()).toEqual(["management:begin", "management:cancel"]);
    expect(holder()).toBeNull();
  });
  it("17:43 b: a written cancel whose reply is lost is only looked up afterwards, never asked for again", async () => {
    let cancelled = false;
    const s = await updateScreen({ begin: updateConsent,
      cancel: () => { cancelled = true; throw new Error("[TIMEOUT] remote invoke timed out"); },
      operation: () => { throw new Error("[INVALID_RESPONSE] nonsense"); } });
    await s.update();
    const controller = fixture.props.get("observedManagement").controller;
    await s.leave();
    expect(cancelled).toBe(true);
    expect(holder()).toMatchObject({ entry: "update" });
    await act(async () => { await controller.reconcile(); });
    await settle(14);
    expect(s.writes()).toEqual(["management:begin", "management:cancel", "management:operation"]);
    expect(holder()).toBeNull();
  });
  it("17:43 c: an update whose Allow was written is never cancelled by leaving, even after its lookups stopped", async () => {
    const s = await updateScreen({ begin: updateConsent,
      answer: () => { throw new Error("[TIMEOUT] remote invoke timed out"); },
      operation: () => { throw new Error("[INVALID_RESPONSE] nonsense"); } });
    await s.update();
    await act(async () => { await fixture.props.get("observedManagement").controller.answer(true); });
    await settle(14);
    await act(async () => { await fixture.props.get("observedManagement").controller.reconcile(); });
    await settle(14);
    await s.leave();
    expect(s.writes()).toEqual(["management:begin", "management:answer", "management:operation"]);
    expect(holder()).toBeNull();
  });
  it("cancels an unanswered confirmation left for another plugin's detail, and keeps the slot until the cancel settles", async () => {
    let finishCancel!: () => void;
    const s = await updateScreen({ begin: (request) => ({ ...demoConsent(request), consent: { ...demoConsent(request).consent, facts: {
      kind: "update", ghostId: "demo", name: "Demo", version: "2", previousVersion: "1", added: [], removed: [], unchangedCount: 0, builtinOauthClientChanged: false } } }) });
    fixture.extraRows = [{ ...row(), key: "mac:plugin-b", item: { ...row().item, ref: { collectionId: "plugins", kind: "plugin", id: "demo-b" }, display: { title: "Demo B" } } }];
    const wire = fixture.wire.getMockImplementation()!;
    fixture.wire.mockImplementation(async (host: string, channel: string, args: any[], options: any) => {
      if (args?.[0]?.actionId === "management:cancel") {
        s.requests.push("management:cancel");
        options?.preSend?.(); options?.onRequestWritten?.();
        await new Promise<void>((resolve) => { finishCancel = resolve; });
        return { result: { operationId: args[0].input.operationId, phase: "cancelled" } };
      }
      return wire(host, channel, args, options);
    });
    await s.update();
    expect(fixture.props.get("observedManagement").state.outcome).toBe("confirmation");
    await act(async () => fixture.props.get("directory").onDetail(fixture.extraRows[0]));
    await settle(10);
    expect(s.requests).toContain("management:cancel");
    expect(holder()).toMatchObject({ entry: "update" });
    await act(async () => { finishCancel(); });
    await settle(14);
    expect(holder()).toBeNull();
    expect(s.requests.filter((request) => request === "management:begin")).toHaveLength(1);
  });
});
it("keeps every installed-detail management entry unavailable while a market install is preparing", async () => {
  const { plugin, snapshot } = realManagementHost();
  Object.assign(plugin.manifest, { tools: [{ name: "open" }], mcpApps: { ui: { resources: [{ uri: "ui://form", file: "ui/form.html" }], tools: { open: { resourceUri: "ui://form" } } } } });
  Object.assign(snapshot, { uiCapabilityApproval: true });
  fixture.width = 900;
  const other = { ...marketItem("other", "Other"), pluginId: "market/other" };
  let releaseDetail!: () => void;
  const held = new Promise<void>((resolve) => { releaseDetail = resolve; });
  let holding = false;
  fixture.wire.mockImplementation(async (_host: string, channel: string, args: any[], options: any) => {
    options?.preSend?.(); options?.onRequestWritten?.();
    if (channel.endsWith(":manifest")) return { collections: [{ id: "plugins", actions: [{ id: "management:snapshot" }] }] };
    const request = args[0];
    if (request.actionId === "management:snapshot") {
      if (request.input?.read === "capabilities") return { result: { catalogPaging: true } };
      if (request.input?.read === "catalog") return { result: marketPage([other]) };
      return { result: snapshot };
    }
    if (request.actionId === "management:market-detail") {
      if (holding) await held;
      return { result: { ...other, manifest: { schemaVersion: 3, id: "other", name: "Other", version: "1" } } };
    }
    throw new Error("Unexpected action " + request.actionId);
  });
  await openDetail();
  await act(async () => fixture.props.get("directory").onSegmentChange("market"));
  await settle(14);
  const approval = () => fixture.props.get("detail").uiApprovalNotice?.actions?.[0];
  expect(approval()).toMatchObject({ testID: "plugins.uiApproval.enable", disabled: false });
  expect(fixture.props.get("detail").busy).toBe(false);
  holding = true;
  await act(async () => { void shownMarket().install(shownMarket().items[0]); });
  await settle(6);
  expect(shownMarket()).toMatchObject({ installBusy: true });
  expect(approval()).toMatchObject({ disabled: true });
  expect(fixture.props.get("detail").busy).toBe(true);
  for (const action of fixture.props.get("header").rightToolbar.props.actions) expect(action.disabled).toBe(true);
  await act(async () => { releaseDetail(); });
  await settle(14);
});
describe("market cache after plugin changes on the computer", () => {
  const setup = () => {
    const { snapshot } = realManagementHost();
    fixture.width = 900;
    const other = { ...marketItem("other", "Other"), pluginId: "market/other" };
    const reads = { pages: 0, counts: 0 };
    fixture.wire.mockImplementation(async (_host: string, channel: string, args: any[], options: any) => {
      options?.preSend?.(); options?.onRequestWritten?.();
      if (channel.endsWith(":manifest")) return { collections: [{ id: "plugins", actions: [{ id: "management:snapshot" }] }] };
      const request = args[0];
      if (request.actionId === "management:snapshot") {
        if (request.input?.read === "capabilities") return { result: { catalogPaging: true } };
        if (request.input?.read === "catalog") {
          if (request.input.query?.counts) reads.counts += 1; else reads.pages += 1;
          return { result: marketPage([other]) };
        }
        return { result: snapshot };
      }
      if (request.actionId === "management:begin") return { result: { operationId: request.input.operationId, phase: "succeeded" } };
      throw new Error("Unexpected action " + request.actionId);
    });
    return reads;
  };
  const showBoth = async () => {
    await openDetail();
    await act(async () => fixture.props.get("directory").onSegmentChange("market"));
    await settle(14);
  };
  it("reads the market of that computer again after an uninstall in the installed detail", async () => {
    const reads = setup();
    await showBoth();
    const before = { ...reads };
    expect(before.pages).toBeGreaterThan(0);
    await act(async () => fixture.props.get("header").rightToolbar.props.onAction("uninstall"));
    await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
    await settle(14);
    expect(reads.pages).toBe(before.pages + 1);
    expect(reads.counts).toBe(before.counts + 1);
  });
  it("reads it again once for a burst of plugin change notifications from that computer", async () => {
    const reads = setup();
    await showBoth();
    const before = { ...reads };
    vi.useFakeTimers();
    try {
      await act(async () => {
        for (let i = 0; i < 3; i++) fixture.resourceListeners.forEach((listener) => listener("mac", { collectionId: "plugins" }));
        fixture.resourceListeners.forEach((listener) => listener("mac", { collectionId: "sessions" }));
        await vi.advanceTimersByTimeAsync(600);
      });
    } finally { vi.useRealTimers(); }
    await settle(14);
    expect(reads.pages).toBe(before.pages + 1);
    expect(reads.counts).toBe(before.counts + 1);
  });
});
describe("installed custom-market update and its source", () => {
  const sourceA = { kind: "git", repository: "github.com/acme/market", sourceId: "SourceA_0123456789abcd" };
  const sourceB = { kind: "git", repository: "github.com/acme/market", sourceId: "SourceB_0123456789abcd" };
  const run = async (screenRead: unknown, controllerRead: unknown) => {
    const { snapshot, market } = realManagementHost();
    Object.assign(market, { pluginId: "custom:Team/demo", sourceType: "git-market", sourceMarketName: "Team", sourceIdentity: sourceA });
    Object.assign(snapshot.market, { customSourceNames: ["Team"] });
    let reads = 0;
    const readHost = fixture.wire.getMockImplementation()!;
    fixture.wire.mockImplementation(async (...args: any[]) => {
      const request = args[2]?.[0];
      if (request?.actionId === "management:market-detail") {
        args[3]?.preSend?.(); args[3]?.onRequestWritten?.();
        const source = ++reads === 1 ? screenRead : controllerRead;
        const { sourceIdentity: _a, ...rest } = market as any;
        return { result: { ...rest, ...(source ? { sourceIdentity: source } : {}) } };
      }
      if (request?.actionId === "management:begin") throw new Error("begin must not be sent");
      return readHost(...args);
    });
    await openDetail();
    await act(async () => fixture.props.get("header").rightToolbar.props.onAction("update"));
    await settle(14);
    expect(fixture.wire.mock.calls.some((call) => call[2]?.[0]?.actionId === "management:begin")).toBe(false);
    for (const call of fixture.alert.mock.calls) expect(call[2]).toEqual([{ text: "plugins.gotIt", onPress: expect.any(Function) }]);
    for (const call of fixture.alert.mock.calls) expect(call[0]).toBe(call[1] + "Title");
    return fixture.alert.mock.calls.map((call) => call[1]);
  };
  it.each([
    ["the detail names no source", undefined, undefined, "plugins.management.sourceUnverified"],
    ["the detail names another source", sourceB, sourceB, "plugins.management.sourceChanged"],
    ["the controller's last read names another source", sourceA, sourceB, "plugins.management.sourceChanged"],
    ["the controller's last read names no source", sourceA, undefined, "plugins.management.sourceUnverified"],
  ])("stops before begin when %s", async (_name, screenRead, controllerRead, message) => {
    expect(await run(screenRead, controllerRead)).toContain(message);
  });
});
it("rejects a delayed native menu after changing selection through the real hook", async () => {
  realManagementHost();
  await openDetail();
  const menu = fixture.props.get("header").rightToolbar.props;
  await act(async () => fixture.props.get("directory").onDetail({ ...row(), key: "mac:other",
    item: { ...row().item, ref: { ...row().item.ref, id: "other" } } }));
  await act(async () => menu.onAction("uninstall"));
  expect(fixture.alert).not.toHaveBeenCalled();
  expect(fixture.wire.mock.calls.some((call) => call[2]?.[0]?.actionId === "management:begin")).toBe(false);
});
it("keeps a successful write unconfirmed when production snapshot readback fails", async () => {
  realManagementHost();
  const readHost = fixture.wire.getMockImplementation()!;
  let completed = false;
  fixture.wire.mockImplementation(async (...args) => {
    const request = args[2]?.[0];
    if (request?.actionId === "management:begin") {
      args[3]?.preSend?.(); args[3]?.onRequestWritten?.();
      completed = true;
      return { result: { operationId: request.input.operationId, phase: "succeeded" } };
    }
    if (completed && request?.actionId === "management:snapshot") throw new Error("READ_FAILED");
    return readHost(...args);
  });
  await openDetail();
  await act(async () => fixture.props.get("header").rightToolbar.props.onAction("uninstall"));
  await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
  expect(completed).toBe(true);
  expect(fixture.read).toHaveBeenCalledTimes(1);
  expect(fixture.props.get("detail").row.item.ref.id).toBe("demo");
  expect(fixture.props.get("header").rightToolbar.props.actions.every((action: any) => action.disabled)).toBe(true);
});

it("isolates Host and selection changes during render before effects publish new facts", async () => {
  const { plugin } = realManagementHost();
  const renders: any[] = [];
  function Probe({ host, selection }: { host: string; selection: string }) {
    const binding = usePluginManagement(host, true, true, selection);
    renders.push({ host, selection, ...binding });
    return null;
  }
  await act(async () => root.render(createElement(Probe, { host: "mac", selection: "same-instance" })));
  const oldController = renders.at(-1).controller;
  const start = renders.length;
  await act(async () => root.render(createElement(Probe, { host: "other-mac", selection: "same-instance" })));
  expect(renders[start]).toMatchObject({ state: null, controller: null });
  await act(async () => oldController.uninstall(plugin));
  expect(fixture.wire.mock.calls.some((call) => call[2]?.[0]?.actionId === "management:begin")).toBe(false);
  const next = renders.length;
  await act(async () => root.render(createElement(Probe, { host: "other-mac", selection: "other-instance" })));
  expect(renders[next]).toMatchObject({ state: null, controller: null });
  const account = renders.length;
  fixture.accountGeneration += 1;
  await act(async () => root.render(createElement(Probe, { host: "other-mac", selection: "other-instance" })));
  expect(renders[account]).toMatchObject({ state: null, controller: null });
});


it.each(["required", "unknown"] as const)("allows %s configuration plugins to start and choose tasks without claiming configuration is ready", async (assessment) => {
  fixture.blocks = [{ id: "capabilities", data: { usage: {
    taskUsable: true, hasSettings: true, approvalRequired: false, builtin: false, retired: false,
    setup: { state: assessment, missing: ["Account"], expired: [] },
  } } }];
  await openDetail();
  const detail = fixture.props.get("detail");
  expect(detail.model.status).toBe(assessment === "unknown" ? "setupUnknown" : "setupRequired");
  expect(detail.model.missing).toEqual(["Account"]);
  await act(async () => detail.onNewTask());
  expect(fixture.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/sessions/new" }));
  await act(async () => detail.onChooseTask());
  await act(async () => fixture.props.get("taskPicker").onSelect("pending-setup-task"));
  expect(fixture.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/sessions/[sessionId]", params: expect.objectContaining({ sessionId: "pending-setup-task" }) }));
});

it("keeps recovery navigation and reads available during pending management while retaining local locks", async () => {
  fixture.management = { state: { outcome: "unknown", busy: false, capability: "supported", online: false, snapshot: null }, controller: null };
  fixture.online = false;
  await openDetail();
  expect(fixture.props.get("detail")).toMatchObject({ busy: true, statusRecoveryBusy: false });
  act(() => fixture.props.get("detail").onResolveStatus());
  expect(fixture.push).toHaveBeenCalledWith("/devices/manage");
  fixture.management.state.outcome = "running";
  fixture.online = true;
  fixture.read.mockRejectedValueOnce(new Error("READ_FAILED"));
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("detail")).toMatchObject({ busy: true, statusRecoveryBusy: false, model: { status: "loadFailed" } });
  let finish!: (resource: any) => void;
  fixture.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  act(() => fixture.props.get("detail").onResolveStatus());
  expect(fixture.props.get("detail")).toMatchObject({ busy: true, statusRecoveryBusy: true });
  await act(async () => finish({ ...row().item, blocks: [] }));
  expect(fixture.props.get("detail")).toMatchObject({ busy: true, statusRecoveryBusy: false });
  expect(fixture.invoke).not.toHaveBeenCalled();
  fixture.management = { state: null, controller: null };
  await act(async () => root.render(createElement(PluginsScreen)));
  let reject!: (error: Error) => void;
  fixture.invoke.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  act(() => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.props.get("detail")).toMatchObject({ busy: true, statusRecoveryBusy: true });
  await act(async () => reject(new Error("WRITE_FAILED")));
});


it("silently reads uncertain configuration once without clearing the detail or replacing its form identity", async () => {
  fixture.blocks = [{ id: "capabilities", primitive: "plugin-capabilities", data: { usage: { taskUsable: true, hasSettings: true, builtin: false, retired: false, approvalRequired: false, setup: { state: "unknown", missing: [], expired: [] } } } }];
  vi.useFakeTimers();
  try {
    await openDetail();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  } finally { vi.useRealTimers(); }
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.props.get("detail")).toMatchObject({ model: { status: "setupUnknown" }, busy: false });
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.alert).not.toHaveBeenCalled();
  expect(fixture.invoke).not.toHaveBeenCalled();
});


it.each([
  [null, []],
  ["GHOST_REINSTALL_CLEANUP_PENDING", ["plugins.reinstallCleanupPending"]],
  ["GHOST_REINSTALL_STARTUP_CLEANUP_PENDING", ["plugins.reinstallStartupCleanupPending"]],
] as const)("reports a failed operation with %s once", async (errorCode, details) => {
  fixture.management = { state: { outcome: "failed", operationId: "failed-once", busy: false, capability: "supported", online: true, snapshot: null, errorCode }, controller: null };
  await openDetail();
  expect(fixture.alert).toHaveBeenCalledWith("plugins.notice.title.managementFailed", details[0], [{ text: "plugins.gotIt", onPress: expect.any(Function) }]);
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.alert).toHaveBeenCalledTimes(1);
  expect(fixture.invoke).not.toHaveBeenCalled();
});


it.each(["ios", "android"])("removes only the %s plugin-list plus while retaining device selection and detail management", async (platform) => {
  fixture.platform = platform;
  managedScreen();
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("header").right).toBeUndefined();
  expect(fixture.props.get("header").rightToolbar).toBeUndefined();
  if (platform === "ios") {
    expect(fixture.props.get("directory").targets).toBeDefined();
    await act(async () => fixture.props.get("directory").onDetail(row()));
  } else await act(async () => fixture.props.get("pressable.plugins.detailsFor").onPress());
  const header = fixture.props.get("header");
  const menu = platform === "ios" ? header.rightToolbar : header.right;
  expect(menu.props.actions.some((action: any) => action.id === "uninstall")).toBe(true);
});

it("only shows the Android empty directory after the selected computer replies", async () => {
  fixture.platform = "android";
  fixture.online = false;
  fixture.listHasRows = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  const selectComputer = [...element.querySelectorAll("button")].find(
    (button) => button.textContent === "plugins.allComputers",
  );
  await act(async () => selectComputer!.click());
  await act(async () => element.querySelector<HTMLButtonElement>('[data-testid="plugins.computer.mac"]')!.click());
  expect(element.textContent).toContain("Mac");
  expect(element.textContent).toContain("plugins.listLoadFailed");
  expect(element.textContent).not.toContain("plugins.noPlugins");

  fixture.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).toContain("plugins.noPlugins");
  expect(element.textContent).not.toContain("plugins.listLoadFailed");
});

it("refreshes an unknown management result using its original operation without replaying the write", async () => {
  realManagementHost();
  fixture.width = 900;
  const readHost = fixture.wire.getMockImplementation()!;
  fixture.wire.mockImplementation(async (...args) => {
    const request = args[2]?.[0];
    if (request?.actionId === "management:begin") { args[3]?.onRequestWritten?.(); throw new Error("CONNECTION_LOST"); }
    if (request?.actionId === "management:operation") return { result: { operationId: request.input.operationId, phase: "running" } };
    return readHost(...args);
  });
  await openDetail();
  await act(async () => fixture.props.get("header").rightToolbar.props.onAction("uninstall"));
  await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
  expect(fixture.props.get("detail").busy).toBe(true);
  await act(async () => fixture.props.get("directory").onRefresh());
  const requests = fixture.wire.mock.calls.map((call) => call[2]?.[0]);
  expect(requests.filter((request) => request?.actionId === "management:begin")).toHaveLength(1);
  expect(requests.filter((request) => request?.actionId === "management:operation").map((request) => request.input.operationId)).toEqual(["screen-operation"]);
});

it("checks an unknown operation from the phone detail and restores actions", async () => {
  realManagementHost();
  const readHost = fixture.wire.getMockImplementation()!;
  fixture.wire.mockImplementation(async (...args) => {
    const request = args[2]?.[0];
    if (request?.actionId === "management:begin") { args[3]?.onRequestWritten?.(); throw new Error("CONNECTION_LOST"); }
    if (request?.actionId === "management:operation") return { result: { operationId: request.input.operationId, phase: "succeeded" } };
    return readHost(...args);
  });
  await openDetail();
  await act(async () => fixture.props.get("header").rightToolbar.props.onAction("uninstall"));
  await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
  const detail = fixture.props.get("detail");
  expect(detail.busy).toBe(true);
  expect(detail.managementNotice?.actions?.[0].disabled).toBe(false);
  await act(async () => detail.managementNotice.actions[0].onPress());
  const requests = fixture.wire.mock.calls.map((call) => call[2]?.[0]);
  expect(requests.filter((request) => request?.actionId === "management:begin")).toHaveLength(1);
  expect(requests.filter((request) => request?.actionId === "management:operation").map((request) => request.input.operationId)).toEqual(["screen-operation"]);
  expect(fixture.props.get("detail").managementNotice).toBeUndefined();
  expect(fixture.props.get("detail").busy).toBe(false);
});

it('offers UI consent in plugin details even when the Host has suppressed its task prompt', async () => {
  const { plugin, snapshot, controller } = managedScreen();
  Object.assign(plugin.manifest, { tools: [{ name: 'open' }], mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } } } });
  Object.assign(plugin, { uiPromptSuppressed: true });
  Object.assign(snapshot, { uiCapabilityApproval: true });
  const approveUi = vi.fn(async (_plugin: unknown, hold?: { onSettled(): void }) => hold?.onSettled());
  Object.assign(controller, { approveUi });
  await openDetail();
  const notice = fixture.props.get('detail').uiApprovalNotice;
  expect(notice.title).toBe('plugins.uiApproval.title');
  await act(async () => notice.actions[0].onPress());
  expect(approveUi).toHaveBeenCalledWith(plugin, expect.objectContaining({ guard: expect.any(Function) }));
  Object.assign(plugin, { uiCapabilityApproved: true });
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get('detail').uiApprovalNotice).toBeUndefined();
});
it('uses read-only guidance for an old Host rather than sending an unsupported page approval', async () => {
  const { plugin } = managedScreen();
  Object.assign(plugin.manifest, { tools: [{ name: 'open' }], mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } } } });
  await openDetail();
  expect(fixture.props.get('detail').uiApprovalNotice).toMatchObject({ detail: 'plugins.uiApproval.updateHost', actions: undefined });
});

it('uses Host deferral for the task prompt and skips shared-task and provider-share visitors', async () => {
  const { plugin, snapshot, controller } = managedScreen();
  Object.assign(plugin.manifest, { tools: [{ name: 'open' }], mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } } } });
  Object.assign(snapshot, { uiCapabilityApproval: true });
  const deferUi = vi.fn();
  Object.assign(controller, { deferUi });
  const props = { deviceId: 'mac', deviceName: 'Mac', active: true, online: true };
  await act(async () => root.render(createElement(PluginUiEnablePrompt, props)));
  const notice = fixture.props.get('plugins.uiApproval');
  expect(notice.actions).toHaveLength(2);
  await act(async () => notice.actions[1].onPress());
  expect(deferUi).toHaveBeenCalledWith(plugin);
  Object.assign(plugin, { uiPromptSuppressed: true });
  fixture.props.delete('plugins.uiApproval');
  await act(async () => root.render(createElement(PluginUiEnablePrompt, props)));
  expect(fixture.props.has('plugins.uiApproval')).toBe(false);
  for (const deviceId of [sharedTaskHostPeer('task', 'mac'), providerShareHostPeer('share', 'mac')]) {
    fixture.props.delete('managementScope');
    await act(async () => root.render(createElement(PluginUiEnablePrompt, { ...props, deviceId })));
    expect(fixture.props.has('managementScope')).toBe(false);
  }
});

it('refreshes task prompt suppression from the executing Host without storing a controller-local decision', async () => {
  const { plugin, snapshot } = realManagementHost();
  Object.assign(plugin.manifest, { tools: [{ name: 'open' }], mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } } } });
  Object.assign(snapshot, { uiCapabilityApproval: true });
  await act(async () => root.render(createElement(PluginUiEnablePrompt, {
    deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
  })));
  expect(fixture.props.has('plugins.uiApproval')).toBe(true);
  expect(fixture.subscribe).toHaveBeenCalledWith(expect.any(String), 'mac', ['sessions']);
  Object.assign(plugin, { uiPromptSuppressed: true });
  fixture.props.delete('plugins.uiApproval');
  await act(async () => { fixture.resourceListeners.forEach((listener) => listener('mac', { collectionId: 'plugins' })); });
  expect(fixture.props.has('plugins.uiApproval')).toBe(false);
});

function lightweightPromptHost(change: 'defer-ui' | 'approve-ui' | 'uninstall' | 'disable', delayed = false) {
  const { plugin, snapshot } = realManagementHost();
  Object.assign(plugin.manifest, { tools: [{ name: 'open' }], mcpApps: {
    ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } },
  } });
  Object.assign(snapshot, { uiCapabilityApproval: true });
  const item = { instanceKey: plugin.instanceKey, name: plugin.manifest.name,
    approvalToken: 'approved:12345678-1234-4123-8123-123456789abc' };
  let currentItem = item, snapshotReads = 0;
  let release!: (value: unknown) => void;
  const readback = new Promise(resolve => { release = resolve; });
  fixture.wire.mockImplementation(async (_id, channel, args, opts) => {
    opts?.preSend?.(); opts?.onRequestWritten?.();
    if (channel.endsWith(':manifest')) return { collections: [{ id: 'plugins', actions: [
      { id: 'management:snapshot' }, { id: 'management:ui-consent' },
    ] }] };
    const request = args[0];
    if (request.actionId === 'management:ui-consent') return { result: { version: 1, uiCapabilityApproval: true, item: currentItem } };
    if (request.actionId === 'management:snapshot') {
      if (++snapshotReads === 2 && delayed) return readback;
      return { result: snapshot };
    }
    if (request.actionId === 'management:begin') {
      expect(request.input.kind).toBe(change);
      if (change === 'defer-ui') Object.assign(plugin, { uiPromptSuppressed: true });
      if (change === 'approve-ui') Object.assign(plugin, { uiCapabilityApproved: true });
      if (change === 'uninstall') snapshot.ghosts = [];
      if (change === 'disable') plugin.enabled = false;
      return { result: { operationId: request.input.operationId, phase: 'succeeded' } };
    }
    throw new Error('Unexpected ' + request.actionId);
  });
  fixture.promptReads = createPluginPromptReads(fixture.wire, () => true);
  return { plugin, snapshot,
    release: () => release({ result: snapshot }),
    newerItem: () => { currentItem = { ...item, instanceKey: 'other-plugin', name: 'New pending plugin' }; return currentItem; },
  };
}
it.each(['defer-ui', 'approve-ui', 'uninstall', 'disable'] as const)(
  'fresh full readback hides an older lightweight prompt after %s without a push', async change => {
    vi.useFakeTimers();
    const h = lightweightPromptHost(change);
    const container = document.createElement('div'); const localRoot = createRoot(container);
    try {
      await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
        deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
      })));
      expect(container.textContent).toContain('plugins.uiApproval.title');
      expect(fixture.wire.mock.calls.filter(c => c[2]?.[0]?.actionId === 'management:snapshot')).toHaveLength(0);
      await act(async () => {
        if (change === 'uninstall') await fixture.props.get('observedManagement').controller.uninstall(h.plugin);
        else if (change === 'disable') await fixture.props.get('observedManagement').controller.setEnabled(h.plugin, false);
        else fixture.props.get('plugins.uiApproval').actions[change === 'defer-ui' ? 1 : 0].onPress();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fixture.props.get('observedManagement').state.outcome).toBe('succeeded');
      const actions = fixture.wire.mock.calls.map(c => c[2]?.[0]?.actionId);
      expect(actions.filter(a => a === 'management:begin')).toHaveLength(1);
      expect(actions.filter(a => a === 'management:snapshot')).toHaveLength(2);
      expect(container.textContent).not.toContain('plugins.uiApproval.title');
      const newer = h.newerItem();
      await act(async () => {
        fixture.resourceListeners.forEach(listener => listener('mac', { collectionId: 'plugins' }));
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(container.textContent).toContain('plugins.uiApproval.title');
      expect(fixture.props.get('observedManagement').state.uiConsent?.item).toEqual(newer);
      expect(fixture.wire.mock.calls.filter(c => c[2]?.[0]?.actionId === 'management:snapshot')).toHaveLength(2);
    } finally {
      act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers();
    }
  },
);
it('a newer lightweight prompt wins over a late full readback response', async () => {
  vi.useFakeTimers();
  const h = lightweightPromptHost('defer-ui', true);
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    await act(async () => {
      fixture.props.get('plugins.uiApproval').actions[1].onPress();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fixture.wire.mock.calls.filter(c => c[2]?.[0]?.actionId === 'management:snapshot')).toHaveLength(2);
    const newer = h.newerItem();
    await act(async () => {
      fixture.resourceListeners.forEach(listener => listener('mac', { collectionId: 'plugins' }));
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(fixture.props.get('observedManagement').state.uiConsent?.item).toEqual(newer);
    await act(async () => { h.release(); await vi.advanceTimersByTimeAsync(0); });
    expect(container.textContent).toContain('plugins.uiApproval.title');
    expect(fixture.props.get('observedManagement').state.uiConsent?.item).toEqual(newer);
  } finally {
    act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers();
  }
});

function consentReceiptHost(action: 'defer-ui' | 'approve-ui', running = false) {
  const h = lightweightPromptHost(action);
  const normal = fixture.wire.getMockImplementation()!;
  const originalItem = { instanceKey: h.plugin.instanceKey, name: h.plugin.manifest.name,
    approvalToken: 'approved:12345678-1234-4123-8123-123456789abc' };
  let item = originalItem, fullReads = 0;
  let finish!: (value: unknown) => void, failReadback!: (error: Error) => void, completeReadback!: (value: unknown) => void;
  const begin = new Promise(resolve => { finish = resolve; });
  const readback = new Promise((resolve, reject) => { completeReadback = resolve; failReadback = reject; });
  let delayedConsent: Promise<unknown> | undefined;
  fixture.wire.mockImplementation(async (id, channel, args, options) => {
    options?.preSend?.(); options?.onRequestWritten?.();
    const request = args?.[0];
    if (request?.actionId === 'management:ui-consent') {
      const response = { result: { version: 1, uiCapabilityApproval: true, item } };
      if (delayedConsent) { const gate = delayedConsent; delayedConsent = undefined; await gate; }
      return response;
    }
    if (request?.actionId === 'management:snapshot' && ++fullReads > 1) return readback;
    if (request?.actionId === 'management:begin') {
      expect(request.input.kind).toBe(action);
      return running ? { result: { operationId: 'screen-operation', phase: 'running' } } : begin;
    }
    if (request?.actionId === 'management:operation') return begin;
    return normal(id, channel, args, options);
  });
  const refresh = async () => act(async () => {
    fixture.resourceListeners.forEach(listener => listener('mac', { collectionId: 'plugins' }));
    await vi.advanceTimersByTimeAsync(250);
  });
  return { ...h, originalItem, refresh,
    show: (next: typeof item) => { item = next; },
    finish: async (phase: 'succeeded' | 'failed' | 'cancelled') => act(async () => {
      finish({ result: { operationId: 'screen-operation', phase } });
      if (running) void fixture.props.get('observedManagement').controller.reconcile();
      await vi.advanceTimersByTimeAsync(0);
    }),
    failReadback: async () => act(async () => { failReadback(new Error('INVOKE_TIMEOUT')); await vi.advanceTimersByTimeAsync(0); }),
    completeReadback: async () => act(async () => {
      completeReadback({ result: { ...h.snapshot, ghosts: [{ ...h.plugin, uiPromptSuppressed: true }] } });
      await vi.advanceTimersByTimeAsync(0);
    }),
    delayConsent: () => {
      let release!: () => void;
      delayedConsent = new Promise<void>(resolve => { release = resolve; });
      return async () => act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    },
  };
}
it.each([
  ['defer-ui', 'succeeded', false], ['approve-ui', 'succeeded', false],
  ['defer-ui', 'succeeded', true], ['approve-ui', 'succeeded', true],
  ['defer-ui', 'failed', true], ['approve-ui', 'cancelled', true],
] as const)('consent receipt %s/%s handles failed readback (lightweight=%s)', async (action, phase, lightweight) => {
  vi.useFakeTimers();
  const h = consentReceiptHost(action, lightweight);
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    expect(container.textContent).toContain('plugins.uiApproval.title');
    await act(async () => {
      fixture.props.get('plugins.uiApproval').actions[action === 'defer-ui' ? 1 : 0].onPress();
      await vi.advanceTimersByTimeAsync(0);
    });
    if (lightweight) await h.refresh();
    await h.finish(phase);
    expect(container.textContent.includes('plugins.uiApproval.title')).toBe(phase !== 'succeeded');
    await h.failReadback();
    expect(fixture.props.get('observedManagement').state).toMatchObject({ outcome: phase, errorCode: 'INVOKE_TIMEOUT' });
    expect(container.textContent.includes('plugins.uiApproval.title')).toBe(phase !== 'succeeded');
  } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers(); }
});
it.each(['other-instance', 'new-revision'] as const)('consent receipt leaves a different %s hint intact', async identity => {
  vi.useFakeTimers();
  const h = consentReceiptHost('defer-ui', true);
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    await act(async () => { fixture.props.get('plugins.uiApproval').actions[1].onPress(); await vi.advanceTimersByTimeAsync(0); });
    const next = { ...h.originalItem, ...(identity === 'other-instance'
      ? { instanceKey: '_ns__other__demo' }
      : { approvalToken: 'approved:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }) };
    h.show(next); await h.refresh();
    await h.finish('succeeded'); await h.failReadback();
    expect(fixture.props.get('observedManagement').state).toMatchObject({ outcome: 'succeeded', errorCode: 'INVOKE_TIMEOUT' });
    expect(container.textContent).toContain('plugins.uiApproval.title');
    expect(fixture.props.get('observedManagement').state.uiConsent.item).toEqual(next);
  } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers(); }
});
it('consent receipt fences an older in-flight hint but allows a later lightweight read', async () => {
  vi.useFakeTimers();
  const h = consentReceiptHost('defer-ui', true);
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    await act(async () => { fixture.props.get('plugins.uiApproval').actions[1].onPress(); await vi.advanceTimersByTimeAsync(0); });
    const releaseOld = h.delayConsent(); await h.refresh();
    await h.finish('succeeded'); await h.failReadback();
    await releaseOld();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(container.textContent).not.toContain('plugins.uiApproval.title');
    const newer = { ...h.originalItem, approvalToken: 'approved:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
    h.show(newer); await h.refresh();
    expect(container.textContent).toContain('plugins.uiApproval.title');
    expect(fixture.props.get('observedManagement').state.uiConsent.item).toEqual(newer);
  } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers(); }
});

it.each([
  ['other-instance', false], ['new-revision', false], ['consumed', false],
  ['other-instance', true], ['new-revision', true], ['consumed', true],
] as const)('failed readback recovers the displaced %s hint (readback fails first=%s)', async (identity, failsFirst) => {
  vi.useFakeTimers();
  const h = consentReceiptHost('approve-ui', true);
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    await act(async () => { fixture.props.get('plugins.uiApproval').actions[0].onPress(); await vi.advanceTimersByTimeAsync(0); });
    const next = { ...h.originalItem, ...(identity === 'other-instance'
      ? { instanceKey: '_ns__other__demo' }
      : identity === 'new-revision' ? { approvalToken: 'approved:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } : {}) };
    h.show(next);
    const release = h.delayConsent(); await h.refresh();
    await h.finish('succeeded');
    if (failsFirst) await h.failReadback();
    await release();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    if (!failsFirst) {
      expect(container.textContent).not.toContain('plugins.uiApproval.title');
      await h.failReadback();
    }
    expect(fixture.props.get('observedManagement').state).toMatchObject({ outcome: 'succeeded', errorCode: 'INVOKE_TIMEOUT' });
    expect(container.textContent.includes('plugins.uiApproval.title')).toBe(identity !== 'consumed');
    if (identity !== 'consumed') expect(fixture.props.get('observedManagement').state.uiConsent.item).toEqual(next);
    const count = fixture.wire.mock.calls.filter(c => c[2]?.[0]?.actionId === 'management:ui-consent').length;
    expect(count).toBe(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(fixture.wire.mock.calls.filter(c => c[2]?.[0]?.actionId === 'management:ui-consent')).toHaveLength(count);
  } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers(); }
});

it.each(['full-success', 'newer-lightweight'] as const)(
  'displaced hint recovery does not override %s', async winner => {
    vi.useFakeTimers();
    const h = consentReceiptHost('approve-ui', true);
    const container = document.createElement('div'); const localRoot = createRoot(container);
    try {
      await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
        deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
      })));
      await act(async () => { fixture.props.get('plugins.uiApproval').actions[0].onPress(); await vi.advanceTimersByTimeAsync(0); });
      h.show({ ...h.originalItem, instanceKey: 'pending-b' });
      const release = h.delayConsent(); await h.refresh();
      await h.finish('succeeded'); await release();
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      if (winner === 'full-success') {
        await h.completeReadback();
        expect(container.textContent).not.toContain('plugins.uiApproval.title');
        expect(fixture.props.get('observedManagement').state.uiConsent).toBeNull();
      } else {
        const latest = { ...h.originalItem, instanceKey: 'pending-c' };
        h.show(latest); await h.refresh();
        await h.failReadback();
        expect(container.textContent).toContain('plugins.uiApproval.title');
        expect(fixture.props.get('observedManagement').state.uiConsent.item).toEqual(latest);
      }
    } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers(); }
  },
);

it('keeps compact consent actionable when the Host adds manifest and unknown item fields', async () => {
  vi.useFakeTimers();
  const { plugin } = lightweightPromptHost('approve-ui');
  const normal = fixture.wire.getMockImplementation()!;
  fixture.wire.mockImplementation(async (id, channel, args, options) => {
    const response = await normal(id, channel, args, options);
    if (args?.[0]?.actionId === 'management:ui-consent') return { ...response, result: {
      ...response.result, futureTopLevel: 'preserved', item: { ...response.result.item,
        manifest: { description: 'Additional Host metadata' }, futureItemField: { version: 2 },
      },
    } };
    return response;
  });
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    expect(container.textContent).toContain('plugins.uiApproval.title');
    const notice = fixture.props.get('plugins.uiApproval');
    expect(notice.actions.map((action: { label: string }) => action.label)).toEqual([
      'plugins.uiApproval.enable', 'plugins.uiApproval.later',
    ]);
    const { state, controller } = fixture.props.get('observedManagement');
    expect(state.uiConsent.futureTopLevel).toBe('preserved');
    const approve = vi.spyOn(controller, 'approveUiFromConsent');
    await act(async () => { notice.actions[0].onPress(); await vi.advanceTimersByTimeAsync(0); });
    expect(approve).toHaveBeenCalledWith({ instanceKey: plugin.instanceKey, name: plugin.manifest.name,
      approvalToken: 'approved:12345678-1234-4123-8123-123456789abc' });
    const begins = fixture.wire.mock.calls.filter(call => call[2]?.[0]?.actionId === 'management:begin');
    expect(begins).toHaveLength(1);
    expect(begins[0][2][0]).toMatchObject({ resourceRef: { id: plugin.instanceKey }, input: {
      kind: 'approve-ui', expectedInstalledApproval: 'approved:12345678-1234-4123-8123-123456789abc', uiConsentVersion: 1,
    } });
    expect(fixture.props.get('observedManagement').state.outcome).toBe('succeeded');
  } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.restoreAllMocks(); vi.useRealTimers(); }
});

it.each(['hidden', 'background'] as const)('stops shared hint follow-ups with no active consumers (%s)', async mode => {
  vi.useFakeTimers();
  lightweightPromptHost('approve-ui');
  const normal = fixture.wire.getMockImplementation()!;
  const releases: Array<() => void> = [];
  let stateReads = 0, manifests = 0;
  fixture.wire.mockImplementation(async (id, channel, args, opts) => {
    if (channel.endsWith(':manifest')) manifests++;
    const response = await normal(id, channel, args, opts);
    if (args?.[0]?.actionId === 'management:ui-consent' && ++stateReads <= 2)
      await new Promise<void>(resolve => releases.push(resolve));
    return response;
  });
  const first = createRoot(document.createElement('div')), second = createRoot(document.createElement('div'));
  const prompt = (active: boolean) => createElement(PluginUiEnablePrompt, { deviceId: 'mac', deviceName: 'Mac', online: true, active });
  try {
    await act(async () => { first.render(prompt(true)); second.render(prompt(true)); await vi.advanceTimersByTimeAsync(0); });
    expect(stateReads).toBe(1);
    await act(async () => first.render(prompt(false)));
    fixture.promptReads!.invalidate('mac', {});
    await act(async () => { releases[0](); await vi.advanceTimersByTimeAsync(250); });
    expect(stateReads).toBe(2);
    fixture.promptReads!.invalidate('mac', {});
    if (mode === 'background') {
      await act(async () => { releases[1](); await vi.advanceTimersByTimeAsync(0); });
    }
    await act(async () => {
      if (mode === 'hidden') second.render(prompt(false));
      else fixture.appStateListeners.forEach(listener => listener('background'));
    });
    fixture.promptReads!.invalidate('mac', {});
    await act(async () => { releases[1](); await vi.advanceTimersByTimeAsync(1000); });
    expect(stateReads).toBe(2);
    expect(manifests).toBe(2);
    await act(async () => {
      if (mode === 'hidden') second.render(prompt(true));
      else fixture.appStateListeners.forEach(listener => listener('active'));
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(stateReads).toBe(3);
    expect(manifests).toBe(3);
  } finally { act(() => { first.unmount(); second.unmount(); }); fixture.promptReads = null; vi.useRealTimers(); }
});

it("looks for computers again when the market is refreshed without one", async () => {
  fixture.devicesFailed = true;
  marketWire(() => { throw new Error("no computer to read"); });
  await openMarket();
  expect(shownMarket().status).toBe("noComputer");
  fixture.devicesRefresh.mockClear();
  await act(async () => { await shownMarket().refresh(); });
  expect(fixture.devicesRefresh).toHaveBeenCalledTimes(1);
});
it("filters the phone market by purpose within the chosen source", async () => {
  marketWire(request => request.input?.read === "capabilities" ? { catalogPaging: true }
    : request.input?.query?.cursor ? marketPage([{ ...marketItem("new-art-tool", "Art"), marketCategory: "creative" }])
    : { ...marketPage([marketItem("new-plugin", "New plugin")]), nextCursor: "second" });
  await openMarket();
  await act(async () => shownMarket().setCategory("creative"));
  expect(shownMarket().items.map((item: any) => item.name)).toEqual(["Art"]);
  expect(shownMarket().total).toBe(1);
  await act(async () => shownMarket().setCategory("other"));
  expect(shownMarket().items.map((item: any) => item.name)).toEqual(["New plugin"]);
});

it.each(["focus", "computer"])("recovers a shared plugin after changing %s during the lookup", async change => {
  const pluginId = "c" + "1".repeat(24);
  fixture.sharedPlugin = pluginId;
  fixture.extraDevices = [{ deviceId: "pc", name: "PC", platform: "win32", remoteControlEnabled: true }];
  let finish!: (id: string) => void;
  vi.mocked(groupPluginMarketId).mockReset().mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; })).mockResolvedValueOnce(pluginId);
  const item = { ...marketItem("demo", "Shared tool"), pluginId };
  const requests = marketWire(request => {
    if (request.actionId === "management:market-detail") return {
      ...item, manifest: { schemaVersion: 3, id: "demo", name: item.name, version: "1" },
    };
    return request.input?.read === "capabilities" ? { catalogPaging: true } : marketPage([]);
  });
  await act(async () => root.render(createElement(PluginsScreen)));
  await settle();
  if (change === "computer") await act(async () => shownMarket().selectDevice("pc"));
  else {
    fixture.focused = false;
    await act(async () => root.render(createElement(PluginsScreen)));
  }
  await act(async () => finish(pluginId));
  fixture.focused = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  await settle();
  expect(requests.filter(r => r.actionId === "management:market-detail").map(r => r.device)).toEqual([change === "computer" ? "pc" : "mac"]);
  expect(element.textContent).toContain("Shared tool");
});

it("opens the shared organization plugin only through the authorized device market", async () => {
  const pluginId = "c" + "5".repeat(24);
  fixture.sharedOrganizationPlugin = pluginId;
  const item = { ...marketItem("demo", "Organization tool"), pluginId, namespace: "demo-org", scope: "organization", organizationId: "org" };
  const requests = marketWire(request => {
    if (request.actionId === "management:market-detail") return {
      ...item, manifest: { schemaVersion: 3, id: "demo", name: item.name, version: "1", namespace: "demo-org" },
    };
    if (request.input?.read === "capabilities") return { catalogPaging: true };
    return marketPage([]);
  });
  await act(async () => root.render(createElement(PluginsScreen)));
  await settle();
  expect(requests.filter(r => r.actionId === "management:market-detail").map(r => r.input.pluginId)).toEqual([pluginId]);
  expect(element.textContent).toContain("Organization tool");
  expect(requests.some(r => r.actionId === "management:begin")).toBe(false);
});

it.each(["absent", "offline", "outdated"])("opens native public card details without installing when the computer is %s", async mode => {
  fixture.sharedPlugin = "c" + "2".repeat(24);
  fixture.devicesAbsent = mode === "absent";
  fixture.online = mode !== "offline";
  vi.mocked(readPublicGroupPlugin).mockResolvedValueOnce({ name: "Code reader", description: "Read a pull request",
    author: "Example", currentRelease: { version: "2.1.0" } } as Awaited<ReturnType<typeof readPublicGroupPlugin>>);
  const requests = marketWire(() => { throw new Error("[INVALID_PARAMS] Invalid plugin management request"); });
  await act(async () => root.render(createElement(PluginsScreen)));
  await settle();
  expect(readPublicGroupPlugin).toHaveBeenCalledWith(fixture.sharedPlugin);
  expect(element.textContent).toContain("Code reader");
  expect(element.textContent).toContain("Read a pull request");
  expect(element.textContent).toContain("2.1.0");
  expect(requests.some(request => request.actionId === "management:begin")).toBe(false);
  expect(fixture.openURL).not.toHaveBeenCalled();
});

it.each(["absent", "offline", "outdated"])("offers the public share page when the computer is %s", async mode => {
  fixture.sharedPlugin = "c" + "2".repeat(24);
  fixture.sharedPluginShareId = "a".repeat(32);
  fixture.devicesAbsent = mode === "absent";
  fixture.online = mode !== "offline";
  marketWire(() => { throw new Error("[INVALID_PARAMS] Invalid plugin management request"); });
  await act(async () => root.render(createElement(PluginsScreen)));
  await settle();
  expect(fixture.openURL).not.toHaveBeenCalled();
  await act(async () => element.querySelector<HTMLButtonElement>('[data-testid="plugins.openGroupShare"]')!.click());
  expect(fixture.openURL).toHaveBeenCalledWith("https://share.invalid/s/" + fixture.sharedPluginShareId);
});

it("opens the shared public plugin directly even when it is absent from the market page and does not install", async () => {
  const pluginId = "c" + "1".repeat(24);
  fixture.sharedPlugin = "c" + "2".repeat(24);
  vi.mocked(groupPluginMarketId).mockResolvedValueOnce(pluginId);
  const item = { ...marketItem("demo", "Shared tool"), pluginId };
  const requests = marketWire(request => {
    if (request.actionId === "management:market-detail") return {
      ...item, manifest: { schemaVersion: 3, id: "demo", name: item.name, version: "1" },
    };
    if (request.input?.read === "capabilities") return { catalogPaging: true };
    return marketPage([]);
  });
  await act(async () => root.render(createElement(PluginsScreen)));
  await settle();
  expect(groupPluginMarketId).toHaveBeenCalledWith(fixture.sharedPlugin);
  expect(requests.filter(r => r.actionId === "management:market-detail").map(r => r.input.pluginId)).toEqual([pluginId]);
  expect(element.textContent).toContain("Shared tool");
  expect(requests.some(r => r.actionId === "management:begin")).toBe(false);
});

it("asks to update an older computer instead of reading its whole market", async () => {
  const requests = marketWire((request) => {
    if (request.input?.read === "capabilities") throw new Error("[INVALID_PARAMS] Invalid plugin management request");
    throw new Error("unexpected market read");
  });
  await openMarket();
  expect(shownMarket().status).toBe("outdated");
  expect(requests.map((request) => request.input)).toEqual([{ read: "capabilities" }]);
});
it.each(["computer", "account"])("drops a late market page after switching the %s", async (change) => {
  fixture.extraDevices = [{ deviceId: "pc", name: "PC", platform: "win32", remoteControlEnabled: true }];
  let releaseLate!: (value: unknown) => void;
  const late = new Promise((resolve) => { releaseLate = resolve; });
  marketWire((request) => request.input?.read === "capabilities" ? { catalogPaging: true }
    : request.device === "mac" ? late : marketPage([marketItem("pc-only", "PC only")]));
  await openMarket();
  expect(shownMarket().target.deviceId).toBe("mac");
  if (change === "computer") await act(async () => shownMarket().selectDevice("pc"));
  else fixture.owner = false;
  await settle();
  await act(async () => releaseLate(marketPage([marketItem("stale", "Stale")])));
  await settle();
  expect(shownMarket().items.map((item: any) => item.name)).toEqual(change === "computer" ? ["PC only"] : []);
});
it("installs from the market through the existing consent sheet; its result is listed and opens the new installed detail", async () => {
  const item = marketItem("demo", "Demo");
  const manifest = { schemaVersion: 3, id: "demo", name: "Demo", version: "1" };
  let installed = false;
  const requests = marketWire((request) => {
    switch (request.actionId) {
      case "management:snapshot":
        if (request.input?.read === "capabilities") return { catalogPaging: true };
        if (request.input?.read === "catalog") return marketPage([item]);
        return { version: 1, market: { items: installed ? [{ ...item, installState: "installed", installedOperationId: "screen-operation", installedOperationAttribution: "self" }] : [],
          unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] },
          ghosts: installed ? [{ instanceKey: "_root__demo", namespace: null, manifest, enabled: true,
            approval: { state: "approved", revision: "12345678-1234-4123-8123-123456789abc" } }] : [] };
      case "management:market-detail": return { ...item, manifest };
      case "management:begin": return { operationId: request.input.operationId, phase: "confirmation", consent: {
        requestId: "consent", initiator: "user", origin: "market",
        facts: { kind: "install", ghostId: "demo", name: "Demo", version: "1", permissions: [] } } };
      case "management:answer": installed = true; return { operationId: request.input.operationId, phase: "succeeded" };
      default: throw new Error("unexpected " + request.actionId);
    }
  });
  await openMarket();
  await act(async () => { const market = shownMarket(); market.install(market.items[0]); market.install(market.items[0]); });
  await settle(14);
  const sheet = fixture.props.get("confirmation");
  expect(sheet.state.outcome).toBe("confirmation");
  expect(shownMarket().rowState(item)).toEqual({ kind: "waiting" });
  await act(async () => sheet.controller.answer(true));
  await settle(14);
  expect(requests.find((request) => request.actionId === "management:begin")).toMatchObject({ resourceRef: undefined,
    input: { kind: "install", pluginId: "market/demo", expectedReleaseId: "demo@1" } });
  expect(requests.find((request) => request.actionId === "management:begin")!.input).not.toHaveProperty("expectedInstalledApproval");
  expect(requests.filter((request) => request.actionId === "management:begin")).toHaveLength(1);
  const snapshots = requests.filter((request) => request.actionId === "management:snapshot").map((request) => request.input?.read);
  expect(snapshots.filter((read) => read === undefined)).toEqual([]);
  expect(snapshots.filter((read) => read === "installed")).toHaveLength(5);
  const answeredAt = requests.findIndex((request) => request.actionId === "management:answer");
  expect(requests.slice(answeredAt).filter((request) => request.actionId === "management:snapshot" && request.input?.read === "installed")).toHaveLength(2);
  expect(fixture.props.get("header").title).not.toBe("Demo");
  expect(shownMarket().installBusy).toBe(false);
  expect(provenDemo()).toBe(true);
  expect((await topNotice())?.title).toBe("plugins.checks.settledOne");
  await goToInstalledFromResult();
  expect(fixture.read.mock.calls.some((call: any[]) => call[2]?.id === "_root__demo")).toBe(false);
});

it.each([["android", 1], ["ios", 1]] as const)("on %s, starting a market install lets go of the focused search field (%s time)", async (platform, times) => {
  fixture.platform = platform;
  const blur = vi.fn();
  const item = marketItem("demo", "Demo");
  marketWire(async (request) => {
    switch (request.actionId) {
      case "management:snapshot":
        if (request.input?.read === "capabilities") return { catalogPaging: true };
        if (request.input?.read === "catalog") return marketPage([item]);
        return managementSnapshot(false);
      case "management:market-detail": return { ...item, manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
      case "management:begin": return demoConsent(request);
      default: throw new Error("unexpected " + request.actionId);
    }
  });
  await act(async () => root.render(createElement(PluginsScreen)));
  if (platform === "android") await act(async () => fixture.props.get("segment").onChange("market"));
  else await act(async () => fixture.props.get("directory").onSegmentChange("market"));
  if (platform === "ios") fixture.props.get("stack").headerSearchBarOptions.ref.current = { setText: vi.fn(), blur };
  await settle(14);
  const press = async () => {
    const button = element.querySelector(`[data-testid="plugins.market.install.${item.pluginId}"]`) as HTMLButtonElement | null;
    if (platform === "android") { if (button) await act(async () => button.click()); }
    else await act(async () => shownMarket().install(shownMarket().items[0]));
  };
  await press();
  await settle(14);
  expect(fixture.keyboardDismiss).toHaveBeenCalledTimes(times);
  if (platform === "ios") expect(blur, "the native search bar lets go of focus").toHaveBeenCalledTimes(1);
  if (platform === "android") expect(element.querySelector(`[data-testid="plugins.market.progress.${item.pluginId}"]`), "the install is under way").not.toBeNull();
  else expect(shownMarket().installBusy, "the install is under way").toBe(true);
  await press();
  expect(fixture.keyboardDismiss).toHaveBeenCalledTimes(times);
  if (platform === "ios") expect(blur).toHaveBeenCalledTimes(1);
});
it.each([
  ["this install, proven", { installedOperationId: "screen-operation", installedOperationAttribution: "self" }, null],
  ["not attributable (②)", { installedOperationAttribution: "unattributed" }, "plugins.checks.result.unconfirmed"],
  ["an older computer (③)", {}, "plugins.checks.result.legacyHost"],
] as const)("settles a market install as soon as the computer is read after it: %s", async (_name, evidence, said) => {
  const item = marketItem("demo", "Demo");
  const manifest = { schemaVersion: 3, id: "demo", name: "Demo", version: "1" };
  let installed = false;
  const requests = marketWire(async (request) => {
    switch (request.actionId) {
      case "management:snapshot":
        if (request.input?.read === "capabilities") return { catalogPaging: true };
        if (request.input?.read === "catalog") return marketPage([item]);
        return { version: 1, market: { items: installed ? [{ ...item, installState: "installed", ...evidence }] : [],
          unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] },
          ghosts: installed ? [{ instanceKey: "_root__demo", namespace: null, manifest, enabled: true,
            approval: { state: "approved", revision: "12345678-1234-4123-8123-123456789abc" } }] : [] };
      case "management:market-detail": return { ...item, manifest };
      case "management:begin": return demoConsent(request);
      case "management:answer": installed = true; return { operationId: request.input.operationId, phase: "succeeded" };
      default: throw new Error("unexpected " + request.actionId);
    }
  });
  await openMarket();
  await act(async () => shownMarket().install(shownMarket().items[0]));
  await settle(14);
  fixture.alert.mockClear();
  await act(async () => fixture.props.get("confirmation").controller.answer(true));
  await settle(14);
  expect(shownMarket().installBusy).toBe(false);
  expect(fixture.props.get("header").title).not.toBe("Demo");
  expect(fixture.alert.mock.calls.filter((call) => String(call[1]).startsWith("plugins.checks.result."))).toEqual([]);
  expect(provenDemo()).toBe(said === null);
  const notice = await topNotice();
  expect(notice?.title).toBe("plugins.checks.settledOne");
  await act(async () => notice!.onPress());
  await settle(6);
  expect({ text: sheetControl("plugins.checks")?.textContent ?? "", installed: !!sheetControl("plugins.checks.showInstalled") })
    .toMatchObject({ text: expect.stringContaining(said ?? "plugins.checks.result.succeeded"), installed: true });
  expect(requests.filter((request) => request.actionId === "management:begin")).toHaveLength(1);
});

it("installs from a custom Git market with the Host's manifest check; its result opens the new installed detail", async () => {
  const { publisherKind: _server, ...base } = marketItem("repo-tools", "Repo Tools");
  const source = { kind: "git", repository: "github.com/demo-org/demo-git-market", sourceId: "DemoGitMarketSource001" };
  const item = { ...base, pluginId: "custom-market:Demo%20Git%20Market/repo-tools", sourceType: "git-market", sourceMarketName: "Demo Git Market",
    sourceIdentity: source };
  const manifest = { schemaVersion: 3, id: "repo-tools", name: "Repo Tools", version: "1", node: { entry: "worker.cjs", protocol: "json-rpc-stdio" } };
  let installed = false;
  const requests = marketWire((request) => {
    switch (request.actionId) {
      case "management:snapshot":
        if (request.input?.read === "capabilities") return { catalogPaging: true };
        if (request.input?.read === "catalog") return { ...marketPage(installed ? [] : [item]), customSourceNames: ["Demo Git Market"] };
        return { version: 1, market: { items: installed ? [{ ...item, installState: "installed", installedOperationId: "screen-operation", installedOperationAttribution: "self" }] : [],
          unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] },
          ghosts: installed ? [{ instanceKey: "_root__repo-tools", namespace: null, manifest, enabled: true,
            approval: { state: "approved", revision: "12345678-1234-4123-8123-123456789abc" } }] : [] };
      case "management:market-detail": return { ...item, manifest };
      case "management:begin": return { operationId: request.input.operationId, phase: "confirmation", consent: {
        requestId: "consent", initiator: "user", origin: "custom-market", originLabel: "Demo Git Market", originSource: source,
        installationSource: { kind: "third-party" },
        facts: { kind: "install", ghostId: "repo-tools", name: "Repo Tools", version: "1",
          permissions: [{ key: "node:execute", kind: "node", labelKey: "nodeRuntime", detailKey: "nodeRuntimeDetail" }] } } };
      case "management:answer": installed = true; return { operationId: request.input.operationId, phase: "succeeded" };
      default: throw new Error("unexpected " + request.actionId);
    }
  });
  await openMarket();
  await act(async () => shownMarket().setFilter("custom"));
  await settle();
  await act(async () => shownMarket().install(shownMarket().items[0]));
  await settle(14);
  expect(requests.find((request) => request.actionId === "management:begin")!.input).toMatchObject({
    kind: "install", pluginId: item.pluginId, expectedReleaseId: item.releaseId, expectedManifest: manifest });
  const sheet = fixture.props.get("confirmation");
  expect(sheet.state.receipt.consent).toMatchObject({ origin: "custom-market", originLabel: "Demo Git Market", originSource: source });
  await act(async () => sheet.controller.answer(true));
  await settle(14);
  await goToInstalledFromResult();
  expect(fixture.read.mock.calls.some((call: any[]) => call[2]?.id === "_root__repo-tools")).toBe(false);
});

it("keeps the shown market rows when the same page is pulled to refresh", async () => {
  const item = marketItem("demo", "Demo");
  marketWire((request) => request.input?.read === "capabilities" ? { catalogPaging: true } : marketPage([item]));
  await openMarket();
  expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Demo"]);
  await act(async () => { await shownMarket().refresh(); });
  await settle();
  expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Demo"]);
});
it("stops chaining empty publisher pages after three extra reads", async () => {
  const community = { ...marketItem("community", "Community"), publisherKind: "personal" };
  let page = 0;
  const requests = marketWire((request) => request.input?.read === "capabilities" ? { catalogPaging: true }
    : request.input?.query?.counts ? { ...marketPage([]), counts: null }
      : { ...marketPage([{ ...community, pluginId: `market/c${page}`, ghostId: `c${page}` }]), nextCursor: `cursor-${++page}` });
  await openMarket();
  await settle(20);
  const pages = requests.filter((request) => request.input?.read === "catalog" && !request.input.query.counts);
  expect(pages).toHaveLength(4);
  expect(shownMarket()).toMatchObject({ status: "ready", hasMore: true, items: [] });
});
describe("older Host custom market without a repository identity", () => {
  const { publisherKind: _server, ...base } = marketItem("legacy", "Legacy");
  const source = { kind: "git", repository: "github.com/acme/market", sourceId: "SourceA_0123456789abcd" };
  const wire = (listSource: unknown, detailSource: unknown) => marketWire((request) => {
    const item = { ...base, pluginId: "custom:Team/legacy", sourceType: "git-market", sourceMarketName: "Team",
      ...(listSource ? { sourceIdentity: listSource } : {}) };
    switch (request.actionId) {
      case "management:snapshot":
        if (request.input?.read === "capabilities") return { catalogPaging: true };
        if (request.input?.read === "catalog") return { ...marketPage([item]), customSourceNames: ["Team"] };
        return managementSnapshot(false);
      case "management:market-detail": {
        const { sourceIdentity: _list, ...rest } = item;
        return { ...rest, ...(detailSource ? { sourceIdentity: detailSource } : {}),
          manifest: { schemaVersion: 3, id: "legacy", name: "Legacy", version: "1" } };
      }
      case "management:begin": throw new Error("begin must not be sent");
      default: throw new Error("unexpected " + request.actionId);
    }
  });
  it("offers no install from the phone and sends nothing when Install is pressed anyway", async () => {
    const requests = wire(undefined, undefined);
    await openMarket();
    await act(async () => shownMarket().setFilter("custom"));
    await settle();
    const [item] = shownMarket().items;
    expect(shownMarket().rowState(item)).toEqual({ kind: "sourceUnverified" });
    await act(async () => shownMarket().install(item));
    await settle(14);
    expect(shownMarket()).toMatchObject({ installBusy: false });
    expect(requests.some((request) => request.actionId === "management:begin" || request.actionId === "management:market-detail")).toBe(false);
  });
  it("stops before begin when the detail read at install time no longer names the repository", async () => {
    const requests = wire(source, undefined);
    await openMarket();
    await act(async () => shownMarket().setFilter("custom"));
    await settle();
    const [item] = shownMarket().items;
    expect(shownMarket().rowState(item)).toEqual({ kind: "idle" });
    await act(async () => shownMarket().install(item));
    await settle(14);
    expect(requests.some((request) => request.actionId === "management:market-detail")).toBe(true);
    expect(requests.some((request) => request.actionId === "management:begin")).toBe(false);
    expect(shownMarket()).toMatchObject({ installBusy: false });
    expect(shownMarket().rowState(item)).toEqual({ kind: "failed", messageKey: "plugins.market.sourceUnverified" });
  });
});

describe("market install recovery", () => {
  const item = marketItem("demo", "Demo");
  function installWire(options: { begin?: () => unknown; answer?: () => unknown; operation?: () => unknown; detail?: () => unknown; installed?: () => boolean;
    installedBy?: () => string | undefined; olderHost?: boolean }) {
    const record$ = (): Record<string, unknown> => (options.detail ? options.detail() : { ...item, installState: options.installed?.() ? "installed" : "not-installed",
      ...attributed(!!options.installed?.(), options.installedBy?.(), options.olderHost),
      manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } }) as Record<string, unknown>;
    return marketWire((request) => {
      switch (request.actionId) {
        case "management:snapshot": {
          if (request.input?.read === "capabilities") return { catalogPaging: true };
          if (request.input?.read === "catalog") return marketPage([item]);
          const { manifest: _manifest, ...record } = record$();
          return managementSnapshot(options.installed?.() ?? false, record);
        }
        case "management:market-detail": return record$();
        case "management:begin": return options.begin!();
        case "management:answer": return options.answer!();
        case "management:operation": return options.operation!();
        default: throw new Error("unexpected " + request.actionId);
      }
    });
  }
  describe("pending checks reached through the page's own controls", () => {
    const { publisherKind: _official, ...base } = marketItem("repo-tools", "Repo Tools");
    const source = { kind: "git", repository: "github.com/demo-org/demo-git-market", sourceId: "DemoGitMarketSource001" };
    const custom = { ...base, pluginId: "custom-market:Demo%20Git%20Market/repo-tools", sourceType: "git-market",
      sourceMarketName: "Demo Git Market", sourceIdentity: source };
    const official = marketItem("notes", "Notes");
    const manifest = { schemaVersion: 3, id: "repo-tools", name: "Repo Tools", version: "1" };
    const ghost = { instanceKey: "_root__repo-tools", namespace: null, manifest, enabled: true,
      approval: { state: "approved", revision: "12345678-1234-4123-8123-123456789abc" } };
    const byId = (id: string) => element.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
    async function click(id: string) {
      const control = byId(id);
      expect(control, `${id} is on screen`).not.toBeNull();
      expect(control!.disabled, `${id} is available`).toBe(false);
      await act(async () => control!.click());
      await settle(14);
    }
    function wire(world: { hide: "filter" | "paging" | "excludeInstalled" | null; installed: boolean; lookup: "consent" | "running" | "succeeded" }) {
      return requests = marketWire((request) => {
        const consent = { operationId: request.input?.operationId, phase: "confirmation", consent: {
          requestId: "consent", initiator: "user", origin: "custom-market", originLabel: "Demo Git Market", originSource: source,
          installationSource: { kind: "third-party" }, facts: { kind: "install", ghostId: "repo-tools", name: "Repo Tools", version: "1", permissions: [] } } };
        switch (request.actionId) {
          case "management:snapshot": {
            if (request.input?.read === "capabilities") return { catalogPaging: true };
            if (request.input?.read === "catalog") {
              const scope = request.input.query?.scope;
              if (world.hide === "paging") return { ...marketPage([official]), nextCursor: "page-2", customSourceNames: ["Demo Git Market"] };
              const items = scope === "custom" || scope === "all" ? (world.installed && world.hide === "excludeInstalled" ? [] : [custom]) : [official];
              return { ...marketPage(items), customSourceNames: ["Demo Git Market"] };
            }
            return { version: 1, market: { items: world.installed ? [{ ...custom, installState: "installed", installedOperationId: "screen-operation", installedOperationAttribution: "self" }] : [],
              unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] }, ghosts: world.installed ? [ghost] : [] };
          }
          case "management:market-detail": return { ...custom, manifest };
          case "management:begin": return consent;
          case "management:answer": throw new Error("[TIMEOUT] remote invoke timed out");
          case "management:operation":
            return world.lookup === "consent" ? consent : { operationId: request.input.operationId, phase: world.lookup };
          default: throw new Error("unexpected " + request.actionId);
        }
      });
    }
    let requests: MarketWireRequest[] = [];
    async function installAndAllow() {
      fixture.platform = "android";
      fixture.realConfirmation = true;
      await act(async () => root.render(createElement(PluginsScreen)));
      await act(async () => fixture.props.get("segment").onChange("market"));
      await settle(14);
      await click("plugins.market.filter");
      await click("plugins.market.filter.custom");
      await click(`plugins.market.install.${custom.pluginId}`);
      await reviewConsents();
      await click("plugins.management.allow");
    }
    const sentFor = (requests: MarketWireRequest[]) => requests
      .filter((request) => ["management:begin", "management:answer", "management:cancel", "management:operation"].includes(request.actionId!))
      .map((request) => [request.actionId, request.input?.operationId]);
    async function reopenPage() {
      await act(async () => root.render(createElement("div")));
      await settle(6);
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(14);
    }
    it.each(["filter", "paging", "excludeInstalled"] as const)(
      "opens the check from the notice and looks up only the original operation when the item is hidden by %s", async (hide) => {
        const world = { hide: null as "filter" | "paging" | "excludeInstalled" | null, installed: false, lookup: "consent" as "consent" | "running" | "succeeded" };
        const requests = wire(world);
        await installAndAllow();
        expect(sentFor(requests)).toEqual([["management:begin", "screen-operation"], ["management:answer", "screen-operation"]]);
        world.hide = hide;
        if (hide === "excludeInstalled") world.installed = true;
        await reopenPage();
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        if (hide !== "filter") { await click("plugins.market.filter"); await click("plugins.market.filter.custom"); }
        expect(byId(`plugins.market.install.${custom.pluginId}`)).toBeNull();
        expect(byId("plugins.slotHolder")?.textContent).toContain("plugins.checks.waitingOne");
        await click("plugins.slotHolder.show");
        expect(byId("plugins.checks")?.textContent).toContain("Repo Tools");
        const before = requests.length;
        world.lookup = "succeeded";
        world.installed = true;
        await click("plugins.checks.verify");
        expect(sentFor(requests.slice(before))).toEqual([["management:operation", "screen-operation"]]);
        expect(byId("plugins.checks.verify")).toBeNull();
        expect(byId("plugins.checks")?.textContent).toContain("plugins.checks.result.succeeded");
        await click("plugins.checks.close");
        expect(byId("plugins.slotHolder")).toBeNull();
        expect(sentFor(requests).filter(([action]) => action !== "management:operation"))
          .toEqual([["management:begin", "screen-operation"], ["management:answer", "screen-operation"]]);
      });
    it("keeps the check through offline, leaving and reopening the page, and looks up only the original operation on reconnect", async () => {
      const world = { hide: null, installed: false, lookup: "consent" as "consent" | "running" | "succeeded" };
      const requests = wire(world);
      await installAndAllow();
      fixture.online = false;
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(6);
      await reopenPage();
      const sentBefore = requests.length;
      expect(byId("plugins.slotHolder")?.textContent).toContain("plugins.checks.waitingOne");
      await click("plugins.slotHolder.show");
      expect(byId("plugins.checks.verify")?.disabled).toBe(true);
      expect(byId("plugins.checks")?.textContent).toContain("plugins.checks.status.offline");
      await click("plugins.checks.close");
      world.lookup = "running";
      fixture.online = true;
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(14);
      expect(sentFor(requests.slice(sentBefore))).toEqual([["management:operation", "screen-operation"]]);
      expect(sentFor(requests).filter(([action]) => action !== "management:operation"))
        .toEqual([["management:begin", "screen-operation"], ["management:answer", "screen-operation"]]);
      expect(byId("plugins.slotHolder")?.textContent).toContain("plugins.slot.holder");
    });
    it("stops tracking only on this phone: nothing is sent, the notice goes, and the plugin can be installed again", async () => {
      const world = { hide: null, installed: false, lookup: "consent" as "consent" | "running" | "succeeded" };
      const requests = wire(world);
      await installAndAllow();
      await reopenPage();
      await click("plugins.slotHolder.show");
      const before = requests.length;
      await click("plugins.checks.stop");
      expect(sentFor(requests.slice(before))).toEqual([]);
      expect(byId("plugins.checks")?.textContent).toContain("plugins.checks.result.untracked");
      await click("plugins.checks.close");
      expect(byId("plugins.slotHolder")).toBeNull();
      await act(async () => fixture.props.get("segment").onChange("market"));
      await settle(14);
      await click("plugins.market.filter");
      await click("plugins.market.filter.custom");
      expect(byId(`plugins.market.install.${custom.pluginId}`)?.disabled).toBe(false);
    });
  });
  describe("pending check state table, through the panel's own controls", () => {
    const byId = (id: string) => element.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
    async function click(id: string) {
      const control = byId(id);
      expect(control, `${id} is on screen`).not.toBeNull();
      expect(control!.disabled, `${id} is available`).toBe(false);
      await act(async () => control!.click());
      await settle(14);
    }
    type World = { operation: () => unknown; installed: boolean; installedBy?: string; snapshotFails?: number; answer?: () => unknown;
      ghosts?: () => unknown[]; marketItems?: unknown[];
      facts?: { ghosts: unknown[]; record: unknown } };
    const consentOf = (requestId = "consent") => ({ operationId: "screen-operation", phase: "confirmation", consent: {
      requestId, initiator: "user", origin: "market", facts: { kind: "install", ghostId: "demo", name: "Demo", version: "1", permissions: [] } } });
    const receipt = (phase: string, extra: object = {}) => ({ operationId: "screen-operation", phase, ...extra });
    function tableWire(world: World) {
      return marketWire((request) => {
        switch (request.actionId) {
          case "management:snapshot":
            if (request.input?.read === "capabilities") return { catalogPaging: true };
            if (request.input?.read === "catalog") return marketPage(world.installed ? [] : [item]);
            if (world.snapshotFails) { world.snapshotFails -= 1; throw hostError("TIMEOUT"); }
            if (world.facts) return { ...managementSnapshot(false), ghosts: world.facts.ghosts,
              market: { ...managementSnapshot(false).market, items: [world.facts.record] } };
            return { ...managementSnapshot(world.installed, { ...item, installState: world.installed ? "installed" : "not-installed",
              ...attributed(world.installed, world.installedBy ?? "screen-operation") }), ...(world.ghosts ? { ghosts: world.ghosts() } : {}),
              ...(world.marketItems ? { market: { ...managementSnapshot(false).market, items: world.marketItems } } : {}) };
          case "management:market-detail": if (world.facts) return { ...(world.facts.record as object),
            manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: (world.facts.record as { version: string }).version } };
            return { ...item, installState: world.installed ? "installed" : "not-installed",
            ...attributed(world.installed, world.installedBy ?? "screen-operation"), manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
          case "management:begin": throw new Error("[TIMEOUT] remote invoke timed out");
          case "management:answer": return world.answer ? world.answer() : receipt("running");
          case "management:operation": return world.operation();
          case "management:cancel": return receipt("cancelled");
          default: throw new Error("unexpected " + request.actionId);
        }
      });
    }
    const writes = (requests: MarketWireRequest[]) => requests
      .filter((request) => ["management:begin", "management:answer", "management:cancel", "management:operation"].includes(request.actionId!))
      .map((request) => request.actionId!.replace("management:", "") + ":" + request.input?.operationId);
    async function toPanel(world: World) {
      fixture.platform = "android";
      fixture.realConfirmation = true;
      const requests = tableWire(world);
      await act(async () => root.render(createElement(PluginsScreen)));
      await act(async () => fixture.props.get("segment").onChange("market"));
      await settle(14);
      await click(`plugins.market.install.${item.pluginId}`);
      world.operation = () => { throw hostError("INVALID_RESPONSE"); };
      await click(`plugins.market.install.${item.pluginId}`);
      expect(writes(requests)).toEqual(["begin:screen-operation", "operation:screen-operation"]);
      await click("plugins.slotHolder.show");
      expect(byId("plugins.checks")?.textContent).toContain("Demo");
      return requests;
    }
    async function verifyFrom(requests: MarketWireRequest[]) {
      const before = requests.length;
      await click("plugins.checks.verify");
      return () => writes(requests.slice(before));
    }
    const status = () => byId("plugins.checks")?.textContent ?? "";
    it("a consent first found by Check result stays read-only; only View and decide → Allow writes, once (maintainer 20:45 #1)", async () => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      world.operation = () => consentOf();
      const sent = await verifyFrom(requests);
      expect(sent()).toEqual(["operation:screen-operation"]);
      await settle(14);
      expect(sent()).toEqual(["operation:screen-operation"]);
      expect(status()).toContain("plugins.checks.status.awaitingYou");
      expect(byId("plugins.checks.verify")).toBeNull();
      await click("plugins.checks.decide");
      expect(sent()).toEqual(["operation:screen-operation"]);
      await reviewConsents();
      await click("plugins.management.allow");
      expect(sent()).toEqual(["operation:screen-operation", "answer:screen-operation"]);
      expect(writes(requests).filter((write) => write.startsWith("cancel") || write.startsWith("begin"))).toEqual(["begin:screen-operation"]);
    });
    const otherSourceType = (requestId = "consent") => ({ ...consentOf(requestId), consent: { ...consentOf(requestId).consent,
      origin: "custom-market", originLabel: "Team", originSource: { kind: "git", repository: "github.com/acme/market", sourceId: "SourceA_0123456789abcd" } } });
    const answers = (requests: MarketWireRequest[]) => writes(requests).filter((write) => write.startsWith("answer"));
    async function allowIsRefused(requests: MarketWireRequest[]) {
      await reviewConsents();
      const allow = byId("plugins.management.allow");
      expect(allow, "the confirmation is on screen").not.toBeNull();
      expect(allow!.disabled).toBe(true);
      await act(async () => allow!.click());
      await settle(14);
      expect(answers(requests)).toEqual([]);
      expect(element.textContent).toContain("plugins.notice.consentSource.sourceChanged");
      expect(byId("plugins.management.reject")?.disabled).toBe(false);
    }
    it("View and decide: a consent naming another source type than the one chosen writes no answer", async () => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      world.operation = () => otherSourceType();
      await verifyFrom(requests);
      await click("plugins.checks.decide");
      await allowIsRefused(requests);
    });
    it("first display: the consent begin returns names another source type, Allow writes nothing", async () => {
      fixture.platform = "android";
      fixture.realConfirmation = true;
      const world: World = { operation: () => otherSourceType(), installed: false };
      const requests = tableWire(world);
      await act(async () => root.render(createElement(PluginsScreen)));
      await act(async () => fixture.props.get("segment").onChange("market"));
      await settle(14);
      const wire = fixture.wire.getMockImplementation()!;
      fixture.wire.mockImplementation(async (device: string, channel: string, args?: any[], options?: any) =>
        args?.[0]?.actionId === "management:begin" ? transportSend(options, async () => {
          requests.push({ device, actionId: "management:begin", input: args[0].input });
          return { effects: [], result: otherSourceType() };
        }) : wire(device, channel, args, options));
      await click(`plugins.market.install.${item.pluginId}`);
      expect(writes(requests)).toEqual(["begin:screen-operation"]);
      await allowIsRefused(requests);
    });
    it("after a reconnect: the consent the lookup finds names another source type, Allow writes nothing", async () => {
      fixture.platform = "android";
      fixture.realConfirmation = true;
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = tableWire(world);
      await act(async () => root.render(createElement(PluginsScreen)));
      await act(async () => fixture.props.get("segment").onChange("market"));
      await settle(14);
      await click(`plugins.market.install.${item.pluginId}`);
      world.operation = () => otherSourceType();
      fixture.online = false;
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(14);
      fixture.online = true;
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(14);
      expect(writes(requests)).toContain("operation:screen-operation");
      await allowIsRefused(requests);
    });
    it("after a remount: the consent its row finds names another source type, Allow writes nothing", async () => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      await click("plugins.checks.close");
      await act(async () => root.render(createElement("div")));
      await settle(6);
      await act(async () => root.render(createElement(PluginsScreen)));
      await act(async () => fixture.props.get("segment").onChange("market"));
      await settle(14);
      world.operation = () => otherSourceType();
      await click("plugins.slotHolder.show");
      await verifyFrom(requests);
      await click("plugins.checks.decide");
      await allowIsRefused(requests);
    });
    it("leaving a consent the sheet showed cancels it once (the one write a gone view makes)", async () => {
      fixture.platform = "android";
      fixture.realConfirmation = true;
      const world: World = { operation: () => consentOf(), installed: false };
      const requests = marketWire((request) => request.actionId === "management:begin" ? consentOf()
        : request.actionId === "management:cancel" ? receipt("cancelled")
          : request.actionId === "management:snapshot" ? (request.input?.read === "capabilities" ? { catalogPaging: true }
            : request.input?.read === "catalog" ? marketPage([item]) : managementSnapshot(false))
            : request.actionId === "management:market-detail" ? { ...item, manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } }
              : world.operation());
      await act(async () => root.render(createElement(PluginsScreen)));
      await act(async () => fixture.props.get("segment").onChange("market"));
      await settle(14);
      await click(`plugins.market.install.${item.pluginId}`);
      expect(byId("plugins.management.allow")).not.toBeNull();
      await act(async () => root.render(createElement("div")));
      await settle(14);
      expect(writes(requests)).toEqual(["begin:screen-operation", "cancel:screen-operation"]);
    });
    it("an Allow written whose consent the computer still shows: only looks up, never answers again", async () => {
      const world: World = { operation: () => receipt("running"), installed: false, answer: () => { throw new Error("[TIMEOUT] remote invoke timed out"); } };
      const requests = await toPanel(world);
      world.operation = () => consentOf();
      const sent = await verifyFrom(requests);
      await click("plugins.checks.decide");
      await reviewConsents();
      await click("plugins.management.allow");
      await click("plugins.slotHolder.show");
      const after = requests.length;
      await click("plugins.checks.verify");
      expect(writes(requests.slice(after))).toEqual(["operation:screen-operation"]);
      expect(byId("plugins.checks.decide")).toBeNull();
      expect(sent().filter((write) => write.startsWith("answer"))).toEqual(["answer:screen-operation"]);
    });
    it("a new consent (another request id) found by a check is read-only until the person opens it", async () => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      world.operation = () => consentOf("consent-2");
      const sent = await verifyFrom(requests);
      expect(sent()).toEqual(["operation:screen-operation"]);
      expect(status()).toContain("plugins.checks.status.awaitingYou");
      expect(byId("plugins.checks.decide")).not.toBeNull();
    });
    it("running: says the computer is working on it, writes nothing", async () => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      world.operation = () => receipt("running");
      const sent = await verifyFrom(requests);
      expect(sent()).toEqual(["operation:screen-operation"]);
      expect(status()).toContain("plugins.checks.status.running");
    });
    it("succeeded: the list reads the computer, says it is done, and Go to Installed reads no instance's detail (maintainer 16:53)", async () => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      world.operation = () => receipt("succeeded");
      world.installed = true;
      const sent = await verifyFrom(requests);
      expect(sent()).toEqual(["operation:screen-operation"]);
      expect(status()).toContain("plugins.checks.result.succeeded");
      fixture.read.mockClear();
      await click("plugins.checks.showInstalled");
      expect(fixture.read).not.toHaveBeenCalled();
    });
    it("succeeded but the computer could not be read: Read again, then done with Go to Installed", async () => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      world.operation = () => receipt("succeeded");
      world.installed = true;
      world.snapshotFails = 5;
      await verifyFrom(requests);
      expect(status()).toContain("plugins.checks.result.succeededUnread");
      expect(byId("plugins.checks.showInstalled")).toBeNull();
      world.snapshotFails = 0;
      await click("plugins.checks.readAgain");
      expect(byId("plugins.checks.showInstalled")).not.toBeNull();
    });
    const situated = (situation: HostInstallSituation) => hostInstallFacts(situation, { operationId: "screen-operation",
      target: { ...item, installState: "installed" } as any, instance: demoGhost as any, next: { releaseId: "demo@2", version: "2" } });
    const afterFinal: Record<HostInstallSituation, string | null> = {
      own: null, catalogAdvanced: null,
      localReinstall: "plugins.checks.result.unconfirmed", otherControllerReinstall: "plugins.checks.result.unconfirmed",
      bindingLost: "plugins.checks.result.unconfirmed", olderHost: "plugins.checks.result.legacyHost",
      otherControllerUpdate: "plugins.checks.result.unconfirmed", uninstalled: "plugins.checks.result.goneSince",
    };
    it.each(HOST_INSTALL_SITUATIONS)("succeeded, then the computer: %s", async (situation) => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      world.operation = () => receipt("succeeded");
      world.facts = situated(situation);
      const sent = await verifyFrom(requests);
      expect(sent()).toEqual(["operation:screen-operation"]);
      const said = afterFinal[situation];
      if (said) expect(status()).toContain(said); else expect(status()).toContain("plugins.checks.result.succeeded");
      expect(!!byId("plugins.checks.showInstalled")).toBe(situation !== "uninstalled");
    });
    it.each([
      ["narrow, from an installed detail", 390, "installed", "mac"],
      ["narrow, from an installed detail, the directory on another computer", 390, "installed", "pc"],
      ["narrow, from a market detail", 390, "market", "mac"],
      ["wide, from an installed detail", 1024, "installed", "mac"],
    ] as const)("Go to Installed (an older computer) ends on the record's computer's installed list: %s", async (_name, width, from, onComputer) => {
      fixture.extraDevices = [{ deviceId: "pc", name: "PC", platform: "win32", remoteControlEnabled: true }];
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      await click("plugins.checks.close");
      fixture.platform = "ios";
      fixture.width = width;
      await act(async () => root.render(createElement(PluginsScreen)));
      if (onComputer !== "mac") await act(async () => fixture.props.get("directory").onDeviceChange(onComputer));
      if (from === "installed") await act(async () => fixture.props.get("directory").onDetail(row()));
      else await act(async () => fixture.props.get("directory").market.openDetail(fixture.props.get("directory").market.items[0] ?? item));
      await settle(14);
      await act(async () => fixture.props.get("plugins.slotHolder").onPress());
      await settle(14);
      world.operation = () => receipt("succeeded");
      world.facts = { ghosts: [demoGhost], record: { ...item, ...evidenceOf(CONTRACT_SAMPLES.olderHost) } };
      await verifyFrom(requests);
      expect(status()).toContain("plugins.checks.result.legacyHost");
      fixture.props.delete("directory");
      await click("plugins.checks.showInstalled");
      await settle(6);
      expect(byId("plugins.checks")).toBeNull();
      expect(fixture.props.has("directory")).toBe(true);
      expect(fixture.props.get("directory")).toMatchObject({ deviceId: "mac", segment: "installed" });
      expect(fixture.props.get("directory").market.detail ?? null).toBeNull();
    });
    it("Go to Installed when the record's computer is no longer listed: the record stays, says that computer is not available, no entry", async () => {
      fixture.extraDevices = [{ deviceId: "pc", name: "PC", platform: "win32", remoteControlEnabled: true }];
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      await click("plugins.checks.close");
      fixture.platform = "ios";
      await act(async () => root.render(createElement(PluginsScreen)));
      await act(async () => fixture.props.get("directory").onDeviceChange("pc"));
      await act(async () => fixture.props.get("directory").onSegmentChange("market"));
      await act(async () => fixture.props.get("plugins.slotHolder").onPress());
      await settle(14);
      world.operation = () => receipt("succeeded");
      world.facts = { ghosts: [demoGhost], record: { ...item, ...evidenceOf(CONTRACT_SAMPLES.olderHost) } };
      await verifyFrom(requests);
      expect(status()).toContain("plugins.checks.result.legacyHost");
      expect(byId("plugins.checks.showInstalled")).not.toBeNull();
      fixture.removedDevices.add("mac");
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(6);
      expect({ entry: byId("plugins.checks.showInstalled"), why: status().includes("plugins.checks.unlisted"), sheet: byId("plugins.checks") !== null })
        .toEqual({ entry: null, why: true, sheet: true });
      expect(fixture.props.get("directory")).toMatchObject({ deviceId: "pc", segment: "market" });
    });
    const evidenceOf = (sample: Record<string, unknown>) => Object.fromEntries(Object.entries(sample)
      .filter(([key]) => key === "installState" || key === "installedOperationId" || key === "installedOperationAttribution"));
    it.each([
      ["sample ②", evidenceOf(CONTRACT_SAMPLES.unattributed), "plugins.checks.result.unconfirmed", "plugins.market.unconfirmedMismatch"],
      ["sample ③", evidenceOf(CONTRACT_SAMPLES.olderHost), "plugins.checks.result.legacyHost", "plugins.market.unconfirmedLegacy"],
      ...secondShapes("screen-operation").map(([name, fields]) => [`② ${name}`, { installState: "update-available", ...fields },
        "plugins.checks.result.unconfirmed", "plugins.market.unconfirmedMismatch"] as const),
    ] as const)("succeeded or receipt gone, the computer's record is %s: says why, with Go to Installed", async (_name, fields, afterFinal, afterGone) => {
      for (const receiptGone of [false, true]) {
        __retainedForTests.clear(); slotTesting.reset();
        const world: World = { operation: () => receipt("running"), installed: false };
        const requests = await toPanel(world);
        world.operation = receiptGone ? () => { throw hostError("NOT_FOUND"); } : () => receipt("succeeded");
        world.facts = { ghosts: [demoGhost], record: { ...item, ...fields } };
        await verifyFrom(requests);
        expect(status()).toContain(receiptGone ? afterGone : afterFinal);
        expect(byId("plugins.checks.showInstalled")).not.toBeNull();
        if (!receiptGone && afterFinal === "plugins.checks.result.legacyHost") {
          await click("plugins.checks.showInstalled");
          expect(byId("plugins.checks")).toBeNull();
          expect(fixture.props.get("segment").value).toBe("installed");
        }
        await act(async () => root.render(createElement("div")));
        await settle(6);
      }
    });
    it.each([
      ["only an older version with the same id", { ghosts: [{ ...demoGhost, manifest: { ...demoGhost.manifest, version: "0" } }],
        record: { ...item, installState: "update-available", installedOperationAttribution: "unattributed" } }, "plugins.checks.result.unconfirmed"],
      ["the same name in another namespace", { ghosts: [{ ...demoGhost, instanceKey: "team__demo", namespace: "team" }],
        record: { ...item, installState: "not-installed" } }, "plugins.checks.result.goneSince"],
    ] as const)("succeeded, but %s: says why", async (_name, facts, said) => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      world.operation = () => receipt("succeeded");
      world.facts = facts as unknown as World["facts"];
      await verifyFrom(requests);
      expect(status()).toContain(said);
      expect(!!byId("plugins.checks.showInstalled")).toBe(said !== "plugins.checks.result.goneSince");
    });
    const afterGone: Record<HostInstallSituation, string> = {
      own: "plugins.checks.result.installed", catalogAdvanced: "plugins.checks.result.installed",
      localReinstall: "plugins.market.unconfirmedMismatch", otherControllerReinstall: "plugins.market.unconfirmedMismatch",
      bindingLost: "plugins.market.unconfirmedMismatch", olderHost: "plugins.market.unconfirmedLegacy",
      otherControllerUpdate: "plugins.market.unconfirmedMismatch", uninstalled: "plugins.market.unconfirmedNotInstalled",
    };
    it.each(HOST_INSTALL_SITUATIONS)("NOT_FOUND, then the computer: %s: settles from its facts, writes nothing", async (situation) => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      world.operation = () => { throw hostError("NOT_FOUND"); };
      world.facts = situated(situation);
      const sent = await verifyFrom(requests);
      expect(sent()).toEqual(["operation:screen-operation"]);
      const text = afterGone[situation];
      expect(status()).toContain(text);
      expect(!!byId("plugins.checks.showInstalled")).toBe(situation !== "uninstalled");
    });
    it.each(HOST_INSTALL_SITUATIONS.flatMap((situation) => [[situation, "a final receipt"], [situation, "the receipt gone"]] as const))(
      "the computer %s, after %s: the record and the top notice read and show no installed detail; Go to Installed goes to that computer's list", async (situation, when) => {
        const world: World = { operation: () => receipt("running"), installed: false };
        const requests = await toPanel(world);
        world.operation = when === "a final receipt" ? () => receipt("succeeded") : () => { throw hostError("NOT_FOUND"); };
        world.facts = situated(situation);
        fixture.read.mockClear();
        await verifyFrom(requests);
        expect(fixture.read).not.toHaveBeenCalled();
        if (byId("plugins.checks.showInstalled")) {
          await click("plugins.checks.showInstalled");
          expect({ sheet: byId("plugins.checks"), segment: fixture.props.get("segment").value }).toEqual({ sheet: null, segment: "installed" });
        }
        const notice = byId("plugins.slotHolder.show");
        if (notice) { await click("plugins.slotHolder.show"); expect(byId("plugins.checks")).not.toBeNull(); }
        expect(fixture.read).not.toHaveBeenCalled();
      });
    it.each([["failed", "plugins.checks.result.failed"], ["cancelled", "plugins.checks.result.cancelled"]])(
      "%s (here or by another controller): says how it ended, writes nothing", async (phase, text) => {
        const world: World = { operation: () => receipt("running"), installed: false };
        const requests = await toPanel(world);
        world.operation = () => receipt(phase, phase === "failed" ? { errorCode: "GHOST_DOWNLOAD_FAILED" } : {});
        const sent = await verifyFrom(requests);
        expect(sent()).toEqual(["operation:screen-operation"]);
        expect(status()).toContain(text);
        expect(byId("plugins.checks.showInstalled")).toBeNull();
      });
    it.each([["a retryable failure", "TIMEOUT"], ["a protocol error", "INVALID_RESPONSE"]])(
      "lookup fails with %s: stays unconfirmed, Check result stays, nothing written", async (_name, code) => {
        const world: World = { operation: () => receipt("running"), installed: false };
        const requests = await toPanel(world);
        world.operation = () => { throw hostError(code); };
        const sent = await verifyFrom(requests);
        expect(sent()).toEqual(["operation:screen-operation"]);
        expect(status()).toContain("plugins.checks.status.waiting");
        expect(byId("plugins.checks.verify")).not.toBeNull();
      });
    function silentWire(begin: "silent" | "refused") {
      fixture.realManagement = true;
      const requests: MarketWireRequest[] = [];
      fixture.wire.mockImplementation(async (device: string, channel: string, args?: any[], options?: any) => {
        if (channel.endsWith(":manifest"))
          return { protocolVersion: 1, collections: [{ id: "plugins", actions: [{ id: "management:snapshot", label: "Manage" }] }] };
        const envelope = args?.[0] ?? {};
        const request = { device, actionId: envelope.actionId, input: envelope.input, resourceRef: envelope.resourceRef };
        requests.push(request);
        options?.preSend?.();
        if (request.actionId === "management:begin") {
          if (begin === "refused") options?.onNotSent?.();
          throw new Error("[TIMEOUT] remote invoke timed out");
        }
        options?.onRequestWritten?.();
        if (request.actionId === "management:operation") return { effects: [], result: receipt("running") };
        if (request.actionId === "management:market-detail") return { effects: [], result: { ...item, manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } } };
        if (request.input?.read === "capabilities") return { effects: [], result: { catalogPaging: true } };
        if (request.input?.read === "catalog") return { effects: [], result: marketPage([item]) };
        return { effects: [], result: managementSnapshot(false) };
      });
      return requests;
    }
    async function pressInstall() {
      fixture.platform = "android";
      await act(async () => root.render(createElement(PluginsScreen)));
      await act(async () => fixture.props.get("segment").onChange("market"));
      await settle(14);
      await click(`plugins.market.install.${item.pluginId}`);
    }
    const lineOf = () => byId(`plugins.market.line.${item.pluginId}`)?.textContent ?? "";
    it("a begin that fails on a transport that reports nothing is a result to check, never a failure to retry", async () => {
      const requests = silentWire("silent");
      await pressInstall();
      expect(lineOf()).toContain("plugins.market.resultUnknownDetail");
      expect(lineOf()).not.toContain("plugins.actionFailed");
      await click(`plugins.market.install.${item.pluginId}`);
      expect(writes(requests)).toEqual(["begin:screen-operation", "operation:screen-operation"]);
    });
    it("a begin refused before the write (said so by the transport) is a plain failure that may be tried again", async () => {
      const requests = silentWire("refused");
      await pressInstall();
      expect(lineOf()).not.toContain("plugins.market.resultUnknownDetail");
      expect(byId(`plugins.market.install.${item.pluginId}`)?.textContent).toContain("plugins.retry");
      await click(`plugins.market.install.${item.pluginId}`);
      expect(writes(requests)).toEqual(["begin:screen-operation", "begin:screen-operation"]);
    });
    it("offline: readable, Check result unavailable with the reason, nothing sent", async () => {
      const world: World = { operation: () => receipt("running"), installed: false };
      const requests = await toPanel(world);
      fixture.online = false;
      await act(async () => root.render(createElement(PluginsScreen)));
      await settle(14);
      const before = requests.length;
      if (!byId("plugins.checks")) await click("plugins.slotHolder.show");
      expect(byId("plugins.checks.verify")?.disabled).toBe(true);
      expect(status()).toContain("plugins.checks.status.offline");
      expect(writes(requests.slice(before))).toEqual([]);
    });
  });
  it("releases the row when the install never started because the computer went away mid-preparation", async () => {
    let releaseDetail!: () => void;
    const pending = new Promise<void>((resolve) => { releaseDetail = resolve; });
    let detailReads = 0;
    installWire({ detail: async () => {
      if (++detailReads === 2) await pending;
      return { ...item, manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
    }, begin: () => { throw new Error("begin must not be sent"); } });
    await openMarket();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    expect(shownMarket().rowState(item)).toEqual({ kind: "waiting" });
    fixture.online = false;
    await act(async () => root.render(createElement(PluginsScreen)));
    await act(async () => { releaseDetail(); });
    await settle(14);
    expect(shownMarket().installBusy).toBe(false);
    expect(shownMarket().rowState(item)).toEqual({ kind: "failed", messageKey: "plugins.actionFailed" });
  });
  it.each([
    ["installed on the computer", true, null, "screen-operation"],
    ["not on the computer", false, "plugins.market.unconfirmedNotInstalled", "screen-operation"],
    ["installed on the computer by another install", true, "plugins.market.unconfirmedMismatch", undefined],
  ])("settles an unconfirmed install whose operation is gone when the plugin is %s", async (_name, installedAfter, messageKey, installedBy) => {
    let installed = false;
    const requests = installWire({
      begin: () => demoConsent({ input: { operationId: "screen-operation" } } as any),
      answer: () => { installed = installedAfter; throw new Error("[TIMEOUT] remote invoke timed out"); },
      operation: () => { throw hostError("NOT_FOUND"); },
      installed: () => installed,
      installedBy: () => installed ? installedBy : undefined,
    });
    await openMarket();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    await approveOnPhone();
    expect(shownMarket().rowState(item)).toEqual({ kind: "unknown" });
    await act(async () => { await shownMarket().checkResult(item); });
    await settle(14);
    if (messageKey) expect(shownMarket()).toMatchObject({ installBusy: false, canInstall: true });
    if (messageKey) expect(shownMarket().rowState(item)).toEqual({ kind: "failed", messageKey });
    else {
      expect(provenDemo()).toBe(true);
      expect(fixture.props.get("header").title).not.toBe("Demo");
      await goToInstalledFromResult();
    }
    expect(requests.filter((request) => request.actionId === "management:begin")).toHaveLength(1);
  });
  it.each([
    ["this attempt's operation installed it", "screen-operation", true, false],
    ["another install put the same release there ('unattributed')", undefined, false, false],
    ["the Host gives no operation evidence (older Host)", undefined, false, true],
  ] as const)("checks a written Allow after offline, timeout and an expired receipt: %s", async (_name, installedBy, confirmed, olderHost) => {
    let installed = false, receiptGone = false, releaseReply!: () => void;
    const reply = new Promise<void>((resolve) => { releaseReply = resolve; });
    const requests = installWire({
      begin: () => demoConsent({ input: { operationId: "screen-operation" } } as any),
      answer: async () => { installed = true; await reply; throw new Error("[TIMEOUT] remote invoke timed out"); },
      operation: () => { if (receiptGone) throw hostError("NOT_FOUND"); return { operationId: "screen-operation", phase: "running" }; },
      installed: () => installed,
      installedBy: () => installed ? installedBy : undefined,
      olderHost,
    });
    await openMarket();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    const controller = fixture.props.get("confirmation").controller;
    await act(async () => { void controller.answer(true); });
    await settle(6);
    expect(requests.filter((request) => request.actionId === "management:answer")).toHaveLength(1);
    await act(async () => controller.setOnline(false));
    await act(async () => { releaseReply(); });
    await settle(14);
    receiptGone = true;
    await act(async () => controller.setOnline(true));
    await settle(14);
    if (shownMarket().rowState(item).kind === "unknown") { await act(async () => { await shownMarket().checkResult(item); }); await settle(14); }
    const opened = provenDemo();
    expect(opened).toBe(confirmed);
    if (!confirmed) {
      expect(shownMarket().rowState(item)).toEqual({ kind: "failed", messageKey: olderHost ? "plugins.market.unconfirmedLegacy" : "plugins.market.unconfirmedMismatch" });
      expect(shownMarket()).toMatchObject({ installBusy: false });
    }
    expect(requests.filter((request) => request.actionId === "management:begin")).toHaveLength(1);
    expect(requests.filter((request) => request.actionId === "management:answer")).toHaveLength(1);
  });
  it.each([
    ["a local package with the same id (market facts say conflict)", "conflict", "demo@1"],
    ["the market plugin at another release", "update-available", "demo@2"],
  ])("keeps the result unconfirmed when the computer only has %s", async (_name, installState, releaseId) => {
    let sameIdOnComputer = false;
    const requests = installWire({
      begin: () => { sameIdOnComputer = true; throw new Error("[TIMEOUT] remote invoke timed out"); },
      operation: () => { throw hostError("NOT_FOUND"); },
      installed: () => sameIdOnComputer,
      detail: () => ({ ...item, installState: sameIdOnComputer ? installState : "not-installed",
        ...(sameIdOnComputer && installState === "update-available" ? { installedOperationAttribution: "unattributed" } : {}),
        releaseId: sameIdOnComputer ? releaseId : item.releaseId,
        manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } }),
    });
    await openMarket();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    await act(async () => { await shownMarket().checkResult(item); });
    await settle(14);
    expect(shownMarket()).toMatchObject({ installBusy: false, canInstall: true });
    expect(shownMarket().rowState(item)).toEqual({ kind: "failed", messageKey: "plugins.market.unconfirmedMismatch" });
    expect(fixture.read).not.toHaveBeenCalledWith(fixture.wire, expect.anything(), expect.objectContaining({ id: "_root__demo" }),
      "en", ["plugin-capabilities"]);
    expect(requests.filter((request) => request.actionId === "management:market-detail")
      .every((request) => request.input.pluginId === "market/demo")).toBe(true);
    expect(requests.filter((request) => request.actionId === "management:begin")).toHaveLength(1);
  });
  const replaced = { ...demoGhost, manifest: { ...demoGhost.manifest, version: "2" },
    approval: { state: "approved", revision: "22222222-2222-4222-8222-222222222222" } };
  it.each([
    ["the detail says this install, the installed read another install's record beside the replaced instance", false],
    ["the installed read says this install beside its instance, and the detail cannot be read", true],
  ] as const)("after the receipt is gone, Open comes only from one installed read: %s", async (_name, sameResponseProves) => {
    let installed = false, receiptGone = false;
    const requests = marketWire((request) => {
      switch (request.actionId) {
        case "management:snapshot":
          if (request.input?.read === "capabilities") return { catalogPaging: true };
          if (request.input?.read === "catalog") return marketPage(installed ? [] : [item]);
          if (!installed) return managementSnapshot(false);
          return sameResponseProves ? managementSnapshot(true)
            : { ...managementSnapshot(true, { ...item, installState: "installed", installedOperationAttribution: "unattributed" }), ghosts: [replaced] };
        case "management:market-detail":
          if (installed && sameResponseProves) throw hostError("TIMEOUT");
          return { ...item, installState: installed ? "installed" : "not-installed", ...attributed(installed, "screen-operation"),
            manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
        case "management:begin": return demoConsent(request);
        case "management:answer": installed = true; throw new Error("[TIMEOUT] remote invoke timed out");
        case "management:operation":
          if (receiptGone) throw hostError("NOT_FOUND");
          return { operationId: request.input.operationId, phase: "running" };
        default: throw new Error("unexpected " + request.actionId);
      }
    });
    await openMarket();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    await act(async () => { void fixture.props.get("confirmation").controller.answer(true); });
    await settle(14);
    receiptGone = true;
    await act(async () => { await shownMarket().checkResult(item); });
    await settle(14);
    expect(provenDemo()).toBe(sameResponseProves);
    if (!sameResponseProves) expect(shownMarket().rowState(item)).toEqual({ kind: "failed", messageKey: "plugins.market.unconfirmedMismatch" });
    expect(requests.filter((request) => request.actionId === "management:begin")).toHaveLength(1);
    expect(requests.filter((request) => request.actionId === "management:answer")).toHaveLength(1);
  });
  const sourceA = { kind: "git", repository: "github.com/acme/market", sourceId: "SourceA_0123456789abcd" };
  it.each([
    ["another install put the same id and release there (e.g. from a same-name source)", undefined, "unconfirmed", false],
    ["the computer gives no operation evidence (older Host)", undefined, "unconfirmed", true],
    ["this attempt's operation installed it", "screen-operation", "installed", false],
  ])("confirms a lost-receipt custom-market install only from the Host's operation evidence: %s", async (_name, installedOperationId, expected, olderHost) => {
    const { publisherKind: _server, ...base } = marketItem("demo", "Demo");
    const item = { ...base, pluginId: "custom:Team/demo", sourceType: "git-market", sourceMarketName: "Team", sourceIdentity: sourceA };
    let installed = false, receiptGone = false;
    const record = () => ({ ...item, installState: installed ? "installed" : "not-installed",
      ...(installed ? { installedSourceId: sourceA.sourceId } : {}), ...attributed(installed, installedOperationId, olderHost) });
    const requests = marketWire((request) => {
      switch (request.actionId) {
        case "management:snapshot":
          if (request.input?.read === "capabilities") return { catalogPaging: true };
          if (request.input?.read === "catalog") return { ...marketPage(installed ? [] : [item]), customSourceNames: ["Team"] };
          return managementSnapshot(installed, record());
        case "management:market-detail":
          return { ...record(), manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
        case "management:begin": return { operationId: request.input.operationId, phase: "confirmation", consent: {
          requestId: "consent", initiator: "user", origin: "custom-market", originLabel: "Team", originSource: sourceA,
          installationSource: { kind: "third-party" },
          facts: { kind: "install", ghostId: "demo", name: "Demo", version: "1", permissions: [] } } };
        case "management:answer": installed = true; throw new Error("[TIMEOUT] remote invoke timed out");
        case "management:operation":
          if (receiptGone) throw hostError("NOT_FOUND");
          return { operationId: request.input.operationId, phase: "running" };
        default: throw new Error("unexpected " + request.actionId);
      }
    });
    await openMarket();
    await act(async () => shownMarket().setFilter("custom"));
    await settle();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    await act(async () => fixture.props.get("confirmation").controller.answer(true));
    await settle(14);
    expect(shownMarket().rowState(item)).toEqual({ kind: "unknown" });
    receiptGone = true;
    await act(async () => { await shownMarket().checkResult(item); });
    await settle(14);
    const opened = provenDemo();
    if (expected === "installed") expect(opened).toBe(true);
    else {
      expect(opened).toBe(false);
      expect(shownMarket()).toMatchObject({ installBusy: false });
      expect(shownMarket().rowState(item)).toEqual({ kind: "failed", messageKey: olderHost ? "plugins.market.unconfirmedLegacy" : "plugins.market.unconfirmedMismatch" });
    }
    expect(requests.filter((request) => request.actionId === "management:begin")).toHaveLength(1);
  });
  it("keeps a custom-market install unconfirmed when its consent was never received", async () => {
    const { publisherKind: _server, ...base } = marketItem("demo", "Demo");
    const item = { ...base, pluginId: "custom:Team/demo", sourceType: "git-market", sourceMarketName: "Team", sourceIdentity: sourceA };
    let installed = false;
    marketWire((request) => {
      switch (request.actionId) {
        case "management:snapshot":
          if (request.input?.read === "capabilities") return { catalogPaging: true };
          if (request.input?.read === "catalog") return { ...marketPage(installed ? [] : [item]), customSourceNames: ["Team"] };
          return managementSnapshot(installed, { ...item, installState: "installed", ...attributed(installed), installedSourceId: sourceA.sourceId });
        case "management:market-detail":
          return { ...item, installState: installed ? "installed" : "not-installed", ...attributed(installed), ...(installed ? { installedSourceId: sourceA.sourceId } : {}),
            manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
        case "management:begin": installed = true; throw new Error("[TIMEOUT] remote invoke timed out");
        case "management:operation": throw hostError("NOT_FOUND");
        default: throw new Error("unexpected " + request.actionId);
      }
    });
    await openMarket();
    await act(async () => shownMarket().setFilter("custom"));
    await settle();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    await act(async () => { await shownMarket().checkResult(item); });
    await settle(14);
    expect(provenDemo()).toBe(false);
    expect(shownMarket().rowState(item)).toEqual({ kind: "failed", messageKey: "plugins.market.unconfirmedMismatch" });
  });
  const folderA = { kind: "local", sourceId: "SourceA_0123456789abcd" }, folderB = { kind: "local", sourceId: "SourceB_0123456789abcd" };
  it.each([
    ["① the consent named another source than the one chosen (Allow unavailable)", "mismatch"],
    ["② the person rejected and the reply was lost", "rejected"],
    ["③ the consent was shown and never answered", "unanswered"],
    ["④ begin was sent and the consent never arrived", "noConsent"],
  ] as const)("keeps the result unconfirmed when nothing was approved: %s", async (_name, scenario) => {
    const { publisherKind: _server, ...base } = marketItem("demo", "Demo");
    const custom = scenario === "mismatch";
    const shown = custom ? { ...base, pluginId: "custom:Team/demo", sourceType: "local-market", sourceMarketName: "Team", sourceIdentity: folderA } : item;
    let onComputer = false, receiptGone = false;
    const record = () => ({ ...shown, installState: onComputer ? "installed" : "not-installed", ...attributed(onComputer),
      ...(custom && onComputer ? { installedSourceId: folderB.sourceId } : {}) });
    const requests = marketWire((request) => {
      switch (request.actionId) {
        case "management:snapshot":
          if (request.input?.read === "capabilities") return { catalogPaging: true };
          if (request.input?.read === "catalog") return { ...marketPage(onComputer ? [] : [shown]), customSourceNames: custom ? ["Team"] : [] };
          return managementSnapshot(onComputer, record());
        case "management:market-detail":
          return { ...record(), manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
        case "management:begin":
          if (scenario === "noConsent") { onComputer = true; throw new Error("[TIMEOUT] remote invoke timed out"); }
          return custom ? { operationId: request.input.operationId, phase: "confirmation", consent: {
            requestId: "consent", initiator: "user", origin: "custom-market", originLabel: "Team", originSource: folderB,
            installationSource: { kind: "third-party" }, facts: { kind: "install", ghostId: "demo", name: "Demo", version: "1", permissions: [] } } }
            : demoConsent(request);
        case "management:answer": throw new Error("[TIMEOUT] remote invoke timed out");
        case "management:operation":
          if (receiptGone) throw hostError("NOT_FOUND");
          return { operationId: request.input.operationId, phase: "confirmation" };
        default: throw new Error("unexpected " + request.actionId);
      }
    });
    await openMarket();
    if (custom) { await act(async () => shownMarket().setFilter("custom")); await settle(); }
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    const controller = fixture.props.get("confirmation").controller;
    if (scenario === "mismatch") await act(async () => { await controller.answer(true); });
    if (scenario === "rejected") await act(async () => { await controller.answer(false); });
    await settle(14);
    onComputer = true; receiptGone = true;
    if (scenario === "unanswered" || scenario === "mismatch") await act(async () => { await controller.reconcile(); });
    else await act(async () => { await shownMarket().checkResult(item); });
    await settle(14);
    expect(provenDemo()).toBe(false);
    expect(shownMarket()).toMatchObject({ installBusy: false });
    expect(shownMarket().rowState(shown)).toEqual({ kind: "failed", messageKey: "plugins.market.unconfirmedMismatch" });
    expect(requests.filter((request) => request.actionId === "management:begin")).toHaveLength(1);
    expect(requests.filter((request) => request.actionId === "management:answer"))
      .toHaveLength(scenario === "rejected" ? 1 : 0);
  });
  it("keeps only Reject when the consent names another source than the one chosen after the last detail read", async () => {
    const { publisherKind: _server, ...base } = marketItem("demo", "Demo");
    const folderA = { kind: "local", sourceId: "SourceA_0123456789abcd" }, folderB = { kind: "local", sourceId: "SourceB_0123456789abcd" };
    const item = { ...base, pluginId: "custom:Team/demo", sourceType: "local-market", sourceMarketName: "Team", sourceIdentity: folderA };
    const requests = marketWire((request) => {
      switch (request.actionId) {
        case "management:snapshot":
          if (request.input?.read === "capabilities") return { catalogPaging: true };
          if (request.input?.read === "catalog") return { ...marketPage([item]), customSourceNames: ["Team"] };
          return managementSnapshot(false);
        case "management:market-detail": return { ...item, manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
        case "management:begin": return { operationId: request.input.operationId, phase: "confirmation", consent: {
          requestId: "consent", initiator: "user", origin: "custom-market", originLabel: "Team", originSource: folderB,
          installationSource: { kind: "third-party" }, facts: { kind: "install", ghostId: "demo", name: "Demo", version: "1", permissions: [] } } };
        default: throw new Error("unexpected " + request.actionId);
      }
    });
    await openMarket();
    await act(async () => shownMarket().setFilter("custom"));
    await settle();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    expect(requests.filter((request) => request.actionId === "management:market-detail")).toHaveLength(2);
    const sheet = fixture.props.get("confirmation");
    expect(sheet.state.expectedSource).toEqual(folderA);
    const view = pluginConsentPresentation(sheet.state.receipt.consent, (key: string) => key, "Mac", sheet.controller.consentAllowance());
    expect(view).toMatchObject({ allowBlocked: true, sourceChanged: "plugins.notice.consentSource.sourceChanged" });
  });
  it.each([
    ["another source under the same name", { kind: "git", repository: "github.com/other/market", sourceId: "SourceB_0123456789abcd" }, "plugins.market.sourceChanged"],
    ["the same repository text but another source id", { ...sourceA, sourceId: "SourceB_0123456789abcd" }, "plugins.market.sourceChanged"],
    ["no source identity", undefined, "plugins.market.sourceUnverified"],
  ])("stops before begin when the last detail read shows %s", async (_name, laterSource, messageKey) => {
    const { publisherKind: _server, ...base } = marketItem("demo", "Demo");
    const item = { ...base, pluginId: "custom:Team/demo", sourceType: "git-market", sourceMarketName: "Team", sourceIdentity: sourceA };
    let details = 0;
    const requests = marketWire((request) => {
      switch (request.actionId) {
        case "management:snapshot":
          if (request.input?.read === "capabilities") return { catalogPaging: true };
          if (request.input?.read === "catalog") return { ...marketPage([item]), customSourceNames: ["Team"] };
          return managementSnapshot(false);
        case "management:market-detail": {
          const { sourceIdentity: _a, ...rest } = item;
          const source = ++details === 1 ? sourceA : laterSource;
          return { ...rest, ...(source ? { sourceIdentity: source } : {}), manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
        }
        case "management:begin": throw new Error("begin must not be sent");
        default: throw new Error("unexpected " + request.actionId);
      }
    });
    await openMarket();
    await act(async () => shownMarket().setFilter("custom"));
    await settle();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    expect(details).toBe(2);
    expect(requests.some((request) => request.actionId === "management:begin")).toBe(false);
    expect(shownMarket()).toMatchObject({ installBusy: false });
    expect(shownMarket().rowState(item)).toEqual({ kind: "failed", messageKey });
  });
  it("stays unconfirmed while the original operation may still exist on an unreachable computer", async () => {
    let sameIdOnComputer = false;
    installWire({
      begin: () => { sameIdOnComputer = true; throw new Error("[TIMEOUT] remote invoke timed out"); },
      operation: () => { throw new Error("[TIMEOUT] remote invoke timed out"); },
      installed: () => sameIdOnComputer,
      detail: () => ({ ...item, installState: sameIdOnComputer ? "conflict" : "not-installed",
        manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } }),
    });
    await openMarket();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    await act(async () => { await shownMarket().checkResult(item); });
    await settle(14);
    expect(shownMarket()).toMatchObject({ installBusy: true });
    expect(shownMarket().rowState(item)).toEqual({ kind: "unknown" });
  });
});
it("still lists the remaining market plugins when returning from the new installed detail after the reuse window", async () => {
  const item = marketItem("demo", "Demo"), other = marketItem("other", "Other");
  let installed = false;
  marketWire((request) => {
    switch (request.actionId) {
      case "management:snapshot":
        if (request.input?.read === "capabilities") return { catalogPaging: true };
        if (request.input?.read === "catalog") return marketPage(installed ? [other] : [item, other]);
        return managementSnapshot(installed);
      case "management:market-detail": return { ...item, manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
      case "management:begin": return { operationId: request.input.operationId, phase: "confirmation", consent: {
        requestId: "consent", initiator: "user", origin: "market",
        facts: { kind: "install", ghostId: "demo", name: "Demo", version: "1", permissions: [] } } };
      case "management:answer": installed = true; return { operationId: request.input.operationId, phase: "succeeded" };
      default: return {};
    }
  });
  await openMarket();
  await act(async () => shownMarket().install(shownMarket().items[0]));
  await settle(14);
  await act(async () => fixture.props.get("confirmation").controller.answer(true));
  await settle(14);
  expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Other"]);
  await goToInstalledFromResult();
  const later = Date.now() + 31_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);
  try {
    await backToMarket();
    expect(shownMarket()).toMatchObject({ status: "ready" });
    expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Other"]);
  } finally { clock.mockRestore(); }
});
it.each([
  ["rejects paged reads", true, "outdated"],
  ["keeps rejecting one request", false, "ready"],
])("probes again once when a refresh finds the computer %s", async (_name, oldHost, status) => {
  const item = marketItem("demo", "Demo");
  let rejecting = false;
  const requests = marketWire((request) => {
    if (rejecting && (request.input?.read === "catalog" || (oldHost && request.input?.read === "capabilities")))
      throw new Error("[INVALID_PARAMS] Invalid plugin management request");
    return request.input?.read === "capabilities" ? { catalogPaging: true } : marketPage([item]);
  });
  await openMarket();
  expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Demo"]);
  rejecting = true;
  await act(async () => { await shownMarket().refresh(); });
  await settle(20);
  expect(shownMarket().status).toBe(status);
  expect(requests.filter((request) => request.input?.read === "capabilities")).toHaveLength(2);
  if (!oldHost) expect(shownMarket()).toMatchObject({ items: [item], notices: { stale: true } });
});
it("keeps the shown rows with a read-failed note when a refresh fails", async () => {
  const item = marketItem("demo", "Demo");
  let failing = false;
  marketWire((request) => {
    if (failing && request.input?.read === "catalog") throw new Error("[TIMEOUT] remote invoke timed out");
    return request.input?.read === "capabilities" ? { catalogPaging: true } : marketPage([item]);
  });
  await openMarket();
  expect(shownMarket().notices.stale).toBe(false);
  failing = true;
  await act(async () => { await shownMarket().refresh(); });
  await settle();
  expect(shownMarket()).toMatchObject({ status: "ready", items: [item], notices: { stale: true } });
});

it("keeps the market on the installing computer and records its failure for that computer only", async () => {
  fixture.extraDevices = [{ deviceId: "pc", name: "PC", platform: "win32", remoteControlEnabled: true }];
  const item = marketItem("demo", "Demo");
  marketWire((request) => {
    switch (request.actionId) {
      case "management:snapshot":
        if (request.input?.read === "capabilities") return { catalogPaging: true };
        if (request.input?.read === "catalog") return marketPage([item]);
        return managementSnapshot(false);
      case "management:market-detail": return { ...item, manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
      case "management:begin": return { operationId: request.input.operationId, phase: "confirmation", consent: {
        requestId: "consent", initiator: "user", origin: "market",
        facts: { kind: "install", ghostId: "demo", name: "Demo", version: "1", permissions: [] } } };
      case "management:answer": return { operationId: request.input.operationId, phase: "failed", errorCode: "GHOST_DOWNLOAD_FAILED" };
      default: return {};
    }
  });
  await openMarket();
  expect(shownMarket().target.deviceId).toBe("mac");
  await act(async () => shownMarket().install(shownMarket().items[0]));
  await settle(14);
  await act(async () => fixture.props.get("directory").onDeviceChange("pc"));
  await settle();
  expect(shownMarket().target.deviceId).toBe("mac");
  await act(async () => fixture.props.get("confirmation").controller.answer(true));
  await settle(14);
  expect(shownMarket().target.deviceId).toBe("pc");
  expect(shownMarket().rowState(item)).toEqual({ kind: "idle" });
  await act(async () => shownMarket().selectDevice("mac"));
  await settle();
  expect(shownMarket().rowState(item)).toEqual({ kind: "failed", messageKey: "plugins.market.errors.downloadFailed" });
});
it("lets chat read a public market row only for the current account and computer without fetching", async () => {
  const { peekPublicMarketItem } = await import("@/plugins/usePluginMarket");
  const item = marketItem("available", "Public market row");
  const other = { ...marketItem("private", "Private"), scope: "organization" };
  const calls = marketWire(request => {
    if (request.input?.read === "capabilities") return { catalogPaging: true };
    return marketPage(request.input?.query?.counts ? [] : [item, other]);
  });
  await openMarket();
  const before = calls.length;
  expect(peekPublicMarketItem(item.pluginId, fixture.accountGeneration, "mac")?.name).toBe(item.name);
  expect(peekPublicMarketItem(item.pluginId, fixture.accountGeneration, "pc")).toBeUndefined();
  expect(peekPublicMarketItem(item.pluginId, fixture.accountGeneration + 1)).toBeUndefined();
  expect(peekPublicMarketItem(other.pluginId, fixture.accountGeneration)).toBeUndefined();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
  onTestFinished(() => clock.mockRestore());
  expect(peekPublicMarketItem(item.pluginId, fixture.accountGeneration, "mac")).toBeUndefined();
  expect(calls).toHaveLength(before);
});

it("uses a more recent public listing when showing a previously verified plugin link", async () => {
  const { publicMarketPreviewWriter, peekPublicMarketShare } = await import("@/plugins/usePluginMarket");
  const item = marketItem("available", "Latest title");
  const url = "https://share.example/s/" + "f".repeat(32);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now - 5_000);
  onTestFinished(() => clock.mockRestore());
  publicMarketPreviewWriter(fixture.accountGeneration, "mac")?.({ pluginId: item.pluginId, name: "Old title", description: null }, url);
  clock.mockReturnValue(now);
  marketWire(request => request.input?.read === "capabilities" ? { catalogPaging: true } : marketPage(request.input?.query?.counts ? [] : [item]));
  await openMarket();
  expect(peekPublicMarketShare(url, fixture.accountGeneration, "mac")?.name).toBe(item.name);
  clock.mockReturnValue(now + 26_000);
  expect(peekPublicMarketShare(url, fixture.accountGeneration, "mac")).toBeUndefined();
});

it("reuses separate public links to the same plugin only while each verification is fresh", async () => {
  const { publicMarketPreviewWriter, peekPublicMarketShare } = await import("@/plugins/usePluginMarket");
  const { accountGeneration } = fixture;
  const plugin = { pluginId: "c" + "p".repeat(24), name: "Shared twice", description: null };
  const first = "https://share.example/s/" + "a".repeat(32);
  const second = "https://share.example/s/" + "b".repeat(32);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  onTestFinished(() => clock.mockRestore());
  publicMarketPreviewWriter(accountGeneration, "mac")?.(plugin, first);
  clock.mockReturnValue(now + 10_000);
  publicMarketPreviewWriter(accountGeneration, "mac")?.(plugin, second);
  expect(peekPublicMarketShare(first, accountGeneration, "mac")).toEqual(plugin);
  expect(peekPublicMarketShare(second, accountGeneration, "pc")).toBeUndefined();
  clock.mockReturnValue(now + 30_000);
  expect(peekPublicMarketShare(first, accountGeneration, "mac")).toBeUndefined();
  expect(peekPublicMarketShare(second, accountGeneration, "mac")).toEqual(plugin);
});

describe("market caches across two computers", () => {
  const twoComputers = () => { fixture.extraDevices = [{ deviceId: "pc", name: "PC", platform: "win32", remoteControlEnabled: true }]; };
  it.each(["first page", "next page"])("reads again when returning to a computer whose %s reply was dropped", async (which) => {
    twoComputers();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let macPages = 0;
    const requests = marketWire(async (request) => {
      if (request.input?.read === "capabilities") return { catalogPaging: true };
      if (request.input?.query?.counts) return { ...marketPage([]), counts: null };
      if (request.device !== "mac") return marketPage([marketItem("pc-only", "PC only")]);
      const index = ++macPages;
      const heldIndex = which === "first page" ? 1 : 2;
      if (index === heldIndex) await held;
      return { ...marketPage([marketItem(`mac-${index}`, `Mac ${index}`)]), nextCursor: index === 1 ? "cursor-1" : null };
    });
    await openMarket();
    if (which === "next page") {
      expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Mac 1"]);
      await act(async () => shownMarket().loadMore());
      await settle();
    }
    await act(async () => shownMarket().selectDevice("pc"));
    await settle();
    await act(async () => { release(); });
    await settle();
    await act(async () => shownMarket().selectDevice("mac"));
    await settle(14);
    expect(shownMarket()).toMatchObject({ status: "ready", loadingMore: false });
    if (which === "first page") {
      expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Mac 2"]);
      expect(requests.filter((request) => request.device === "mac" && request.input?.read === "catalog"
        && !request.input.query.counts)).toHaveLength(2);
    } else expect(shownMarket()).toMatchObject({ hasMore: true, items: [expect.objectContaining({ name: "Mac 1" })] });
  });
  it("removes an installed plugin only from the computer it was installed on", async () => {
    twoComputers();
    const item = marketItem("demo", "Demo"), other = marketItem("other", "Other");
    let installed = false;
    marketWire((request) => {
      switch (request.actionId) {
        case "management:snapshot":
          if (request.input?.read === "capabilities") return { catalogPaging: true };
          if (request.input?.read === "catalog") return marketPage(request.device === "mac" && installed ? [other] : [item, other]);
          return managementSnapshot(request.device === "mac" && installed);
        case "management:market-detail": return { ...item, manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
        case "management:begin": return { operationId: request.input.operationId, phase: "confirmation", consent: {
          requestId: "consent", initiator: "user", origin: "market",
          facts: { kind: "install", ghostId: "demo", name: "Demo", version: "1", permissions: [] } } };
        case "management:answer": installed = true; return { operationId: request.input.operationId, phase: "succeeded" };
        default: return {};
      }
    });
    await openMarket();
    await act(async () => shownMarket().selectDevice("pc"));
    await settle();
    expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Demo", "Other"]);
    await act(async () => shownMarket().selectDevice("mac"));
    await settle();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    await act(async () => fixture.props.get("confirmation").controller.answer(true));
    await settle(14);
    await goToInstalledFromResult();
    await backToMarket();
    await act(async () => shownMarket().selectDevice("pc"));
    await settle();
    expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Demo", "Other"]);
  });
  it("stops chaining empty publisher pages once the market is left", async () => {
    const community = { ...marketItem("community", "Community"), publisherKind: "personal" };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let page = 0;
    const requests = marketWire(async (request) => {
      if (request.input?.read === "capabilities") return { catalogPaging: true };
      if (request.input?.query?.counts) return { ...marketPage([]), counts: null };
      if (++page === 1) await held;
      return { ...marketPage([{ ...community, pluginId: `market/c${page}`, ghostId: `c${page}` }]), nextCursor: `cursor-${page}` };
    });
    await openMarket();
    await act(async () => fixture.props.get("directory").onSegmentChange("installed"));
    await act(async () => { release(); });
    await settle(20);
    expect(requests.filter((request) => request.input?.read === "catalog" && !request.input.query.counts)).toHaveLength(1);
  });
  it("stops chaining empty publisher pages while the app is in the background and resumes in the foreground", async () => {
    const community = { ...marketItem("community", "Community"), publisherKind: "personal" };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let page = 0;
    const requests = marketWire(async (request) => {
      if (request.input?.read === "capabilities") return { catalogPaging: true };
      if (request.input?.query?.counts) return { ...marketPage([]), counts: null };
      if (++page === 1) await held;
      return { ...marketPage([{ ...community, pluginId: `market/c${page}`, ghostId: `c${page}` }]), nextCursor: `cursor-${page}` };
    });
    const pages = () => requests.filter((request) => request.input?.read === "catalog" && !request.input.query.counts);
    await openMarket();
    await act(async () => { fixture.appStateListeners.forEach((listener) => listener("background")); });
    await act(async () => { release(); });
    await settle(20);
    expect(pages()).toHaveLength(1);
    await act(async () => { fixture.appStateListeners.forEach((listener) => listener("active")); });
    await settle(20);
    expect(pages().length).toBeGreaterThan(1);
  });
  it("judges search pages by every source, so community results do not trigger extra reads", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const community = { ...marketItem("community", "Community"), publisherKind: "personal" };
      const requests = marketWire((request) => request.input?.read === "capabilities" ? { catalogPaging: true }
        : request.input?.query?.counts ? { ...marketPage([]), counts: null }
          : { ...marketPage([community]), nextCursor: "cursor-more" });
      await openMarket();
      const before = requests.filter((request) => request.input?.read === "catalog" && !request.input.query.counts).length;
      await act(async () => fixture.props.get("stack").headerSearchBarOptions.onChangeText({ nativeEvent: { text: "comm" } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      await settle(20);
      const searches = requests.slice(0).filter((request) => request.input?.read === "catalog" && !request.input.query.counts
        && request.input.query.query === "comm");
      expect(before).toBeGreaterThan(0);
      expect(searches).toHaveLength(1);
      expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Community"]);
    } finally { vi.useRealTimers(); }
  });
  it("waits for the remembered market computer before picking one automatically", async () => {
    twoComputers();
    let releaseStored!: () => void;
    const stored = new Promise<void>((resolve) => { releaseStored = resolve; });
    fixture.storage.set("cindy.pluginMarketDevice.v1.demo", "pc");
    fixture.getStored.mockImplementation(async (key: string) => {
      if (key === "cindy.pluginMarketDevice.v1.demo") await stored;
      return fixture.storage.get(key) ?? null;
    });
    const requests = marketWire((request) => request.input?.read === "capabilities" ? { catalogPaging: true } : marketPage([]));
    await openMarket();
    expect(shownMarket().status).toBe("loading");
    await act(async () => { releaseStored(); });
    await settle();
    expect(shownMarket().target.deviceId).toBe("pc");
    expect(requests.filter((request) => request.device === "mac" && request.input?.read)).toEqual([]);
  });
});
describe("market reads that outlive their purpose", () => {
  it("drops a refresh sent before an install, so the installed plugin does not come back as installable", async () => {
    const item = marketItem("demo", "Demo"), other = marketItem("other", "Other");
    let installed = false;
    let holdNextPage = false;
    let releasePage!: () => void;
    marketWire(async (request) => {
      switch (request.actionId) {
        case "management:snapshot": {
          if (request.input?.read === "capabilities") return { catalogPaging: true };
          if (request.input?.read === "catalog") {
            if (request.input.query.counts) return { ...marketPage([]), counts: null };
            const page = marketPage(installed ? [other] : [item, other]);
            if (holdNextPage) { holdNextPage = false; await new Promise<void>((resolve) => { releasePage = resolve; }); }
            return page;
          }
          return managementSnapshot(installed);
        }
        case "management:market-detail": return { ...item, manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
        case "management:begin": return { operationId: request.input.operationId, phase: "confirmation", consent: {
          requestId: "consent", initiator: "user", origin: "market",
          facts: { kind: "install", ghostId: "demo", name: "Demo", version: "1", permissions: [] } } };
        case "management:answer": installed = true; return { operationId: request.input.operationId, phase: "succeeded" };
        default: return {};
      }
    });
    await openMarket();
    await act(async () => shownMarket().install(shownMarket().items[0]));
    await settle(14);
    holdNextPage = true;
    await act(async () => { void shownMarket().refresh(); });
    await settle();
    await act(async () => fixture.props.get("confirmation").controller.answer(true));
    await settle(14);
    await goToInstalledFromResult();
    await act(async () => { releasePage(); });
    await settle();
    await backToMarket();
    expect(shownMarket().items.map((row: any) => row.name)).toEqual(["Other"]);
  });
  it.each(["switching from official to community", "typing a new search before it is debounced"])(
    "stops chaining an empty official page after %s", async (change) => {
      const community = { ...marketItem("community", "Community"), publisherKind: "personal" };
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let page = 0;
      const requests = marketWire(async (request) => {
        if (request.input?.read === "capabilities") return { catalogPaging: true };
        if (request.input?.query?.counts) return { ...marketPage([]), counts: null };
        if (++page === 1) await held;
        return { ...marketPage([{ ...community, pluginId: `market/c${page}`, ghostId: `c${page}` }]), nextCursor: `cursor-${page}` };
      });
      await openMarket();
      if (change.startsWith("switching")) await act(async () => shownMarket().setFilter("community"));
      else await act(async () => fixture.props.get("stack").headerSearchBarOptions.onChangeText({ nativeEvent: { text: "rota" } }));
      await act(async () => { release(); });
      await settle(20);
      expect(requests.filter((request) => request.input?.read === "catalog" && !request.input.query.counts
        && !request.input.query.query)).toHaveLength(1);
    });
  it("stops chaining empty publisher pages once the plugins page is unmounted", async () => {
    const community = { ...marketItem("community", "Community"), publisherKind: "personal" };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let page = 0;
    const requests = marketWire(async (request) => {
      if (request.input?.read === "capabilities") return { catalogPaging: true };
      if (request.input?.query?.counts) return { ...marketPage([]), counts: null };
      if (++page === 1) await held;
      return { ...marketPage([{ ...community, pluginId: `market/c${page}`, ghostId: `c${page}` }]), nextCursor: `cursor-${page}` };
    });
    await openMarket();
    await act(async () => root.render(null));
    await act(async () => { release(); });
    await settle(20);
    expect(requests.filter((request) => request.input?.read === "catalog" && !request.input.query.counts)).toHaveLength(1);
  });
});
describe("market computer choice", () => {
  const remembered = "cindy.pluginMarketDevice.v1.demo";
  beforeEach(() => {
    fixture.extraDevices = [{ deviceId: "pc", name: "PC", platform: "win32", remoteControlEnabled: true }];
    marketWire((request) => request.input?.read === "capabilities" ? { catalogPaging: true } : marketPage([]));
  });
  it("falls back to an online computer without rewriting the remembered one, and stays put while browsing", async () => {
    fixture.storage.set(remembered, "pc");
    fixture.offlineDevices.add("pc");
    await openMarket();
    expect(shownMarket().target.deviceId).toBe("mac");
    fixture.offlineDevices.delete("pc");
    await act(async () => root.render(createElement(PluginsScreen)));
    expect(shownMarket().target.deviceId).toBe("mac");
    expect(fixture.setStored).not.toHaveBeenCalledWith(remembered, expect.anything());
    await act(async () => fixture.props.get("directory").onSegmentChange("installed"));
    await act(async () => fixture.props.get("directory").onSegmentChange("market"));
    await settle();
    expect(shownMarket().target.deviceId).toBe("pc");
  });
  it.each(["market", "installed"])("keeps an offline computer chosen explicitly in the %s tab", async (where) => {
    fixture.offlineDevices.add("pc");
    await openMarket();
    if (where === "market") await act(async () => shownMarket().selectDevice("pc"));
    else await act(async () => fixture.props.get("directory").onDeviceChange("pc"));
    await settle();
    expect(shownMarket()).toMatchObject({ status: "offline", target: { deviceId: "pc" } });
  });
});

it("recovers the market detail with its Retry after the first read failed (mock market=detailReadFailed)", async () => {
  const { pluginMarketVisualManagement, setPluginMarketVisualScenario, resetPluginMarketVisualComputer } = await import("@/debug/pluginMarketVisualFixture");
  resetPluginMarketVisualComputer();
  setPluginMarketVisualScenario("normal", true);
  setPluginMarketVisualScenario("detailReadFailed", true);
  try {
    const requests = marketWire((request) => (pluginMarketVisualManagement(request.actionId, request.input, request.resourceRef?.id) as any).result);
    await openMarket();
    const agenda = shownMarket().items.find((entry: any) => entry.name === "Demo Agenda");
    await act(async () => shownMarket().openDetail(agenda));
    await settle(14);
    const banner = () => element.querySelector('[data-testid="plugins.market.detailFailed"]');
    expect(banner()).not.toBeNull();
    expect(element.textContent).not.toContain("demo_list_events");
    setPluginMarketVisualScenario("detailReadFailed", true);
    await act(async () => fixture.props.get("plugins.market.detailFailed").actions[0].onPress());
    await settle(14);
    expect(banner()).toBeNull();
    expect(requests.filter((request) => request.actionId === "management:market-detail").map((request) => request.input?.pluginId))
      .toEqual([agenda.pluginId, agenda.pluginId]);
    expect(element.textContent).toContain("demo_list_events");
  } finally { setPluginMarketVisualScenario("normal", true); }
});
it("recovers the market list with its Retry after the first read failed (mock market=readFailed)", async () => {
  const { pluginMarketVisualManagement, setPluginMarketVisualScenario, resetPluginMarketVisualComputer } = await import("@/debug/pluginMarketVisualFixture");
  resetPluginMarketVisualComputer();
  setPluginMarketVisualScenario("normal", true);
  setPluginMarketVisualScenario("readFailed", true);
  try {
    marketWire((request) => (pluginMarketVisualManagement(request.actionId, request.input, request.resourceRef?.id) as any).result);
    await openMarket();
    await settle(14);
    expect(shownMarket().status).toBe("failed");
    setPluginMarketVisualScenario("readFailed", true);
    await act(async () => { await shownMarket().refresh(); });
    await settle(14);
    expect(shownMarket().status).toBe("ready");
    expect(shownMarket().items.map((entry: any) => entry.name)).toContain("Demo Agenda");
  } finally { setPluginMarketVisualScenario("normal", true); }
});

it("marks the selected computer explicit when launching a new task from plugin details", async () => {
  fixture.push.mockClear();
  await openDetail();
  await act(async () => fixture.props.get("detail").onNewTask());
  expect(fixture.push).toHaveBeenCalledWith({
    pathname: "/sessions/new",
    params: expect.objectContaining({
      deviceId: "mac",
      deviceName: "Mac",
      deviceExplicit: "1",
    }),
  });
});
