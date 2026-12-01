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

  // PR #14247 review: turning remote desktop on keeps the connection, so a shared "no" hid the
  // entry until reconnect. Minimal failure: "no" on task 1, remote desktop on, task 2 offers nothing.
  it("asks again on the next task page after a computer said it has no live screens", async () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    let enabled = false;
    link.invoke.mockImplementation(async (_device, _channel, [request]) =>
      request.op === "capabilities"
        ? { version: 1, enabled, liveScreens: true }
        : { screens: [{ ...screen, taskIds: ["task-1", "task-2"] }] },
    );
    let shown: unknown[] = [];
    const Probe = ({ task }: { task: string }) => {
      shown = useTaskLiveScreens("computer", task, true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe, { key: "a", task: "task-1" })));
    expect(shown).toEqual([]);
    enabled = true;
    await act(async () => root.render(createElement(Probe, { key: "b", task: "task-2" })));
    expect(shown).toHaveLength(1);
    act(() => root.unmount());
  });

  // Unit regression for #14247: a capability reply from a retired connection must
  // neither request a screen list nor overwrite the current connection's cached answer.
  it("ignores a late capability reply after the connection changes", async () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const supported = { version: 1, enabled: true, liveScreens: true };
    let replyFromOldConnection!: () => void;
    link.invoke
      .mockImplementationOnce(() => new Promise((resolve) => {
        replyFromOldConnection = () => resolve(supported);
      }))
      .mockImplementation(async (_device, _channel, [request]) =>
        request.op === "capabilities" ? supported : { screens: [screen] },
      );
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    const Probe = ({ task }: { task: string }) => {
      useTaskLiveScreens("computer", task, true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Probe, { task: "task-1" })));
      link.connectionEpoch = 2;
      await act(async () => root.render(createElement(Probe, { task: "task-1" })));
      await act(async () => replyFromOldConnection());
      await act(async () => root.render(createElement(Probe, { task: "task-2" })));
      expect(ops()).toEqual(["capabilities", "capabilities", "screens", "screens"]);
    } finally {
      act(() => root.unmount());
    }
  });

  // PR #14247 review: a closed page's late failure dropped the answer the open page relies on.
  // Minimal failure: task 1's screens read fails after switching to task 2 -> task 3 re-asks.
  it("keeps the shared answer when a closed task page's read fails late", async () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    let failFirstRead: (error: Error) => void = () => {};
    link.invoke.mockImplementation((_device, _channel, [request]) => {
      if (request.op === "capabilities") {
        return Promise.resolve({ version: 1, enabled: true, liveScreens: true });
      }
      if (link.invoke.mock.calls.length === 2) {
        return new Promise((_resolve, reject) => {
          failFirstRead = reject;
        });
      }
      return Promise.resolve({ screens: [screen] });
    });
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    const Probe = ({ task }: { task: string }) => {
      useTaskLiveScreens("computer", task, true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe, { key: "a", task: "task-1" })));
    await act(async () => root.render(createElement(Probe, { key: "b", task: "task-2" })));
    await act(async () => failFirstRead(new Error("timeout")));
    await act(async () => root.render(createElement(Probe, { key: "c", task: "task-3" })));
    expect(ops()).toEqual(["capabilities", "screens", "screens", "screens"]);
    act(() => root.unmount());
  });
});
