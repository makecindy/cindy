// @vitest-environment jsdom
import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { fixture, root, row } from "./pluginsScreenHarness";
import PluginsScreen from "@/plugins/PluginsScreen";

vi.mock("@/notifications/pushNotifications", () => ({
  isPushSupported: () => true,
  readPushEnabled: async () => true,
}));
vi.mock("@/notifications/nativeNotifications", () => ({
  default: { getPermissionsAsync: async () => ({ status: "granted" }) },
}));

const page = () => fixture.props.get("pluginPage");
const bell = () => fixture.props.get("pressable.plugins.backgroundAlerts");
const details = () => fixture.props.get("pressable.plugins.details");
const back = () => act(async () => fixture.props.get("header").onBack());

async function openPanel(enabled: boolean) {
  const plugin = row();
  plugin.item.actions.push({ id: "open:panel", label: "Open" });
  await act(async () => root.render(createElement(PluginsScreen)));
  await act(async () => fixture.props.get("directory").onOpen(plugin));
  const write = vi.fn(async (value: boolean) => ({ enabled: value }));
  const control = {
    pageId: "active-panel",
    enabled,
    current: () => page().visible && fixture.owner,
    bound: () => fixture.owner,
    write,
  };
  await act(async () => page().onLoaded(control));
  return control;
}

it("retains the confirmed setting across details and uses the next tap to unsubscribe", async () => {
  const control = await openPanel(false);
  expect(bell().accessibilityState.checked).toBe(false);
  await act(async () => {
    bell().onPress();
    fixture.alert.mock.calls.at(-1)![2][1].onPress();
    await vi.dynamicImportSettled();
  });
  expect(control.write.mock.calls).toEqual([[true]]);
  expect(bell().accessibilityState.checked).toBe(true);
  await act(async () => details().onPress());
  expect(page().visible).toBe(false);
  await back();
  expect(page().visible).toBe(true);
  expect(bell().accessibilityState.checked).toBe(true);
  await act(async () => bell().onPress());
  expect(control.write.mock.calls).toEqual([[true], [false]]);
  expect(bell().accessibilityState.checked).toBe(false);
});

it.each(["covered", "returned", "reopened"])("handles a pending save when the panel is %s", async (phase) => {
  const control = await openPanel(true);
  const pending = Promise.withResolvers<{ enabled: boolean }>();
  control.write.mockReturnValueOnce(pending.promise);
  await act(async () => { bell().onPress(); bell().onPress(); });
  expect(control.write).toHaveBeenCalledTimes(1);
  await act(async () => details().onPress());
  expect(page().visible).toBe(false);
  if (phase !== "covered") await back();
  if (phase === "returned") expect(bell().disabled).toBe(true);
  if (phase === "reopened")
    await act(async () => page().onLoaded({ ...control, pageId: "fresh-panel" }));
  await act(async () => pending.resolve({ enabled: false }));
  if (phase === "covered") await back();
  expect(bell().accessibilityState.checked).toBe(phase === "reopened");
  expect(bell().disabled).toBe(false);
  expect(control.write).toHaveBeenCalledTimes(1);
});
