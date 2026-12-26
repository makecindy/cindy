// @vitest-environment jsdom
import { element, fixture, root, row } from "./pluginsScreenHarness";
import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import PluginsScreen from "@/plugins/PluginsScreen";

it("lets a live plugin handle Android Back, then returns to the list if it declines", async () => {
  fixture.platform = "android";
  const plugin = row();
  plugin.key = "mac:nav-demo";
  plugin.item.ref.id = "nav-demo";
  plugin.item.display.title = "Plugin back demo";
  plugin.item.actions.push({ id: "open:panel", label: "Open" });
  fixture.extraRows.push(plugin);
  await act(async () => root.render(createElement(PluginsScreen)));
  const open = [...element.querySelectorAll("button")].find((button) => button.textContent?.includes("Plugin back demo"));
  expect(open).toBeDefined();
  await act(async () => open?.click());
  expect(fixture.props.get("header").title).toBe("Plugin back demo");
  const back = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  await act(async () => fixture.props.get("pluginPage").registerBack(back));
  expect(fixture.hardwareBack).not.toBeNull();
  await act(async () => { fixture.hardwareBack?.(); });
  expect(back).toHaveBeenCalledTimes(1);
  expect(fixture.props.get("header").title).toBe("Plugin back demo");
  await act(async () => { fixture.hardwareBack?.(); });
  expect(back).toHaveBeenCalledTimes(2);
  expect(fixture.props.get("header").title).not.toBe("Plugin back demo");
});
