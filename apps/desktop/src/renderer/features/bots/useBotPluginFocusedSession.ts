import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { useTabGroupHost } from '@/features/right-sidebar/tabGroupHost';
import { useEffect, useLayoutEffect } from 'react';

export function useBotPluginFocusedSession(sessionId: string | null, verificationPending = false) {
  const focused = useSplitPaneFocus();
  const setCompanionVerificationPending = useTabGroupHost()?.setCompanionVerificationPending;
  useLayoutEffect(() => {
    if (!focused || !verificationPending || !setCompanionVerificationPending) return;
    setCompanionVerificationPending(true);
    return () => setCompanionVerificationPending(false);
  }, [focused, verificationPending, setCompanionVerificationPending]);

  useEffect(() => {
    if (!focused) return;
    window.electronAPI?.ghosts?.noteSessionFocused?.(sessionId);
    return () => window.electronAPI?.ghosts?.noteSessionFocused?.(null);
  }, [focused, sessionId]);
}
