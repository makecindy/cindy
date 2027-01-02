import { inArray } from 'drizzle-orm';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';
import { remoteResourceRegistry } from '../device-link/remoteResourceRegistry.js';
import { getDbClient } from '../localDb/client/current.js';
import { isBotVisibleRemotely } from '../localDb/ipc/botRemoteVisibility.js';
import { botProfiles } from '../localDb/schema.js';
import { markBotReadPositions, readBotReadPosition } from './botReadStateStore.js';
import type { BotGroupSummary } from '../../shared/botGroupChat.js';
import type { BotGroupChatService } from './botGroupChatService.js';
import { botGroupRemoteItem as projectItem, createBotGroupRemoteResourceProvider as createProvider } from './botGroupRemoteResourceCore.js';

export { botGroupRemoteChatData, botGroupRemotePreview } from './botGroupRemoteResourceCore.js';

async function remoteVisibility(botIds: readonly string[]): Promise<Map<string, boolean>> {
  if (botIds.length === 0) return new Map();
  const rows = await getDbClient().drizzle
    .select({ id: botProfiles.id, hiddenAt: botProfiles.hiddenAt, status: botProfiles.status })
    .from(botProfiles).where(inArray(botProfiles.id, [...new Set(botIds)]));
  return new Map(rows.map(row => [row.id, isBotVisibleRemotely(row)]));
}

function readPosition(groupId: string): number {
  try { return readBotReadPosition(`group:${groupId}`) ?? 0; } catch { return 0; }
}

export function botGroupRemoteItem(group: BotGroupSummary) {
  return projectItem(group, readPosition);
}

export async function botGroupMembersVisibleRemotely(memberBotIds: readonly string[]): Promise<boolean> {
  const visibility = await remoteVisibility(memberBotIds);
  return memberBotIds.every(botId => visibility.get(botId) === true);
}

let registered = false;
let activeService: (() => BotGroupChatService | null) | null = null;
export async function readBotGroupProjectDir(groupId: string): Promise<string | null> {
  const detail = await activeService?.()?.getGroup(groupId).catch(() => null);
  return detail && detail.ok ? detail.group.projectDir ?? null : null;
}

export function registerBotGroupRemoteResourceProvider(service: () => BotGroupChatService | null): void {
  activeService = service;
  if (registered) return;
  registered = true;
  remoteResourceRegistry.register(createProvider(service, {
    captureScope: () => {
      const scope = captureDataOwnerBroadcastScope();
      return () => isDataOwnerBroadcastScopeCurrent(scope);
    },
    remoteVisibility,
    readPosition,
    markRead: (groupId, at) => markBotReadPositions({ [`group:${groupId}`]: at }),
    topicLockManagement: true,
    topicRenameManagement: true,
  }));
}
