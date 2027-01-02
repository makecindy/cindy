// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, expect, it } from "vitest";
import { element, fixture, root } from "./pluginsScreenHarness";
import PluginsScreen from "@/plugins/PluginsScreen";

const clear = () => element.querySelector<HTMLButtonElement>('[data-testid="plugins.searchClear"]');
const segment = () => element.querySelector('[data-testid="plugins.segment"]');
const render = () => act(async () => { root.render(createElement(PluginsScreen)); });
async function search() {
  const field = element.querySelector<HTMLInputElement>('input[aria-label="plugins.search"]')!;
  field.focus();
  await act(async () => {
    field.value = "a long query with no matches";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(segment()).toBeNull();
  return field;
}

afterEach(() => { element.remove(); });

it.each(["installed", "market"])("clears Android tablet plugin search back to %s in a narrow split", async active => {
  fixture.platform = "android";
  fixture.width = fixture.screenWidth = 900;
  fixture.online = false;
  document.body.append(element);
  await render();
  if (active === "market") await act(async () => { fixture.props.get("segment").onChange("market"); });
  expect(segment()).not.toBeNull();
  expect(clear()).toBeNull();
  const field = await search();
  fixture.width = 390;
  await render();
  expect(document.activeElement).toBe(field);
  expect(clear()).not.toBeNull();
  expect(fixture.props.get("pressable.devices.detail.search.clearA11y")).toMatchObject({ accessibilityRole: "button" });
  await act(async () => { clear()!.click(); });
  expect(field.value).toBe("");
  expect(document.activeElement).toBe(field);
  expect(clear()).toBeNull();
  expect(segment()).not.toBeNull();
  expect(fixture.props.get("segment").value).toBe(active);
  expect(fixture.keyboardDismiss).not.toHaveBeenCalled();
  expect(fixture.invoke).not.toHaveBeenCalled();
});

it("does not change the Android phone plugin search controls", async () => {
  fixture.platform = "android";
  fixture.online = false;
  await render();
  const field = await search();
  expect(field.value).not.toBe("");
  expect(clear()).toBeNull();
});

it("leaves iPad search with the native header", async () => {
  fixture.width = fixture.screenWidth = 900;
  await render();
  const bar = fixture.props.get("stack").headerSearchBarOptions;
  await act(async () => { bar.onChangeText({ nativeEvent: { text: "Demo" } }); });
  expect(clear()).toBeNull();
  expect(fixture.props.get("directory").query).toBe("Demo");
  await act(async () => { bar.onCancelButtonPress(); });
  expect(fixture.props.get("directory").query).toBe("");
});
