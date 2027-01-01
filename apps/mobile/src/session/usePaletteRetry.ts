import { useCallback, useEffect, useRef, useState } from 'react';

export function usePaletteRetry(controlsAvailable: boolean, active: boolean) {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  const wasAvailable = useRef(controlsAvailable);
  useEffect(() => {
    const reconnected = !wasAvailable.current && controlsAvailable;
    wasAvailable.current = controlsAvailable;
    if (reconnected && active) retry();
  }, [controlsAvailable, active, retry]);
  return { attempt, retry };
}
