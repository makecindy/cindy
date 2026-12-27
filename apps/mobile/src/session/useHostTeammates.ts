import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { withTransientRemoteRetry } from '@cindy/maker-shared/device-link-contract';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { readRemoteResourceSnapshot } from '@/device-link/remoteResourceCache';
import {
  listRemoteCollection,
  normalizeRemoteCollectionItems,
  type HostedRemoteCollectionItem,
  type RemoteResourceHostTarget,
} from '@/device-link/remoteResources';
import { BOT_GROUP_TEAMMATES_COLLECTION_ID } from './botGroupRemote';

export function useHostTeammates(host: RemoteResourceHostTarget | null, enabled: boolean, search = '') {
  const { user, accountGeneration } = useAuth();
  const { invoke, openLink } = useDeviceLinkActions();
  const { i18n } = useTranslation();
  const deviceId = host?.deviceId ?? '';
  const deviceName = host?.deviceName ?? '';
  const query = search.trim();
  const scope = JSON.stringify([accountGeneration, deviceId, query]);
  const [state, setState] = useState<{ scope: string; rows: HostedRemoteCollectionItem[]; loading: boolean; failed: boolean; readFailed: boolean }>(
    { scope, rows: [], loading: false, failed: false, readFailed: false },
  );
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  useEffect(() => {
    if (!enabled || !deviceId) return;
    let cancelled = false;
    const target = { deviceId, deviceName };
    setState((previous) => ({ scope, rows: previous.scope === scope ? previous.rows : [], loading: true, failed: false, readFailed: false }));
    if (!query) void readRemoteResourceSnapshot(user?.id ?? '').then((snapshot) => {
      if (cancelled) return;
      const cached = (snapshot.items[BOT_GROUP_TEAMMATES_COLLECTION_ID] ?? [])
        .filter((row) => row.host.deviceId === deviceId && row.item.ref.kind === 'bot');
      setState((previous) => previous.scope === scope && previous.rows.length === 0 && previous.loading
        ? { ...previous, rows: cached }
        : previous);
    });
    const load = async () => {
      try {
        const response = await withTransientRemoteRetry(async () => {
          if (openLink) await openLink(deviceId);
          if (cancelled) return null;
          return listRemoteCollection(invoke, target, BOT_GROUP_TEAMMATES_COLLECTION_ID, i18n.language, query);
        }, { maxAttempts: 3, shouldRetry: () => !cancelled });
        if (cancelled || response === null) return;
        const rows = normalizeRemoteCollectionItems(response, BOT_GROUP_TEAMMATES_COLLECTION_ID)
          .filter((item) => item.ref.kind === 'bot')
          .map((item) => ({ host: target, item, key: JSON.stringify([deviceId, item.ref.collectionId, item.ref.kind, item.ref.id]) }));
        setState({ scope, rows, loading: false, failed: false, readFailed: false });
      } catch {
        if (!cancelled) setState((previous) => ({ ...previous, scope, loading: false, failed: previous.rows.length === 0, readFailed: true }));
      }
    };
    const timer = query ? setTimeout(() => { void load(); }, 200) : undefined;
    if (!query) void load();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [attempt, deviceId, deviceName, enabled, i18n.language, invoke, openLink, query, scope, user?.id]);
  const own = state.scope === scope;
  return { rows: own ? state.rows : [], loading: own && state.loading, failed: own && state.failed, readFailed: own && state.readFailed, retry };
}
