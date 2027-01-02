import { useCallback, useEffect, useState } from 'react';

import { connectedProvidersForAgent, type AgentKind, type ProviderView } from '@cindy/model-providers';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { getCachedProvidersSnapshot } from '@/lib/providersSnapshotStore';

export type Readiness = 'ready' | 'unauthenticated' | 'binary-missing' | 'engine-directory-unavailable' | 'loading';

export function readinessFromBinaryStatus(
  vendorKey: 'cc' | 'codex' | 'pi',
  binaryReady: boolean,
): Readiness | null {
  return binaryReady ? null : 'binary-missing';
}

let inflightListProviders: {
  ownerGen: DataOwnerGeneration;
  promise: Promise<{ providers: ProviderView[] }>;
} | null = null;

function listProvidersForReadiness(allowDedupe: boolean): Promise<{ providers: ProviderView[] }> {
  const ownerGen = getDataOwnerGeneration();
  if (allowDedupe && inflightListProviders && isDataOwnerGenerationCurrent(inflightListProviders.ownerGen)) {
    return inflightListProviders.promise;
  }
  const promise = window.electronAPI.maker.listProviders().finally(() => {
    if (inflightListProviders?.promise === promise) {
      inflightListProviders = null;
    }
  });
  if (allowDedupe) {
    inflightListProviders = { ownerGen, promise };
  } else if (inflightListProviders && isDataOwnerGenerationCurrent(inflightListProviders.ownerGen)) {
    inflightListProviders = null;
  }
  return promise;
}

export function useVendorReadiness(
  vendorKey: 'cc' | 'codex' | 'pi',
  options?: { eager?: boolean; trackState?: boolean },
): {
  readiness: Readiness;
  revalidate: (opts?: { includeSuspended?: boolean; skipBinary?: boolean }) => Promise<Readiness>;
} {
  const eager = options?.eager !== false;
  const trackState = options?.trackState !== false;
  const [readiness, setReadiness] = useState<Readiness>('loading');

  const commitReadiness = useCallback(
    (next: Readiness): Readiness => {
      if (trackState) {
        setReadiness((prev) => (prev === next ? prev : next));
      }
      return next;
    },
    [trackState],
  );

  const runRevalidate = useCallback(
    async (
      opts?: { includeSuspended?: boolean; skipBinary?: boolean },
      allowDedupe = false,
    ): Promise<Readiness> => {
      const agent: AgentKind = vendorKey === 'cc' ? 'claude-code' : vendorKey === 'pi' ? 'pi' : 'codex';
      const includeSuspended = opts?.includeSuspended === true;

      const cachedSnapshot = getCachedProvidersSnapshot();
      const cachedSourceReady =
        cachedSnapshot !== null &&
        connectedProvidersForAgent(cachedSnapshot.providers, agent, { includeSuspended }).length > 0;

      const needBinary = !opts?.skipBinary;
      const needProviders = !cachedSourceReady;

      if (needBinary && trackState && eager) {
        setReadiness((prev) => (prev === 'ready' || prev === 'loading' ? prev : 'loading'));
      }

      const [statusResult, providersResult] = await Promise.allSettled([
        needBinary
          ? window.electronAPI.maker.agent.getStatus(agent, { binaryOnly: true })
          : Promise.resolve(null),
        needProviders
          ? listProvidersForReadiness(allowDedupe)
          : Promise.resolve(null),
      ]);

      if (needBinary) {
        if (statusResult.status === 'fulfilled') {
          const status = statusResult.value as {
            binaryReady: boolean;
            authReady: boolean;
            binaryError?: string;
          };
          if (!status.binaryReady && status.binaryError === 'engine_directory_unavailable' && vendorKey !== 'pi') {
            return commitReadiness('engine-directory-unavailable');
          }
          const missing = readinessFromBinaryStatus(vendorKey, status.binaryReady);
          if (missing) return commitReadiness(missing);
        } else {
          if (vendorKey !== 'cc') return commitReadiness('unauthenticated');
        }
      }

      if (cachedSourceReady) return commitReadiness('ready');

      let providers: ProviderView[] = [];
      if (providersResult.status === 'fulfilled' && providersResult.value) {
        providers = providersResult.value.providers;
      }
      const next: Readiness =
        connectedProvidersForAgent(providers, agent, { includeSuspended }).length > 0
          ? 'ready'
          : 'unauthenticated';
      return commitReadiness(next);
    },
    [commitReadiness, eager, trackState, vendorKey],
  );

  const revalidate = useCallback(
    (opts?: { includeSuspended?: boolean; skipBinary?: boolean }) => runRevalidate(opts, false),
    [runRevalidate],
  );

  useEffect(() => {
    if (!eager) return;
    void runRevalidate(undefined, true);
  }, [eager, runRevalidate]);

  return { readiness, revalidate };
}
