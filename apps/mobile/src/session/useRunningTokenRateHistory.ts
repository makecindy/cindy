import { useEffect, useRef, useState } from 'react';
import {
  emptyRateHistory,
  loadCachedRateHistory,
  recordRunningTokenRate,
  recordTokenSpeed,
  saveCachedRateHistory,
  RATE_SAMPLE_FRESH_MS,
  type RateHistory,
  type TokenSpeedSnapshot,
} from '@cindy/maker-shared';

export function useRunningTokenRateHistory(input: {
  sessionKey: string | null;
  startedAt: number | null;
  outputTokens: number;
  generationDurationMs: number;
  generationReliable: boolean;
  tokenSpeed?: TokenSpeedSnapshot;
  streaming?: boolean;
}) {
  const {
    sessionKey,
    startedAt,
    outputTokens,
    generationDurationMs,
    generationReliable,
    tokenSpeed,
    streaming = false,
  } = input;
  const [history, setHistory] = useState<RateHistory>(() => {
    const cached = sessionKey ? loadCachedRateHistory(sessionKey) : null;
    if (!cached) return emptyRateHistory(null);
    if (startedAt !== null) return cached;
    return { ...cached, baseline: null, lastReport: null, latestRate: null };
  });
  const loadedSessionKey = useRef(sessionKey);
  useEffect(() => {
    setHistory((previous) => {
      const switched = loadedSessionKey.current !== sessionKey;
      loadedSessionKey.current = sessionKey;
      const cached = switched && sessionKey ? loadCachedRateHistory(sessionKey) : null;
      const seeded = !switched
        ? previous
        : !cached
          ? emptyRateHistory(startedAt)
          : startedAt === null
            ? { ...cached, baseline: null, lastReport: null, latestRate: null }
            : cached;
      const recorded = tokenSpeed && generationReliable
        ? recordTokenSpeed(seeded, { startedAt, speed: tokenSpeed })
        : recordRunningTokenRate(seeded, {
            startedAt,
            outputTokens,
            generationDurationMs,
            generationReliable,
          });
      if (
        streaming &&
        startedAt === null &&
        (recorded.latestRate !== null || recorded.baseline !== null || recorded.lastReport !== null)
      ) {
        return { ...recorded, baseline: null, lastReport: null, latestRate: null };
      }
      return recorded;
    });
  }, [sessionKey, startedAt, outputTokens, generationDurationMs, generationReliable, tokenSpeed, streaming]);
  useEffect(() => {
    if (sessionKey) saveCachedRateHistory(sessionKey, history);
  }, [sessionKey, history]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timestamp = history.latestSampleAt;
    if (timestamp === undefined || history.latestRate === null) return;
    setNow(Date.now());
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(0, timestamp + RATE_SAMPLE_FRESH_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [history.latestSampleAt, history.latestRate]);
  const displayed =
    startedAt === null || history.startedAt === startedAt
      ? history
      : { ...history, startedAt, baseline: null, latestRate: null };
  const current = streaming && startedAt === null
    ? { ...displayed, baseline: null, lastReport: null, latestRate: null }
    : displayed;
  const latestRateFresh = current.latestRate !== null && history.latestSampleAt !== undefined &&
    Math.max(now, Date.now()) - history.latestSampleAt < RATE_SAMPLE_FRESH_MS;
  return { ...current, latestRateFresh };
}
