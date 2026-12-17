import os from 'node:os';

import {
  createDesktopAccountPreferences,
  desktopAccountPreferenceChanges,
  requestDesktopChatAccount,
} from '../account-preferences/accountPreferences.desktop.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import type { PeerInbox } from './peerInboxCore.js';
import { createPeerInboxHolder, type PeerInboxHost } from './peerInboxHolderCore.js';
import { PEER_INBOX_LOCAL_STATE_FILE } from './peerInboxLocalStateCore.js';
import { bindPeerInboxTurnOutcome } from './peerInboxTurn.js';

const log = createLogger('peer-inbox');

export function createDesktopPeerInboxHolder(host: PeerInboxHost) {
  const holder = createPeerInboxHolder({
    host,
    request: requestDesktopChatAccount,
    preferences: createDesktopAccountPreferences('peer-inbox'),
    subscribePreferenceChanges: listener => desktopAccountPreferenceChanges.subscribe(listener),
    bindTurnOutcome: bindPeerInboxTurnOutcome,
    ownerKey: activeOwnerScopeKey,
    lifetime: () => isAppSessionBoundaryPending() ? null : getCurrentDbClientSnapshot()?.clientEpoch ?? null,
    localStateFile: () => ownerScopedUserDataPath(PEER_INBOX_LOCAL_STATE_FILE),
    deviceName: () => os.hostname().replace(/\.local$/i, ''),
    warn: message => log.warn(message),
  });
  const inbox = holder.inbox;
  readActiveInbox = inbox;
  return {
    inbox,
    noteChanged: holder.noteChanged,
    dispose: () => {
      holder.dispose();
      if (readActiveInbox === inbox) readActiveInbox = null;
    },
  };
}

let readActiveInbox: (() => PeerInbox) | null = null;

export function readDesktopPeerInbox(): PeerInbox | null {
  return readActiveInbox?.() ?? null;
}
