/**
 * Reads a failed team view again once the page recovers (core-product-principles: a temporary
 * failure recovers by itself; MagicLizi review on #12495): back online, back in the foreground, or
 * the window shown again. Same signals the public list already follows, with the same visibility
 * rule (engineering-conventions §8.3): a signal while the window is hidden does nothing, and the
 * next one while it is shown recovers.
 *
 * Only while `failed`: one signal starts one read through the caller's own request generation, and
 * the caller leaves `failed` while that read runs, so several signals together do not add requests
 * and a read in flight is never interrupted. No polling and no retry loop.
 */
import { useEffect, useRef } from 'react';

/** `shown` is the caller's `useWindowShown()` value (document visible and Main says not hidden). */
export function useRecoverWhenShown(failed: boolean, shown: boolean, recover: () => void): void {
  const latest = useRef({ failed, shown, recover });
  latest.current = { failed, shown, recover };
  const signal = useRef(() => {
    const current = latest.current;
    if (!current.failed || !current.shown || document.visibilityState !== 'visible') return;
    // The caller's next render reports the read; until then further signals are ignored.
    current.failed = false;
    current.recover();
  });

  useEffect(() => {
    const onSignal = () => signal.current();
    window.addEventListener('online', onSignal);
    window.addEventListener('focus', onSignal);
    document.addEventListener('visibilitychange', onSignal);
    return () => {
      window.removeEventListener('online', onSignal);
      window.removeEventListener('focus', onSignal);
      document.removeEventListener('visibilitychange', onSignal);
    };
  }, []);

  // Shown again (Main's window-hidden signal can change without a focus event).
  const wasShown = useRef(shown);
  useEffect(() => {
    if (shown && !wasShown.current) signal.current();
    wasShown.current = shown;
  }, [shown]);
}
