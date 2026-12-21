// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { setMobileAuthOwner } from "@/auth/authOwnerGeneration";
import { RecapTicket } from "../recap/RecapTicket";
import { refreshLibrary } from "../recap/library";
import { useUsageWidgetStore } from "@/widgets/UsageDashboard";

const state = vi.hoisted(() => ({ alert: vi.fn(), invoke: vi.fn(async () => null) }));
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "ios" },
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: { children: ReactNode }) => children,
  Pressable: ({
    children,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    disabled: boolean;
    onPress?: () => void;
  }) => <button disabled={disabled} onClick={onPress}>{children}</button>,
  Image: () => null,
  ActivityIndicator: () => null,
}));
vi.mock("lucide-react-native", () => ({ Play: () => null, X: () => null }));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: async () => null },
}));
vi.mock("@/auth/AuthContext", () => ({
  useAuth: () => ({
    isAuthenticated: true,
    accountGeneration: 1,
    user: { id: "owner" },
  }),
}));
vi.mock("@/device-link/useDeviceLinkActions", () => ({
  useDeviceLinkActions: () => ({ invoke: state.invoke, readDeviceList: async () => ({ devices: [] }) }),
}));
vi.mock("@/device-link/deviceLinkStateStore", () => ({
  useDeviceLinkAvailabilityState: () => ({ status: "online" }),
}));
vi.mock("../recap/library", () => ({
  digest: (value: string) => value,
  refreshLibrary: vi.fn(),
}));
vi.mock("@/widgets/UsageDashboard", () => ({ useUsageWidgetStore: vi.fn(() => null) }));
vi.mock("../recap/Studio", () => ({ default: () => <div>Recap ready</div> }));

afterEach(() => {
  setMobileAuthOwner(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  state.alert.mockClear();
  state.invoke.mockClear();
  vi.mocked(refreshLibrary).mockReset();
  vi.mocked(useUsageWidgetStore).mockReset();
  vi.mocked(useUsageWidgetStore).mockReturnValue(null);
});

it("only starts preparing the cross-device recap after agreement", async () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 21) });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("require", () => 1);
  setMobileAuthOwner("owner");
  const requestArgs = [{ sinceDay: null }];
  vi.mocked(refreshLibrary).mockImplementation(async (_owner, _generation, _route, _availability, reader) => {
    await reader.request("computer", requestArgs);
    return {
      online: ["computer"], partial: false, snapshots: [{ id: "computer", synced: 1, rows: [{
        day: "2026-12-20", tokens: 10, cacheReadTokens: 0, model: "test", agentKind: "pi",
      }] }],
    };
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<RecapTicket />));
    expect(refreshLibrary).not.toHaveBeenCalled();
    await act(async () => host.querySelector("button")?.click());
    expect(state.invoke).not.toHaveBeenCalled();
    const [, , buttons] = state.alert.mock.lastCall!;
    await act(async () => buttons[0].onPress());
    expect(state.invoke).not.toHaveBeenCalled();
    expect(refreshLibrary).not.toHaveBeenCalled();
    await act(async () => host.querySelector("button")?.click());
    await act(async () => state.alert.mock.lastCall?.[2][1].onPress());
    expect(refreshLibrary).toHaveBeenCalledTimes(1);
    const options = expect.objectContaining({ cancelWhileQueued: expect.any(AbortSignal) });
    expect(state.invoke).toHaveBeenNthCalledWith(1, "computer", "maker:usage:device-rows", requestArgs, options);
    expect(state.invoke).toHaveBeenCalledWith("computer", "maker:provider:list", [], options);
  } finally {
    act(() => root.unmount());
  }
});

it("gates only the home invitation on seven active days in the recap year", async () => {
  vi.useFakeTimers({ now: new Date(2027, 0, 2) });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("require", (asset: string) => {
    if (asset.endsWith(".png")) return 1;
    throw new Error("Unexpected native asset");
  });
  setMobileAuthOwner("owner");
  const usage = (extra: string[]): ReturnType<typeof useUsageWidgetStore> => ({
    version: 2,
    autoDeviceId: "a",
    computers: [{ id: "a", name: "A" }, { id: "b", name: "B" }],
    states: Object.fromEntries([
      ["a", [10, 12, 14, 16, 18, 20].map((d) => "2026-12-" + d)],
      ["b", ["2026-12-20", "2027-01-01", ...extra]],
    ].map(([id, recapActiveDays]) => [id, {
      kind: "snapshot", receivedAtMs: 1, deviceName: String(id), snapshot: {
        version: 1, generatedAtMs: 1, updatedAtMs: 1, locale: "en", moneySymbol: "$",
        sources: [], strings: {}, usage: { scope: "local", days: [], daily: [], recapActiveDays },
      },
    }])) as NonNullable<ReturnType<typeof useUsageWidgetStore>>["states"],
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    vi.mocked(useUsageWidgetStore).mockReturnValue(usage([]));
    await act(async () => root.render(<RecapTicket gift />));
    expect(host.querySelector("button")).toBeNull();
    await act(async () => root.render(<RecapTicket key="usage" />));
    expect(host.querySelector("button:enabled")?.textContent).toContain(
      "devices.recap.watch",
    );
    vi.mocked(useUsageWidgetStore).mockReturnValue(usage(["2026-12-22"]));
    await act(async () => root.render(<RecapTicket gift />));
    expect(host.querySelector("button:enabled")?.textContent).toContain(
      "devices.recap.invite",
    );
    expect(refreshLibrary).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});
