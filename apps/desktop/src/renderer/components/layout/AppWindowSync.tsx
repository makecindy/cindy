import { useEffect } from 'react';
import { useAppShellCover } from '@/contexts/AppShellCoverContext';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { startBotReadStateSync } from '@/features/bots/botReadState';
import { startBotGroupOutbox } from '@/features/bots/botGroupOutbox';
import { useBotUnreadSync } from '@/features/bots/useBotUnreadSync';
import { useRemoteBotSync } from '@/features/bots/useRemoteBots';
import { MenubarDeviceIconSync } from '@/features/remote-device/MenubarDeviceIconSync';
import {
  isSecondaryWindow,
  useIsSecondaryWindowWaitingForAssignment,
} from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { AppBadgeAttentionSync } from './AppBadgeAttentionSync';

/** Full-app state survives sibling routes; only the main window publishes system attention and menu bar device icons. */
function ReadyAppWindowSync() {
  const owner = getDataOwnerGeneration();
  // Register read bootstrap before list effects can discover new identities.
  useEffect(() => startBotReadStateSync(), [owner]);
  useBotUnreadSync();
  useRemoteBotSync();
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
