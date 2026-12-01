import { useEffect, useState } from "react";
import {
  REMOTE_DESKTOP_CHANNEL,
  taskLiveScreens,
  type RemoteDesktopCapabilities,
  type RemoteLiveScreen,
} from "@cindy/device-link";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";

const REFRESH_MS = 15_000;

export { taskLiveScreens };

/**
 * Computers confirmed to offer live screens, per connection. Every task page used to ask again on
 * open and after each reconnect; a new connection epoch asks once more, and a failed read
 * forgets the answer. Only a "yes" is shared: turning remote desktop on keeps the connection, so a
 * "no" stays with the page that heard it and the next task page asks again. Bounded by the number
 * of linked computers.
 */
const liveScreenSupport = new Map<string, { epoch: number }>();

/** Tests: start from no remembered answers. */
export function resetTaskLiveScreenSupportForTests(): void {
  liveScreenSupport.clear();
}

/**
 * Plugin live screens (such as simulators) of this task on its computer, for
 * the task page's entries. Only computers advertising `liveScreens` are asked;
 * an older computer, an unreachable one or a failed read shows no entry.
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
      let known: { epoch: number } | undefined;
      try {
        if (unsupported) {
          publish([]);
          return;
        }
        known = liveScreenSupport.get(deviceId);
        if (known?.epoch !== connectionEpoch) {
          known = undefined;
          const caps = await invoke<RemoteDesktopCapabilities>(
            deviceId,
            REMOTE_DESKTOP_CHANNEL,
            [{ op: "capabilities" }],
          );
          if (cancelled) return;
          if (!(caps?.version === 1 && caps.enabled && caps.liveScreens === true)) {
            unsupported = true;
            publish([]);
            return;
          }
          known = { epoch: connectionEpoch };
          liveScreenSupport.set(deviceId, known);
        }
        const result = await invoke<unknown>(deviceId, REMOTE_DESKTOP_CHANNEL, [
          { op: "screens" },
        ]);
        publish(taskLiveScreens(result, sessionId));
      } catch {
        // Ask again next time: the computer may have been busy or reconnecting. A page that has
        // already closed leaves the shared answer alone; another page may be using it.
        if (!cancelled && known && liveScreenSupport.get(deviceId) === known) {
          liveScreenSupport.delete(deviceId);
        }
        publish([]);
      } finally {
        if (!cancelled) timer = setTimeout(() => void refresh(), REFRESH_MS);
      }
    };
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [active, online, connectionEpoch, deviceId, sessionId, key, invoke]);
  return active && online && state.key === key ? state.screens : [];
}
