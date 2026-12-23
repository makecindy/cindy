import { useIsFocused, usePreventRemove } from 'expo-router/react-navigation';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

type SendHandoff = { leave?: () => void; superseded?: boolean };

export function useSessionSendNavigation(scope: string) {
  const focused = useIsFocused();
  const pending = useRef<SendHandoff | null>(null);
  const [activeScope, setActiveScope] = useState<string | null>(null);
  useLayoutEffect(() => {
    setActiveScope(null);
    return () => { pending.current = null; };
  }, [scope]);

  useLayoutEffect(() => {
    const handoff = pending.current;
    if (focused || !handoff?.leave) return;
    handoff.superseded = true;
    delete handoff.leave;
  }, [focused]);

  const beginSendHandoff = useCallback(() => {
    const handoff: SendHandoff = {};
    pending.current = handoff;
    setActiveScope(scope);
    return (replay = true) => {
      if (pending.current !== handoff) return false;
      pending.current = null;
      setActiveScope(null);
      if (replay) handoff.leave?.();
      return replay && (handoff.superseded === true || !!handoff.leave);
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
