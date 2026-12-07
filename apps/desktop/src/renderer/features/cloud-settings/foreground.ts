import { useEffect, useState } from 'react';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';

export function isForeground(): boolean {
  return (
    document.visibilityState !== 'hidden' &&
    !document.documentElement.hasAttribute(HIDDEN_ANIMATION_ATTR)
  );
}

export function onForegroundChange(listener: (foreground: boolean) => void): () => void {
  let last = isForeground();
  const update = () => {
    const next = isForeground();
    if (next === last) return;
    last = next;
    listener(next);
  };
  document.addEventListener('visibilitychange', update);
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [HIDDEN_ANIMATION_ATTR],
  });
  return () => {
    document.removeEventListener('visibilitychange', update);
    observer.disconnect();
  };
}

export function useForeground(enabled = true): boolean {
  const [foreground, setForeground] = useState(isForeground);
  useEffect(() => {
    if (!enabled) return;
    setForeground(isForeground());
    return onForegroundChange(setForeground);
  }, [enabled]);
  return foreground;
}
