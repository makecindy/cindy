import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { decodeDiscordLaneUserId } from '@cindy/im';
import { desktopMakerLogger } from '../../maker-host/logger-adapter';
import { claimLegacyImPath, ownerScopedImUserDataPath } from '../ownerScopedStorage';
import { discordWorkingDirectoryLeaf, type DiscordAdapterPorts } from './adapterCore';
import { ui } from './uiText';

export const desktopDiscordAdapterPorts: DiscordAdapterPorts = {
  ensureWorkingDir(appId, userId) {
    const leaf = discordWorkingDirectoryLeaf(appId, userId);
    const dir = ownerScopedImUserDataPath('im-working-dir', leaf);
    if (!userId || !decodeDiscordLaneUserId(userId)) {
      claimLegacyImPath(path.join(app.getPath('userData'), 'im-working-dir', leaf), dir);
    }
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  },
  ui,
  log: desktopMakerLogger,
  supportsChannelTools: true,
};
