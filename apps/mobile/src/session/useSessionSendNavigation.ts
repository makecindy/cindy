import { usePreventRemove } from 'expo-router/react-navigation';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

export function useSessionSendNavigation(scope: string) {
  const pending = useRef<{ leave?: () => void } | null>(null);
  const [activeScope, setActiveScope] = useState<string | null>(null);
  useLayoutEffect(() => {
    setActiveScope(null);
    return () => { pending.current = null; };
  }, [scope]);

  const beginSendHandoff = useCallback(() => {
    const handoff: { leave?: () => void } = { leave: pending.current?.leave };
    pending.current = handoff;
    setActiveScope(scope);
    return (replay = true) => {
      if (pending.current !== handoff) return false;
      pending.current = null;
      setActiveScope(null);
      if (replay) handoff.leave?.();
      return replay && !!handoff.leave;
    };
  }, [scope]);

  const deferSendNavigation = useCallback((leave: () => void) => {
    if (!pending.current) return false;
    pending.current.leave ??= leave;
    return true;
  }, []);
  usePreventRemove(activeScope === scope, ({ data, repeat }) => {
    if (data.action.type === 'RESET') {
      pending.current = null;
      setActiveScope(null);
      repeat();
    } else if (!deferSendNavigation(repeat)) {
      repeat();
    }
  });
  return { beginSendHandoff, deferSendNavigation };
}

export function useVoiceSendHandoff(
  waiting: boolean,
  beginSendHandoff: ReturnType<typeof useSessionSendNavigation>['beginSendHandoff'],
) {
  const finish = useRef<(() => void) | null>(null);
  const end = useCallback(() => {
    finish.current?.();
    finish.current = null;
  }, []);
  useLayoutEffect(() => {
    if (waiting) finish.current = beginSendHandoff();
    else end();
  }, [beginSendHandoff, end, waiting]);
  useLayoutEffect(() => end, [end]);
}
