import { useCallback, useRef, useState } from 'react';

export function useVoiceSendPreview() {
  const [pendingSend, setPendingSend] = useState<string | null>(null);
  const [finishingEdit, setFinishingEdit] = useState(false);
  const snapshot = useRef('');
  const released = useRef(false);
  const capture = useCallback(({ settled, pending }: { settled: string; pending: string }) => {
    if (released.current && snapshot.current) return;
    snapshot.current = (settled + pending).trim();
    if (released.current && snapshot.current) setPendingSend(snapshot.current);
  }, []);
  const release = useCallback(() => {
    released.current = true;
    setPendingSend(snapshot.current);
  }, []);
  const finishEdit = useCallback(() => setFinishingEdit(true), []);
  const clear = useCallback(() => {
    setFinishingEdit(false);
    released.current = false;
    snapshot.current = '';
    setPendingSend(null);
  }, []);
  return { pendingSend, finishingEdit, capture, release, finishEdit, clear, released };
}
