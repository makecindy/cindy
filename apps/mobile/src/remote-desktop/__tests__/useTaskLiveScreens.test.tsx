// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const link = vi.hoisted(() => ({
  status: "online",
  connectionEpoch: 1,
  invoke: vi.fn(),
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => link,
}));

import { resetTaskLiveScreenSupportForTests, useTaskLiveScreens } from "../useTaskLiveScreens";

const screen = {
  plugin: "_ns__acme__sim",
  pluginName: "Simulator",
  id: "UDID-1",
  name: "iPhone 17",
  platform: "ios",
  state: "running",
  taskIds: ["task-1"],
};

describe("useTaskLiveScreens", () => {
  afterEach(() => {
    link.status = "online";
    link.connectionEpoch = 1;
    link.invoke.mockReset();
    resetTaskLiveScreenSupportForTests();
  });

  it("stops offering simulators once the computer goes offline", async () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    link.invoke.mockImplementation(async (_device, _channel, [request]) =>
      request.op === "capabilities"
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [screen] },
    );
    let shown: unknown[] = [];
    const Probe = () => {
      shown = useTaskLiveScreens("computer", "task-1", true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {});
    expect(shown).toHaveLength(1);
    // Offline: the cached entries must not stay on the task page.
    link.status = "offline";
    await act(async () => root.render(createElement(Probe)));
    expect(shown).toEqual([]);
    act(() => root.unmount());
  });

  // Android resume regression (Lycidas 2026-11: remote-desktop:v1 re-asked on every task open
  // and reconnect). Minimal failure: open two tasks on one computer -> two capability calls.
  it("asks a computer for live screen support once per connection across task opens", async () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    link.invoke.mockImplementation(async (_device, _channel, [request]) =>
      request.op === "capabilities"
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [screen] },
    );
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    const Probe = ({ task }: { task: string }) => {
      useTaskLiveScreens("computer", task, true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe, { key: "a", task: "task-1" })));
    await act(async () => root.render(createElement(Probe, { key: "b", task: "task-2" })));
    expect(ops()).toEqual(["capabilities", "screens", "screens"]);
    link.connectionEpoch = 2;
    await act(async () => root.render(createElement(Probe, { key: "b", task: "task-2" })));
    expect(ops().slice(3)).toEqual(["capabilities", "screens"]);
    act(() => root.unmount());
  });
});
