import { useEffect, useState } from 'react';
import { usePaletteRetry } from './usePaletteRetry';
import type { MobileAgentKind, MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import {
  AT_RESOURCE_QUERY_DEBOUNCE_MS,
  buildComposerPaletteCacheKey,
  readAtResourceScanCache,
  writeAtResourceScanCache,
  type CachedAtResourceScan,
} from './composerPaletteCache';

type PaletteScan = CachedAtResourceScan & {
  scope: string;
  loading: boolean;
  failure: 'retryable' | 'unregistered' | null;
};

const empty: PaletteScan = { scope: '', items: [], truncated: false, loading: false, failure: null };

export function useAtResourcePalette({ deviceId, agentKind, workingDir, sessionId, query, maker, openLink, controlsAvailable = true }: {
  controlsAvailable?: boolean;
  deviceId: string;
  agentKind: MobileAgentKind;
  workingDir?: string | null;
  sessionId?: string;
  query?: string;
  maker: Pick<MobileMakerTransport, 'scanAtResources'>;
  openLink(deviceId: string): Promise<unknown>;
}) {
  const [scan, setScan] = useState(empty);
  const scope = deviceId && workingDir && query !== undefined
    ? buildComposerPaletteCacheKey(deviceId, agentKind, workingDir, sessionId) : '';
  const { attempt, retry } = usePaletteRetry(controlsAvailable, !!scope && scan.failure !== 'unregistered');
  useEffect(() => {
    if (!scope || !workingDir || query === undefined) {
      setScan(empty);
      return;
    }
    const key = buildComposerPaletteCacheKey(deviceId, agentKind, workingDir);
    const cached = readAtResourceScanCache(key);
    setScan({ ...empty, ...cached?.result, scope, loading: !cached });
    if (cached?.fresh && !cached.result.truncated) return;

    let cancelled = false;
    const search = query.trim();
    const load = async (remoteQuery?: string) => {
      const result = await withTransientRemoteRetry(async () => {
        if (cancelled) return;
        await openLink(deviceId);
        if (!cancelled) return maker.scanAtResources(agentKind, { workingDir, cap: 2000, query: remoteQuery });
      });
      if (cancelled) return;
      if (!result?.success) {
        const failure = result?.success === false && result.error === 'Register this project directory to scan resources'
          ? 'unregistered' : 'retryable';
        setScan(previous => ({ ...previous, loading: false, failure }));
        return;
      }
      const data = { items: Array.isArray(result.items) ? result.items : [], truncated: result.truncated === true };
      setScan({ ...data, scope, loading: false, failure: null });
      if (!remoteQuery) writeAtResourceScanCache(key, data);
      return data;
    };
    const refresh = async () => {
      try {
        const remoteQuery = cached?.result.truncated && search ? search : undefined;
        const result = await load(remoteQuery);
        if (!cancelled && !remoteQuery && result?.truncated && search) await load(search);
      } catch {
        if (!cancelled) setScan(previous => ({ ...previous, loading: false, failure: 'retryable' }));
      }
    };
    const timer = setTimeout(() => void refresh(), search ? AT_RESOURCE_QUERY_DEBOUNCE_MS : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [scope, deviceId, agentKind, workingDir, query, maker, openLink, attempt]);
  return { ...(scan.scope === scope ? scan : empty), retry };
}
