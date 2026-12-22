import AsyncStorage from "@react-native-async-storage/async-storage";
import { isRemoteDesktopConnectionRoute } from "@cindy/device-link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileVideoPreference } from "./videoRoutePreference";

let writes: Promise<void> = Promise.resolve();
const storageKey = (deviceId: string) =>
  `cindy.mobile.remote-desktop.route.v1.${encodeURIComponent(deviceId)}`;

export function useConnectionRoutePreference(deviceId: string) {
  const [route, setRoute] = useState<MobileVideoPreference>("auto");
  const [loaded, setLoaded] = useState(!deviceId);
  const edited = useRef(false);

  useEffect(() => {
    edited.current = false;
    setRoute("auto");
    if (!deviceId) {
      setLoaded(true);
      return;
    }
    setLoaded(false);
    let active = true;
    const key = storageKey(deviceId);
    void writes
      .then(() => AsyncStorage.getItem(key))
      .then((value) => {
        if (!active || edited.current ||
          (value !== "preferDirect" && !isRemoteDesktopConnectionRoute(value)))
          return;
        setRoute(value);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [deviceId]);

  const update = useCallback(
    (value: MobileVideoPreference) => {
      edited.current = true;
      setRoute(value);
      if (!deviceId) return;
      const key = storageKey(deviceId);
      writes = writes
        .then(() =>
          value === "auto"
            ? AsyncStorage.removeItem(key)
            : AsyncStorage.setItem(key, value),
        )
        .catch(() => undefined);
    },
    [deviceId],
  );

  return [route, update, loaded] as const;
}
