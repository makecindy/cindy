// @vitest-environment jsdom
import { act, createElement, Profiler, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteDesktopNetworkStatus } from "../RemoteDesktopNetworkStatus";
import {
  createNetworkStatsStore,
  useNetworkHasVideoQuality,
  useNetworkLatency,
  useNetworkStats,
  type NetworkStatsStore,
} from "../networkStatsStore";
import type { DesktopNetworkStats } from "../networkStats";
import { lightColors, spacing, typeScale } from "@/theme/tokens";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { value?: string }) =>
      key === "remoteDesktop.packetLoss" ? `${key} ${options?.value}` : key,
    i18n: { resolvedLanguage: "en" },
  }),
}));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors, mode: "light" }),
  };
});

const sample = (patch: Partial<DesktopNetworkStats> = {}): DesktopNetworkStats => ({
  transport: "direct",
  bytesPerSecond: 125000,
  latencyMs: 40,
  videoQuality: null,
  at: 1000,
  ...patch,
});

function StatsProbe({ store, enabled }: { store: NetworkStatsStore; enabled: boolean }) {
  const stats = useNetworkStats(store, enabled);
  return createElement(
    "output",
    null,
    stats ? `${stats.transport} ${stats.bytesPerSecond} ${stats.latencyMs}` : "none",
  );
}

function LatencyProbe({ store, enabled }: { store: NetworkStatsStore; enabled: boolean }) {
  const latencyMs = useNetworkLatency(store, enabled);
  const quality = useNetworkHasVideoQuality(store);
  return createElement("output", null, `${latencyMs ?? "none"} ${quality ? "quality" : "plain"}`);
}

describe("remote desktop network stats store", () => {
  it("tells subscribers about a new reading, a cleared one and nothing else", () => {
    const store = createNetworkStatsStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribeNetworkStats(listener);
    expect(store.getNetworkStats()).toBeNull();
    const first = sample();
    store.setNetworkStats(first);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getNetworkStats()).toBe(first);
    store.setNetworkStats(sample({ at: 2000 }));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getNetworkStats()).toBe(first);
    expect(store.getNetworkStats()?.at).toBe(2000);
    store.setNetworkStats(sample({ latencyMs: 90, at: 3000 }));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.getNetworkStats()?.latencyMs).toBe(90);
    store.setNetworkStats(null);
    store.setNetworkStats(null);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(store.getNetworkStats()).toBeNull();
    unsubscribe();
    store.setNetworkStats(first);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(store.getNetworkStats()).toBe(first);
  });

  it("compares receive quality by value and keeps two sessions apart", () => {
    const first = createNetworkStatsStore();
    const second = createNetworkStatsStore();
    const listener = vi.fn();
    first.subscribeNetworkStats(listener);
    first.setNetworkStats(sample({ videoQuality: { decodedFps: 30, packetLossPercent: 0 } }));
    first.setNetworkStats(
      sample({ videoQuality: { decodedFps: 30, packetLossPercent: 0 }, at: 2000 }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
    const changes: Partial<DesktopNetworkStats>[] = [
      { videoQuality: { decodedFps: 29, packetLossPercent: 0 } },
      { videoQuality: { decodedFps: 29, packetLossPercent: 1 } },
      { videoQuality: null },
      { bytesPerSecond: null },
      { transport: "relay" },
      { latencyMs: null },
    ];
    changes.forEach((patch, index) => first.setNetworkStats(sample({ ...patch, at: 3000 + index })));
    expect(listener).toHaveBeenCalledTimes(7);
    second.setNetworkStats(sample());
    expect(listener).toHaveBeenCalledTimes(7);
    expect(first.getNetworkStats()?.latencyMs).toBeNull();
    expect(second.getNetworkStats()?.latencyMs).toBe(40);
  });
});

describe("network stats hooks", () => {
  let host: HTMLDivElement;
  let root: Root;
  let commits: string[];
  const text = () => host.textContent;
  const mount = (node: ReactNode) =>
    act(() =>
      root.render(
        <Profiler id="probe" onRender={(_id, phase) => commits.push(phase)}>
          {node}
        </Profiler>,
      ),
    );
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    commits = [];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("lends the reading only while enabled and skips a repeated reading", () => {
    const store = createNetworkStatsStore();
    mount(<StatsProbe enabled={false} store={store} />);
    expect(text()).toBe("none");
    act(() => store.setNetworkStats(sample()));
    expect(text()).toBe("none");
    mount(<StatsProbe enabled store={store} />);
    expect(text()).toBe("direct 125000 40");
    const settled = commits.length;
    act(() => store.setNetworkStats(sample({ at: 2000 })));
    expect(commits).toHaveLength(settled);
    act(() => store.setNetworkStats(sample({ latencyMs: 90, at: 3000 })));
    expect(text()).toBe("direct 125000 90");
    expect(commits).toHaveLength(settled + 1);
    act(() => store.setNetworkStats(null));
    expect(text()).toBe("none");
  });

  it("selects a rounded latency only while enabled and a plain quality flag", () => {
    const store = createNetworkStatsStore();
    mount(<LatencyProbe enabled={false} store={store} />);
    act(() => store.setNetworkStats(sample({ latencyMs: 40.4 })));
    expect(text()).toBe("none plain");
    mount(<LatencyProbe enabled store={store} />);
    expect(text()).toBe("40 plain");
    const settled = commits.length;
    act(() => store.setNetworkStats(sample({ latencyMs: 40.49, at: 2000 })));
    expect(commits).toHaveLength(settled);
    act(() => store.setNetworkStats(sample({ latencyMs: 90.6, at: 3000 })));
    expect(text()).toBe("91 plain");
    expect(commits).toHaveLength(settled + 1);
    act(() =>
      store.setNetworkStats(
        sample({ latencyMs: 90.6, videoQuality: { decodedFps: 60, packetLossPercent: 0 }, at: 4000 }),
      ),
    );
    expect(text()).toBe("91 quality");
    act(() => store.setNetworkStats(sample({ latencyMs: 90.6, videoQuality: null, at: 5000 })));
    expect(text()).toBe("91 plain");
    act(() => store.setNetworkStats(null));
    expect(text()).toBe("none plain");
  });
});

describe("RemoteDesktopNetworkStatus", () => {
  let host: HTMLDivElement;
  let root: Root;
  let commits: string[];
  const send = vi.fn<(message: object) => void>();
  const texts = () =>
    send.mock.calls.map(([message]) => (message as { text: string }).text);
  const mount = (options: { active?: boolean; video?: boolean; foreground?: string } = {}) => {
    const store = createNetworkStatsStore();
    const view = (next: { active: boolean; video: boolean }) =>
      act(() =>
        root.render(
          <Profiler id="badge" onRender={(_id, phase) => commits.push(phase)}>
            <RemoteDesktopNetworkStatus
              active={next.active}
              foreground={options.foreground}
              send={send}
              store={store}
              top={67}
              video={next.video}
            />
          </Profiler>,
        ),
      );
    view({ active: options.active ?? true, video: options.video ?? false });
    return { store, view };
  };
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    commits = [];
    send.mockReset();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("posts the figures from the store while the app is active", () => {
    const { store } = mount();
    expect(texts()).toEqual(["remoteDesktop.connecting\n— KB/s"]);
    act(() => store.setNetworkStats(sample()));
    expect(texts().at(-1)).toBe("remoteDesktop.directConnection\n125 KB/s · 40 ms");
    act(() =>
      store.setNetworkStats(
        sample({ videoQuality: { decodedFps: 1.4, packetLossPercent: 0.4 }, at: 2000 }),
      ),
    );
    expect(texts().at(-1)).toBe(
      "remoteDesktop.directConnection\n125 KB/s · 40 ms\n1.4 FPS · remoteDesktop.packetLoss 0.4%",
    );
    expect(send.mock.calls.at(-1)?.[0]).toEqual({
      type: "networkStatus",
      text: "remoteDesktop.directConnection\n125 KB/s · 40 ms\n1.4 FPS · remoteDesktop.packetLoss 0.4%",
      top: 67,
      right: spacing.sm,
      quality: true,
      fontSize: typeScale.caption,
      color: lightColors.textPrimary,
    });
  });

  it("keeps the colour it is given for the overlay text", () => {
    const { store } = mount({ foreground: "#123456" });
    act(() => store.setNetworkStats(sample()));
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ color: "#123456" });
  });

  it("shows no figures while the app is not active and shows them again on return", () => {
    const { store, view } = mount({ active: false });
    const posted = texts().length;
    act(() => store.setNetworkStats(sample()));
    expect(texts()).toHaveLength(posted);
    expect(texts().at(-1)).toBe("remoteDesktop.connecting\n— KB/s");
    view({ active: true, video: false });
    expect(texts().at(-1)).toBe("remoteDesktop.directConnection\n125 KB/s · 40 ms");
    view({ active: false, video: false });
    expect(texts().at(-1)).toBe("remoteDesktop.connecting\n— KB/s");
  });

  it("keeps the live label when a live stream has no figures and returns to connecting when video is off", () => {
    const { store, view } = mount({ video: true });
    expect(texts().at(-1)).toBe("remoteDesktop.live\n— KB/s");
    act(() => store.setNetworkStats(sample({ transport: "relay" })));
    expect(texts().at(-1)).toBe("remoteDesktop.videoRelay\n125 KB/s · 40 ms");
    act(() => store.setNetworkStats(null));
    expect(texts().at(-1)).toBe("remoteDesktop.live\n— KB/s");
    view({ active: true, video: false });
    expect(texts().at(-1)).toBe("remoteDesktop.connecting\n— KB/s");
  });

  it("clears the overlay when it unmounts", () => {
    mount();
    act(() => root.unmount());
    expect(send.mock.calls.at(-1)?.[0]).toEqual({ type: "networkStatus", text: "" });
  });

  it("commits once for a changed reading and not for a repeated one", () => {
    const { store } = mount();
    const settled = commits.length;
    act(() => store.setNetworkStats(sample()));
    expect(commits.slice(settled)).toEqual(["update"]);
    act(() => store.setNetworkStats(sample({ at: 2000 })));
    expect(commits.slice(settled)).toEqual(["update"]);
    act(() => store.setNetworkStats(sample({ latencyMs: 90, at: 3000 })));
    expect(commits.slice(settled)).toEqual(["update", "update"]);
    expect(texts().at(-1)).toBe("remoteDesktop.directConnection\n125 KB/s · 90 ms");
  });
});
