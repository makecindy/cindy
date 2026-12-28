import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';
import { z } from 'zod';
import type { BotGroupDetail, BotGroupGetOptions, ChatServerApi } from '@cindy/maker-shared/botGroupChat';
import { parseGroupPublicAddress, parseChatInvitationShareId } from '@cindy/device-link';
import { createCompanionAvatarCache, type CompanionAvatarRequest } from '../companion-cloud/avatarCache.js';

type Method<K extends keyof ChatServerApi> = NonNullable<ChatServerApi[K]>;
type Input<K extends keyof ChatServerApi> = Parameters<Method<K>>[0];
type Reply<K extends keyof ChatServerApi> = Omit<Extract<Awaited<ReturnType<Method<K>>>, { ok: true }>, 'ok'>;
type Check = () => void;

export interface RoomAuthority {
  readonly principal: string;
  readonly requestId: string;
  readonly receiptLifetime: AbortSignal;
  assertReadable(room?: string): void;
  assertWritable(room?: string): void;
}

interface StageRecovery<T> {
  subject: unknown;
  lookup?: (check: Check) => Promise<T>;
}

export interface RoomEffects {
  request<T>(stage: string, access: 'read' | 'write', send: (beforeSend: Check) => Promise<T>, refreshable: (error: unknown) => boolean,
    refresh: (beforeSend: Check) => Promise<boolean>): Promise<T>;
  read(): void;
  write(): void;
  once<T>(stage: string, dispatch: (beforeSend: Check) => Promise<T>, recovery?: StageRecovery<T>): Promise<T>;
}

async function authorizedChatRequest<T>(checkAccess: Check, beforeSend: Check, send: (beforeSend: Check) => Promise<T>,
  refreshable: (error: unknown) => boolean, refresh: (beforeRefresh: Check) => Promise<boolean>, beforeRefresh: Check): Promise<T> {
  checkAccess();
  try { return await send(beforeSend); } catch (error) {
    if (!refreshable(error)) throw error;
    beforeRefresh();
    if (!await refresh(beforeRefresh)) throw error;
    checkAccess();
    return send(beforeSend);
  }
}

type Projection = 'mask' | 'mentions' | 'thread' | 'listThreads' | 'readers' | 'reactorsPage';
type Projections = { [K in Projection]: (input: Input<K>, effects: RoomEffects) => Promise<Reply<K>> };
export interface ChatRoomPorts {
  projections: Projections;
  lookup?: Pick<ChatRoomPorts, 'issueInvite' | 'shareInvite' | 'accept' | 'revoke' | 'react' | 'manage'>;
  status(): Awaited<ReturnType<ChatServerApi['status']>>;
  registerForeground(effects: RoomEffects): Promise<void>;
  ownedBots(): Reply<'ownedBots'>;
  mutateMask(input: Input<'mask'>, beforeSend: Check, effects: RoomEffects): Promise<Reply<'mask'>>;
  reactorMembers(input: Input<'reactors'>, effects: RoomEffects): Promise<(id: string) => Reply<'reactors'>['reactors'][number]>;
  reactorPage(input: Input<'reactors'>, cursor: string | undefined, effects: RoomEffects): Promise<string[]>;
  markMentions(input: Input<'mentions'>, beforeSend: Check): Promise<void>;
  markThread(input: Input<'thread'>, page: Reply<'thread'>, effects: RoomEffects): Promise<number | undefined>;
  react(input: Input<'react'>, operationId: string, beforeSend: Check): Promise<void>;
  prepareManage?(input: Input<'manage'>, effects: RoomEffects): Promise<void>;
  manage(input: Input<'manage'>, operationId: string, beforeSend: Check, effects: RoomEffects): Promise<Reply<'manage'>>;
  invitation(room: string, check: Check): Promise<{ publicLink?: string; actor?: string }>;
  issueInvite(room: string, operationId: string, actor: string, beforeSend: Check): Promise<{
    token: string; expiresAt: string | null; reusable?: boolean;
  }>;
  shareInvite(room: string, token: string, actor: string, beforeSend: Check, operationId?: string): Promise<string>;
  resolveToken(link: string, check: Check): Promise<string>;
  preview(target: { address: string } | { token: string }, check: Check): Promise<Reply<'previewInvite'>>;
  accept(target: { address: string } | { token: string }, operationId: string, beforeSend: Check, options?: { mode?: 'accept' | 'request'; note?: string }): Promise<Reply<'acceptInvite'>>;
  revoke(room: string, token: string, operationId: string, actor: string, beforeSend: Check): Promise<{ revoked: true }>;
  notifyRevoke(shareId: string, beforeSend: Check): Promise<void>;
  changed(room: string): void;
  joined(room: string): void;
  group: {
    isLocal(room: string): boolean;
    local(room: string, options: BotGroupGetOptions, effects: RoomEffects): Promise<BotGroupDetail>;
    hidden(room: string): boolean;
    canDisplayCached(room: string): boolean;
    cached(room: string, options: BotGroupGetOptions): Promise<BotGroupDetail | null>;
    detail(room: string, options: BotGroupGetOptions, effects: RoomEffects): Promise<BotGroupDetail>;
    save(room: string, detail: BotGroupDetail, check: Check): Promise<void>;
    forget(room: string, check: Check): Promise<void>;
    missingOrDenied(error: unknown): boolean;
  };
}

interface Stage {
  result: Promise<unknown>;
  subject?: string;
  uncertain: boolean;
}
export class ChatOperationReceipts {
  private readonly entries = new Map<string, { lifetime: AbortSignal; digest: string; stages: Map<string, Stage> }>();

  stages(auth: RoomAuthority, id: string, method: string, input: unknown) {
    const lifetime = auth.receiptLifetime;
    if (lifetime.aborted) throw new Error('OPERATION_RETIRED');
    if (!id || !auth.principal) throw new Error('INVALID_OPERATION');
    const key = JSON.stringify([auth.principal, id, method]);
    const digest = createHash('sha256').update(serialize(input)).digest('hex');
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.lifetime !== lifetime || digest !== existing.digest) throw new Error('OPERATION_CONFLICT');
      return existing.stages;
    }
    const stages = new Map<string, Stage>();
    this.entries.set(key, { lifetime, digest, stages });
    lifetime.addEventListener('abort', () => this.entries.delete(key), { once: true });
    return stages;
  }

  deleteIfEmpty(auth: RoomAuthority, id: string, method: string, stages: Map<string, Stage>) {
    const key = JSON.stringify([auth.principal, id, method]);
    const existing = this.entries.get(key);
    if (existing && existing.lifetime === auth.receiptLifetime && existing.stages === stages && stages.size === 0) {
      this.entries.delete(key);
    }
  }
}

export function createChatRoomOperations(ports: ChatRoomPorts, auth: RoomAuthority, receipts: ChatOperationReceipts) {
  function effects(method: string, input: unknown, room?: string, wireId?: string): RoomEffects {
    const read = () => {
      auth.assertReadable(room);
      if (auth.receiptLifetime.aborted) throw new Error('OPERATION_RETIRED');
    };
    const write = () => {
      read();
      auth.assertWritable(room);
    };
    read();
    const scoped: RoomEffects = {
      read, write,
      request: (stage, access, send, refreshable, refresh) => {
        const checkAccess = access === 'write' ? write : read;
        const request = (beforeSend: Check) => authorizedChatRequest(checkAccess, beforeSend, send, refreshable, refresh, write);
        return access === 'write' ? scoped.once('request:' + stage, request) : request(checkAccess);
      },
      async once<T>(stage: string, dispatch: (beforeSend: Check) => Promise<T>, recovery?: StageRecovery<T>) {
        read();
        const stages = receipts.stages(auth, wireId ?? auth.requestId, method, input);
        const subject = recovery && createHash('sha256').update(serialize(recovery.subject)).digest('hex');
        const previous = stages.get(stage);
        if (previous && previous.subject !== subject) throw new Error(stage === 'issue' ? 'ROLE_REQUIRED' : 'OPERATION_CONFLICT');
        if (previous && (!previous.uncertain || !recovery?.lookup)) {
          const result = await previous.result;
          read();
          return result as T;
        }
        const lookup = previous && recovery?.lookup;
        if (!lookup) write();
        let sent = false;
        const entry: Stage = {
          subject, uncertain: false,
          result: Promise.resolve().then(() => {
            if (lookup) { read(); return lookup(read); }
            return dispatch(() => { write(); sent = true; });
          }).catch(error => {
            if (sent || lookup) entry.uncertain = true;
            else stages.delete(stage);
            throw error;
          }),
        };
        stages.set(stage, entry);
        const value = await entry.result as T;
        read();
        return value;
      },
    };
    return scoped;
  }
  async function deliver<T>(e: RoomEffects, value: Promise<T> | T) {
    try { return await value; } finally { e.read(); }
  }
  async function target(link: string, e: RoomEffects) {
    const address = parseGroupPublicAddress(link);
    return address ? { address } : { token: await deliver(e, ports.resolveToken(link, e.read)) };
  }
  async function afterCommit(e: RoomEffects, room: string, stage: string, notify: (check: Check) => Promise<void>) {
    const deliverReceipt = () => { e.read(); auth.assertReadable(room); };
    deliverReceipt();
    try {
      await e.once(stage, async check => notify(() => { deliverReceipt(); check(); }));
    } catch (error) {
      deliverReceipt();
      if (!(error instanceof Error && error.message === 'HOLD_ADVANCED')) throw error;
    }
    deliverReceipt();
  }
  function announce(e: RoomEffects, room: string) {
    return afterCommit(e, room, 'changed', async check => { check(); ports.changed(room); });
  }
  const lookup = ports.lookup;
  return {
    status() { auth.assertReadable(); return ports.status(); },
    async mask(i: Input<'mask'>) {
      const e = effects('mask', i, i.groupId, i.operationId);
      await deliver(e, ports.registerForeground(e));
      if (!i.action) return deliver(e, ports.projections.mask(i, e));
      const result = await e.once('mask', check => ports.mutateMask(i, check, e));
      await announce(e, i.groupId);
      return result;
    },
    async ownedBots() {
      const e = effects('ownedBots', {});
      await deliver(e, ports.registerForeground(e));
      return ports.ownedBots();
    },
    async mentions(i: Input<'mentions'>) {
      const e = effects('mentions', i, i.groupId, i.operationId);
      await deliver(e, ports.registerForeground(e));
      if (!i.originalId && i.readIds) {
        await e.once('mark-read', check => ports.markMentions(i, check));
        await announce(e, i.groupId);
      }
      return deliver(e, ports.projections.mentions({ ...i, readIds: undefined }, e));
    },
    async thread(i: Input<'thread'>) {
      const e = effects('thread', i, i.groupId);
      const page = await deliver(e, ports.projections.thread({ ...i, markRead: false }, e));
      const readBefore = !i.before && !i.cacheOnly && i.markRead ? await deliver(e, ports.markThread(i, page, e)) : undefined;
      return readBefore === undefined ? page : { ...page, readBefore };
    },
    async listThreads(i: Input<'listThreads'>) {
      const e = effects('listThreads', i, i.groupId);
      if (i.limit !== undefined) z.number().int().min(1).max(50).parse(i.limit);
      return deliver(e, ports.projections.listThreads(i, e));
    },
    async readers(i: Input<'readers'>) {
      const e = effects('readers', i, i.groupId);
      return deliver(e, ports.projections.readers(i, e));
    },
    async reactors(i: Input<'reactors'>) {
      const e = effects('reactors', i, i.groupId);
      const project = await deliver(e, ports.reactorMembers(i, e));
      const ids = new Set<string>();
      let cursor: string | undefined;
      for (;;) {
        e.read();
        const page = await deliver(e, ports.reactorPage(i, cursor, e));
        const known = ids.size;
        for (const id of page) ids.add(id);
        if (page.length < 100) break;
        if (ids.size === known) throw new Error('CHAT_RESPONSE_INVALID');
        cursor = page[page.length - 1];
      }
      e.read();
      return { reactors: [...ids].map(project) };
    },
    async reactorsPage(i: Input<'reactorsPage'>) {
      const e = effects('reactors-page', i, i.groupId);
      return deliver(e, ports.projections.reactorsPage(i, e));
    },
    async react(i: Input<'react'>) {
      const e = effects('react', i, i.groupId);
      await e.once('reaction', check => ports.react(i, auth.requestId, check), {
        subject: i, lookup: lookup && (check => lookup.react(i, auth.requestId, check)),
      });
      await announce(e, i.groupId);
      return {};
    },
    async manage(i: Input<'manage'>) {
      const e = effects('manage', i, i.action.type === 'withdrawJoinRequest' ? undefined : i.groupId);
      if (i.action.type === 'listJoinRequests') {
        return deliver(e, ports.manage(i, auth.requestId, e.read, e));
      }
      await deliver(e, ports.prepareManage?.(i, e));
      return e.once('action', check => ports.manage(i, auth.requestId, check, e), {
        subject: i, lookup: lookup && (check => lookup.manage(i, auth.requestId, check, e)),
      });
    },
    async createInvite(i: Input<'createInvite'>) {
      const e = effects('createInvite', i, i.groupId, i.clientId);
      const { publicLink, actor } = await deliver(e, ports.invitation(i.groupId, e.read));
      if (publicLink) return { link: publicLink, expiresAt: null, reusable: true, publicAddress: true };
      if (!actor) throw new Error('ROLE_REQUIRED');
      const issue = async (source: Pick<ChatRoomPorts, 'issueInvite'>, check: Check) => ({
        actor, invite: await source.issueInvite(i.groupId, i.clientId, actor, check),
      });
      const issued = await e.once('issue', check => issue(ports, check), {
        subject: actor, lookup: lookup && (check => issue(lookup, check)),
      });
      if (issued.actor !== actor) throw new Error('ROLE_REQUIRED');
      const { token, ...fields } = issued.invite;
      const link = await e.once('share', check => ports.shareInvite(i.groupId, token, actor, check, i.clientId), {
        subject: [actor, token], lookup: lookup && (check => lookup.shareInvite(i.groupId, token, actor, check, i.clientId)),
      });
      return { link, ...fields };
    },
    async revokeInvite(i: Input<'revokeInvite'>) {
      const e = effects('revokeInvite', i, i.groupId, i.clientId);
      if (parseGroupPublicAddress(i.link)) throw new Error('INVALID_INPUT');
      const token = await deliver(e, ports.resolveToken(i.link, e.read));
      const { actor } = await deliver(e, ports.invitation(i.groupId, e.read));
      if (!actor) throw new Error('ROLE_REQUIRED');
      const value = await e.once('revoke', check => ports.revoke(i.groupId, token, i.clientId, actor, check), {
        subject: [actor, token], lookup: lookup && (check => lookup.revoke(i.groupId, token, i.clientId, actor, check)),
      });
      const shareId = parseChatInvitationShareId(i.link);
      if (shareId) await afterCommit(e, i.groupId, 'notify-share', check => ports.notifyRevoke(shareId, check));
      return value;
    },
    async acceptInvite(i: Input<'acceptInvite'>) {
      const e = effects('acceptInvite', i, undefined, i.clientId);
      const invite = await target(i.link, e);
      const options = i.mode || i.note !== undefined ? { ...(i.mode ? { mode: i.mode } : {}), ...(i.note !== undefined ? { note: i.note } : {}) } : undefined;
      const room = await e.once('join', check => ports.accept(invite, i.clientId, check, options), {
        subject: options ? [invite, options] : invite,
        lookup: lookup && (check => lookup.accept(invite, i.clientId, check, options)),
      });
      if (room.status !== 'pending') {
        await afterCommit(e, room.groupId, 'subscribe', async check => { check(); ports.joined(room.groupId); });
      }
      return room;
    },
    async previewInvite(i: Input<'previewInvite'>) {
      const e = effects('previewInvite', i);
      return deliver(e, ports.preview(await target(i.link, e), e.read));
    },
    async getGroup(room: string, options: BotGroupGetOptions = {}) {
      const e = effects('getGroup', options, room);
      const g = ports.group;
      if (g.isLocal(room)) return deliver(e, g.local(room, options, e));
      const visible = () => {
        e.read();
        if (g.hidden(room) || (options.cacheOnly && !g.canDisplayCached(room))) throw new Error('CONVERSATION_NOT_FOUND');
      };
      visible();
      if (options.cacheOnly) {
        const value = await g.cached(room, options);
        visible();
        if (!value) throw new Error('CONVERSATION_NOT_FOUND');
        return value;
      }
      try {
        const value = await g.detail(room, options, e);
        visible();
        if (!value.metadataRetryAt && !options.beforeSequence && options.afterSequence === undefined) {
          e.write();
          await g.save(room, value, e.write);
        }
        visible();
        return value;
      } catch (error) {
        e.read();
        if (g.missingOrDenied(error)) {
          e.write();
          await g.forget(room, e.write);
        }
        throw error;
      }
    },
  };
}

export interface ScopedAvatarPorts {
  authorize?(input: CompanionAvatarRequest): { key: string; assertCurrent(): void };
  scopeKey: string;
  localBlob(url: string): Promise<string | null>;
  get(key: string): Promise<string | null>;
  put(key: string, bytes: Uint8Array, mime: string, check: Check): Promise<string>;
  fetchPublic(url: string, check: Check): Promise<{ buffer: Uint8Array }>;
  fetchFromDevice(id: string, url: string, check: Check): Promise<{ buffer: Uint8Array }>;
  sniff(bytes: Uint8Array): string | null;
}

class AvatarAuthorityUnavailable extends Error {}

export function createScopedAvatarResolver(now?: () => number) {
  const execution = new AsyncLocalStorage<{ auth: RoomAuthority; files: ScopedAvatarPorts; access?: string; device?: string | null }>();
  function checkAuthority(check: Check) {
    try { check(); } catch (cause) { throw new AvatarAuthorityUnavailable('AVATAR_AUTHORITY_UNAVAILABLE', { cause }); }
  }
  function bound() {
    const ctx = execution.getStore();
    if (!ctx) throw new AvatarAuthorityUnavailable('OWNER_CHANGED');
    checkAuthority(() => ctx.auth.assertReadable());
    return ctx;
  }
  const cache = createCompanionAvatarCache({
    now,
    shouldBackoff: error => !(error instanceof AvatarAuthorityUnavailable),
    localBlob: url => bound().files.localBlob(url),
    scope() {
      const { files, auth, device, access } = bound();
      const check = () => checkAuthority(() => { auth.assertReadable(); auth.assertWritable(); });
      return {
        key: JSON.stringify([auth.principal, files.scopeKey, device, access]),
        get: key => { auth.assertReadable(); return files.get(key); },
        put: (key, bytes, mime) => { check(); return files.put(key, bytes, mime, check); },
      };
    },
    fetchPublic: url => {
      const { auth, files } = bound();
      const check = () => checkAuthority(() => { auth.assertReadable(); auth.assertWritable(); });
      check(); return files.fetchPublic(url, check);
    },
    fetchFromDevice: (id, url) => {
      const { auth, files } = bound();
      const check = () => checkAuthority(() => { auth.assertReadable(); auth.assertWritable(); });
      check(); return files.fetchFromDevice(id, url, check);
    },
    sniff: bytes => bound().files.sniff(bytes),
  });
  return (auth: RoomAuthority, files: ScopedAvatarPorts, input: CompanionAvatarRequest) =>
    resolve(auth, files, { ...input });

  async function resolve(auth: RoomAuthority, files: ScopedAvatarPorts, input: CompanionAvatarRequest) {
    auth.assertReadable();
    const access = files.authorize?.(input);
    const read = () => { auth.assertReadable(); access?.assertCurrent(); };
    const scoped = { ...auth, assertReadable: read };
    return execution.run({ auth: scoped, files, device: input.deviceId, access: access?.key }, async () => {
      read();
      const result = await cache.resolve(input);
      read();
      return result;
    });
  }
}
