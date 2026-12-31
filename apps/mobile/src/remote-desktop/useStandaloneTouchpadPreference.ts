import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useRef, useState } from "react";

const STORAGE_KEY = "cindy.mobile.remote-desktop.standalone-touchpad.v1";
let writes: Promise<void> = Promise.resolve();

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
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const update = useCallback((value: boolean) => {
    edited.current = true;
    setEnabled(value);
    writes = writes
      .then(() => AsyncStorage.setItem(STORAGE_KEY, String(value)))
      .catch(() => undefined);
  }, []);

  return [enabled, update] as const;
}
