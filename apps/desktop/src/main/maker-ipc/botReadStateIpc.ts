import { BrowserWindow, ipcMain } from 'electron';

import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getSafeDataOwnerPushStamp } from '../device-link/broadcast-tap.js';
import { createLogger } from '../logger.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { broadcastBotGroupRemoteResourceChanged } from './botGroupRemoteResourceInvalidation.js';
import { broadcastBotRemoteResourceChanged, scheduleBotRemoteResourceChangedForTopics } from './botRemoteResourceInvalidation.js';
import {
  applyBotReadStateUpdate,
  loadBotReadState,
  loadAcknowledgedBotReadState,
  onBotReadStateChanged,
  type BotReadStateMap,
} from './botReadStateStore.js';

const log = createLogger('maker-ipc:bot-read-state');

export const BOT_READ_STATE_CHANGED_CHANNEL = 'local-db:bots:read-state:changed';

function isRequestOwnerCurrent(ownerId: unknown): boolean {
  if (isAppSessionBoundaryPending()) return false;
  const current = getActiveAppSession().dataOwnerId;
  return typeof ownerId === 'string' && !!current && ownerId === current;
}

function snapshot(): { ownerId: string | null; positions: BotReadStateMap; acknowledgedPositions: BotReadStateMap } {
  const ownerId = getActiveAppSession().dataOwnerId;
  if (!ownerId || isAppSessionBoundaryPending()) return { ownerId: null, positions: {}, acknowledgedPositions: {} };
  try {
    return { ownerId, positions: loadBotReadState(), acknowledgedPositions: loadAcknowledgedBotReadState() };
  } catch (error) {
    log.warn('bot read state load failed', { error: error instanceof Error ? error.name : typeof error });
    return { ownerId, positions: {}, acknowledgedPositions: {} };
  }
}

function broadcastSnapshot(): void {
  const payload = snapshot();
  const stamp = getSafeDataOwnerPushStamp();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      if (stamp === undefined) win.webContents.send(BOT_READ_STATE_CHANGED_CHANNEL, payload);
      else win.webContents.send(BOT_READ_STATE_CHANGED_CHANNEL, payload, stamp);
    } catch { }
  }
}

let registered = false;

export function registerBotReadStateIpc(): void {
  if (registered) return;
  registered = true;
  onBotReadStateChanged((changed) => {
    broadcastSnapshot();
    const changedBots = new Set<string>();
    for (const key of changed) {
      if (key.startsWith('thread:')) continue;
      if (key.startsWith('group:')) broadcastBotGroupRemoteResourceChanged(key.slice('group:'.length));
      else {
        changedBots.add(key);
        broadcastBotRemoteResourceChanged(key, { local: false, activity: { kind: 'read-position' } });
      }
    }
    scheduleBotRemoteResourceChangedForTopics(
      changed.filter(key => key.startsWith('thread:')).map(key => key.slice('thread:'.length)), changedBots);
  });

  ipcMain.handle('local-db:bots:read-state:get', (event) => {
    assertTrustedAppRendererEvent(event);
    return snapshot();
  });

  ipcMain.handle('local-db:bots:read-state:update', (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    if (!isRequestOwnerCurrent(body.ownerId)) return snapshot();
    applyBotReadStateUpdate(body);
    return snapshot();
  });
}
