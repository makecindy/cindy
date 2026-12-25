import { useEffect, useState } from 'react';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';

export function useSessionTokens(
  sessionId: string | undefined,
  initialTokens: number | null | undefined,
): number | null {
  const [tokens, setTokens] = useState<number | null>(
    typeof initialTokens === 'number' ? initialTokens : null,
  );

  useEffect(() => {
    setTokens(typeof initialTokens === 'number' ? initialTokens : null);
  }, [sessionId, initialTokens]);

  useEffect(() => {
    if (!sessionId) return;
    const unsubscribe = window.electronAPI.onUsageSessionTokensChanged?.((res, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      if (res.sessionId === sessionId) {
        setTokens(res.totalTokens);
      }
    });
    return unsubscribe;
  }, [sessionId]);

  return tokens;
}
