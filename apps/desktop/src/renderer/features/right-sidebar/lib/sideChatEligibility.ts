import { isSharedTaskPeer } from '@cindy/device-link';
import { getBotProfiles } from '@/features/bots/botStore';
import type { Session } from '@/lib/ccAgent.types';

export type SideChatUnavailableKey =
  | 'chat.sideChat.sharedTaskUnavailable'
  | 'chat.sideChat.mainTaskOnly'
  | 'chat.sideChat.archivedTask'
  | 'chat.sideChat.failed';

type SideChatSource = Partial<Pick<Session, 'source' | 'status' | 'companion' | 'deviceLinkDeviceId'>>;

function sideChatShapeUnavailableKey(
  session: SideChatSource | null | undefined,
  deviceId?: string | null,
): SideChatUnavailableKey | null {
  if (isSharedTaskPeer(deviceId ?? '') || isSharedTaskPeer(session?.deviceLinkDeviceId ?? '')) {
    return 'chat.sideChat.sharedTaskUnavailable';
  }
  if (!session) return 'chat.sideChat.failed';
  if (session.source === 'side-chat' || session.source === 'review'
    || (session.source === 'bot' && (session.companion?.role !== 'canonical' || session.companion.channel))) {
    return 'chat.sideChat.mainTaskOnly';
  }
  return null;
}

export function sideChatRestoreUnavailableKey(
  session: SideChatSource | null | undefined,
  deviceId?: string | null,
): SideChatUnavailableKey | null {
  const shapeKey = sideChatShapeUnavailableKey(session, deviceId);
  if (shapeKey) return shapeKey;
  if (session!.status === 'archived') return 'chat.sideChat.archivedTask';
  return session!.status === 'active' ? null : 'chat.sideChat.failed';
}

export function sideChatUnavailableKey(
  session: SideChatSource | null | undefined,
  deviceId?: string | null,
): SideChatUnavailableKey | null {
  const shapeKey = sideChatShapeUnavailableKey(session, deviceId);
  if (shapeKey) return shapeKey;
  if (session!.source === 'bot' && !deviceId && !session!.deviceLinkDeviceId) {
    const profile = getBotProfiles().find(bot => bot.id === session!.companion!.id);
    if (profile && (profile.status !== 'active' || Boolean(profile.hiddenAt))) {
      return 'chat.sideChat.mainTaskOnly';
    }
  }
  if (session!.status === 'archived') return 'chat.sideChat.archivedTask';
  return session!.status === 'active' ? null : 'chat.sideChat.failed';
}

export function canOpenSideChat(session: SideChatSource | null | undefined): boolean {
  return sideChatUnavailableKey(session) === null;
}
