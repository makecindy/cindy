import { useEffect } from 'react';
import { isAgentIslandSupported } from '@/hooks/useAgentIslandSettings';

export function useBotIslandVisibleSession(sessionId: string | null, enabled = true) {
  useEffect(() => {
    if (!enabled || !isAgentIslandSupported()) return;
    const sync = () => {
      void window.electronAPI.agentIsland?.setVisibleSession?.(sessionId);
    };
    sync();
    window.addEventListener('focus', sync);
    return () => {
      window.removeEventListener('focus', sync);
      void window.electronAPI.agentIsland?.setVisibleSession?.(null);
    };
  }, [sessionId, enabled]);
}
