import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { MyIssuesErrorCode, MyIssuesResult, MyIssuesSnapshot } from '@/../shared/myIssues';
import { createLogger } from '@/lib/logger';

const log = createLogger('useMyIssues');

export interface UseMyIssuesState {
  data: MyIssuesResult | null;
  hasFreshData: boolean;
  loading: boolean;
  refreshing: boolean;
  error: MyIssuesErrorCode | null;
  refresh: () => void;
}

function snapshotAsResult(snapshot: MyIssuesSnapshot): MyIssuesResult {
  return {
    items: snapshot.items,
    githubEnhancement: snapshot.githubEnhancement,
    githubEnhancementFailed: false,
    degraded: null,
    truncated: false,
  };
}

export function useMyIssues(): UseMyIssuesState {
  const [fresh, setFresh] = useState<MyIssuesResult | null>(null);
  const [snapshot, setSnapshot] = useState<MyIssuesSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<MyIssuesErrorCode | null>(null);
  const disposed = useRef(false);
  const inFlight = useRef(false);
  const refreshPending = useRef(false);

  const load = useCallback(async (force: boolean) => {
    if (inFlight.current) {
      if (force) refreshPending.current = true;
      return;
    }
    inFlight.current = true;
    if (force) setRefreshing(true);
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await window.electronAPI.maker.listMyIssues({ force });
        if (disposed.current) return;
        if (response.success) {
          setFresh({
            items: response.items,
            githubEnhancement: response.githubEnhancement,
            githubEnhancementFailed: response.githubEnhancementFailed,
            degraded: response.degraded,
            truncated: response.truncated,
          });
          setError(null);
          return;
        }
        if (response.error === 'stale-account-scope' && attempt === 0) continue;
        setError(response.error === 'stale-account-scope' ? 'unexpected' : response.error);
        return;
      }
    } catch (err) {
      if (disposed.current) return;
      log.warn('listMyIssues failed', { error: err instanceof Error ? err.message : String(err) });
      setError('unexpected');
    } finally {
      inFlight.current = false;
      if (!disposed.current) {
        setLoading(false);
        setRefreshing(false);
        if (refreshPending.current) {
          refreshPending.current = false;
          void load(true);
        }
      }
    }
  }, []);

  useEffect(() => {
    disposed.current = false;
    void (async () => {
      try {
        const cached = await window.electronAPI.maker.getMyIssuesSnapshot();
        if (!disposed.current && cached) {
          setSnapshot((prev) => prev ?? cached);
        }
      } catch (err) {
        log.warn('reading the my-issues snapshot failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    void load(false);
    return () => {
      disposed.current = true;
    };
  }, [load]);

  const refresh = useCallback(() => {
    void load(true);
  }, [load]);

  useEffect(() => window.electronAPI.gitContext?.onGithubConnected?.(refresh), [refresh]);

  useEffect(
    () =>
      window.electronAPI.maker.onIssueReceipt?.((receipt, stamp) => {
        if (receipt.status === 'created' && isDataOwnerPushStampCurrent(stamp)) refresh();
      }),
    [refresh],
  );

  const data = fresh ?? (snapshot ? snapshotAsResult(snapshot) : null);
  return { data, hasFreshData: fresh !== null, loading, refreshing, error, refresh };
}
