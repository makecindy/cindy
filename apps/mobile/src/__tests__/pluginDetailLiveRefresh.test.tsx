// @vitest-environment jsdom
import { fixture, managedScreen, openDetail, root, row } from "./pluginsScreenHarness";
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PluginsScreen from "@/plugins/PluginsScreen";

const blocks = (accountReconnect?: string, setup = "ready") => [{ id: "capabilities", primitive: "plugin-capabilities", data: { usage: {
  taskUsable: true, hasSettings: true, builtin: false, retired: false, approvalRequired: false,
  ...(accountReconnect ? { accountReconnect } : {}), setup: { state: setup, missing: [], expired: [] } } } }];
const shown = () => fixture.props.get("detail");
const suggestion = () => shown().model.accountReconnect;
const render = () => act(async () => root.render(createElement(PluginsScreen)));
const pass = (ms = 200) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const notify = (device = "mac", payload: object = { collectionId: "plugins" }) => act(async () => {
  for (const listener of fixture.resourceListeners) listener(device, payload);
});
const resource = (accountReconnect?: string) => ({ ...row().item, blocks: blocks(accountReconnect) });
function hold() {
  let answer!: (value: unknown) => void, reject!: (error: Error) => void;
  fixture.read.mockImplementationOnce(() => new Promise((resolve, fail) => { answer = resolve; reject = fail; }));
  return { answer: (value: unknown) => act(async () => answer(value)), reject: (error: Error) => act(async () => reject(error)) };
}
beforeEach(() => { vi.useFakeTimers(); fixture.blocks = blocks(); });
afterEach(() => { vi.useRealTimers(); });

it("shows and removes the reconnect suggestion while the detail stays open", async () => {
  await openDetail();
  expect(suggestion()).toBeUndefined();
  fixture.blocks = blocks("here");
  await notify();
  await notify();
  await pass();
  expect(suggestion()).toBe("here");
  expect(fixture.read).toHaveBeenCalledTimes(2);
  fixture.blocks = blocks();
  await notify();
  expect(shown()).toMatchObject({ busy: false, model: { status: undefined } });
  await pass();
  expect(suggestion()).toBeUndefined();
  await pass(60_000);
  expect(fixture.read).toHaveBeenCalledTimes(3);
});

it("ignores changes on other computers, collections and plugins", async () => {
  await openDetail();
  await notify("other");
  await notify("mac", { collectionId: "teammates" });
  await notify("mac", { collectionId: "plugins", resourceRefs: [{ collectionId: "plugins", kind: "plugin", id: "other" }] });
  await pass(1_000);
  expect(fixture.read).toHaveBeenCalledTimes(1);
  await notify("mac", { collectionId: "plugins", resourceRefs: [{ collectionId: "plugins", kind: "plugin", id: "demo" }] });
  await pass();
  expect(fixture.read).toHaveBeenCalledTimes(2);
});

it.each(["cancelled", "failed"])("clears the suggestion while a management action waits and is then %s", async (outcome) => {
  managedScreen();
  fixture.blocks = blocks("here");
  await openDetail();
  expect(suggestion()).toBe("here");
  fixture.management = { ...fixture.management, state: { ...fixture.management.state, busy: true, outcome: "confirmation", operationId: "op" } };
  await render();
  fixture.blocks = blocks();
  await notify();
  await pass();
  expect(suggestion()).toBeUndefined();
  fixture.management = { ...fixture.management, state: { ...fixture.management.state, busy: false, outcome } };
  await render();
  await pass(1_000);
  expect(suggestion()).toBeUndefined();
  expect(fixture.read).toHaveBeenCalledTimes(2);
});

it("reads again after a switch when a change arrived during its readback", async () => {
  await openDetail();
  const readback = hold();
  await act(async () => shown().onEnabledChange(false));
  await notify();
  fixture.enabled = true;
  fixture.blocks = blocks("here");
  await pass(1_000);
  expect(fixture.read).toHaveBeenCalledTimes(2);
  await readback.answer(resource());
  await pass();
  expect(fixture.read).toHaveBeenCalledTimes(3);
  expect(suggestion()).toBe("here");
});

it("keeps the newest state when the read for an unknown setup answers late", async () => {
  fixture.blocks = blocks("here", "unknown");
  await openDetail();
  expect(shown().model).toMatchObject({ status: "setupUnknown", accountReconnect: "here" });
  const late = hold();
  await pass();
  await notify();
  fixture.blocks = blocks();
  await pass();
  expect(fixture.read).toHaveBeenCalledTimes(2);
  await late.answer(resource("here"));
  await pass();
  expect(fixture.read).toHaveBeenCalledTimes(3);
  expect(suggestion()).toBeUndefined();
});

it("updates the switch together with the suggestion", async () => {
  fixture.enabled = false;
  await openDetail();
  expect(shown()).toMatchObject({ enabled: false, model: { status: "disabled" } });
  fixture.enabled = true;
  fixture.blocks = blocks("source");
  await notify();
  await pass();
  expect(shown()).toMatchObject({ enabled: true, model: { status: undefined, accountReconnect: "source" } });
});

it("keeps the settings form mounted through a silent refresh", async () => {
  managedScreen();
  await openDetail();
  const mounts = fixture.originalSettingsMounts;
  expect(mounts).toBeGreaterThan(0);
  fixture.blocks = blocks("here");
  await notify();
  await pass();
  expect(suggestion()).toBe("here");
  expect(fixture.originalSettingsMounts).toBe(mounts);
});

it("recovers from a failed first read without a manual retry", async () => {
  fixture.read.mockRejectedValueOnce(new Error("[NOT_FOUND] unavailable"));
  await openDetail();
  expect(shown().model.status).toBe("loadFailed");
  fixture.blocks = blocks("here");
  await notify();
  await pass();
  expect(shown().model).toMatchObject({ status: undefined, accountReconnect: "here", canToggle: true });
});

it("keeps the previous detail after a silent failure and waits before trying the connection again", async () => {
  fixture.blocks = blocks("here");
  await openDetail();
  fixture.read.mockRejectedValueOnce(new Error("[NOT_CONNECTED] device link is offline"));
  await notify();
  await pass();
  expect(shown()).toMatchObject({ busy: false, model: { status: undefined, accountReconnect: "here" } });
  await pass(800);
  expect(fixture.read).toHaveBeenCalledTimes(2);
  fixture.blocks = blocks();
  await pass(400);
  expect(fixture.read).toHaveBeenCalledTimes(3);
  expect(suggestion()).toBeUndefined();
});

it.each(["focus", "owner", "connection", "computer"])("drops a silent answer after losing the %s", async (lost) => {
  await openDetail();
  const pending = hold();
  await notify();
  await pass();
  if (lost === "focus") fixture.focused = false;
  if (lost === "owner") fixture.owner = false;
  if (lost === "connection") fixture.connectionEpoch += 1;
  if (lost === "computer") fixture.online = false;
  await render();
  await pending.answer(resource("here"));
  expect(suggestion()).toBeUndefined();
});

it("reads once after a new connection or a return to the foreground", async () => {
  await openDetail();
  fixture.connectionEpoch += 1;
  await render();
  await pass();
  expect(fixture.read).toHaveBeenCalledTimes(2);
  for (const state of ["background", "active"]) await act(async () => {
    for (const listener of fixture.appStateListeners) listener(state);
  });
  await pass();
  expect(fixture.read).toHaveBeenCalledTimes(3);
  await pass(60_000);
  expect(fixture.read).toHaveBeenCalledTimes(3);
});

it("keeps a change that arrives while the detail is still opening", async () => {
  await act(async () => root.render(createElement(PluginsScreen)));
  const first = hold();
  await act(async () => {
    fixture.props.get("directory").onDetail(row());
    for (const listener of fixture.resourceListeners) listener("mac", { collectionId: "plugins" });
  });
  fixture.blocks = blocks("here");
  await first.answer(resource());
  expect(suggestion()).toBeUndefined();
  await pass();
  expect(suggestion()).toBe("here");
  expect(fixture.read).toHaveBeenCalledTimes(2);
});

it.each(["answers", "fails"])("leaves the newly opened plugin alone when the silent read of the previous one %s", async (ending) => {
  await openDetail();
  const previous = hold();
  await notify();
  await pass();
  const other = { ...row(), key: "mac:other", item: { ...row().item, ref: { ...row().item.ref, id: "other" } } };
  const next = hold();
  await act(async () => fixture.props.get("directory").onDetail(other));
  const settlePrevious = () => ending === "answers"
    ? previous.answer(resource("here")) : previous.reject(new Error("[NOT_CONNECTED] device link is offline"));
  await settlePrevious();
  expect(shown()).toMatchObject({ row: { key: "mac:other" }, model: { status: "loading", accountReconnect: undefined } });
  await next.answer({ ...other.item, blocks: blocks("source") });
  expect(shown()).toMatchObject({ row: { key: "mac:other" }, enabled: true, model: { status: undefined, accountReconnect: "source" } });
  await pass(60_000);
  expect(fixture.read).toHaveBeenCalledTimes(3);
});
