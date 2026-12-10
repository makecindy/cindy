import { useEffect, useRef, useState } from 'react';
import { isSecondaryWindow } from '@/lib/secondaryWindow';

export function useDesktopCatSwitch() {
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
  const supported = !isSecondaryWindow() && typeof api?.catMiniSwitch === 'function';
  const timer = useRef<number | undefined>(undefined);
  const liveRef = useRef(false);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!supported) return;
    liveRef.current = true;
    let live = true;
    const read = () =>
      void api!
        .catMiniSwitch('read')
        .then((value) => {
          if (live) setOn(value);
        })
        .catch(() => {});
    read();
    const off = api!.onCatMiniVisible?.(read);
    return () => {
      live = false;
      liveRef.current = false;
      window.clearTimeout(timer.current);
      off?.();
    };
  }, [supported, api]);
  const toggle = (next: boolean, delayMs = 0) => {
    if (!supported || next === on) return;
    window.clearTimeout(timer.current);
    setOn(next);
    const run = () =>
      void api!
        .catMiniSwitch(next)
        .then((value) => {
          if (liveRef.current) setOn(value);
        })
        .catch(() => {
          if (liveRef.current) setOn(!next);
        });
    if (delayMs > 0) timer.current = window.setTimeout(run, delayMs);
    else run();
  };
  return { supported, on, toggle };
}
