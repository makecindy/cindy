import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  foldProjectOrderKey, parseSyncedProjectOrderSnapshot, projectPinRequest,
  SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL, type SyncedProjectOrderSnapshot,
} from '@cindy/maker-shared/project-order-sync';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import {
  fetchHostProjectOrder, rememberRemoteProjectOrderStamp, startHostProjectOrderLoad,
  subscribeRemoteProjectOrderChanged,
} from './remoteProjectOrder';

const noPins: readonly string[] = [];

export function useTaskProjectPins(deviceId: string, connected: boolean, epoch: number) {
  const { invoke } = useDeviceLinkActions();
  const { user, accountGeneration } = useAuth();
  const { t } = useTranslation();
  const owner = user?.id;
  const [loaded, setLoaded] = useState<{ deviceId: string; generation: number; epoch: number; snapshot: SyncedProjectOrderSnapshot }>();
  const version = useRef(0);
  useEffect(() => {
    if (!connected || !deviceId || !owner) return;
    const accept = (snapshot: SyncedProjectOrderSnapshot) => {
      if (snapshot.ownerStamp?.dataOwnerId !== owner) return;
      rememberRemoteProjectOrderStamp(deviceId, snapshot.ownerStamp);
      setLoaded({ deviceId, generation: accountGeneration, epoch, snapshot });
      version.current++;
    };
    const token = ++version.current;
    const unsubscribe = subscribeRemoteProjectOrderChanged((id, snapshot) => {
      if (id === deviceId) accept(snapshot);
    });
    const load = startHostProjectOrderLoad(async () => {
      const result = await fetchHostProjectOrder(invoke, deviceId, accountGeneration, epoch, { force: true });
      if (version.current !== token) return false;
      if (result.kind === 'ok') accept(result.snapshot);
      return result.kind === 'transient';
    });
    return () => { version.current++; unsubscribe(); load.cancel(); };
  }, [deviceId, connected, epoch, accountGeneration, invoke, owner]);

  const current = connected && loaded?.deviceId === deviceId && loaded.generation === accountGeneration
    && loaded.epoch === epoch && loaded.snapshot.ownerStamp?.dataOwnerId === owner ? loaded.snapshot : undefined;
  const keys = current?.pinnedProjectKeys ?? noPins;
  const pinned = useMemo(() => new Set(keys.map(foldProjectOrderKey)), [keys]);
  const isPinned = (path: string) => pinned.has(foldProjectOrderKey('local:' + path));
  const toggle = current?.pinnedProjectKeys ? async (path: string) => {
    const request = projectPinRequest(current, { projectKey: 'local:' + path, pinned: !isPinned(path) });
    if (!request) return;
    const token = ++version.current;
    try {
      const result = parseSyncedProjectOrderSnapshot(await invoke(deviceId, SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL, [request]));
      if (version.current !== token) return;
      if (!result.pinnedProjectKeys || result.ownerStamp?.dataOwnerId !== owner) throw new Error();
      setLoaded({ deviceId, generation: accountGeneration, epoch, snapshot: result });
    } catch {
      if (version.current === token) Alert.alert(t('session.screen.operationFailed'));
    }
  } : undefined;
  return { keys, isPinned, toggle };
}
