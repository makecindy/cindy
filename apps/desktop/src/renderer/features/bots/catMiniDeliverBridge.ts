import type { MiniDeliverRequest, MiniDeliverResult } from '../../../shared/catMini';
import { deliverMiniMessage, type DeliverSession } from './catMiniDeliver';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import {
  isRemoteDeviceMarkedDisconnected,
  remoteProjectsStore,
} from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { cloudRemoteBots } from './companionCloudPresentation';
import { getCompanionCloudSnapshot } from './companionCloudStore';
import { readRemoteBots } from './useRemoteBots';
import { resolveRemoteCompanion } from './resolveRemoteCompanion';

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
      const { sessionId, deviceId } = req;
      if (!deviceId) {
        if (!req.local) return null;
        const session = await window.electronAPI.localDb.sessions.get(sessionId);
        return session?.source === 'bot' && session.status === 'active' && !session.remoteHostId
          ? session
          : null;
      }
      const owner = getDataOwnerGeneration();
      const selected = () =>
        cloudRemoteBots(getCompanionCloudSnapshot(), readRemoteBots()).find(
          (bot) => bot.deviceId === deviceId && bot.sessionId === sessionId && bot.online,
        );
      const bot = selected();
      if (!bot || known.some((row) => row.id === sessionId && !row.deviceLinkDeviceId)) return null;
      const current = () => {
        const route = getStickySessionDeviceId(sessionId);
        return (
          isDataOwnerGenerationCurrent(owner) &&
          !isRemoteDeviceMarkedDisconnected(deviceId) &&
          !remoteProjectsStore.hasLocalCompanionSessionOrigin(sessionId) &&
          (!route || route === deviceId) &&
          selected()?.id === bot.id
        );
      };
      const resolved = await resolveRemoteCompanion(deviceId, bot);
      if (resolved?.sessionId !== sessionId || !current()) return null;
      const read = remoteProjectsStore.captureSessionRead(deviceId, sessionId);
      const session = (await window.electronAPI.deviceLink.invoke(
        deviceId,
        'local-db:sessions:get',
        [sessionId],
      )) as Session | null;
      if (
        !current() ||
        !read() ||
        !session ||
        session.id !== sessionId ||
        session.source !== 'bot' ||
        session.status !== 'active' ||
        !session.workingDir
      )
        return null;
      const detail = read.mergeActivity(session);
      remoteProjectsStore.markCompanionSessionOrigin(deviceId, sessionId);
      remoteProjectsStore.mergeDeviceSessions(deviceId, bot.deviceName, [detail]);
      return detail;
    },
    send: (id, text, model, effort, permissionMode, workingDir, files) =>
      makerChatStore.sendMessage(id, text, model, effort, permissionMode, workingDir, files),
  });
}
