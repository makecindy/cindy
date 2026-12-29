import {
  REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES,
  isRemoteDesktopIdleMinutes,
} from "@cindy/device-link";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useRef, useState } from "react";

let writes: Promise<void> = Promise.resolve();
export function useLockOnExitPreference(deviceId: string) {
  return useRemoteDesktopPreference(deviceId, "lock-on-exit", false);
}
export function useRemoteDesktopPreference(
  deviceId: string,
  feature: string,
  defaultValue: boolean,
) {
  const key = `cindy.mobile.remote-desktop.${feature}.v1.${encodeURIComponent(deviceId)}`;
  const [state, setState] = useState({ key, enabled: false, loaded: false });
  const edited = useRef<string | null>(null);
  const selection = useRef<{
    key: string;
    value: Promise<boolean | null>;
  } | null>(null);
  useEffect(() => {
    let active = true;
    edited.current = null;
    const value = writes
      .then(() => AsyncStorage.getItem(key))
      .then((stored) => {
        if (stored === null) return defaultValue;
        if (stored === "true" || stored === "false") return stored === "true";
        return null;
      })
      .catch(() => null);
    selection.current = { key, value };
    void value.then((enabled) => {
      if (active && edited.current !== key)
        setState({ key, enabled: enabled ?? defaultValue, loaded: true });
    });
    return () => {
      selection.current = null;
      active = false;
    };
  }, [key, defaultValue]);
  const update = useCallback(
    (enabled: boolean) => {
      edited.current = key;
      selection.current = { key, value: Promise.resolve(enabled) };
      setState({ key, enabled, loaded: true });
      writes = writes
        .then(() => AsyncStorage.setItem(key, String(enabled)))
        .catch(() => undefined);
    },
    [key],
  );
  const readSelection = useCallback(async () => {
    const current = selection.current;
    if (!current || current.key !== key)
      throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const enabled = await Promise.race([
        current.value,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("DESKTOP_PRIVACY_TIMEOUT")), 8000);
        }),
      ]);
      if (selection.current !== current || enabled === null)
        throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      return enabled;
    } finally {
      clearTimeout(timer);
    }
  }, [key]);
  return [
    state.key === key && state.enabled,
    update,
    state.key === key && state.loaded,
    readSelection,
  ] as const;
}

export function useIdleTimeoutPreference(deviceId: string) {
  const key = `cindy.mobile.remote-desktop.idle-timeout.v1.${encodeURIComponent(deviceId)}`;
  const [state, setState] = useState({
    key,
    minutes: REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES,
    loaded: false,
  });
  const edited = useRef<string | null>(null);
  useEffect(() => {
    let active = true;
    edited.current = null;
    void writes
      .then(() => AsyncStorage.getItem(key))
      .catch(() => null)
      .then((value) => {
        const minutes =
          value === null || !/^\d+$/.test(value)
            ? REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES
            : Number(value);
        if (active && edited.current !== key)
          setState({
            key,
            minutes: isRemoteDesktopIdleMinutes(minutes)
              ? minutes
              : REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES,
            loaded: true,
          });
      });
    return () => {
      active = false;
    };
  }, [key]);
  const update = useCallback(
    (minutes: number) => {
      if (!isRemoteDesktopIdleMinutes(minutes)) return;
      edited.current = key;
      setState({ key, minutes, loaded: true });
      writes = writes
        .then(() =>
          minutes === REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES
            ? AsyncStorage.removeItem(key)
            : AsyncStorage.setItem(key, String(minutes)),
        )
        .catch(() => undefined);
    },
    [key],
  );
  return [
    state.key === key ? state.minutes : REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES,
    update,
    state.key === key && state.loaded,
  ] as const;
}
