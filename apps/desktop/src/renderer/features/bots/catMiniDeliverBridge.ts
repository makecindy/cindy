import type { MiniDeliverRequest, MiniDeliverResult } from '../../../shared/catMini';
import { deliverMiniMessage, type DeliverSession } from './catMiniDeliver';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { isRemoteDeviceMarkedDisconnected } from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';

import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

type KnownSession = DeliverSession & { deviceLinkDeviceId?: string | null };

export function deliverFromDesktopCat(
  request: MiniDeliverRequest,
  known: readonly KnownSession[],
): Promise<MiniDeliverResult> {
  return deliverMiniMessage(request, {
    isOwnerCurrent(owner) {
      const current = getDataOwnerGeneration();
      return !!current.dataOwnerId && current.generation === owner;
    },
    routedDevice: getStickySessionDeviceId,
    isDeviceDisconnected: isRemoteDeviceMarkedDisconnected,
    async readSession(req) {
      const hit = known.find(
        (s) => s.id === req.sessionId && (s.deviceLinkDeviceId ?? null) === (req.deviceId ?? null),
      );
      if (hit) return hit;
      if (!req.deviceId) return null;
      return (await window.electronAPI.deviceLink.invoke(req.deviceId, 'local-db:sessions:get', [
        req.sessionId,
      ])) as DeliverSession | null;
    },
    send: (id, text, model, effort, permissionMode, workingDir, files) =>
      makerChatStore.sendMessage(id, text, model, effort, permissionMode, workingDir, files),
  });
}
