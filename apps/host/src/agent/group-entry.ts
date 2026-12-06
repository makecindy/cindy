/** Host ports for the shared Chat Server group model and execution core. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { ZodError } from 'zod';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { getDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { isBotVisibleRemotely } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { createBotGroupRemoteResourceProvider, type BotGroupRemoteService } from '../../../desktop/src/main/maker-ipc/botGroupRemoteResourceCore.js';
import {
  attachmentPlaceholder, chatAttachmentName, chatGroupCapabilities, chatId, createChatGroupManagement, createChatGroupProjection, createChatIdentityCache,
  groupActionInput, groupAssistantId, groupCreateInput, groupMembersInput, groupUpdateInput, isGroupRoom, projectThreadShare,
  readChatActors, readChatMe, readChatMessages, readChatRooms, readChatSnapshot, type ChatRequest, type Message, type Room,
} from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { isShareableThreadReply } from '../../../desktop/src/main/maker-ipc/chatServerThreads.js';
import { createChatGroupQuote } from '../../../desktop/src/main/maker-ipc/chatGroupQuote.js';
import { createChatServerAgentTools } from '../../../desktop/src/main/maker-ipc/chatServerAgentTools.js';
import { CHAT_AUTH_RETRY_MS, ChatResponseError, chatErrorDiagnostic, chatGroupFailure, retryableResponse } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { chatWorkBackoffMs } from '../../../desktop/src/main/maker-ipc/chatWorkPolling.js';
import type { BotGroupLaneTerminal } from '../../../desktop/src/main/maker-ipc/botGroupChatService.js';
import type { Execution } from '../../../desktop/src/main/maker-ipc/chatExecutionCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { botGroupStopRunEpoch, readBotGroupThreadShareCard, type BotGroupDetail } from '@cindy/maker-shared/botGroupChat';
import { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import { settleBounded } from '../../../desktop/src/main/maker-ipc/chatTaskAttachments.js';
import type WebSocket from 'ws';
import { createHostGroupChanges } from './group-changes.js';
import { createHostGroupExecutionEntry, supportsHostGroupExecution, type HostGroupExecutionBindings, type HostGroupExecutionScope } from './group-execution-entry.js';

const LIST_TTL_MS = 15_000;
const MAX_LIST_PAGES = 10;
const MAX_GROUPS = 200;
const MAX_MESSAGES = 100;
const SUMMARY_CONCURRENCY = 8;
const MAX_SHARE_SOURCE_READS = 8;
const MAX_SHARE_SOURCE_CONCURRENCY = 4;

interface GroupRead<T> {
  current(): boolean;
  started: number;
  promise: Promise<T>;
}

export interface HostGroupEntryPorts {
  request<T>(route: string, signal: AbortSignal, method?: string, body?: unknown, actorId?: string, beforeHop?: () => void): Promise<T>;
  captureAccess(peer: string, write: boolean): () => void;
  hasViewer?(groupId?: string): boolean;
  profileHoldGeneration(): number;
  profileHeld(): boolean;
  untitledAttachment?(): string;
  changed?(groupId: string): void;
  endpoint?(): string | null | undefined;
  token?(): string | null;
  openSocket?(url: URL): Promise<WebSocket>;
  subscribeAuth?(listener: () => void): () => void;
  execution?: {
    deviceId(): string | null;
    companionCanClaim?(botId: string): boolean;
    bind(scope: HostGroupExecutionScope): HostGroupExecutionBindings;
    log(error: ReturnType<typeof chatErrorDiagnostic>): void;
  };
  now?(): number;
}

export function createHostGroupEntry(ports: HostGroupEntryPorts) {
  const now = ports.now ?? Date.now;
  let disposed = false;
  let authGeneration = 0;
  let execution: ReturnType<typeof createHostGroupExecutionEntry> | undefined;
  let activeIdentity: Identity | undefined;
  let starting: Promise<void> | undefined;
  let ownershipDirty = false;
  let executionScope: (() => boolean) | undefined;
  let executionGeneration = 0;
  let unavailableUntil = 0;
  let startupFailures = 0;
  let startupRetry: ReturnType<typeof setTimeout> | undefined;
  const seenUnmatchedActiveBots = new Set<string>();
  const writeAuthority = new AsyncLocalStorage<() => void>();
  const identityCache = createChatIdentityCache<Awaited<ReturnType<typeof readIdentity>>>(now);
  let listRead: GroupRead<BotGroupDetail[]> | undefined;
  let roomsRead: GroupRead<Room[]> | undefined;
  const summaryReads = new Map<string, GroupRead<BotGroupDetail>>();
  const clearGroupReads = (id = '') => {
    listRead = undefined;
    if (id) summaryReads.delete(id);
    else { roomsRead = undefined; summaryReads.clear(); }
  };
  const emitChanged = (id: string) => {
    clearGroupReads(id);
    ports.changed?.(id);
  };
  const changes = ports.endpoint && ports.token && ports.openSocket ? createHostGroupChanges({
    endpoint: ports.endpoint, token: ports.token, openSocket: ports.openSocket, hasViewer: ports.hasViewer,
    current: () => !disposed && !isAppSessionBoundaryPending(), changed: emitChanged,
    identityDenied: () => { stopExecution(); identityCache.invalidate(); emitChanged(''); },
  }) : null;
  let latestIdentity: Identity | undefined;
  let personalList = createConversationListState();
  let personalListSyncedAt = -Infinity;
  const invalidate = (refreshViews = false) => {
    authGeneration++;
    seenUnmatchedActiveBots.clear();
    identityCache.invalidate();
    latestIdentity = undefined;
    personalList = createConversationListState();
    personalListSyncedAt = -Infinity;
    clearGroupReads();
    changes?.ownerChanged(refreshViews);
  };
  const offInvalidated = onAppSessionInvalidated(() => { stopExecution(); invalidate(); });
  const offAuth = ports.subscribeAuth?.(() => {
    if (execution?.current()) {
      identityCache.invalidate();
      clearGroupReads();
      changes?.tokenChanged();
    } else {
      stopExecution();
      invalidate(true);
    }
    unavailableUntil = 0;
    refreshExecution();
  });
  const captureScope = () => {
    const owner = activeOwnerScopeKey();
    const db = getCurrentDbClientSnapshot();
    const generation = ports.profileHoldGeneration();
    const auth = authGeneration;
    return () => !disposed && !isAppSessionBoundaryPending() && owner === activeOwnerScopeKey()
      && db === getCurrentDbClientSnapshot() && generation === ports.profileHoldGeneration() && auth === authGeneration;
  };
  const request = async <T>(route: string, method = 'GET', body?: unknown, actorId?: string): Promise<T> => {
    const current = captureScope();
    const assertWrite = writeAuthority.getStore();
    if (method !== 'GET' && !assertWrite) throwIpcError('PERMISSION_DENIED', 'Group write requires controller authorization');
    const assertCurrent = () => {
      if (!current()) throw new Error('OWNER_CHANGED');
      assertWrite?.();
    };
    assertCurrent();
    const result = await ports.request<T>(route, new AbortController().signal, method, body, actorId, assertCurrent);
    assertCurrent();
    return result;
  };

  function readLocalProfilesSync(botIds?: string[]) {
    const query = getDbClient().drizzle.select({ id: botProfiles.id, avatar: botProfiles.avatar,
      avatarColor: botProfiles.avatarColor, status: botProfiles.status, displayName: botProfiles.displayName,
      description: botProfiles.description }).from(botProfiles);
    if (!botIds) return query.all();
    return botIds.length ? query.where(inArray(botProfiles.id, [...new Set(botIds)])).all() : [];
  }
  async function readLocalProfiles(botIds: string[]) {
    return readLocalProfilesSync(botIds);
  }
  function identityRetryAt(error: unknown, time: number): number {
    if (!(error instanceof ChatResponseError)) return 0;
    const cooldown = [401, 429].includes(error.status) ? time + CHAT_AUTH_RETRY_MS : 0;
    return Math.max(error.retryAt ?? 0, cooldown);
  }
  async function readIdentity() {
    // A failed half of the identity read cannot release the retry while its sibling is still in flight.
    const [meRead, actorsRead] = await Promise.allSettled([readChatMe(request), readChatActors(request)]);
    if (meRead.status === 'rejected') {
      const time = now();
      if (actorsRead.status === 'rejected' && identityRetryAt(actorsRead.reason, time) > identityRetryAt(meRead.reason, time))
        throw actorsRead.reason;
      throw meRead.reason;
    }
    if (actorsRead.status === 'rejected') throw actorsRead.reason;
    const me = meRead.value, actors = actorsRead.value;
    const self = chatId.parse(me?.actor?.id);
    if (!Array.isArray(actors)) throw new Error('INVALID_CHAT_RESPONSE');
    const directory = new Map(actors.filter(actor => actor && chatId.safeParse(actor.id).success).map(actor => [actor.id, actor]));
    const selfDeviceId = me.deviceId ?? null;
    const assistant = groupAssistantId(me);
    const capabilities = {
      ...chatGroupCapabilities(me),
      supportsListRemoval: false, supportsMemberAvatar: false, supportsMessageReaders: false,
      supportsPersonalMentionHistory: false, groupAssistant: false,
    };
    const profileIds = [...directory.values()].flatMap(actor => actor.kind === 'bot' && actor.externalId ? [actor.externalId] : []);
    const profileIdSet = new Set(profileIds);
    for (const id of profileIdSet) seenUnmatchedActiveBots.delete(id);
    let profiles = new Map(readLocalProfilesSync(profileIds).map(profile => [profile.id, profile]));
    const botId = (actorId: string) => {
      const actor = directory.get(actorId);
      return actor?.kind === 'bot' ? actor.externalId || undefined : undefined;
    };
    const projection = createChatGroupProjection({
      selfId: () => self, selfDeviceId: () => selfDeviceId, assistantActorId: () => assistant,
      canChooseAssistantComputer: () => me.capabilities?.groupAssistantDevice === 1, botId,
      localBot: actorId => profiles.get(botId(actorId) ?? ''),
      actorHome: actorId => directory.get(actorId)?.homeDeviceId,
      attachmentName: block => chatAttachmentName(block, ports.untitledAttachment ?? (() => 'Attachment')),
      // The same-account controller takes authorized media on demand. Never return a signed URL or a Host path.
      attachment: (_roomId, mediaId, name) => attachmentPlaceholder(mediaId, name),
    });
    return { self, selfDeviceId, directory, assistant, capabilities, profileIds, projection, me,
      syncLocalProfiles() {
        const rows = readLocalProfilesSync();
        const next = new Map(rows.filter(profile => profileIdSet.has(profile.id)).map(profile => [profile.id, profile]));
        const changed = next.size !== profiles.size || [...next].some(([id, row]) => {
          const prev = profiles.get(id);
          return !prev || prev.status !== row.status || prev.displayName !== row.displayName
            || prev.avatar !== row.avatar || prev.avatarColor !== row.avatarColor || prev.description !== row.description;
        });
        if (changed) profiles = next;
        const activeUnmatched = new Set(rows.filter(row => row.status === 'active' && !profileIdSet.has(row.id)).map(row => row.id));
        for (const id of seenUnmatchedActiveBots) if (!activeUnmatched.has(id)) seenUnmatchedActiveBots.delete(id);
        let unknownActive = false;
        for (const id of activeUnmatched) {
          if (!seenUnmatchedActiveBots.has(id)) {
            seenUnmatchedActiveBots.add(id);
            unknownActive = true;
          }
        }
        return { changed, unknownActive };
      },
      executionDirectory: {
        actors: [...directory.values()],
        localBot: (actorId: string) => profiles.get(botId(actorId) ?? ''),
      },
    };
  }
  const identity = () => identityCache.fresh() ?? identityCache.pending() ?? identityCache.refresh(readIdentity, captureScope());
  type Identity = Awaited<ReturnType<typeof identity>>;

  function stopExecution() {
    executionGeneration++;
    executionScope = undefined;
    activeIdentity = undefined;
    starting = undefined;
    ownershipDirty = false;
    seenUnmatchedActiveBots.clear();
    clearTimeout(startupRetry); startupRetry = undefined;
    startupFailures = 0;
    unavailableUntil = 0;
    const previous = execution;
    execution = undefined;
    previous?.dispose();
  }
  function activeExecution() {
    if (!execution?.current()) throw new Error('CHAT_UNAVAILABLE');
    return execution;
  }
  function scheduleStartupRetry(current: () => boolean) {
    const delay = Math.max(1, Math.min(60_000, unavailableUntil - now()));
    startupRetry = setTimeout(() => {
      startupRetry = undefined;
      if (!current()) return;
      if (now() < unavailableUntil) scheduleStartupRetry(current);
      else refreshExecution();
    }, delay);
    startupRetry.unref();
  }
  function refreshExecution() {
    const install = ports.execution;
    const deviceId = install?.deviceId();
    const owner = getCurrentDbClientSnapshot();
    const endpoint = ports.endpoint?.();
    if (!install || !deviceId || !owner || !endpoint || !changes || disposed || isAppSessionBoundaryPending() || ports.profileHeld()) {
      if (executionScope) stopExecution();
      return;
    }
    if (executionScope && !executionScope()) stopExecution();
    if (execution?.current()) {
      try {
        const synced = activeIdentity?.syncLocalProfiles();
        if (synced?.changed) clearGroupReads();
        execution.refreshOwnership(synced?.unknownActive === true);
      } catch (error) {
        install.log(chatErrorDiagnostic(error));
        execution.refreshOwnership();
      }
      return;
    }
    if (starting) { ownershipDirty = true; return; }
    if (now() < unavailableUntil) return;
    clearTimeout(startupRetry); startupRetry = undefined;
    const generation = ++executionGeneration;
    const hold = ports.profileHoldGeneration();
    const current = () => !disposed && executionGeneration === generation && !isAppSessionBoundaryPending() && !ports.profileHeld()
      && owner === getCurrentDbClientSnapshot() && deviceId === install.deviceId() && endpoint === ports.endpoint?.()
      && hold === ports.profileHoldGeneration();
    executionScope = current;
    const controller = new AbortController();
    const assertCurrent = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
    const executionRequest: ChatRequest = async <T>(route: string, method = 'GET', body?: unknown, actorId?: string) => {
      assertCurrent();
      const result = await ports.request<T>(route, controller.signal, method, body, actorId, assertCurrent);
      assertCurrent();
      return result;
    };
    const pending = identity().then(person => {
      if (!current()) return;
      if (!supportsHostGroupExecution(person.me, deviceId)) {
        startupFailures = 0;
        unavailableUntil = now() + LIST_TTL_MS;
        return;
      }
      activeIdentity = person;
      const liveProjection = {
        isCompanion: (...args: Parameters<Identity['projection']['isCompanion']>) => (activeIdentity ?? person).projection.isCompanion(...args),
        memberName: (...args: Parameters<Identity['projection']['memberName']>) => (activeIdentity ?? person).projection.memberName(...args),
        publicMemberName: (...args: Parameters<Identity['projection']['publicMemberName']>) => (activeIdentity ?? person).projection.publicMemberName(...args),
        agentMemberName: (...args: Parameters<Identity['projection']['agentMemberName']>) => (activeIdentity ?? person).projection.agentMemberName(...args),
        messageView: (...args: Parameters<Identity['projection']['messageView']>) => (activeIdentity ?? person).projection.messageView(...args),
        isAssistant: (...args: Parameters<Identity['projection']['isAssistant']>) => (activeIdentity ?? person).projection.isAssistant(...args),
      };
      const scope = { owner, endpoint, deviceId, actorId: person.self, current, request: executionRequest };
      const bound = createHostGroupExecutionEntry(scope, {
        ...install.bind(scope), me: person.me, assistant: person.assistant, projection: liveProjection,
        snapshot: id => validatedSnapshot(executionRequest, id), controllerSnapshot: snapshot,
        controllerRequest: request, feed: changes, changed: emitChanged, directory: person.executionDirectory,
        async refreshActors() {
          const refreshed = await (identityCache.pending() ?? identityCache.refresh(readIdentity, captureScope()));
          if (!current() || refreshed.self !== person.self || !supportsHostGroupExecution(refreshed.me, deviceId)) {
            stopExecution();
            throw new Error('OWNER_CHANGED');
          }
          activeIdentity = refreshed;
          return refreshed.executionDirectory;
        },
      });
      execution = { ...bound, dispose() { controller.abort(); bound.dispose(); } };
      startupFailures = 0;
      unavailableUntil = 0;
      emitChanged('');
      if (ownershipDirty) {
        ownershipDirty = false;
        refreshExecution();
      }
    }).catch(error => {
      if (!current()) return;
      install.log(chatErrorDiagnostic(error));
      if (error instanceof ZodError || (error instanceof ChatResponseError && !retryableResponse(error))) {
        startupFailures = 0;
        unavailableUntil = now() + LIST_TTL_MS;
        return;
      }
      const time = now();
      unavailableUntil = Math.max(identityRetryAt(error, time), time + chatWorkBackoffMs(++startupFailures));
      scheduleStartupRetry(current);
    }).finally(() => { if (starting === pending) starting = undefined; });
    starting = pending;
  }

  const safe = async <T>(run: () => Promise<T>) => {
    try { return { ok: true as const, ...await run() }; }
    catch (error) {
      if (isIpcError(error)) throw error;
      return chatGroupFailure(error instanceof ZodError ? new Error('INVALID_PARAMS') : error);
    }
  };
  const validatedSnapshot = async (api: ChatRequest, id: string) => {
    const value = await readChatSnapshot(api, id);
    if (!value?.room || value.room.id !== id || !isGroupRoom(value.room) || !Array.isArray(value.members)
      || !Array.isArray(value.messages)) throw new Error('CONVERSATION_NOT_FOUND');
    return value;
  };
  const snapshot = (id: string) => validatedSnapshot(request, id);
  const listRooms = async (): Promise<Room[]> => {
    const rooms: Room[] = [];
    let after: string | undefined;
    for (let pages = 0; pages < MAX_LIST_PAGES && rooms.length < MAX_GROUPS; pages++) {
      const page = await readChatRooms(request, after);
      if (!Array.isArray(page)) throw new Error('INVALID_CHAT_RESPONSE');
      rooms.push(...page.filter(room => room.state === 'joined' && isGroupRoom(room) && !room.archived).slice(0, MAX_GROUPS - rooms.length));
      if (page.length !== 100) break;
      const next = chatId.parse(page.at(-1)?.id);
      if (next === after) throw new Error('INVALID_CHAT_RESPONSE');
      after = next;
    }
    return rooms;
  };

  async function detail(id: string, summaryOnly: boolean, includeExecution = false): Promise<BotGroupDetail> {
    const current = captureScope();
    const [person, value] = await Promise.all([identity(), snapshot(id)]);
    const { projection } = person;
    const s = projection.shownSnapshot(value);
    const assistantDevice = s.room.assistant_device_id ?? null;
    const page = summaryOnly ? [] : await readChatMessages(request, id, new URLSearchParams({ limit: String(MAX_MESSAGES) }));
    if (!Array.isArray(page)) throw new Error('INVALID_CHAT_RESPONSE');
    const visible = projection.shownMessages(page, s.members, assistantDevice);
    const messages = projection.messageViews(id, visible, s.members, s.members, assistantDevice)
      .filter(message => !message.threadRootId).sort((a, b) => a.sequence - b.sequence);
    const g2 = includeExecution ? activeExecution() : undefined;
    const executionDetail = g2 ? await g2.detail({ ...s, messages: visible }) : undefined;
    if (!summaryOnly) {
      const shares = visible.flatMap(message => {
        const card = readBotGroupThreadShareCard(message);
        return card ? [{ message, card }] : [];
      });
      if (shares.length) {
        const sources = new Map<string, Message | null>([...s.messages, ...visible].map(message => [message.id, message]));
        // Most sources are already in the snapshot. Bound recovery of older authorized replies per opening.
        const missing = [...new Set(shares.map(({ card }) => card.messageId))].filter(messageId => !sources.has(messageId));
        const reads = await settleBounded(missing.slice(0, MAX_SHARE_SOURCE_READS), MAX_SHARE_SOURCE_CONCURRENCY, async messageId => {
          const source = await request<Message>(`/conversations/${id}/messages/${chatId.parse(messageId)}`);
          return source?.id === messageId && Array.isArray(source.content) ? source : null;
        });
        missing.forEach((messageId, index) => {
          const read = reads[index];
          sources.set(messageId, read?.status === 'fulfilled' ? read.value : null);
        });
        const candidates = [...new Set(shares.flatMap(({ card }) => sources.get(card.messageId) ?? []))];
        const replies = projection.shownMessages(candidates.filter(isShareableThreadReply), s.members, assistantDevice);
        const views = new Map(projection.messageViews(id, replies, s.members).map(view => [view.id, view]));
        const byId = new Map(messages.map(message => [message.id, message]));
        for (const { message, card } of shares) {
          const view = byId.get(message.id);
          if (view) view.threadShare = projectThreadShare(card, sources, views, message.authorId);
        }
      }
    }
    if (!current()) throw new Error('OWNER_CHANGED');
    // Internal action preflights do not create a viewing lease.
    if (!summaryOnly && !writeAuthority.getStore()) changes?.watchRoom(person.self, id, s.cursor);
    return {
      ...projection.summary(s, false, includeExecution ? { ...person.capabilities, groupAssistant: person.assistant !== null } : person.capabilities),
      ...(!summaryOnly ? projection.readPosition(s) : {}),
      projectDir: null, speakingBotIds: [], planningBotId: null, openPlan: null,
      messages, hasMoreBefore: !summaryOnly && page.length === MAX_MESSAGES,
      round: { status: 'idle', speakers: [], canContinue: false, canStop: false }, plans: [], ...executionDetail,
    };
  }

  const fresh = <T>(read: GroupRead<T> | undefined) => read?.current() && now() - read.started < LIST_TTL_MS ? read.promise : undefined;
  const startRead = <T>(run: () => Promise<T>, onFail: (entry: GroupRead<T>) => void): GroupRead<T> => {
    const current = captureScope();
    const entry = { current, started: now(), promise: run().then(result => {
      if (!current()) throw new Error('OWNER_CHANGED');
      return result;
    }).catch(error => { onFail(entry); throw error; }) };
    return entry;
  };
  const cachedRooms = () => fresh(roomsRead) ?? (roomsRead = startRead(listRooms, entry => {
    if (roomsRead === entry) roomsRead = undefined;
  })).promise;
  const summary = (id: string) => {
    const cached = fresh(summaryReads.get(id));
    if (cached) return cached;
    const entry = startRead(() => detail(id, true), failed => {
      if (summaryReads.get(id) === failed) summaryReads.delete(id);
    });
    summaryReads.set(id, entry);
    return entry.promise;
  };
  const listGroups = () => fresh(listRead) ?? (listRead = startRead(async () => {
    const rooms = await cachedRooms();
    const visible = new Set(rooms.map(room => room.id));
    for (const id of summaryReads.keys()) if (!visible.has(id)) summaryReads.delete(id);
    const projected = await settleBounded(rooms, SUMMARY_CONCURRENCY, room => summary(room.id));
    return projected.flatMap(item => item.status === 'fulfilled' ? [item.value] : []);
  }, failed => { if (listRead === failed) listRead = undefined; })).promise;

  function management(person: Identity, profiles: Awaited<ReturnType<typeof readLocalProfiles>> = []) {
    const statuses = new Map(profiles.map(profile => [profile.id, profile.status]));
    return createChatGroupManagement({
      request, snapshot, recentSnapshot: snapshot, selfId: () => person.self,
      selfDeviceId: () => person.selfDeviceId, assistantActorId: () => person.assistant,
      actors: () => [...person.directory.values()], localStatus: actor => statuses.get(actor.externalId),
      capabilities: () => ({ ...person.capabilities, groupAssistant: execution?.current() === true && person.assistant !== null }),
      async writeReadState(id, body) {
        const result = await request(`/conversations/${id}/read`, 'POST', body);
        emitChanged(id);
        return result;
      },
    });
  }

  const service: BotGroupRemoteService = {
    chatServer: {
      ownedBots: () => safe(async () => {
        const person = await identity();
        return { bots: management(person, await readLocalProfiles(person.profileIds)).ownedBots() };
      }),
      manage: input => safe(async () => {
        const id = chatId.parse(input.groupId);
        const action = groupActionInput.parse(input.action);
        const operations = management(await identity());
        switch (action.type) {
          case 'read': case 'notifications':
            await operations.manage(id, action);
            break;
          case 'archive': case 'dissolve': case 'member':
            await operations.manage(id, action);
            emitChanged(action.type !== 'member' || action.action === 'leave' ? '' : id);
            break;
          case 'assistantDevice':
            activeExecution();
            await request(`/conversations/${id}/assistant-device`, 'POST', { operationId: randomUUID(), deviceId: action.deviceId });
            emitChanged(id);
            break;
          case 'cancelAssistantDeviceWait': {
            activeExecution();
            const rows = await request<Execution[]>(`/conversations/${id}/executions`);
            const value = rows.find(candidate => candidate.id === action.executionId);
            if (!value || !['queued', 'needs_input'].includes(value.status)) break;
            const person = await identity();
            if (value.bot_id !== person.assistant || value.requester_id !== person.self) throw new Error('ROLE_REQUIRED');
            const epoch = botGroupStopRunEpoch(value);
            await request(`/conversations/${id}/executions/${value.id}/control${epoch === undefined ? '' : `?runEpoch=${epoch}`}`, 'POST', {
              operationId: randomUUID(), action: 'stop',
            });
            emitChanged(id);
            break;
          }
          case 'update':
            activeExecution();
            await operations.manage(id, action);
            emitChanged(id);
            break;
          default: throw new Error('CHAT_UNAVAILABLE');
        }
        return {};
      }),
    },
    listGroups: () => safe(async () => {
      const current = captureScope();
      const [groups, person] = await Promise.all([listGroups(), identity()]);
      if (!current()) throw new Error('OWNER_CHANGED');
      changes?.watchList(person.self, groups.map(group => group.id));
      return { groups };
    }),
    getGroup: id => safe(async () => ({ group: await detail(chatId.parse(id), false) })),
    getExecutionGroup: id => safe(async () => ({ group: await detail(chatId.parse(id), false, true) })),
    sendMessage: (...args) => activeExecution().sendMessage(...args),
    stopRound: (id, scope) => activeExecution().stopRound(chatId.parse(id), scope),
    continueRound: id => activeExecution().continueRound(chatId.parse(id)),
    startPlan: input => activeExecution().actPlan(input, 'start'),
    dismissPlan: input => activeExecution().actPlan(input, 'dismiss'),
    continuePlan: input => activeExecution().actPlan(input, 'continue'),
    retryPlan: input => activeExecution().actPlan(input, 'retry'),
    editPlanStep: input => activeExecution().actPlan(input, 'edit'),
    createGroup: input => safe(async () => {
      const parsed = groupCreateInput.parse(input);
      const person = await identity();
      const create = management(person, await readLocalProfiles(person.profileIds)).prepareCreate(parsed);
      const created = await create();
      emitChanged('');
      return { groupId: chatId.parse(created.id) };
    }),
    updateGroup: input => safe(async () => {
      const parsed = groupUpdateInput.parse(input);
      if (parsed.autoContinue !== undefined) {
        const assertWrite = writeAuthority.getStore();
        if (!assertWrite) throwIpcError('PERMISSION_DENIED', 'Group write requires controller authorization');
        assertWrite();
        await activeExecution().setAutoContinue(parsed.groupId, parsed.autoContinue);
        return {};
      }
      const [person, s] = await Promise.all([identity(), snapshot(parsed.groupId)]);
      await management(person).prepareUpdate(parsed)(s);
      emitChanged(parsed.groupId);
      return {};
    }),
    setMembers: input => safe(async () => {
      const parsed = groupMembersInput.parse(input);
      const [person, s] = await Promise.all([identity(), snapshot(parsed.groupId)]);
      await management(person).setMembers(parsed.groupId, s, parsed);
      emitChanged(parsed.groupId);
      return {};
    }),
    deleteGroup: input => safe(async () => {
      const id = chatId.parse(input);
      const [person, s] = await Promise.all([identity(), snapshot(id)]);
      await management(person).delete(id, s);
      emitChanged('');
      return {};
    }),
  };
  const agentRequest: ChatRequest = async <T>(route: string, method = 'GET', body?: unknown, actorId?: string): Promise<T> => {
    const current = captureScope();
    const assertCurrent = () => {
      if (!current() || (method !== 'GET' && ports.profileHeld())) throw new Error('OWNER_CHANGED');
    };
    assertCurrent();
    const result = await ports.request<T>(route, new AbortController().signal, method, body, actorId, assertCurrent);
    assertCurrent();
    return result;
  };
  async function ensureAgentToolsReady() {
    const nextIdentity = await identity();
    if (latestIdentity && latestIdentity.self !== nextIdentity.self) {
      personalList = createConversationListState();
      personalListSyncedAt = -Infinity;
    }
    latestIdentity = nextIdentity;
    if (
      chatGroupCapabilities(latestIdentity.me).supportsListRemoval &&
      now() - personalListSyncedAt >= LIST_TTL_MS
    ) {
      await personalList.sync((route, method, body) => agentRequest(route, method, body));
      personalListSyncedAt = now();
    }
  }
  const agentTools = createChatServerAgentTools({
    ensureReady: ensureAgentToolsReady,
    selfId: () => latestIdentity?.self ?? '',
    supportsMessageSearch: () => (latestIdentity?.me.capabilities as { messageSearch?: number } | undefined)?.messageSearch === 1,
    supportsListRemoval: () => latestIdentity ? chatGroupCapabilities(latestIdentity.me).supportsListRemoval : false,
    supportsPublicAddress: () => latestIdentity ? chatGroupCapabilities(latestIdentity.me).supportsPublicAddress : false,
    caps: () => {
      const serverCaps = latestIdentity ? chatGroupCapabilities(latestIdentity.me) : null;
      return {
        independentReplies: serverCaps?.independentReplies === true,
        supportsMemberMentionAll: serverCaps?.supportsMemberMentionAll === true,
        supportsMentionAudiences: serverCaps?.supportsMentionAudiences === true,
        supportsPersonalMentionHistory: serverCaps?.supportsPersonalMentionHistory === true,
      };
    },
    api: agentRequest,
    changed: emitChanged,
    isHiddenRoom: roomId => personalList.hidden(roomId),
    recentSnapshot: id => validatedSnapshot(agentRequest, id),
    quoteSnapshot: (roomId, messageId, members, direct) =>
      createChatGroupQuote(agentRequest, latestIdentity!.projection)(roomId, messageId, members, direct),
    projection: {
      memberName: (member, members) => latestIdentity!.projection.memberName(member, members),
      shownMessages: (messages, members, assistantDeviceId) =>
        latestIdentity!.projection.shownMessages(messages, members, assistantDeviceId),
      isAssistant: member => latestIdentity!.projection.isAssistant(member),
      attachmentName: block => chatAttachmentName(block, ports.untitledAttachment ?? (() => 'Attachment')),
    },
    localBot: actorId => latestIdentity?.executionDirectory.localBot(actorId),
    assistantActorId: () => latestIdentity?.assistant ?? null,
    canPostAsBot: actorId => {
      const actor = latestIdentity?.directory.get(actorId);
      if (!actor || actor.kind !== 'bot' || actor.disabled) return false;
      const profile = latestIdentity?.executionDirectory.localBot(actorId);
      if (!profile || profile.status !== 'active') return false;
      const deviceId = ports.execution?.deviceId();
      return !!deviceId && actor.homeDeviceId === deviceId
        && ports.execution?.companionCanClaim?.(profile.id) === true;
    },
    assistantSessions: () => (execution?.current() ? execution.assistantSessions() : {}),
    taskCards: () => ({}),
  });
  const hostAgentTools: typeof agentTools = {
    ...agentTools,
    defaultGroupForSession: sessionId =>
      (execution?.current() ? execution.defaultGroupForSession(sessionId) : undefined) ??
      agentTools.defaultGroupForSession(sessionId),
  };
  const provider = createBotGroupRemoteResourceProvider(() => disposed ? null : service, {
    captureScope,
    captureWrite(context) { return ports.captureAccess(context.controllerDeviceId, true); },
    runWrite(context, run) {
      const assertAccess = ports.captureAccess(context.controllerDeviceId, true);
      const scopeCurrent = captureScope();
      const assertWrite = () => {
        assertAccess();
        if (!scopeCurrent() || ports.profileHeld()) throwIpcError('PRECONDITION_FAILED', 'Group profile ownership changed');
      };
      assertWrite();
      return writeAuthority.run(assertWrite, run);
    },
    async remoteVisibility(botIds) {
      if (!botIds.length) return new Map();
      const rows = await getDbClient().drizzle.select({ id: botProfiles.id, hiddenAt: botProfiles.hiddenAt, status: botProfiles.status })
        .from(botProfiles).where(inArray(botProfiles.id, [...new Set(botIds)]));
      return new Map(rows.map(row => [row.id, isBotVisibleRemotely(row)]));
    },
    executionAvailable: false,
    hostExecutionReady: () => execution?.current() === true,
  });
  return { ...provider, refreshExecution, stopExecution,
    agentTools: hostAgentTools,
    async listScheduleGroupRooms() {
      const current = captureScope();
      await ensureAgentToolsReady();
      const groups = await listGroups();
      if (!current()) throw new Error('OWNER_CHANGED');
      return groups.filter(group => !personalList.hidden(group.id));
    },
    executionReady: () => execution?.current() === true,
    settleLaneTurn: (terminal: BotGroupLaneTerminal) => execution?.settleLaneTurn(terminal),
    isTaskCardOpener: (taskId: string, openerTaskId: string) => execution?.isTaskCardOpener(taskId, openerTaskId) === true,
    dispose() { disposed = true; stopExecution(); invalidate(); offInvalidated(); offAuth?.(); changes?.dispose(); } };
}
