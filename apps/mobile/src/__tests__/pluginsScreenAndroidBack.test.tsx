// @vitest-environment jsdom
import { fixture, row, root, element, settle } from "./pluginsScreenHarness";
import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import PluginsScreen from "@/plugins/PluginsScreen";

const installedPanel = (id: string, title: string) => ({
  ...row(),
  key: `mac:${id}`,
  item: { ...row().item, ref: { ...row().item.ref, id }, display: { title },
    actions: [{ id: "open:panel", label: "Open" }] },
});
const press = async (label: string) => {
  const button = [...element.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
};
const rerender = () => act(async () => root.render(createElement(PluginsScreen)));
const backPress = () => [...fixture.backCallbacks].reverse().some(callback => callback());
async function openPage(width: number, platform = "android") {
  fixture.platform = platform;
  fixture.width = width;
  fixture.capturePluginBack = true;
  fixture.extraRows = [installedPanel("panel-a", "Panel A"), installedPanel("panel-b", "Panel B")];
  await rerender();
  if (platform === "android") await press("Panel A");
  else await act(async () => fixture.props.get("directory").onOpen(fixture.extraRows[0]));
  await settle(5);
  const activePage = fixture.props.get("activePlugin");
  expect(activePage).toMatchObject({ visible: true, surface: "panel", pluginId: "panel-a" });
  return activePage;
}

it.each([["phone", 390], ["wide Android", 900]] as const)("%s routes native Back and header to an explicitly registered plugin step", async (_target, width) => {
  const router = vi.fn(() => true);
  fixture.backCallbacks.add(router);
  const page = await openPage(width);
  const pluginBack = vi.fn(() => true);
  page.registerBack(pluginBack);
  await act(async () => fixture.props.get("header").onBack());
  expect(pluginBack).toHaveBeenCalledTimes(1);
  await act(async () => expect(backPress()).toBe(true));
  expect(pluginBack).toHaveBeenCalledTimes(2);
  expect(router).not.toHaveBeenCalled();
});
it("narrow Android still closes the selected plugin without an internal step", async () => {
  const router = vi.fn(() => true);
  fixture.backCallbacks.add(router);
  await openPage(390);
  await act(async () => expect(backPress()).toBe(true));
  expect(router).not.toHaveBeenCalled();
  expect(element.textContent).toContain("Panel A");
  expect(fixture.props.get("header").title).toBe("plugins.title");
});
it("wide Android lets the router handle Back when there is no step or its retired page declines dispatch", async () => {
  const router = vi.fn(() => true);
  fixture.backCallbacks.add(router);
  const page = await openPage(900);
  expect(backPress()).toBe(true);
  expect(router).toHaveBeenCalledTimes(1);
  const retired = vi.fn(() => false);
  page.registerBack(retired);
  expect(backPress()).toBe(true);
  expect(retired).toHaveBeenCalledTimes(1);
  expect(router).toHaveBeenCalledTimes(2);
});
it("wide Android backs out of the topmost computer drawer without sending Back behind it", async () => {
  const page = await openPage(900);
  const pluginBack = vi.fn(() => true);
  page.registerBack(pluginBack);
  const originalBack = [...fixture.backCallbacks].at(-1);
  await press("plugins.allComputers");
  const picker = fixture.props.get("sheet:plugins.computerPicker");
  expect(picker.visible).toBe(true);
  expect(backPress()).toBe(false);
  expect(originalBack?.()).toBe(false);
  expect(pluginBack).not.toHaveBeenCalled();
  await act(async () => picker.onRequestClose());
  expect(fixture.props.get("sheet:plugins.computerPicker").visible).toBe(false);
  expect(originalBack?.()).toBe(false);
  expect(backPress()).toBe(true);
  expect(pluginBack).toHaveBeenCalledTimes(1);
});
it("wide Android does not intercept Back below built-in plugin details, then restores it on return", async () => {
  const page = await openPage(900);
  const pluginBack = vi.fn(() => true);
  page.registerBack(pluginBack);
  await act(async () => fixture.props.get("header").right.props.onPress());
  await settle(5);
  expect(fixture.props.get("activePlugin").visible).toBe(false);
  expect(backPress()).toBe(false);
  expect(pluginBack).not.toHaveBeenCalled();
  await act(async () => fixture.props.get("header").onBack());
  expect(fixture.props.get("activePlugin").visible).toBe(true);
  expect(backPress()).toBe(true);
  expect(pluginBack).toHaveBeenCalledTimes(1);
});
it("resizing an active Android plugin swaps exactly one Back handler, and switching plugin clears the old step", async () => {
  const pageA = await openPage(390);
  const oldStep = vi.fn(() => true);
  pageA.registerBack(oldStep);
  expect(fixture.backCallbacks.size).toBe(1);
  expect(backPress()).toBe(true);
  fixture.width = 900;
  await rerender();
  expect(fixture.backCallbacks.size).toBe(1);
  expect(backPress()).toBe(true);
  await press("Panel B");
  const pageB = fixture.props.get("activePlugin");
  expect(pageB.pluginId).toBe("panel-b");
  expect(backPress()).toBe(false);
  const newStep = vi.fn(() => true);
  pageB.registerBack(newStep);
  expect(backPress()).toBe(true);
  expect(oldStep).toHaveBeenCalledTimes(2);
  expect(newStep).toHaveBeenCalledTimes(1);
});
it("wide Android yields while backgrounded or offline and removes ownership when another route is focused", async () => {
  const page = await openPage(900);
  const pluginBack = vi.fn(() => true);
  page.registerBack(pluginBack);
  fixture.appState = "background";
  expect(backPress()).toBe(false);
  fixture.appState = "active";
  fixture.online = false;
  await rerender();
  expect(backPress()).toBe(false);
  fixture.online = true;
  await rerender();
  expect(backPress()).toBe(true);
  fixture.focused = false;
  await rerender();
  expect(fixture.backCallbacks.size).toBe(0);
  expect(backPress()).toBe(false);
  expect(pluginBack).toHaveBeenCalledTimes(1);
});
it("does not add a hardware Back listener to wide iOS", async () => {
  const page = await openPage(900, "ios");
  const pluginBack = vi.fn(() => true);
  page.registerBack(pluginBack);
  expect(backPress()).toBe(false);
  await act(async () => fixture.props.get("header").onBack());
  expect(pluginBack).toHaveBeenCalledTimes(1);
});
