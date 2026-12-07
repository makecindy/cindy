import type { DiscordFinalTextStorage } from '@cindy/im';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState';
import { ownerScopedImSecretRevision, ownerScopedImUserDataPath } from '../ownerScopedStorage';
import { personalDiscordFinalTextAuthorization } from './channelAccessStore';
import { createDiscordFinalTextStorage } from './finalTextStorageCore';
import { botDiscordFinalTextAuthorization } from '../shared/botImConnectionStore';

/** Each call captures one owner; awaited old operations cannot write into the next owner's folder. */
export function discordFinalTextStorage(connectionKey: string, personal: boolean): DiscordFinalTextStorage {
  const owner = activeOwnerScopeKey();
  return createDiscordFinalTextStorage({
    root: ownerScopedImUserDataPath('discord-final-text'),
    connectionKey,
    secretPrefix: personal ? '' : connectionKey,
    assertCurrent() {
      if (isAppSessionBoundaryPending() || owner !== activeOwnerScopeKey()) throw new Error('DISCORD_ACCOUNT_CHANGED');
    },
    secretRevision: ownerScopedImSecretRevision,
    authorizationStamp: lane => {
      if (personal) return personalDiscordFinalTextAuthorization(lane);
      const id = /^bot-im-([a-f0-9]{12})-$/.exec(connectionKey)?.[1];
      if (!id) throw new Error('DISCORD_CONNECTION_INVALID');
      return botDiscordFinalTextAuthorization(id, lane);
    },
  });
}
