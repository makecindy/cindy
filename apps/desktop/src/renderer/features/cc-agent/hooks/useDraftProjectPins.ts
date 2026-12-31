import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { foldProjectOrderKey, pinnedProjectsFirst } from '@cindy/maker-shared/project-order-sync';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import { projectIdentityKey } from '../lib/projectGrouping';
import { pinnedProjectEntryId, projectKeyFromPinnedEntryId } from '../lib/pinnedSidebarOrder';
import { useRemoteHostProjectOrders } from './useRemoteHostProjectOrders';
import { toast } from '@/lib/toast';

const empty: string[] = [];
const projectKey = (path: string) => projectIdentityKey('local', path, null);

export function useDraftProjectPins(deviceId: string | undefined, projects: readonly FolderPickerOption[], generation: number) {
  const { t } = useTranslation();
  const [local, setLocal] = useState<{ generation: number; keys: string[] }>();
  const remote = useRemoteHostProjectOrders(deviceId ? [deviceId] : []);
  const snapshot = deviceId ? remote.orders.get(deviceId) : undefined;
  useEffect(() => {
    if (deviceId) return;
    const api = window.electronAPI.sidebarSettings;
    if (!api?.onPinnedOrderChanged || !api.loadSnapshot) return;
    const accept = (order: readonly string[], stamp: unknown) => {
      if (!isDataOwnerPushStampCurrent(stamp)) return;
      setLocal({ generation, keys: order.flatMap(id => projectKeyFromPinnedEntryId(id) ?? []) });
    };
    const unsubscribe = api.onPinnedOrderChanged(accept);
    const initial = api.loadSnapshot();
    accept(initial.pinnedOrder, initial);
    return unsubscribe;
  }, [deviceId, generation]);
  const pins = deviceId ? snapshot?.pinnedProjectKeys : local?.generation === generation ? local.keys : undefined;
  const sorted = useMemo(() => pinnedProjectsFirst(projects, pins ?? empty, project => projectKey(project.path)), [projects, pins]);
  const keys = useMemo(() => new Set(pins?.map(foldProjectOrderKey)), [pins]);
  const isPinned = (path: string) => keys.has(foldProjectOrderKey(projectKey(path)));
  const toggle = pins ? async (path: string) => {
    const key = projectKey(path);
    const pinned = !isPinned(path);
    try {
      if (deviceId) {
        const result = await remote.apply(deviceId, { projectPin: { projectKey: key, pinned } });
        if (result.kind !== 'ok') toast.error(t('ccAgent.sidebar.pinFailed'));
      } else {
        const api = window.electronAPI.sidebarSettings;
        const stamp = api.loadSnapshot();
        if (!isDataOwnerPushStampCurrent(stamp) || stamp.ownerGeneration !== generation) return;
        await api.mutatePinnedOrder({ kind: pinned ? 'promote' : 'remove', entryId: pinnedProjectEntryId(key) },
          { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration });
      }
    } catch {
      toast.error(t('ccAgent.sidebar.projectPinSaveFailed'));
    }
  } : undefined;
  return { sorted, isPinned, toggle };
}
