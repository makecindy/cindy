import { useEffect } from 'react';
import { useAppShellCover } from '@/contexts/AppShellCoverContext';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { startBotReadStateSync } from '@/features/bots/botReadState';
import { startBotGroupOutbox } from '@/features/bots/botGroupOutbox';
import { useBotUnreadSync } from '@/features/bots/useBotUnreadSync';
import { useRemoteGroupAssistantSessionSync } from '@/features/bots/remoteGroupAssistantSessions';
import { useRemoteBotSync } from '@/features/bots/useRemoteBots';
import { MenubarDeviceIconSync } from '@/features/remote-device/MenubarDeviceIconSync';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  getSecondaryWindowAssignment,
  isSecondaryWindow,
  useIsSecondaryWindowWaitingForAssignment,
} from '@/lib/secondaryWindow';
import { closeLiveView } from '@/lib/liveView';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { AppBadgeAttentionSync } from './AppBadgeAttentionSync';

function ReadyAppWindowSync() {
  const owner = getDataOwnerGeneration();
  useEffect(() => {
    if (!getSecondaryWindowAssignment()) makerChatStore.syncActiveTurnsFromMain();
  }, [owner]);
  useEffect(() => closeLiveView, [owner]);
  useEffect(() => startBotReadStateSync(), [owner]);
  useBotUnreadSync();
  useRemoteBotSync();
  useRemoteGroupAssistantSessionSync();
  useEffect(() => startBotGroupOutbox(), [owner]);
  if (isSecondaryWindow()) return null;
  return (
    <>
      <AppBadgeAttentionSync />
      <MenubarDeviceIconSync />
    </>
  );
}

export function AppWindowSync() {
  const { canEnterApp, dataOwnerId } = useAuth();
  const { localDbGateStatus } = useAppShellCover();
  const isWaitingForSpareAssignment = useIsSecondaryWindowWaitingForAssignment();
  if (
    !canEnterApp
    || !dataOwnerId
    || localDbGateStatus !== 'ready'
    || isSidebarWindow()
    || isWaitingForSpareAssignment
  ) {
    return null;
  }
  return <ReadyAppWindowSync />;
}
