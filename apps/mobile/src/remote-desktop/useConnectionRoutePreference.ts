import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  isRemoteDesktopConnectionRoute,
  type RemoteDesktopConnectionRoute,
} from "@cindy/device-link";
import { useCallback, useEffect, useRef, useState } from "react";

// Phone-local per-computer connection route choice; choosing "auto" clears the override.
let writes: Promise<void> = Promise.resolve();
const storageKey = (deviceId: string) =>
  `cindy.mobile.remote-desktop.route.v1.${encodeURIComponent(deviceId)}`;

export function useConnectionRoutePreference(deviceId: string) {
  const [route, setRoute] = useState<RemoteDesktopConnectionRoute>("auto");
  const [loaded, setLoaded] = useState(!deviceId);
  const current = useRef<RemoteDesktopConnectionRoute>(route);
  const edited = useRef(false);

  useEffect(() => {
    current.current = "auto";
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
        if (!active || edited.current || !isRemoteDesktopConnectionRoute(value))
          return;
        current.current = value;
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
    (value: RemoteDesktopConnectionRoute) => {
      edited.current = true;
      current.current = value;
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
