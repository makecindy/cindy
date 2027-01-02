import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { isModelContextLimitPressureCode } from '../../shared/ipc-errors';
import { useModelSettingsSource } from '@/components/settings/modelSettingsSource';
import type {
  ModelContextLimitTarget,
  ModelContextLimitView,
} from '../../shared/modelContextLimit';

const log = createLogger('UseModelContextLimit');
const EMPTY: ModelContextLimitView = { limit: null, isCustomized: false };

export function useModelContextLimit(target: ModelContextLimitTarget | null) {
  const key = JSON.stringify(target);
  const stableTarget = useMemo<ModelContextLimitTarget | null>(() => JSON.parse(key), [key]);
  const [state, setState] = useState({ ...EMPTY, key, loading: true, errorKey: null as string | null });
  const source = useModelSettingsSource();
  const remote = source !== null;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const maker = () => sourceRef.current?.maker ?? window.electronAPI.maker;
  const generation = useRef(0);
  const pendingWrite = useRef<{
    request: number; owner: ReturnType<typeof getDataOwnerGeneration>; refresh: boolean;
  } | null>(null);

  const run = useCallback(
    async (write?: { limit: number | null } | { compactionPct: number | null }) => {
      if (!write && pendingWrite.current?.request === generation.current
        && isDataOwnerGenerationCurrent(pendingWrite.current.owner)) {
        pendingWrite.current.refresh = true;
        return;
      }
      const request = ++generation.current;
      if (!stableTarget) {
        setState({ ...EMPTY, key, loading: false, errorKey: null });
        return;
      }
      const owner = getDataOwnerGeneration();
      if (write) pendingWrite.current = { request, owner, refresh: false };
      const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
      const current = () => request === generation.current && isDataOwnerGenerationCurrent(owner);
      const read = async () => {
        let view: ModelContextLimitView;
        do {
          if (pendingWrite.current?.request === request) pendingWrite.current.refresh = false;
          view = await maker().getModelContextLimit(stableTarget);
        } while (current() && pendingWrite.current?.request === request && pendingWrite.current.refresh);
        return view;
      };
      setState((prev) => ({ ...prev, loading: true, errorKey: null }));
      try {
        let view = write
          ? 'compactionPct' in write
            ? await maker().setModelCompaction(stableTarget, write.compactionPct, stamp)
            : await maker().setModelContextLimit(stableTarget, write.limit, stamp)
          : await read();
        if (write && current() && (stableTarget.agent === 'codex' || pendingWrite.current?.refresh)) {
          view = await read();
        }
        if (current()) setState({ ...view, key, loading: false, errorKey: null });
      } catch (error) {
        const code = write && 'limit' in write ? extractIpcError(error)?.code : undefined;
        const pressure = isModelContextLimitPressureCode(code);
        const errorKey = pressure
          ? `ipcError.${code}`
          : 'settings.providers.models.advanced.contextWriteFailed';
        if (!pressure) log.warn('model context limit request failed', error);
        if (write && current()) {
          try {
            const view = await read();
            if (current()) setState({ ...view, key, loading: false, errorKey });
            return;
          } catch (readError) {
            log.warn('model context limit recovery read failed', readError);
          }
        }
        if (current()) setState((prev) => ({ ...prev, loading: false, errorKey }));
      } finally {
        if (pendingWrite.current?.request === request) pendingWrite.current = null;
      }
    },
    [stableTarget, key],
  );

  useEffect(() => {
    setState({ ...EMPTY, key, loading: stableTarget !== null, errorKey: null });
    const unsubscribe = remote
      ? undefined
      : window.electronAPI?.maker?.onProvidersChanged?.(() => { void run(); });
    void run();
    return () => {
      unsubscribe?.();
      generation.current += 1;
    };
  }, [run, stableTarget, key, remote]);

  const setLimit = useCallback((limit: number | null) => run({ limit }), [run]);
  const reset = useCallback(() => run({ limit: null }), [run]);
  const setCompaction = useCallback((compactionPct: number | null) => run({ compactionPct }), [run]);
  const view = state.key === key ? state : { ...EMPTY, loading: true, errorKey: null };
  return { ...view, error: view.errorKey !== null, setLimit, reset, setCompaction };
}
