import { useEffect, useRef } from 'react';

export function useRecoverWhenShown(failed: boolean, shown: boolean, recover: () => void): void {
  const latest = useRef({ failed, shown, recover });
  latest.current = { failed, shown, recover };
  const signal = useRef(() => {
    const current = latest.current;
    if (!current.failed || !current.shown || document.visibilityState !== 'visible') return;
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

  const wasShown = useRef(shown);
  useEffect(() => {
    if (shown && !wasShown.current) signal.current();
    wasShown.current = shown;
  }, [shown]);
}
