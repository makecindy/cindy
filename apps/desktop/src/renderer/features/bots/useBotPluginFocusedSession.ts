import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { useEffect } from 'react';

export function useBotPluginFocusedSession(sessionId: string | null) {
  const focused = useSplitPaneFocus();
  useEffect(() => {
    if (!focused) return;
    window.electronAPI?.ghosts?.noteSessionFocused?.(sessionId);
    return () => window.electronAPI?.ghosts?.noteSessionFocused?.(null);
  }, [focused, sessionId]);
}
