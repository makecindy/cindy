import { desktopMakerLogger } from '../../maker-host/logger-adapter.js';
import { ownerScopedImUserDataPath } from '../ownerScopedStorage.js';
import { createPersonalDiscordChannelAccess } from './channelAccessCore.js';

export const {
  channelAccess: discordChannelAccessStore,
  authorizationStamp: personalDiscordFinalTextAuthorization,
} = createPersonalDiscordChannelAccess(
  () => ownerScopedImUserDataPath('discord-channel-access.json'),
  desktopMakerLogger.child('discord-channel-access-store'),
);
