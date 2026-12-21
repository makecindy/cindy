// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { setMobileAuthOwner } from "@/auth/authOwnerGeneration";
import { RecapTicket } from "../recap/RecapTicket";
import { refreshLibrary } from "../recap/library";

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
  useDeviceLinkActions: () => ({ invoke: state.invoke }),
}));
vi.mock("@/device-link/deviceLinkStateStore", () => ({
  useDeviceLinkAvailabilityState: () => null,
}));
vi.mock("../recap/library", () => ({
  digest: (value: string) => value,
  refreshLibrary: vi.fn(),
}));
vi.mock("../recap/Studio", () => ({ default: () => <div>Recap ready</div> }));

afterEach(() => {
  setMobileAuthOwner(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  state.alert.mockClear();
  state.invoke.mockClear();
});

it("only starts preparing the cross-device recap after agreement", async () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 21) });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("require", () => 1);
  setMobileAuthOwner("owner");
  vi.mocked(refreshLibrary).mockResolvedValue({
    online: ["computer"], partial: false, snapshots: [{ id: "computer", synced: 1, rows: [{
      day: "2026-12-20", tokens: 10, cacheReadTokens: 0, model: "test", agentKind: "pi",
    }] }],
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<RecapTicket />));
    await act(async () => host.querySelector("button")?.click());
    expect(state.invoke).not.toHaveBeenCalled();
    const [, , buttons] = state.alert.mock.lastCall!;
    await act(async () => buttons[0].onPress());
    expect(state.invoke).not.toHaveBeenCalled();
    await act(async () => host.querySelector("button")?.click());
    await act(async () => state.alert.mock.lastCall?.[2][1].onPress());
    expect(state.invoke).toHaveBeenCalledWith("computer", "maker:provider:list", []);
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
  const row = (day: string) => ({
    day,
    tokens: 10,
    cacheReadTokens: 0,
    model: "test",
    agentKind: "pi",
  });
  const history = (extra: string[]) => ({
    online: [],
    partial: false,
    snapshots: [
      {
        id: "a",
        synced: 1,
        rows: [10, 12, 14, 16, 18, 20].map((d) => row("2026-12-" + d)),
      },
      {
        id: "b",
        synced: 1,
        rows: ["2026-12-20", "2027-01-01", ...extra].map(row),
      },
    ],
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    vi.mocked(refreshLibrary).mockResolvedValue(history([]));
    await act(async () => root.render(<RecapTicket gift />));
    expect(host.querySelector("button")).toBeNull();
    await act(async () => root.render(<RecapTicket key="usage" />));
    expect(host.querySelector("button:enabled")?.textContent).toContain(
      "devices.recap.watch",
    );
    vi.mocked(refreshLibrary).mockResolvedValue(history(["2026-12-22"]));
    await act(async () => root.render(<RecapTicket gift />));
    expect(host.querySelector("button:enabled")?.textContent).toContain(
      "devices.recap.invite",
    );
  } finally {
    act(() => root.unmount());
  }
});
