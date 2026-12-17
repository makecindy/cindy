import { BrowserWindow } from 'electron';
import { getActiveDataOwnerPushStamp } from '../appSessionState.js';
import { createLogger } from '../logger';
import { isPrewarmedSecondaryWindow } from '../secondaryWindowRegistry.js';
import { sendToLiveWindow } from '../sendToLiveWindow.js';

const log = createLogger('device-link');

export function broadcast(channel: string, payload: unknown): void {
  const ownerStamp = getActiveDataOwnerPushStamp();
  for (const win of BrowserWindow.getAllWindows()) {
    if (isPrewarmedSecondaryWindow(win)) continue;
    try {
      if (ownerStamp === undefined) sendToLiveWindow(win, channel, payload);
      else sendToLiveWindow(win, channel, payload, ownerStamp);
    } catch (err) {
      log.warn(`broadcast '${channel}' failed (non-fatal)`, err);
    }
  }
}
