import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { withCdpSocket } from "../_generated/extension/src/browser/cdp.helpers.js";
import { readChromeVersion } from "../_generated/extension/src/browser/chrome.diagnostics.js";

import {
  stopOpenClawChrome,
  type RunningChrome,
} from "../_generated/extension/src/browser/chrome.js";

vi.mock(
  "../_generated/extension/src/browser/cdp.helpers.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../_generated/extension/src/browser/cdp.helpers.js")
    >()),
    withCdpSocket: vi.fn(),
  }),
);
vi.mock(
  "../_generated/extension/src/browser/chrome.diagnostics.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../_generated/extension/src/browser/chrome.diagnostics.js")
    >()),
    readChromeVersion: vi.fn(),
  }),
);

function runningChrome(alreadySignalled = false) {
  const proc = {
    killed: alreadySignalled,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn((_signal: NodeJS.Signals) => {
      proc.killed = true;
      return true;
    }),
  };
  const release = vi.fn();
  const running: RunningChrome = {
    pid: 123,
    exe: { kind: "chrome", path: "/fake/chrome" },
    userDataDir: "/fake/profile",
    cdpPort: 18800,
    startedAt: 0,
    proc: proc as unknown as ChildProcessWithoutNullStreams,
    releaseCdpProxyBypass: release,
  };
  return { running, proc, release };
}

beforeEach(() => {
  vi.stubGlobal("process", { ...process, platform: "linux" });
  vi.mocked(readChromeVersion).mockReset();
  vi.mocked(withCdpSocket).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("managed Chrome shutdown", () => {
  it.each([false, true])(
    "waits for process exit with an earlier signal=%s",
    async (alreadySignalled) => {
      vi.useFakeTimers();
      const { running, proc, release } = runningChrome(alreadySignalled);
      let settled = false;
      const stopping = stopOpenClawChrome(running, 100).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(settled).toBe(false);
      expect(release).not.toHaveBeenCalled();
      expect(proc.kill.mock.calls).toEqual(
        alreadySignalled ? [] : [["SIGTERM"]],
      );

      proc.exitCode = 0;
      await vi.advanceTimersByTimeAsync(50);
      await stopping;
      expect(proc.kill).not.toHaveBeenCalledWith("SIGKILL");
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it("force-stops an unresponsive process only after the grace period", async () => {
    vi.useFakeTimers();
    const { running, proc, release } = runningChrome();
    let settled = false;
    const stopping = stopOpenClawChrome(running, 100).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(proc.kill.mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(proc.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(settled).toBe(false);
    expect(release).not.toHaveBeenCalled();

    proc.signalCode = "SIGKILL";
    await vi.advanceTimersByTimeAsync(50);
    await stopping;
    expect(settled).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  });

  it("waits for process exit after SIGKILL and bounds the wait at a short cap", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<() => void>>();
    const { running, proc, release } = runningChrome();
    Object.assign(proc, {
      once(event: string, fn: () => void) {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
      },
      off(event: string, fn: () => void) {
        listeners.get(event)?.delete(fn);
      },
    });
    let settled = false;
    const stopping = stopOpenClawChrome(running, 100).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(proc.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(settled).toBe(false);
    expect(release).not.toHaveBeenCalled();

    proc.signalCode = "SIGKILL";
    for (const fn of [...(listeners.get("exit") ?? [])]) fn();
    await stopping;
    expect(settled).toBe(true);
    expect(release).toHaveBeenCalledOnce();

    const stuck = runningChrome();
    let stuckSettled = false;
    const stuckStopping = stopOpenClawChrome(stuck.running, 100).then(() => {
      stuckSettled = true;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(stuck.proc.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    await vi.advanceTimersByTimeAsync(999);
    expect(stuckSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stuckStopping;
    expect(stuckSettled).toBe(true);
    expect(stuck.release).toHaveBeenCalledOnce();
  });

  it("does not wait after SIGKILL when the process is already gone", async () => {
    vi.useFakeTimers();
    const { running, proc, release } = runningChrome();
    proc.kill.mockImplementation((signal: NodeJS.Signals) => {
      if (signal === "SIGKILL") {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      }
      proc.killed = true;
      return true;
    });
    let settled = false;
    const stopping = stopOpenClawChrome(running, 100).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(100);
    await stopping;
    expect(settled).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  });

  it("recognizes an exit caused by a signal and does not signal again", async () => {
    const { running, proc, release } = runningChrome();
    proc.signalCode = "SIGTERM";
    await stopOpenClawChrome(running, 100);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it("closes Windows Chrome through CDP and waits for its actual exit", async () => {
    vi.stubGlobal("process", { ...process, platform: "win32" });
    vi.useFakeTimers();
    const { running, proc, release } = runningChrome();
    const send = vi.fn().mockResolvedValue({});
    vi.mocked(readChromeVersion).mockResolvedValue({
      webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/browser/fake",
    });
    vi.mocked(withCdpSocket).mockImplementation(async (_url, fn) => fn(send));
    const stopping = stopOpenClawChrome(running, 300);
    await vi.advanceTimersByTimeAsync(100);
    expect(send.mock.calls).toEqual([["Browser.close"]]);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    proc.exitCode = 0;
    await vi.advanceTimersByTimeAsync(100);
    await stopping;
    expect(proc.kill).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["discovery", "command"])(
    "force-stops Windows Chrome only at the original deadline after CDP %s fails",
    async (failure) => {
      vi.stubGlobal("process", { ...process, platform: "win32" });
      vi.useFakeTimers();
      const { running, proc, release } = runningChrome();
      vi.mocked(readChromeVersion).mockImplementation(
        async (_url, timeoutMs) => {
          await new Promise((resolve) => setTimeout(resolve, timeoutMs));
          if (failure === "discovery") throw new Error("CDP unavailable");
          return {
            webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/browser/fake",
          };
        },
      );
      vi.mocked(withCdpSocket).mockRejectedValue(
        new Error("CDP socket closed"),
      );
      const stopping = stopOpenClawChrome(running, 300);
      await vi.advanceTimersByTimeAsync(299);
      expect(proc.kill).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(proc.kill.mock.calls).toEqual([["SIGKILL"]]);
      proc.signalCode = "SIGKILL";
      await vi.advanceTimersByTimeAsync(50);
      await stopping;
      expect(release).toHaveBeenCalledOnce();
    },
  );
});
