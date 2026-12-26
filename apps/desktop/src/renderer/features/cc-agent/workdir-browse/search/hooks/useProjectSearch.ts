import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { createLogger } from '@/lib/logger';
import { deviceSearchCollect } from '@/lib/fileBrowserTransport';

const log = createLogger('cc-agent.workdir-browse.search');

type SearchPushEvent = Parameters<Parameters<typeof window.electronAPI.search.onEvent>[0]>[0];

const DEBOUNCE_MS = 250;

export interface MatchLine {
  lineNumber: number;
  lineText: string;
  submatches: Array<{ start: number; end: number }>;
}

export interface FileResult {
  relPath: string;
  matches: MatchLine[];
}

export type SearchStatus = 'idle' | 'searching' | 'done' | 'truncated' | 'error';

export interface UseProjectSearchParams {
  sessionId?: string | null;
  workdir: string;
  remoteHostId?: string | null;
  deviceId?: string | null;
  query: string;
  caseSensitive: boolean;
  maxMatches: number;
}

export interface UseProjectSearchReturn {
  results: FileResult[];
  resultQuery: string;
  totalMatches: number;
  totalFiles: number;
  status: SearchStatus;
  errorMessage: string | null;
  errorCode: string | null;
  clear: () => void;
}

export function useProjectSearch(params: UseProjectSearchParams): UseProjectSearchReturn {
  const { sessionId, workdir, remoteHostId = null, deviceId = null, query, caseSensitive, maxMatches } = params;

  const resultsMapRef = useRef<Map<string, MatchLine[]>>(new Map());
  const fileOrderRef = useRef<string[]>([]);
  const totalMatchesRef = useRef(0);
  const flushScheduledRef = useRef(false);

  const [results, setResults] = useState<FileResult[]>([]);
  const [resultQuery, setResultQuery] = useState('');
  const [totalMatches, setTotalMatches] = useState(0);
  const [totalFiles, setTotalFiles] = useState(0);
  const [status, setStatus] = useState<SearchStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);

  const activeSearchRef = useRef<{ id: string; remoteHostId: string | null } | null>(null);
  const pendingErrorsRef = useRef<Map<string, SearchPushEvent> | null>(null);

  const flushNow = useCallback(() => {
    flushScheduledRef.current = false;
    const next: FileResult[] = fileOrderRef.current.map((relPath) => ({
      relPath,
      matches: resultsMapRef.current.get(relPath) ?? [],
    }));
    setResults(next);
    setTotalMatches(totalMatchesRef.current);
    setTotalFiles(fileOrderRef.current.length);
  }, []);

  const scheduleFlush = useCallback(() => {
    if (flushScheduledRef.current) return;
    flushScheduledRef.current = true;
    requestAnimationFrame(flushNow);
  }, [flushNow]);

  const resetAccum = useCallback((nextQuery = '') => {
    resultsMapRef.current = new Map();
    fileOrderRef.current = [];
    totalMatchesRef.current = 0;
    flushScheduledRef.current = false;
    setResults([]);
    setResultQuery(nextQuery);
    setTotalMatches(0);
    setTotalFiles(0);
    setErrorMessage(null);
    setErrorCode(null);
  }, []);

  const clear = useCallback(() => {
    const current = activeSearchRef.current;
    activeSearchRef.current = null;
    if (current && window.electronAPI.hostClientMode) void window.electronAPI.search.cancel({ searchId: current.id, remoteHostId: current.remoteHostId });
    resetAccum();
    setStatus('idle');
  }, [resetAccum]);

  useEffect(() => {
    clear();
  }, [workdir, clear]);

  const applySearchEvent = useCallback(
    (evt: SearchPushEvent) => {
      if (evt.type === 'match') {
        const existing = resultsMapRef.current.get(evt.relPath);
        if (!existing) {
          fileOrderRef.current.push(evt.relPath);
          resultsMapRef.current.set(evt.relPath, [
            {
              lineNumber: evt.lineNumber,
              lineText: evt.lineText,
              submatches: evt.submatches,
            },
          ]);
        } else {
          existing.push({
            lineNumber: evt.lineNumber,
            lineText: evt.lineText,
            submatches: evt.submatches,
          });
        }
        totalMatchesRef.current += 1;
        scheduleFlush();
      } else if (evt.type === 'end') {
        flushNow();
        setStatus(evt.truncated ? 'truncated' : 'done');
        activeSearchRef.current = null;
      } else if (evt.type === 'error') {
        flushNow();
        setStatus('error');
        setErrorMessage(evt.message);
        activeSearchRef.current = null;
      }
    },
    [flushNow, scheduleFlush],
  );

  useEffect(() => {
    const unsub = window.electronAPI.search.onEvent((evt) => {
      if (evt.searchId !== activeSearchRef.current?.id) {
        if (evt.type === 'error') pendingErrorsRef.current?.set(evt.searchId, evt);
        return;
      }
      applySearchEvent(evt);
    });
    return () => {
      unsub();
    };
  }, [applySearchEvent]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!workdir || !trimmed) {
      if (activeSearchRef.current) {
        const stale = activeSearchRef.current;
        activeSearchRef.current = null;
        void window.electronAPI.search.cancel({ searchId: stale.id, remoteHostId: stale.remoteHostId });
      }
      resetAccum();
      setStatus('idle');
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      if (activeSearchRef.current) {
        const stale = activeSearchRef.current;
        activeSearchRef.current = null;
        void window.electronAPI.search.cancel({ searchId: stale.id, remoteHostId: stale.remoteHostId });
      }
      resetAccum(trimmed);
      setStatus('searching');
      void (async () => {
        try {
          if (deviceId) {
            const collected = await deviceSearchCollect(deviceId, {
              workdir,
              query: trimmed,
              caseSensitive,
              maxMatches,
            });
            if (cancelled) return;
            for (const m of collected.matches) {
              const line = {
                lineNumber: m.lineNumber,
                lineText: m.lineText,
                submatches: m.submatches,
              };
              const existing = resultsMapRef.current.get(m.relPath);
              if (!existing) {
                fileOrderRef.current.push(m.relPath);
                resultsMapRef.current.set(m.relPath, [line]);
              } else {
                existing.push(line);
              }
              totalMatchesRef.current += 1;
            }
            flushNow();
            setTotalMatches(collected.totalMatches);
            setTotalFiles(fileOrderRef.current.length);
            setStatus(collected.truncated ? 'truncated' : 'done');
            return;
          }
          const clientSearchId = window.electronAPI.hostClientMode && !remoteHostId ? crypto.randomUUID() : undefined;
          if (clientSearchId) activeSearchRef.current = { id: clientSearchId, remoteHostId };
          else if (!remoteHostId) pendingErrorsRef.current = new Map();
          const res = await window.electronAPI.search.start({
            ...(clientSearchId ? { sessionId, clientSearchId } : {}),
            workdir,
            remoteHostId,
            query: trimmed,
            caseSensitive,
            maxMatches,
          });
          if (cancelled) {
            if (res.ok) void window.electronAPI.search.cancel({ searchId: res.searchId, remoteHostId });
            return;
          }
          if (!res.ok) {
            activeSearchRef.current = null;
            log.warn('search start rejected', { message: res.message, code: res.code });
            setStatus('error');
            setErrorMessage(res.message);
            setErrorCode(res.code ?? null);
            return;
          }
          const earlyError = pendingErrorsRef.current?.get(res.searchId);
          if (earlyError) {
            applySearchEvent(earlyError);
            return;
          }
          if (res.searchId !== clientSearchId || activeSearchRef.current) {
            activeSearchRef.current = { id: res.searchId, remoteHostId };
          }
          if (res.replay) {
            for (const evt of res.replay) {
              if (evt.searchId !== res.searchId) continue;
              applySearchEvent(evt);
            }
          }
        } catch (err) {
          if (cancelled) return;
          activeSearchRef.current = null;
          log.error('search start threw', { error: String(err) });
          setStatus('error');
          setErrorMessage(String(err));
        } finally {
          if (!cancelled) pendingErrorsRef.current = null;
        }
      })();
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      pendingErrorsRef.current = null;
      clearTimeout(timer);
    };
  }, [sessionId, workdir, remoteHostId, deviceId, query, caseSensitive, maxMatches, resetAccum, applySearchEvent]);

  useEffect(() => {
    return () => {
      const stale = activeSearchRef.current;
      if (stale) {
        activeSearchRef.current = null;
        void window.electronAPI.search.cancel({
          searchId: stale.id,
          remoteHostId: stale.remoteHostId,
        });
      }
    };
  }, []);

  return useMemo(
    () => ({ results, resultQuery, totalMatches, totalFiles, status, errorMessage, errorCode, clear }),
    [results, resultQuery, totalMatches, totalFiles, status, errorMessage, errorCode, clear],
  );
}
