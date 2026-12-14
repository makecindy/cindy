import { useEffect, useState } from 'react';

export function useLiveErrorSourceProvider(
  error: string | null,
  sessionId: string | null | undefined,
  currentProviderId: string | null,
): string | null {
  const [snapshot, setSnapshot] = useState<string | null>(null);
  useEffect(() => {
    if (error) setSnapshot(currentProviderId);
    else setSnapshot(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 快照语义:只在错误出现/消失或任务切换时取值,provider 变化不跟随
  }, [error, sessionId]);
  return snapshot;
}
