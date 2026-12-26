import type { BlueBubblesIM, DingTalkIM, DiscordIM, FeishuIM, IMStatus, TelegramIM, WecomIM } from '@cindy/im';

import {
  BOT_IM_DISCORD_ACCESS_VERSION,
  type BotImChannel,
  type BotImConnectionListPayload,
  type BotImConnectionRecord,
  type BotImConnectionRemoveResult,
  type BotImConnectionView,
  type BotImDiscordChannelsPayload,
} from '../../../shared/botImConnection';
import { throwIpcError } from '../../utils/ipcValidate';
import { companionConnectionRouteKeyPrefix } from './imBotBindingRoute';
import type { ImOrchestrator } from './orchestrator';

export type BotImTransportInstance =
  | { kind: 'imessage'; im: BlueBubblesIM; orchestrator: ImOrchestrator }
  | { kind: 'telegram'; im: TelegramIM; orchestrator: ImOrchestrator }
  | { kind: 'feishu'; im: FeishuIM; orchestrator: ImOrchestrator }
  | { kind: 'wecom'; im: WecomIM; orchestrator: ImOrchestrator }
  | { kind: 'dingtalk'; im: DingTalkIM; orchestrator: ImOrchestrator }
  | { kind: 'discord'; im: DiscordIM; orchestrator: ImOrchestrator };

export function connectionStatusOf(transport: BotImTransportInstance | undefined): IMStatus {
  return transport?.im.getStatus() ?? { kind: 'idle' };
}

export function routingIdentityOf(transport: BotImTransportInstance, status: IMStatus): string | null {
  if (status.kind !== 'connected') return null;
  if (transport.kind === 'discord') return transport.im.botContextId || null;
  return status.appId || null;
}

export function connectionIdentityOf(transport: BotImTransportInstance | undefined): BotImConnectionView['identity'] {
  if (!transport) return { username: null, ownerUserId: null };
  switch (transport.kind) {
    case 'telegram': {
      const state = transport.im.getConfigState();
      return { username: state.botUsername ?? null, ownerUserId: state.ownerUserId ?? null };
    }
    case 'feishu':
      return { username: null, ownerUserId: transport.im.getOwnerOpenId() };
    case 'imessage':
    case 'wecom':
    case 'dingtalk':
      return { username: null, ownerUserId: transport.im.getOwnerUserId() || null };
    case 'discord': {
      const status = transport.im.getStatus();
      return {
        username: status.kind === 'connected' ? status.appId || null : null,
        ownerUserId: transport.im.getOwnerUserId() || null,
      };
    }
  }
}

export function connectionViewOf(
  record: BotImConnectionRecord,
  transport: BotImTransportInstance | undefined,
): BotImConnectionView {
  return { ...record, status: connectionStatusOf(transport), identity: connectionIdentityOf(transport),
    ...(transport?.kind === 'imessage' ? { health: transport.im.health() } : {}) };
}

export function discordChannelsViewOf(
  id: string,
  record: BotImConnectionRecord | null,
  transport: BotImTransportInstance | undefined,
): BotImDiscordChannelsPayload {
  if (!record || record.channel !== 'discord') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const live = transport?.kind === 'discord' ? transport.im : null;
  return {
    connectionId: id,
    accessVersion: BOT_IM_DISCORD_ACCESS_VERSION,
    online: live?.getStatus().kind === 'connected',
    guilds: live ? live.listGuilds() : [],
    access: record.discordChannelAccess ?? { channels: [] },
  };
}

export interface ConnectionRemovalDeps {
  read(id: string): BotImConnectionRecord | null;
  assertWritable(channel: BotImChannel): void;
  live(id: string): { transport: BotImTransportInstance; release(): Promise<void> } | undefined;
  archiveLanes(routeKeyPrefix: string): Promise<string[]>;
  directDeliveryDirectory(id: string): string;
  clearDirectDeliveries(directory: string): void;
  purgeSecrets(record: BotImConnectionRecord): void;
  removeRecord(id: string): Promise<unknown>;
  broadcastChanged(): void;
  listPayload(): BotImConnectionListPayload;
  log: { info(message: string): void; warn(message: string): void };
  assertCurrent?(): void;
  assertCommittedOwner?(): void;
}

export async function removeConnection(deps: ConnectionRemovalDeps, id: string): Promise<BotImConnectionRemoveResult> {
  const record = deps.read(id);
  if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  deps.assertWritable(record.channel);
  const live = deps.live(id);
  const deliveryDirectory = record.channel === 'imessage' ? deps.directDeliveryDirectory(id) : undefined;
  const settle = deps.assertCommittedOwner ?? deps.assertCurrent;
  if (deps.assertCommittedOwner) {
    deps.assertCurrent?.();
    await deps.removeRecord(id);
  }
  let archivedSessionIds: string[] = [];
  try {
    deps.assertCommittedOwner?.();
    if (record.botContextId) {
      try {
        archivedSessionIds = await deps.archiveLanes(companionConnectionRouteKeyPrefix(record.channel, record.botContextId));
      } catch (err) {
        deps.log.warn(`bot im connection ${id}: archive lanes failed: ${String(err)}`);
      }
    }
    if (live) {
      const transport = live.transport;
      for (const sessionId of archivedSessionIds) {
        settle?.();
        try {
          await transport.orchestrator.turnRunner.disposeOneSession(sessionId);
        } catch (err) {
          deps.log.warn(`bot im connection ${id}: dispose lane ${sessionId} failed: ${String(err)}`);
        }
      }
      settle?.();
      try {
        await transport.orchestrator.disposeAllSessions();
      } catch (err) {
        deps.log.warn(`bot im connection ${id}: disposeAllSessions failed: ${String(err)}`);
      }
      settle?.();
      try {
        if (transport.kind === 'telegram' || transport.kind === 'discord') await transport.im.disconnect();
        else await transport.im.clearCredentials();
      } catch (err) {
        deps.log.warn(`bot im connection ${id}: disconnect failed: ${String(err)}`);
      }
    }
  } finally {
    if (live) await live.release();
  }
  settle?.();
  if (deliveryDirectory) deps.clearDirectDeliveries(deliveryDirectory);
  settle?.();
  deps.purgeSecrets(record);
  settle?.();
  if (!deps.assertCommittedOwner) await deps.removeRecord(id);
  deps.log.info(`bot im connection ${id} (${record.channel}) removed archivedLanes=${archivedSessionIds.length}`);
  deps.broadcastChanged();
  return { ...deps.listPayload(), archivedSessionIds };
}
