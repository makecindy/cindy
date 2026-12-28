import { rateLimitDeadline } from '../../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ChatServerApi } from '@cindy/maker-shared/botGroupChat';
import type { ChatRoomPorts, RoomEffects } from '../../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import type { InviteShareAccess } from '../../../../desktop/src/main/maker-ipc/chatInviteSharesCore.js';
import {
  chatAttachmentName, chatMediaNames, isGroupRoom, type createChatGroupProjection, type Member, type Message, type Snapshot,
} from '../../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import {
  createInvitePreview, createMessageReaders, createReactorReads, createThreadList, threadInput, threadReadAdvance,
} from '../../../../desktop/src/main/maker-ipc/chatServerReadsCore.js';
import type { HostGroupEntryPorts } from '../group-entry.js';

type Check = () => void;
type Reply<K extends keyof ChatServerApi> = Omit<Extract<Awaited<ReturnType<NonNullable<ChatServerApi[K]>>>, { ok: true }>, 'ok'>;
type Projection = ReturnType<typeof createChatGroupProjection>;
type ThreadInput = Parameters<ChatServerApi['thread']>[0];

export type ChatServerReadsQueries = Pick<ChatRoomPorts, 'reactorMembers' | 'reactorPage' | 'markThread' | 'resolveToken' | 'preview'> & {
  projections: Pick<ChatRoomPorts['projections'], 'thread' | 'listThreads' | 'readers' | 'reactorsPage'>;
};

export interface ChatReadsLease {
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
}

export interface ChatReadsSession {
  owner: string;
  connection: object;
  signal: AbortSignal;
  lease: ChatReadsLease;
}

export interface ChatReadsIdentity {
  self: string;
  projection: Pick<Projection, 'isAssistant' | 'memberName' | 'messageView' | 'messageViews' | 'shownMessages'>;
  capabilities: { supportsGroupThreadIndex?: boolean; supportsMessageReaders?: boolean };
  localBotId?(actorId: string): string | undefined;
}

export interface ChatServerReadsPorts {
  session(): ChatReadsSession | null;
  identity(): ChatReadsIdentity | null;
  reactorSnapshot(room: string): Snapshot;
  request: HostGroupEntryPorts['request'];
  shares: { resolveChatInviteShare(id: string, access: InviteShareAccess): Promise<string> };
  untitledAttachment?(): string;
  log?(message: string, error: unknown): void;
}

export class ChatReadDeferred extends Error {
  constructor(readonly retryAt: number) { super('RATE_LIMITED'); }
}

const THREAD_PAGE_SIZE = 50;

export function createChatServerReadsRuntime(ports: ChatServerReadsPorts): ChatServerReadsQueries {
  interface Scope {
    state: ReturnType<typeof createSessionState>;
    session: ChatReadsSession;
    identity: ChatReadsIdentity;
    read: Check;
    write: Check;
    deliver: Check;
  }

  let active: Scope['state'] | undefined;
  const calls = new AsyncLocalStorage<Scope>();
  const attachmentName = (block: Message['content'][number]) => chatAttachmentName(block, ports.untitledAttachment ?? (() => 'Attachment'));

  function bind(e: RoomEffects): Scope {
    e.read();
    const session = ports.session();
    const identity = ports.identity();
    if (!session?.owner || !session.connection || session.signal.aborted || !identity?.self) {
      active = undefined;
      throw Error('CHAT_UNAVAILABLE');
    }
    if (!active?.matches(session, identity)) active = createSessionState(session, identity.self);
    const state = active;
    const { signal, lease } = session;
    const live = () => {
      signal.throwIfAborted();
      if (active !== state) throw Error('OWNER_CHANGED');
      if (!state.matches(ports.session(), ports.identity())) {
        active = undefined;
        throw Error('OWNER_CHANGED');
      }
    };
    const deliverable = () => {
      live();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const read = () => { e.read(); deliverable(); };
    const write = () => { e.write(); live(); lease.assertCurrent(); };
    return { state, session, identity, read, write, deliver: read };
  }

  function scope(): Scope {
    const value = calls.getStore();
    if (!value) throw Error('CHAT_AUTHORITY_CHANGED');
    return value;
  }

  function run<T>(e: RoomEffects, fn: (s: Scope) => Promise<T>): Promise<T> {
    const s = bind(e);
    return calls.run(s, async () => {
      const value = await fn(s);
      s.deliver();
      return value;
    });
  }

  async function get<T>(route: string): Promise<T> {
    const s = scope();
    s.read();
    const value = await ports.request<T>(route, s.session.signal, 'GET', undefined, undefined, s.read, true);
    s.read();
    return value;
  }

  async function post<T>(route: string, body: Record<string, unknown>, check: Check): Promise<T> {
    const s = scope();
    check();
    const value = await ports.request<T>(route, s.session.signal, 'POST', body, undefined, check, true);
    check();
    return value;
  }

  async function snapshot(room: string) {
    const value = await get<Snapshot>(`/conversations/${room}/snapshot`);
    if (!isGroupRoom(value.room)) throw Error('NOT_A_GROUP');
    return value;
  }

  async function groupRoom(room: string) {
    const { verified } = scope().state;
    if (!verified.has(room)) {
      await snapshot(room);
      verified.add(room);
    }
    return room;
  }

  const projector = {
    messageView: (message: Message, members: Member[]) => scope().identity.projection.messageView(message, members),
    memberName: (member: Member, members: Member[]) => scope().identity.projection.memberName(member, members),
    localBotId: (actorId: string) => scope().identity.localBotId?.(actorId),
    mediaNames: (message: Message) => chatMediaNames(message, attachmentName),
  };

  const reactors = createReactorReads({
    api: get, selfId: () => scope().identity.self, memberName: projector.memberName, isGroupRoom: room => isGroupRoom(room as Snapshot['room']),
  });

  function createSessionState({ owner, connection, signal, lease }: ChatReadsSession, self: string) {
    const matches = (now: ChatReadsSession | null, actor: ChatReadsIdentity | null) =>
      now?.owner === owner && now.connection === connection && now.signal === signal && now.lease === lease && actor?.self === self;
    const verified = new Set<string>();
    const rawPages = new WeakMap<object, { room: string; root: Message; page: Message[]; readSeq: string | undefined }>();
    const threadList = createThreadList({
      ...projector,
      room: groupRoom,
      supported: () => scope().identity.capabilities.supportsGroupThreadIndex === true,
      knownMembers: () => undefined,
      api: get,
      deferred: at => new ChatReadDeferred(at),
    });

    const readers = createMessageReaders({
      supported: () => scope().identity.capabilities.supportsMessageReaders === true,
      room: async room => room,
      refresh: snapshot,
      api: get,
      memberName: projector.memberName,
      checkAccess: () => scope().read(),
      canCache: () => { try { scope().write(); return true; } catch { return false; } },
    });

    return { matches, verified, rawPages, threadList, readers };
  }

  const invites = createInvitePreview({
    resolveShare: (shareId, check) => ports.shares.resolveChatInviteShare(shareId, {
      assertWritable: check, assertDeliveryCurrent: check, signal: scope().session.signal,
    }),
    post: (route, body, check) => post(route, body, check),
  });

  async function threadPage(input: ThreadInput): Promise<Reply<'thread'>> {
    const s = scope();
    const i = threadInput.parse(input);
    if (i.cacheOnly) throw Error('NOT_FOUND');
    const room = i.groupId;
    const query = new URLSearchParams({ threadRootId: i.rootId, limit: String(THREAD_PAGE_SIZE) });
    if (i.before) query.set('before', String(i.before));
    const [state, root, page] = await Promise.all([
      snapshot(room),
      get<Message>(`/conversations/${room}/messages/${i.rootId}`),
      get<Message[]>(`/conversations/${room}/messages?${query}`),
    ]);
    const { projection } = s.identity;
    const members = state.members;
    const ownerMembers = state.room.assistant === false ? members.filter(member => !projection.isAssistant(member)) : members;
    const device = state.room.assistant_device_id ?? null;
    const [rootView] = projection.messageViews(room, [root], members, ownerMembers, device,
      undefined, undefined, undefined, state.room.chat_mode);
    if (!rootView) throw Error('CHAT_RESPONSE_INVALID');
    const shown = projection.shownMessages([...page].reverse(), members, device);
    const replies = projection.messageViews(room, shown, members, ownerMembers, device);
    const sequences = page.map(message => Number(message.seq));
    const position = state.reads?.find(read => read.thread_key === root.id);
    const following = i.before || !state.reads ? undefined : position?.following === true;
    s.read();
    const result: Reply<'thread'> = {
      root: rootView, replies, executionFailures: [], hasMore: page.length === THREAD_PAGE_SIZE,
      ...(page.length === replies.length ? {} : { pageOldestSequence: Math.min(...sequences), pageNewestSequence: Math.max(...sequences) }),
      ...(following !== undefined ? { following } : {}),
    };
    s.state.rawPages.set(result, { room, root, page, readSeq: state.reads ? position?.read_seq ?? '0' : undefined });
    return result;
  }

  async function markThread(input: ThreadInput, page: Reply<'thread'>, s: Scope): Promise<number | undefined> {
    const i = threadInput.parse(input);
    if (!i.markRead || i.before) return undefined;
    const raw = s.state.rawPages.get(page);
    if (!raw || raw.room !== i.groupId || raw.root.id !== i.rootId) throw Error('CHAT_HISTORY_CHANGED');
    if (raw.readSeq === undefined) return undefined;
    const reads = new Map([[raw.root.id, BigInt(raw.readSeq)]]);
    const { root } = raw;
    const { before, newest: readSeq, advanced } = threadReadAdvance(reads, root, raw.page);
    if (!advanced) return Number(before);
    let guardFailure: unknown;
    const admit = () => {
      try { s.write(); } catch (error) { guardFailure ??= error; throw error; }
    };
    admit();
    try {
      await ports.request(`/conversations/${i.groupId}/read`, s.session.signal, 'POST',
        { operationId: randomUUID(), threadRootId: root.id, readSeq: String(readSeq) }, undefined, admit, false, undefined, admit, true);
    } catch (error) {
      if (guardFailure !== undefined || s.session.signal.aborted) throw guardFailure ?? error;
      ports.log?.('Chat thread read not recorded', error);
    }
    s.deliver();
    return Number(before);
  }

  return {
    projections: {
      thread: (input, e) => run(e, () => threadPage(input)),
      listThreads: (input, e) => run(e, s => s.state.threadList(input)),
      readers: (input, e) => run(e, s => s.state.readers.read(input)),
      reactorsPage: (input, e) => run(e, async s => {
        try {
          return await reactors.collectPage(input, {
            check: s.read, snapshot: ports.reactorSnapshot,
            readMembers: room => get(`/conversations/${room}/members`),
          });
        } catch (error) {
          s.read();
          const retryAt = rateLimitDeadline(error, 15_000);
          if (retryAt !== undefined) throw new ChatReadDeferred(retryAt);
          throw error;
        }
      }),
    },
    reactorMembers: (input, e) => run(e, async s => {
      const project = await reactors.members(input);
      return (actorId: string) => calls.run(s, () => { s.read(); return project(actorId); });
    }),
    reactorPage: (input, cursor, e) => run(e, () => reactors.page(input, cursor)),
    markThread: (input, page, e) => run(e, s => markThread(input, page, s)),
    resolveToken: (link, check) => runChecked(check, s => invites.token(link, s.read)),
    preview: (target, check) => runChecked(check, s => invites.preview(target, s.read)),
  };

  function runChecked<T>(check: Check, fn: (s: Scope) => Promise<T>) {
    const e: RoomEffects = {
      read: check, write: () => { throw Error('PERMISSION_DENIED'); },
      request: () => Promise.reject(Error('PERMISSION_DENIED')), once: () => Promise.reject(Error('PERMISSION_DENIED')),
    };
    return run(e, fn);
  }
}
