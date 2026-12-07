import { useEffect, useRef, useState } from 'react';

// Match the launch window used for the external billing portal.
const LAUNCH_TIMEOUT_MS = 10_000;

type LaunchResult = 'opened' | 'failed' | 'timed-out' | 'aborted';

function launch(url: string, signal: AbortSignal): Promise<LaunchResult> {
  if (signal.aborted) return Promise.resolve('aborted');
  return new Promise((resolve) => {
    const finish = (result: LaunchResult) => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      resolve(result);
    };
    const abort = () => finish('aborted');
    const timeout = setTimeout(() => finish('timed-out'), LAUNCH_TIMEOUT_MS);
    signal.addEventListener('abort', abort, { once: true });
    try {
      void window.electronAPI.openExternal(url).then(
        (result) => finish(result.success ? 'opened' : 'failed'),
        () => finish('failed'),
      );
    } catch {
      finish('failed');
    }
  });
}

interface BillingRequestEmail {
  mailto: string;
  gmailComposeUrl: string;
  confirmGmail: (signal: AbortSignal) => Promise<boolean>;
  onOpened: () => void;
  onFailed: () => void;
}

export function useBillingRequestEmail() {
  const attemptRef = useRef<AbortController | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => () => { attemptRef.current?.abort(); }, []);

  const send = async ({ mailto, gmailComposeUrl, confirmGmail, onOpened, onFailed }: BillingRequestEmail) => {
    if (attemptRef.current) return;
    const attempt = new AbortController();
    const { signal } = attempt;
    attemptRef.current = attempt;
    setSending(true);
    try {
      let result = await launch(mailto, signal);
      // A timeout does not tell us whether the OS already opened a mail draft.
      if (!signal.aborted && result === 'failed' && await confirmGmail(signal)) {
        result = await launch(gmailComposeUrl, signal);
      }
      if (signal.aborted) return;
      if (result === 'opened') onOpened();
      else onFailed();
    } catch {
      if (!signal.aborted) onFailed();
    } finally {
      attemptRef.current = null;
      if (!signal.aborted) setSending(false);
    }
  };

  return { send, sending, isSending: () => attemptRef.current !== null };
}
