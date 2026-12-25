import os from 'node:os';

import {
  createDesktopAccountPreferences,
  desktopAccountPreferenceChanges,
  requestDesktopChatAccount,
} from '../account-preferences/accountPreferences.desktop.js';
import {
  activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending,
  onAppSessionInvalidated, onAppSessionStable, ownerScopedUserDataPath,
} from '../appSessionState.js';
import { getCurrentDbClientSnapshot, onCurrentDbClientInstalled } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import type { PeerInbox } from './peerInboxCore.js';
import { createPeerInboxHolder, type PeerInboxHost } from './peerInboxHolderCore.js';
import { PEER_INBOX_LOCAL_STATE_FILE } from './peerInboxLocalStateCore.js';
import { bindPeerInboxTurnOutcome } from './peerInboxTurn.js';

const log = createLogger('peer-inbox');

export function createDesktopPeerInboxHolder(host: PeerInboxHost) {
  const lifetime = () => {
    const session = getActiveAppSession();
    const db = getCurrentDbClientSnapshot();
    return !isAppSessionBoundaryPending() && session.mode === 'cloud'
      && db && db.userId === session.dataOwnerId ? db.clientEpoch : null;
  };
  const holder = createPeerInboxHolder({
    host,
    request: requestDesktopChatAccount,
    preferences: createDesktopAccountPreferences('peer-inbox'),
    subscribePreferenceChanges: listener => desktopAccountPreferenceChanges.subscribe(key => { if (lifetime() !== null) listener(key); }),
    bindTurnOutcome: sink => bindPeerInboxTurnOutcome((...outcome) => { if (lifetime() !== null) void sink(...outcome); }),
    ownerKey: activeOwnerScopeKey,
    lifetime,
    localStateFile: () => ownerScopedUserDataPath(PEER_INBOX_LOCAL_STATE_FILE),
    deviceName: () => os.hostname().replace(/\.local$/i, ''),
    warn: message => log.warn(message),
  });
  function inbox(): PeerInbox | null {
    if (lifetime() !== null) return holder.inbox();
    holder.release();
    return null;
  }
  const offInvalidated = onAppSessionInvalidated(() => {
    holder.release();
    host.broadcast();
  });
  const offStable = onAppSessionStable(inbox);
  const offInstalled = onCurrentDbClientInstalled(inbox);
  inbox();
  readActiveInbox = inbox;
  return {
    inbox,
    noteChanged: () => { inbox()?.noteChanged(); },
    dispose: () => {
      offInvalidated();
      offStable();
      offInstalled();
      holder.dispose();
      if (readActiveInbox === inbox) readActiveInbox = null;
    },
  };
}

let readActiveInbox: (() => PeerInbox | null) | null = null;

export function readDesktopPeerInbox(): PeerInbox | null {
  return readActiveInbox?.() ?? null;
}
