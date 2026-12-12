import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useModelSettingsSource } from '@/components/settings/modelSettingsSource';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import type {
  ModelCatalogThinkingTarget,
  ModelCatalogThinkingView,
} from '../../shared/modelCatalogThinking';

const log = createLogger('UseModelCatalogThinking');
const EMPTY: ModelCatalogThinkingView = { value: null, defaultEffort: null, isCustomized: false };

function toDisplayReason(error: unknown): string | undefined {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const message = raw.replace(/^\[[A-Z0-9_]+\]\s*/, '').trim();
  return message.length > 0 ? message : undefined;
}

export function useModelCatalogThinking(target: ModelCatalogThinkingTarget | null) {
  const source = useModelSettingsSource();
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const unavailable = Boolean(
    source &&
      (!source.maker.getModelCatalogThinking || !source.maker.setModelCatalogThinking),
  );
  const key = JSON.stringify(target);
  const stableTarget = useMemo<ModelCatalogThinkingTarget | null>(() => JSON.parse(key), [key]);
  const [state, setState] = useState({
    ...EMPTY,
    key,
    loading: true,
    saving: false,
    error: false,
    errorReason: undefined as string | undefined,
  });
  const generation = useRef(0);
  const writesInFlight = useRef(0);
  const writesInFlightKey = useRef<string | null>(null);
  const latestKey = useRef(key);
  latestKey.current = key;
  const latestRun = useRef<(write?: WriteShape) => Promise<RunResult>>(async () => ({ ok: true }));

  type WriteShape = { tiers: string[] | null; defaultTier: string | null };
  type RunResult = { ok: boolean; reason?: string };

  const run = useCallback(
    async (write?: WriteShape): Promise<RunResult> => {
      if (!write && writesInFlight.current > 0 && writesInFlightKey.current === key) return { ok: true };
      const request = ++generation.current;
      if (!stableTarget) {
        setState({
          ...EMPTY,
          key,
          loading: false,
          saving: false,
          error: false,
          errorReason: undefined,
        });
        return { ok: false };
      }
      const makerApi = sourceRef.current?.maker ?? window.electronAPI?.maker;
      const getThinking = makerApi?.getModelCatalogThinking;
      const setThinking = makerApi?.setModelCatalogThinking;
      if (!getThinking || !setThinking) {
        setState({
          ...EMPTY,
          key,
          loading: false,
          saving: false,
          error: false,
          errorReason: undefined,
        });
        return { ok: false };
      }
      const owner = getDataOwnerGeneration();
      const current = () => request === generation.current && isDataOwnerGenerationCurrent(owner);
      setState((prev) => ({
        ...(write
          ? {
              value: write.tiers,
              isCustomized: write.tiers !== null,
              defaultEffort: write.defaultTier,
            }
          : prev),
        key,
        loading: !write,
        saving: write !== undefined,
        error: false,
        errorReason: undefined,
      }));
      if (write) {
        writesInFlight.current += 1;
        writesInFlightKey.current = key;
      }
      let echoLanded = true;
      try {
        const view = write
          ? await (async () => {
              await setThinking(stableTarget, write.tiers, write.defaultTier);
              return getThinking(stableTarget);
            })()
          : await getThinking(stableTarget);
        echoLanded = current();
        if (echoLanded) {
          setState({ ...view, key, loading: false, saving: false, error: false, errorReason: undefined });
        }
        return { ok: true };
      } catch (error) {
        log.warn('model catalog thinking request failed', error);
        const reason = toDisplayReason(error);
        if (write && current()) {
          try {
            const view = await getThinking(stableTarget);
            echoLanded = current();
            if (echoLanded) {
              setState({ ...view, key, loading: false, saving: false, error: true, errorReason: reason });
            }
            return { ok: false, reason };
          } catch (readError) {
            log.warn('model catalog thinking recovery read failed', readError);
          }
        }
        echoLanded = current();
        if (echoLanded) {
          setState({ ...EMPTY, key, loading: false, saving: false, error: true, errorReason: reason });
        }
        return { ok: false, reason };
      } finally {
        if (write) {
          writesInFlight.current -= 1;
          if (writesInFlight.current <= 0) writesInFlightKey.current = null;
          if (!echoLanded && latestKey.current === key) void latestRun.current();
        }
      }
    },
    [stableTarget, key, unavailable],
  );
  latestRun.current = run;

  useEffect(() => {
    setState({
      ...EMPTY,
      key,
      loading: stableTarget !== null,
      saving: false,
      error: false,
      errorReason: undefined,
    });
    const unsubscribe = source
      ? undefined
      : window.electronAPI?.maker?.onProvidersChanged?.(() => {
          void run();
        });
    if (!stableTarget) {
      return () => {
        unsubscribe?.();
      };
    }
    void run();
    return () => {
      unsubscribe?.();
      generation.current += 1;
    };
  }, [run, stableTarget, key, source]);

  return {
    ...state,
    unavailable,
    setTiers: (tiers: string[] | null, defaultTier: string | null = null) =>
      run({ tiers, defaultTier }),
  };
}
