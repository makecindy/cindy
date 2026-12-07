import { useEffect, useState } from "react";
import { AppState } from "react-native";
import {
  REMOTE_DESKTOP_CHANNEL,
  taskLiveScreens,
  type RemoteDesktopCapabilities,
  type RemoteLiveScreen,
} from "@cindy/device-link";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";

export const LIVE_SCREEN_ACTIVE_REFRESH_MS = 15_000;
export const LIVE_SCREEN_IDLE_REFRESH_MS = 30_000;
export const LIVE_SCREEN_FAILURE_BACKOFF_BASE_MS = 15_000;
export const LIVE_SCREEN_FAILURE_BACKOFF_MAX_MS = 120_000;

const PERMANENT_LIVE_SCREEN_ERROR_CODES = new Set([
  "CHANNEL_NOT_ALLOWED",
  "DEVICE_LINK_CHANNEL_NOT_ALLOWED",
  "REMOTE_DISABLED",
  "DEVICE_LINK_REMOTE_DISABLED",
  "DEVICE_LINK_CONTROL_DISABLED",
  "UNSUPPORTED_CAPABILITY",
  "ACCESS_REVOKED",
  "DEVICE_LINK_ACCESS_REVOKED",
  "DESKTOP_DISABLED",
  "DESKTOP_SCREEN_UNAVAILABLE",
]);

export { taskLiveScreens };

export function nextLiveScreenFailureDelayMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, consecutiveFailures - 1);
  return Math.min(
    LIVE_SCREEN_FAILURE_BACKOFF_BASE_MS * 2 ** exponent,
    LIVE_SCREEN_FAILURE_BACKOFF_MAX_MS,
  );
}

export function isPermanentLiveScreenError(error: unknown): boolean {
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
  if (code && PERMANENT_LIVE_SCREEN_ERROR_CODES.has(code)) return true;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (!message) return false;
  for (const marker of PERMANENT_LIVE_SCREEN_ERROR_CODES) {
    if (message.includes(marker)) return true;
  }
  return false;
}

/**
 * Computers confirmed to offer live screens, per connection. Every task page used to ask again on
 * open and after each reconnect; a new connection epoch asks once more. Transient network/timeout/
 * backpressure errors keep the remembered answer so weak links do not send two serial RPCs on the
 * next tick; only permanent/capability refusals clear it. Only a "yes" is shared: turning remote
 * desktop on keeps the connection, so a "no" stays with the page that heard it and the next task
 * page asks again. Bounded by the number of linked computers.
 */
const liveScreenSupport = new Map<string, { epoch: number }>();

/** Tests: start from no remembered answers. */
export function resetTaskLiveScreenSupportForTests(): void {
  liveScreenSupport.clear();
}

/**
 * Plugin live screens (such as simulators) of this task on its computer, for
 * the task page's entries. Only computers advertising `liveScreens` are asked,
 * and only while the app is in the foreground (`AppState.currentState === "active"`).
 * Steady-state cadence is 15 s while screens are active and 30 s when idle; consecutive
 * failures back off exponentially (15 s -> 30 s -> 60 s -> 120 s) and reset on success,
 * connectionEpoch change, or foreground resume. An older computer, an unreachable one
 * or a failed read shows no entry.
 */
export function useTaskLiveScreens(
  deviceId: string | undefined,
  sessionId: string | undefined,
  active: boolean,
): RemoteLiveScreen[] {
  const link = useDeviceLink();
  const online = link.status === "online";
  const connectionEpoch = link.connectionEpoch;
  const invoke = link.invoke;
  const [state, setState] = useState<{
    key: string;
    screens: RemoteLiveScreen[];
  }>({
    key: "",
    screens: [],
  });
  const key = `${deviceId ?? ""}:${sessionId ?? ""}`;
  useEffect(() => {
    if (!active || !online || !deviceId || !sessionId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsupported = false;
    let inFlight = false;
    let pendingResumeRefresh = false;
    let consecutiveFailures = 0;
    const isAppActive = () => (AppState?.currentState ?? "active") === "active";
    let appActive = isAppActive();
    const preSend = () => {
      if (cancelled || !appActive || !isAppActive()) {
        throw new Error("Task live-screen poll is no longer active");
      }
    };
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const schedule = (delayMs: number) => {
      clearTimer();
      if (cancelled || unsupported || !appActive) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, delayMs);
    };
    const publish = (screens: RemoteLiveScreen[]) => {
      if (cancelled) return;
      setState((current) =>
        current.key === key &&
        JSON.stringify(current.screens) === JSON.stringify(screens)
          ? current
          : { key, screens },
      );
    };
    const refresh = async () => {
      if (cancelled || unsupported || !appActive || inFlight) return;
      clearTimer();
      inFlight = true;
      let known: { epoch: number } | undefined;
      let nextDelayMs: number | null = null;
      try {
        known = liveScreenSupport.get(deviceId);
        if (known?.epoch !== connectionEpoch) {
          known = undefined;
          const caps = await invoke<RemoteDesktopCapabilities>(
            deviceId,
            REMOTE_DESKTOP_CHANNEL,
            [{ op: "capabilities" }],
            { background: true, preSend },
          );
          if (cancelled) return;
          if (!(caps?.version === 1 && caps.enabled && caps.liveScreens === true)) {
            const existing = liveScreenSupport.get(deviceId);
            if (existing && existing.epoch <= connectionEpoch) {
              liveScreenSupport.delete(deviceId);
            }
            unsupported = true;
            publish([]);
            return;
          }
          known = { epoch: connectionEpoch };
          liveScreenSupport.set(deviceId, known);
        }
        if (!appActive || !isAppActive()) return;
        // A screens request starting after resume is already the fresh read.
        pendingResumeRefresh = false;
        const result = await invoke<unknown>(
          deviceId,
          REMOTE_DESKTOP_CHANNEL,
          [{ op: "screens" }],
          { preSend },
        );
        if (cancelled || !appActive || !isAppActive() || pendingResumeRefresh) return;
        const screens = taskLiveScreens(result, sessionId);
        consecutiveFailures = 0;
        publish(screens);
        nextDelayMs =
          screens.length > 0
            ? LIVE_SCREEN_ACTIVE_REFRESH_MS
            : LIVE_SCREEN_IDLE_REFRESH_MS;
      } catch (error) {
        if (!cancelled && appActive && isAppActive()) {
          // Retain the remembered capability across transient timeout/offline/backpressure
          // failures so weak links do not re-send serial capabilities + screens RPCs.
          // Only permanent/capability refusals evict the shared entry, and a closed page
          // never clobbers the answer another page relies on.
          if (isPermanentLiveScreenError(error)) {
            const existing = liveScreenSupport.get(deviceId);
            if (existing && (existing === known || existing.epoch <= connectionEpoch)) {
              liveScreenSupport.delete(deviceId);
            }
          }
          if (!pendingResumeRefresh) {
            publish([]);
            consecutiveFailures += 1;
            nextDelayMs = nextLiveScreenFailureDelayMs(consecutiveFailures);
          }
        }
      } finally {
        inFlight = false;
        if (!cancelled && !unsupported && appActive && isAppActive()) {
          // A pre-resume read cannot satisfy the refresh, even if it succeeds.
          if (pendingResumeRefresh) {
            pendingResumeRefresh = false;
            void refresh();
          } else if (nextDelayMs !== null) {
            schedule(nextDelayMs);
          }
        }
      }
    };
    const subscription = AppState?.addEventListener?.("change", (nextState) => {
      if (cancelled) return;
      const nextActive = nextState === "active";
      if (!nextActive) {
        appActive = false;
        pendingResumeRefresh = false;
        clearTimer();
        return;
      }
      const wasActive = appActive;
      appActive = true;
      if (wasActive || unsupported) return;
      consecutiveFailures = 0;
      clearTimer();
      if (inFlight) {
        pendingResumeRefresh = true;
      } else {
        void refresh();
      }
    });
    if (appActive) void refresh();
    return () => {
      cancelled = true;
      pendingResumeRefresh = false;
      clearTimer();
      subscription?.remove();
    };
  }, [active, online, connectionEpoch, deviceId, sessionId, key, invoke]);
  return active && online && state.key === key ? state.screens : [];
}
