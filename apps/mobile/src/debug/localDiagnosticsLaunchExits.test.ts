import { beforeEach, describe, expect, it, vi } from "vitest";
const storage = vi.hoisted(() => ({ getItem: vi.fn(), setItem: vi.fn() }));
const exits = vi.hoisted(() => ({ log: vi.fn(), take: vi.fn() }));
vi.mock("./mobileDebugFiles", () => ({
  appendMobileDebugFile: vi.fn(),
  clearMobileDebugFiles: vi.fn(),
  clearInterruptedDiagnosticUploads: vi.fn(),
  copyMobileDebugFiles: vi.fn(),
  pruneMobileDebugFiles: vi.fn(),
}));
vi.mock("./processExits", () => ({
  logPreviousProcessExits: exits.log,
  takeNativeProcessExitsSafely: exits.take,
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: storage,
}));
vi.mock("expo-file-system", () => ({
  File: class {},
  Paths: { cache: "file:///cache" },
}));
vi.mock("expo-sharing", () => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
}));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove() {} })),
  },
}));
beforeEach(() => {
  vi.stubEnv("EXPO_PUBLIC_CINDY_DIAGNOSTICS", "1");
  storage.getItem.mockReset().mockResolvedValue(null);
  storage.setItem.mockReset().mockResolvedValue(undefined);
  exits.log.mockReset().mockResolvedValue(0);
  exits.take.mockReset();
});
describe("previous process exits at launch", () => {
  it("reads native exits once recording is enabled", async () => {
    // reset-modules: localDiagnostics keeps launch state at module scope; each case starts a fresh app launch
    vi.resetModules();
    const log = await import("./localDiagnostics");
    const stop = log.startLocalDiagnostics();
    try {
      await log.hydrateDiagnostics();
      await vi.waitFor(() => expect(exits.log).toHaveBeenCalledTimes(1));
      expect(exits.log).toHaveBeenCalledWith(exits.take);
    } finally { stop(); }
  });
  it("leaves native exits unread while recording is off", async () => {
    vi.stubEnv("EXPO_PUBLIC_CINDY_DIAGNOSTICS", "0");
    // reset-modules: localDiagnostics keeps launch state at module scope; each case starts a fresh app launch
    vi.resetModules();
    const log = await import("./localDiagnostics");
    const stop = log.startLocalDiagnostics();
    try {
      await log.hydrateDiagnostics();
      await Promise.resolve();
      expect(log.diagnosticsEnabled()).toBe(false);
      expect(exits.log).not.toHaveBeenCalled();
    } finally { stop(); }
  });
});
