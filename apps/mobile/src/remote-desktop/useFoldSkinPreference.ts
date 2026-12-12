import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_FOLD_DESKTOP_SKIN,
  FOLD_DESKTOP_SKINS,
  type FoldDesktopSkin,
} from "./FoldDesktopSkin";

const key = "cindy.mobile.remote-desktop.fold-skin.v1";
let writes: Promise<void> = Promise.resolve();

export function useFoldSkinPreference() {
  const [skin, setSkin] = useState<FoldDesktopSkin>(DEFAULT_FOLD_DESKTOP_SKIN);
  const edited = useRef(false);
  useEffect(() => {
    let active = true;
    void writes
      .then(() => AsyncStorage.getItem(key))
      .then((value) => {
        const saved = FOLD_DESKTOP_SKINS.find((skin) => skin === value);
        if (active && !edited.current && saved) setSkin(saved);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  const update = useCallback((value: FoldDesktopSkin) => {
    edited.current = true;
    setSkin(value);
    writes = writes
      .then(() => AsyncStorage.setItem(key, value))
      .catch(() => undefined);
  }, []);
  return [skin, update] as const;
}
