import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useRef, useState } from "react";
import { cindyHandheld } from "../../modules/cindy-handheld/src";

export const peripheralActions = ["off", "back", "forward", "undo", "copy", "paste", "previous", "next"] as const;
export const peripheralHotkeys = ["KeyK", "KeyJ", "KeyU", "KeyI"] as const;
export const pointerSpeeds = [0.5, 1, 1.5, 2] as const;
type Action = (typeof peripheralActions)[number];
export type PeripheralOptions = {
  autoHide: boolean;
  macShortcuts: boolean;
  linked: boolean;
  reverse: boolean;
  speed: (typeof pointerSpeeds)[number];
  back: Action;
  forward: Action;
  hotkey: (typeof peripheralHotkeys)[number];
  action: Action;
};
const defaults: PeripheralOptions = {
  autoHide: true, macShortcuts: false, linked: false, reverse: false,
  speed: 1, back: "back", forward: "forward", hotkey: "KeyK", action: "off",
};
export function readPeripheralOptions(raw: string | null): PeripheralOptions {
  if (!raw) return defaults;
  try {
    const value = JSON.parse(raw);
    const checked = { ...defaults };
    for (const key of ["autoHide", "macShortcuts", "linked", "reverse"] as const)
      if (typeof value[key] === "boolean") checked[key] = value[key];
    for (const key of ["back", "forward", "action"] as const)
      if (peripheralActions.includes(value[key])) checked[key] = value[key];
    if (peripheralHotkeys.includes(value.hotkey)) checked.hotkey = value.hotkey;
    if (pointerSpeeds.includes(value.speed)) checked.speed = value.speed;
    return checked;
  } catch {
    return defaults;
  }
}
let writes = Promise.resolve();
let scopeSerial = 0;

export function useRemotePeripherals(
  account: string | undefined,
  device: string,
  epoch: string | undefined,
  interactive: boolean,
  send: (event: object) => void,
) {
  const key = account && device
    ? "cindy.mobile.remote-desktop.peripherals.v1." + JSON.stringify([account, device])
    : "";
  const [settings, setSettings] = useState({ key, options: defaults });
  const current = useRef(settings);
  const options = settings.key === key ? settings.options : defaults;
  useEffect(() => {
    const initial = { key, options: defaults };
    current.current = initial;
    setSettings(initial);
    if (!key) return;
    let valid = true;
    void writes.then(() => AsyncStorage.getItem(key)).then((raw) => {
      if (!valid || current.current !== initial || !raw) return;
      current.current = { key, options: readPeripheralOptions(raw) };
      setSettings(current.current);
    }).catch(() => {});
    return () => { valid = false; };
  }, [key]);
  const change = useCallback((patch: Partial<PeripheralOptions>) => {
    const base = current.current.key === key ? current.current.options : defaults;
    const next = { ...base, ...patch };
    current.current = { key, options: next };
    setSettings(current.current);
    if (key) writes = writes.then(() => AsyncStorage.setItem(key, JSON.stringify(next))).catch(() => {});
  }, [key]);
  const [keyboard, setKeyboard] = useState(false);
  const [pointer, setPointer] = useState(false);
  const [activity, setActivity] = useState<"mouse" | "touch" | "edge" | null>(null);
  useEffect(() => {
    setActivity(null);
    setPointer(false);
    setKeyboard(false);
    if (!epoch || !interactive || !cindyHandheld?.observeRemoteInput) return;
    const scope = String(++scopeSerial);
    const sub = cindyHandheld.addListener("onRemoteInput", (event) => {
      if (event.scope !== scope) return;
      if (event.button === 3 || event.button === 4) {
        send({ type: "sideButton", epoch, button: event.button });
        return;
      }
      if (event.keyboardRemoved || event.pointerRemoved) {
        send({ type: "hardwareRemoved", epoch, keyboard: event.keyboardRemoved, pointer: event.pointerRemoved });
        if (event.pointerRemoved) setActivity(null);
      }
      setKeyboard(event.keyboard === true);
      setPointer(event.pointer === true);
    });
    void cindyHandheld.observeRemoteInput(scope, true).catch(() => {});
    return () => {
      sub.remove();
      void cindyHandheld?.observeRemoteInput?.(scope, false).catch(() => {});
    };
  }, [epoch, interactive, send]);
  const mouse = activity === "mouse" || (pointer && activity === null);
  return { options, change, keyboard, setActivity, hideControls: !!epoch && interactive && options.autoHide && mouse };
}
