import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useRef, useState } from "react";

const STORAGE_KEY = "cindy.mobile.remote-desktop.standalone-touchpad.v1";
let writes: Promise<void> = Promise.resolve();

function storageErrorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) {
      return code;
    }
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
      return name;
    }
  }
  return "UNKNOWN";
}

export function useStandaloneTouchpadPreference() {
  const [enabled, setEnabled] = useState(false);
  const edited = useRef(false);

  useEffect(() => {
    let active = true;
    void writes
      .then(() => AsyncStorage.getItem(STORAGE_KEY))
      .then((value) => {
        if (active && !edited.current) setEnabled(value === "true");
      })
      .catch((error) => {
        console.warn("[remote-desktop] standalone touchpad preference read failed", {
          code: storageErrorCode(error),
        });
      });
    return () => {
      active = false;
    };
  }, []);

  const update = useCallback((value: boolean) => {
    edited.current = true;
    setEnabled(value);
    writes = writes
      .then(() => AsyncStorage.setItem(STORAGE_KEY, String(value)))
      .catch((error) => {
        console.warn("[remote-desktop] standalone touchpad preference write failed", {
          code: storageErrorCode(error),
        });
      });
  }, []);

  return [enabled, update] as const;
}
