import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { useTabGroupHost } from '@/features/right-sidebar/tabGroupHost';
import { useEffect, useLayoutEffect } from 'react';

export function useBotPluginFocusedSession(sessionId: string | null, verificationPending = false) {
  const focused = useSplitPaneFocus();
  const setPending = useTabGroupHost()?.setCompanionVerificationPending;
  useLayoutEffect(() => {
    if (!focused || !verificationPending || !setPending) return;
    setPending(true);
    return () => setPending(false);
  }, [focused, verificationPending, setPending]);
  useEffect(() => {
    if (!focused) return;
    window.electronAPI?.ghosts?.noteSessionFocused?.(sessionId);
    return () => window.electronAPI?.ghosts?.noteSessionFocused?.(null);
  }, [focused, sessionId]);
}
