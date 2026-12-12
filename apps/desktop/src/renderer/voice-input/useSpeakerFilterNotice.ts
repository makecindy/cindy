import { useCallback, useEffect, useRef, useState } from 'react';
import { SPEAKER_FILTER_NOTICE_MS } from '@cindy/voice-input-core';

export function useSpeakerFilterNotice(): {
  visible: boolean;
  show: () => void;
  clear: () => void;
} {
  const [visible, setVisible] = useState(false);
  const timerRef = useRef<number | null>(null);

  const clear = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    setVisible(false);
  }, []);

  const show = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setVisible(false);
    }, SPEAKER_FILTER_NOTICE_MS);
    setVisible(true);
  }, []);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  return { visible, show, clear };
}
