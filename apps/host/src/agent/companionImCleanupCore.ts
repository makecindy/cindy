import fs from 'node:fs';
import path from 'node:path';
import { createSlackHookStore, OFFICIAL_COMPANION_PROVIDERS, type OfficialCompanionProvider } from '../../../desktop/src/main/hook-control/store.js';
import { removeConnection, type BotImTransportInstance, type ConnectionRemovalDeps } from '../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { SECRET_KEYS_BY_CHANNEL } from '../../../desktop/src/main/im/shared/botImConnectionRuntimeCore.js';
import { listBotImConnections, listBotImConnectionsForBot, readBotImConnection, removeBotImConnectionRecord, removeDelegatedIMessageGroups, secretKeyPrefixFor } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { clearPersonalChannelCompanion, listPersonalChannelsForCompanion, PERSONAL_CHANNELS, readPersonalChannelChoice, type PersonalChannel } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { disconnectPluginImBindings, readPluginImBindings } from '../../../desktop/src/main/im/shared/pluginImConnectionStoreCore.js';
import { readWechatChannelSettings, writeWechatCompanionBinding, type WechatChannelSettingsState } from '../../../desktop/src/main/im/wechat/channelSettings.js';
import { clearDirectDeliveries, directDeliveryDirectory } from '../../../desktop/src/main/im/imessage/directDelivery.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { withBotProfileLocks } from '../../../desktop/src/main/maker-ipc/botProfileLock.js';
import type { BotImConnectionRecord } from '../../../desktop/src/shared/botImConnection.js';
import { resolveHostOfficialAccount } from '../official-account-identity.js';
import { OFFICIAL_SETTINGS_FILE } from '../official-settings-file.js';
import { serializeTeammateChange } from './im-teammate-sources.js';

export const IM_DISCONNECT_TIMEOUT_MS = 5_000;
export type CompanionDeletionConfirmation = 'confirmed_deleted' | 'active_or_unknown';
export interface HostLiveTeammateCleanup {
  live(id: string): BotImTransportInstance | undefined;
  release(id: string, transport: BotImTransportInstance, bestEffort?: boolean): Promise<void>;
  broadcast(): void;
  removeWechatCompanionBinding?(update: () => void, isCurrent: () => boolean): Promise<void>;
  switchPersonalReplyTarget?(channel: Exclude<PersonalChannel, 'wechat'>, commit: () => void, options?: { allowWhileBusy?: boolean }): Promise<unknown>;
}
export interface CompanionImCleanupPorts {
  profileDir: string;
  ownerId(): string;
  ownerRoot(): string;
  credentials: { isAvailable?(): boolean; encrypt(value: string): string; decrypt(encoded: string): string };
  archiveLanes(routeKeyPrefix: string, assertCurrent: () => void): Promise<string[]>;
  liveTeammate?(): HostLiveTeammateCleanup | null;
  onWechatSettingsChanged?(settings: WechatChannelSettingsState): void;
  onPersonalChannelCleared?(channel: Exclude<PersonalChannel, 'wechat'>, assertCurrent: () => void): Promise<void> | void;
  captureOfficialAssignments?(): { detach(botId: string, check: () => void, undoCheck: () => void): Promise<unknown> } | null;
  hasOfficialAssignment?(botId: string): boolean;
  notifyPluginBindingsChanged?(pluginIds: readonly string[]): void;
  purgeSecrets?(record: BotImConnectionRecord, assertCurrent: () => void): void;
  disconnectTimeoutMs?: number;
  log: { info?(message: string): void; warn(message: string, detail?: Record<string, unknown>): void };
}

export function withBoundedTimeout<T>(task: () => Promise<T>, timeoutMs: number): Promise<T> {
  const op = Promise.resolve().then(task);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return op;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([op, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('IM_DISCONNECT_TIMEOUT')), timeoutMs); })])
    .finally(() => { if (timer) clearTimeout(timer); void op.catch(() => undefined); });
}

export function purgeBotImSecretsStrict(
  secrets: { isAvailable?(): boolean; removeConfirmed?(name: string): boolean },
  record: Pick<BotImConnectionRecord, 'id' | 'channel'>,
  assertCurrent: () => void,
): void {
  assertCurrent();
  if (secrets.isAvailable && !secrets.isAvailable()) throw new Error('IM_SECRET_STORE_UNAVAILABLE');
  const prefix = secretKeyPrefixFor(record.id);
  for (const key of SECRET_KEYS_BY_CHANNEL[record.channel]) {
    assertCurrent();
    if (!secrets.removeConfirmed?.(`${prefix}${key}`)) throw new Error('IM_SECRET_PURGE_FAILED');
  }
}

function wrapDisconnectTimeout(transport: BotImTransportInstance, timeoutMs: number, assertCurrent: () => void, onInvoke: () => void): BotImTransportInstance {
  const im = new Proxy(transport.im, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (prop !== 'disconnect' && prop !== 'clearCredentials') return value.bind(target);
      return (...args: unknown[]) => {
        onInvoke();
        return withBoundedTimeout(() => Promise.resolve(value.apply(target, args.length ? args : [assertCurrent])), timeoutMs);
      };
    },
  });
  const wrapRunner = (runner: BotImTransportInstance['orchestrator']['turnRunner']) => new Proxy(runner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (prop !== 'disposeOneSession') return value.bind(target);
      return (...args: unknown[]) => withBoundedTimeout(() => Promise.resolve(value.apply(target, args)), timeoutMs);
    },
  });
  const orchestrator = transport.orchestrator ? new Proxy(transport.orchestrator, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === 'turnRunner' && value && typeof value === 'object') return wrapRunner(value as BotImTransportInstance['orchestrator']['turnRunner']);
      if (typeof value !== 'function') return value;
      if (prop !== 'disposeAllSessions') return value.bind(target);
      return (...args: unknown[]) => withBoundedTimeout(() => Promise.resolve(value.apply(target, args)), timeoutMs);
    },
  }) : transport.orchestrator;
  return { ...transport, im, orchestrator } as BotImTransportInstance;
}
const isCurrentValid = (assertCurrent: () => void) => { try { assertCurrent(); return true; } catch { return false; } };
export function createCompanionImCleanup(ports: CompanionImCleanupPorts) {
  const timeoutMs = ports.disconnectTimeoutMs ?? IM_DISCONNECT_TIMEOUT_MS;
  const broadcastSafe = () => { try { ports.liveTeammate?.()?.broadcast(); } catch (error) { ports.log.warn('Companion IM broadcast skipped', { error: String(error) }); } };
  const tryBounded = async (run: () => Promise<unknown>, assertCurrent: () => void, message: string, detail?: Record<string, unknown>) => {
    try { await withBoundedTimeout(run, timeoutMs); }
    catch (error) { assertCurrent(); ports.log.warn(message, { ...detail, error: String(error) }); }
  };
  const purgeRecordSecrets = (record: BotImConnectionRecord, assertCurrent: () => void) => {
    if (ports.purgeSecrets) { ports.purgeSecrets(record, assertCurrent); return; }
    const ownerId = ports.ownerId();
    if (!ownerId) throw new Error('OWNER_CHANGED');
    const store = createOwnerScopedImSecretStore({
      userDataDir: () => ports.profileDir, ownerStorageKey: () => { assertCurrent(); return dataOwnerStorageKey(ownerId); },
      isAvailable: () => { assertCurrent(); return ports.credentials.isAvailable?.() ?? true; }, readOnlyRecovery: true,
      encrypt: value => { assertCurrent(); return ports.credentials.encrypt(value); },
      decrypt: value => { assertCurrent(); return ports.credentials.decrypt(value); },
    });
    purgeBotImSecretsStrict(store.secrets, record, assertCurrent);
  };

  function removeBotImConnection(id: string, assertCurrent: () => void): Promise<void> {
    return serializeTeammateChange(async () => {
      assertCurrent();
      if (!readBotImConnection(id)) return;
      let disconnecting = false;
      const deps: ConnectionRemovalDeps = {
        read: readBotImConnection, assertCurrent, assertWritable: () => assertCurrent(),
        live(targetId) {
          const live = ports.liveTeammate?.(), transport = live?.live(targetId);
          return live && transport ? {
            transport: wrapDisconnectTimeout(transport, timeoutMs, assertCurrent, () => { disconnecting = true; }),
            async release() {
              if (!disconnecting && !isCurrentValid(assertCurrent)) return;
              await tryBounded(() => live.release(targetId, transport, true), assertCurrent, 'Companion IM transport release deferred', { id: targetId });
            },
          } : undefined;
        },
        archiveLanes: prefix => ports.archiveLanes(prefix, assertCurrent), directDeliveryDirectory, clearDirectDeliveries,
        purgeSecrets: record => purgeRecordSecrets(record, assertCurrent),
        removeRecord: targetId => removeBotImConnectionRecord(targetId, assertCurrent),
        broadcastChanged: broadcastSafe, listPayload: () => ({ connections: [] }),
        log: { info: message => ports.log.info?.(message), warn: message => ports.log.warn(message) },
      };
      await removeConnection(deps, id);
    });
  }

  async function cleanupForBot(botId: string, assertCurrent: () => void): Promise<void> {
    assertCurrent();
    for (const record of listBotImConnectionsForBot(botId)) { assertCurrent(); await removeBotImConnection(record.id, assertCurrent); }
    if (await serializeTeammateChange(() => { assertCurrent(); return removeDelegatedIMessageGroups(botId, assertCurrent); })) broadcastSafe();
    assertCurrent();
    const root = ports.ownerRoot();
    if (readWechatChannelSettings(root, 'write').companionBotId === botId) {
      const commitWechat = () => {
        assertCurrent();
        if (readWechatChannelSettings(root, 'write').companionBotId !== botId) return;
        const next = writeWechatCompanionBinding(null, root, assertCurrent);
        try { ports.onWechatSettingsChanged?.(next); } catch {}
      };
      const removeLiveWechat = ports.liveTeammate?.()?.removeWechatCompanionBinding;
      if (removeLiveWechat) await tryBounded(() => removeLiveWechat(commitWechat, () => readWechatChannelSettings(root).companionBotId === botId), assertCurrent, 'Live WeChat companion unbind fell back to direct clear');
      if (readWechatChannelSettings(root, 'write').companionBotId === botId) commitWechat();
    }
    assertCurrent();
    for (const channel of listPersonalChannelsForCompanion(botId, root)) {
      let cleared = false;
      const clear = () => { assertCurrent(); cleared = clearPersonalChannelCompanion(channel, botId, root, assertCurrent) || cleared; };
      const switcher = ports.liveTeammate?.()?.switchPersonalReplyTarget;
      if (switcher) await tryBounded(() => switcher(channel, clear, { allowWhileBusy: true }), assertCurrent, 'Live personal channel companion unbind fell back to direct clear', { channel });
      if (!cleared) clear();
      if (cleared && ports.onPersonalChannelCleared) { try { await ports.onPersonalChannelCleared(channel, assertCurrent); } catch {} }
    }
    assertCurrent();
    const assignments = ports.captureOfficialAssignments?.() ?? null;
    if (assignments) await assignments.detach(botId, assertCurrent, assertCurrent);
    else if (ports.hasOfficialAssignment?.(botId)) throw new Error('OFFICIAL_IM_CLEANUP_UNAVAILABLE');
    assertCurrent();
    if (readPluginImBindings().some(entry => entry.active && entry.botId === botId)) {
      const affected = await disconnectPluginImBindings(entry => entry.botId === botId, assertCurrent);
      assertCurrent();
      if (affected.length) { try { ports.notifyPluginBindingsChanged?.(affected); } catch {} }
    }
  }

  async function sweepConfirmedDeleted(
    confirmDeleted: (botId: string, assertCurrent: () => void) => Promise<CompanionDeletionConfirmation>,
    assertCurrent: () => void,
  ): Promise<ReadonlySet<string>> {
    assertCurrent();
    const byBot = new Map<string, BotImConnectionRecord[]>();
    const addCandidate = (botId: string | null | undefined) => { if (botId && !byBot.has(botId)) byBot.set(botId, []); };
    for (const record of listBotImConnections()) {
      (byBot.get(record.botId) ?? byBot.set(record.botId, []).get(record.botId)!).push(record);
      for (const route of Object.values(record.iMessageGroupRoutes ?? {})) addCandidate(route.botId);
    }
    const root = ports.ownerRoot();
    try { addCandidate(readWechatChannelSettings(root).companionBotId); } catch {}
    for (const channel of PERSONAL_CHANNELS) {
      if (channel === 'wechat') continue;
      try { addCandidate(readPersonalChannelChoice(channel, root).companionBotId); } catch {}
    }
    try { for (const entry of readPluginImBindings()) if (entry.active) addCandidate(entry.botId); } catch {}
    for (const botId of readOfficialCompanionBotIdsOnDisk(root, ports.ownerId()) ?? []) addCandidate(botId);
    const skippedIds = new Set<string>();
    for (const [botId, botRecords] of byBot) {
      await withBotProfileLocks([botId], async () => {
        assertCurrent();
        if (await confirmDeleted(botId, assertCurrent) !== 'confirmed_deleted') return;
        assertCurrent();
        for (const record of botRecords) skippedIds.add(record.id);
        try { await cleanupForBot(botId, assertCurrent); }
        catch (error) { if (!isCurrentValid(assertCurrent)) throw error; ports.log.warn('Confirmed deleted companion IM startup cleanup deferred', { botId, error: String(error) }); }
      });
    }
    return skippedIds;
  }

  function assertCleanable(botId: string): void {
    if (listBotImConnectionsForBot(botId).length && ports.credentials.isAvailable?.() === false) throw new Error('IM_SECRET_STORE_UNAVAILABLE');
    if (ports.hasOfficialAssignment?.(botId) && !ports.captureOfficialAssignments?.()) throw new Error('OFFICIAL_IM_CLEANUP_UNAVAILABLE');
  }

  return { removeBotImConnection, assertCleanable, cleanupForBot, sweepConfirmedDeleted };
}
export async function confirmCompanionDeleted(
  botId: string,
  sources: { readProfileStatus(botId: string): Promise<string | null>; isCloudConfirmedDeleted?(botId: string): Promise<boolean> },
  assertCurrent: () => void,
): Promise<CompanionDeletionConfirmation> {
  assertCurrent();
  let status: string | null = null;
  try { status = await sources.readProfileStatus(botId); } catch { assertCurrent(); return 'active_or_unknown'; }
  assertCurrent();
  if (status === 'archived' || status === 'deleting') return 'confirmed_deleted';
  if (!sources.isCloudConfirmedDeleted) return 'active_or_unknown';
  let cloudDeleted = false;
  try { cloudDeleted = await sources.isCloudConfirmedDeleted(botId); } catch { assertCurrent(); return 'active_or_unknown'; }
  assertCurrent();
  return cloudDeleted ? 'confirmed_deleted' : 'active_or_unknown';
}
export function hasResidualCompanionIm(botId: string, ownerRoot: string, hasOfficialAssignment?: (botId: string) => boolean): boolean {
  if (listBotImConnectionsForBot(botId).length > 0 || readWechatChannelSettings(ownerRoot).companionBotId === botId
    || listPersonalChannelsForCompanion(botId, ownerRoot).length > 0
    || listBotImConnections().some(row => Object.values(row.iMessageGroupRoutes ?? {}).some(route => route.botId === botId))) return true;
  try { if (readPluginImBindings().some(entry => entry.active && entry.botId === botId)) return true; } catch { return true; }
  return hasOfficialAssignment?.(botId) === true;
}
export const hasOfficialCompanionAssignmentInState = (
  companionBotIds: Partial<Record<OfficialCompanionProvider, string | null>> | undefined, botId: string,
) => Boolean(companionBotIds && OFFICIAL_COMPANION_PROVIDERS.some(provider => companionBotIds[provider] === botId));
function readOfficialCompanionBotIdsOnDisk(ownerRoot: string, ownerId: string): string[] | null {
  const filePath = path.join(ownerRoot, OFFICIAL_SETTINGS_FILE);
  if (!fs.existsSync(filePath) || !ownerId) return [];
  try {
    const account = resolveHostOfficialAccount(ownerId, true);
    if (!account) return null;
    const store = createSlackHookStore({ filePath, defaultUrl: () => '', log: { info() {}, warn() {} } });
    const ids = (store.readInbox(account.accountFingerprint) ??
      store.readInbox(account.previousAccountFingerprint!))?.companionBotIds ?? {};
    return OFFICIAL_COMPANION_PROVIDERS.flatMap(provider => typeof ids[provider] === 'string' && ids[provider] ? [ids[provider]!] : []);
  } catch { return null; }
}
export function hasOfficialCompanionAssignmentOnDisk(ownerRoot: string, ownerId: string, botId: string): boolean {
  const ids = readOfficialCompanionBotIdsOnDisk(ownerRoot, ownerId);
  return ids === null || ids.includes(botId);
}
