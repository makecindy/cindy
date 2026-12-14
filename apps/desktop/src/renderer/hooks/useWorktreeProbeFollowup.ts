import { useEffect } from 'react';

const FOLLOWUP_INTERVAL_MS = 5_000;
const MAX_FOLLOWUP_READS = 24;

export function useWorktreeProbeFollowup(
  enabled: boolean,
  cycle: number,
  read: () => Promise<unknown>,
): void {
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: number;
    let attempts = 0;
    const schedule = () => {
      timer = window.setTimeout(async () => {
        attempts += 1;
        await read().catch(() => undefined);
        if (!cancelled && attempts < MAX_FOLLOWUP_READS) schedule();
      }, FOLLOWUP_INTERVAL_MS);
    };
    schedule();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [enabled, cycle, read]);
}
