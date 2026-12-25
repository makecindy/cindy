import { mobileDebugLog } from "./mobileDebugLog";

const interruptionSources = new Set([
  "touchCancelled", "gestureCancelled", "gestureFailed",
  "windowDetached", "windowChanged", "releaseWhileDetached",
  "appBackground", "audioInterruption",
]);

type HoldDiagnosticsModule = {
  holdInterruptionDiagnosticsSupported?: boolean;
  addListener(name: "onHoldInterruption", listener: (event: unknown) => void): { remove(): void };
};

function nativeModule() {
  if (process.env.EXPO_OS !== "ios") return null;
  const { requireOptionalNativeModule } =
    require("expo-modules-core") as typeof import("expo-modules-core");
  return requireOptionalNativeModule<HoldDiagnosticsModule>("CindyHoldToTalk");
}

export function diagnosticHoldId(sessionId?: string): string | undefined {
  return sessionId && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId)
    ? sessionId.slice(0, 8).toUpperCase() : undefined;
}

function recordInterruption(event: unknown) {
  if (!event || typeof event !== "object") return;
  const data = event as Record<string, unknown>;
  const fields: Record<string, string | number | boolean> = {
    source: typeof data.source === "string" && interruptionSources.has(data.source) ? data.source : "unknown",
  };
  if (typeof data.holdId === "string" && /^[A-F0-9]{8}$/.test(data.holdId)) fields.holdId = data.holdId;
  for (const key of ["tapMode", "targetInWindow"]) {
    if (typeof data[key] === "boolean") fields[key] = data[key];
  }
  for (const key of ["nativeElapsedMs", "touchElapsedMs", "audioReason"]) {
    const value = data[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) fields[key] = value;
  }
  mobileDebugLog("warn", "voice", "hold-to-talk native interruption", fields);
}

export function startHoldToTalkDiagnostics(load = nativeModule): (() => void) | undefined {
  try {
    const mod = load();
    if (mod?.holdInterruptionDiagnosticsSupported !== true) return;
    const listener = mod.addListener("onHoldInterruption", recordInterruption);
    return () => {
      try { listener.remove(); } catch {
        mobileDebugLog("warn", "voice", "hold-to-talk diagnostics unsubscribe failed");
      }
    };
  } catch {
    mobileDebugLog("warn", "voice", "hold-to-talk diagnostics subscribe failed");
    return;
  }
}
