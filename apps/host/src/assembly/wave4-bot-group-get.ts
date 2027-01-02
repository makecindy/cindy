import { and, eq, gt, sql } from 'drizzle-orm';
import type { BotGroupGetOptions, BotGroupGetResult } from '@cindy/maker-shared/botGroupChat';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botGroupMessages, botGroups, botSessionLinks } from '../../../desktop/src/main/localDb/schema.js';
import { chatLocalHistory } from '../../../desktop/src/main/maker-ipc/chatLocalHistory.js';
import type { RoomAuthority } from '../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import { chatId } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { chatGroupFailure } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import type { createHostGroupEntry, HostGroupHistoryStore } from '../agent/group-entry.js';
import type { createBotGroupReadGrant } from '../agent/wave4/botGroupReadGrant.js';
import {
  createBotGroupGetCore, createBotGroupLiveState, type BotGroupDisplayHistory, type BotGroupLiveState,
} from '../agent/wave4/botGroupGetCore.js';

type GroupEntry = Pick<ReturnType<typeof createHostGroupEntry>, 'readGroupDetail' | 'isHiddenGroup' | 'hasChatWorkspace'>
  & Partial<Pick<ReturnType<typeof createHostGroupEntry>, 'upgradedRoom' | 'firstGroupPage' | 'watchDepartures' | 'useHistoryStore'>>;
type History = BotGroupDisplayHistory & { dispose(): void; saveRead?: ReturnType<typeof chatLocalHistory>['saveRead'] };
export type HostBotGroupRoomRead = <T>(room: string, options: BotGroupGetOptions, read: (check: () => void) => Promise<T>) => Promise<T>;
type ReadAuthority = Pick<RoomAuthority, 'assertReadable' | 'assertWritable'> & {
  retainWriter?(room?: string): () => boolean;
  room?: HostBotGroupRoomRead;
};

export interface HostBotGroupReadPorts {
  groupEntry(): GroupEntry | null | undefined;
  endpoint(): string | null | undefined;
  profileHeld(): boolean;
  profileHoldGeneration(): number;
  openHistory?(endpoint: string, current: () => boolean): History;
  chatHistoryStore?: HostGroupHistoryStore;
}

export function createHostBotGroupReads(ports: HostBotGroupReadPorts) {
  let history: { key: string; value: History; live: BotGroupLiveState } | undefined;
  let watched: { entry: GroupEntry; off(): void } | undefined;
  const watch = (entry: GroupEntry) => {
    if (watched?.entry === entry) return;
    watched?.off();
    watched = { entry, off: entry.watchDepartures?.(room => {
      const known = currentHistory();
      if (!known) return;
      known.live.settle(room, known.live.begin(room), { kind: 'departed' });
      if (!ports.profileHeld()) known.value.forget(room);
    }) ?? (() => undefined) };
  };
  const scopeKey = () => {
    const endpoint = ports.endpoint();
    return endpoint && !isAppSessionBoundaryPending() ? JSON.stringify([activeOwnerScopeKey(), endpoint]) : null;
  };
  function currentHistory() {
    const key = scopeKey();
    if (history && history.key !== key) {
      history.value.dispose();
      history = undefined;
    }
    const endpoint = ports.endpoint();
    if (!key || !endpoint) return null;
    history ??= { key, value: (ports.openHistory ?? chatLocalHistory)(endpoint, () => scopeKey() === key), live: createBotGroupLiveState() };
    return history;
  }

  return {
    async getGroup(room: unknown, options: unknown, authority: ReadAuthority): Promise<BotGroupGetResult> {
      const target = typeof room === 'string' ? room : undefined;
      const entry = ports.groupEntry();
      const db = getCurrentDbClientSnapshot();
      const scope = scopeKey();
      const hold = ports.profileHoldGeneration();
      const same = () => !ports.profileHeld() && ports.profileHoldGeneration() === hold && ports.groupEntry() === entry
        && getCurrentDbClientSnapshot() === db && scopeKey() === scope;
      const canWrite = () => {
        if (ports.profileHeld() || ports.profileHoldGeneration() !== hold) return false;
        try { authority.assertWritable(target); return true; } catch { return false; }
      };
      const access = {
        read() {
          authority.assertReadable(target);
          if (ports.groupEntry() !== entry || getCurrentDbClientSnapshot() !== db || scopeKey() !== scope)
            throw new Error('OWNER_CHANGED');
        },
        canWrite,
        retainWrite() {
          if (!canWrite() || !authority.retainWriter) return () => false;
          let writer: () => boolean;
          try { writer = authority.retainWriter(target); } catch { return () => false; }
          return () => same() && writer();
        },
      };
      access.read();
      if (!entry || !db || !scope) return { ok: false, errorCode: 'HOST_NOT_READY', message: 'HOST_NOT_READY' };
      watch(entry);
      if (ports.chatHistoryStore) entry.useHistoryStore?.(ports.chatHistoryStore, (id, current) => {
        const cached = history;
        if (!cached || cached.key !== scopeKey() || watched?.entry !== entry || entry.isHiddenGroup(id)) return;
        const known = cached.live.read(id);
        if (known.departed || (!known.group && known.stale)) return;
        const saved = known.group ?? cached.value.read(id, { repair: false });
        if (!saved?.historyRevision || !/^\d{1,30}$/.test(saved.readSequence ?? '0')) return;
        const page = entry.firstGroupPage?.(id, saved);
        if (!page?.readSequence || page.historyRevision !== saved.historyRevision || page.selfActorId !== saved.selfActorId
          || BigInt(page.readSequence) <= BigInt(saved.readSequence ?? '0')) return;
        const updated = { ...saved, readSequence: page.readSequence, serverUnread: page.serverUnread };
        cached.live.updatePage(id, updated);
        cached.value.saveRead?.(id, saved, updated, current);
      });
      return createBotGroupGetCore({
        async hasLocalGroup(id) {
          const drizzle = db.client.drizzle;
          const [row] = await drizzle.select({ id: botGroups.id }).from(botGroups).where(eq(botGroups.id, id)).limit(1);
          if (!row) return false;
          const prefix = `group:${id}:access:`;
          const [mirror] = await drizzle.select({ id: botSessionLinks.id }).from(botSessionLinks)
            .where(and(eq(botSessionLinks.role, 'group'), sql`substr(${botSessionLinks.routeKey}, 1, ${prefix.length}) = ${prefix}`)).limit(1);
          return !mirror && !entry.hasChatWorkspace(id);
        },
        async upgradedRoom(id, check) {
          if (!entry.upgradedRoom) return null;
          const drizzle = db.client.drizzle;
          const [row] = await drizzle.select({ id: botGroups.id }).from(botGroups).where(eq(botGroups.id, id)).limit(1);
          check();
          if (!row) return null;
          const receipt = await entry.upgradedRoom(id, check);
          if (!receipt) return null;
          const [unsent] = await drizzle.select({ id: botGroupMessages.id }).from(botGroupMessages)
            .where(and(eq(botGroupMessages.groupId, id), gt(botGroupMessages.sequence, receipt.sequence))).limit(1);
          check();
          return { roomId: receipt.roomId, complete: receipt.version === 2 && !unsent };
        },
        isHidden: id => entry.isHiddenGroup(id),
        readCloud(id, options, check, commit) {
          const store = ports.chatHistoryStore;
          const writer = store && canWrite() ? { store, canCommit: commit } : undefined;
          const read = (guard: () => void) => entry.readGroupDetail(id, options, guard, writer);
          return authority.room ? authority.room(id, options, current => read(() => { check(); current(); })) : read(check);
        },
        firstPage: entry.firstGroupPage ? (id, saved) => entry.firstGroupPage!(id, saved) : undefined,
        history: () => currentHistory()?.value ?? null,
        live: () => currentHistory()?.live ?? null,
      })(room, options, access);
    },
    dispose() {
      watched?.off();
      watched = undefined;
      history?.value.dispose();
      history = undefined;
    },
  };
}

function signedOutBoundary(room: unknown, options: unknown): BotGroupGetResult {
  if (!chatId.safeParse(room).success) return chatGroupFailure(new Error('INVALID_PARAMS'));
  return chatGroupFailure(new Error((options as { cacheOnly?: unknown } | null | undefined)?.cacheOnly === true
    ? 'CONVERSATION_NOT_FOUND' : 'AUTH_REQUIRED'));
}

function requestOf(payload: unknown): { room: unknown; options: unknown } {
  if (Array.isArray(payload)) return { room: payload[0], options: payload[1] };
  if (payload && typeof payload === 'object' && 'groupId' in payload) {
    const { groupId, options } = payload as { groupId: unknown; options?: unknown };
    return { room: groupId, options };
  }
  return { room: payload, options: undefined };
}

export function bindHostBotGroupGet(reads: Pick<ReturnType<typeof createHostBotGroupReads>, 'getGroup'>,
  capture: ReturnType<typeof createBotGroupReadGrant>, room?: HostBotGroupRoomRead) {
  return async (ctx: Parameters<typeof capture>[0], scope: Parameters<typeof capture>[1], payload: unknown): Promise<BotGroupGetResult> => {
    const request = requestOf(payload);
    const authority = capture(ctx, scope);
    if (authority.mode === 'local') return signedOutBoundary(request.room, request.options);
    return reads.getGroup(request.room, request.options, room ? { ...authority, room } : authority);
  };
}
